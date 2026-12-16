import type { McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod/v4';
import { watchUrl } from './transcript.ts';

const channelId = z.string().regex(/^UC[\w-]{22}$/).describe('YouTube channel ID beginning with UC.');
const channel = z.union([channelId, z.string().regex(/^@[\p{L}\p{M}\p{N}_.\u00b7-]{1,40}$/u)])
  .describe('YouTube channel ID beginning with UC, or an @handle.');
const playlistId = z.string().regex(/^[\w-]{2,128}$/).describe('Playlist ID from the list parameter of a YouTube URL.');
const timestamp = z.iso.datetime({ offset: true });
const pageToken = z.string().min(1).max(2048);
const pageInput = {
  page_size: z.number().int().min(1).max(25).optional().describe('Results per page (default: 10, maximum: 25).'),
  page_token: pageToken.optional().describe('Previous next_page_token; keep all other inputs unchanged.')
};
const video = z.object({
  videoId: z.string().regex(/^[\w-]{11}$/), url: z.url(), title: z.string(),
  channelId: channelId.nullable(), channelTitle: z.string().nullable(),
  publishedAt: timestamp.nullable()
});
const videoPage = z.object({ videos: z.array(video).max(25), next_page_token: pageToken.nullable() });
const channelOutput = z.object({
  channelId, url: z.url(), title: z.string(), uploadsPlaylistId: playlistId.nullable(),
  subscriberCount: z.string().regex(/^\d+$/).nullable()
});
const playlistOutput = z.object({
  playlistId, url: z.url(), title: z.string(), channelTitle: z.string().nullable(),
  itemCount: z.number().int().nonnegative()
});
const searchInput = z.strictObject({
  query: z.string().trim().min(1).max(200).describe('Keywords to search for in public YouTube videos.'),
  channel_id: channelId.optional().describe('Optionally limit search to one channel.'),
  order: z.enum(['relevance', 'date', 'viewCount']).optional().describe('Sort by relevance (default), upload date, or views.'),
  published_after: timestamp.optional().describe('Only videos published at or after this RFC 3339 timestamp.'),
  published_before: timestamp.optional().describe('Only videos published at or before this RFC 3339 timestamp.'),
  ...pageInput
});
const page = <T extends z.ZodType>(item: T) => z.object({
  items: z.array(item).max(25), nextPageToken: pageToken.optional()
});
const searchResult = z.object({
  id: z.object({ videoId: video.shape.videoId }),
  snippet: z.object({ title: z.string(), channelId, channelTitle: z.string(), publishedAt: timestamp })
});
const channelResult = z.object({
  id: channelId, snippet: z.object({ title: z.string() }),
  contentDetails: z.object({ relatedPlaylists: z.object({ uploads: playlistId.optional() }).optional() }).optional(),
  statistics: z.object({ subscriberCount: z.string().regex(/^\d+$/).optional(), hiddenSubscriberCount: z.boolean().optional() }).optional()
});
const playlistResult = z.object({
  id: playlistId, snippet: z.object({ title: z.string(), channelTitle: z.string().optional() }),
  contentDetails: z.object({ itemCount: playlistOutput.shape.itemCount })
});
const playlistItem = z.object({
  snippet: z.object({
    title: z.string(), resourceId: z.object({ videoId: video.shape.videoId }),
    videoOwnerChannelId: channelId.optional(), videoOwnerChannelTitle: z.string().optional()
  }),
  contentDetails: z.object({ videoPublishedAt: timestamp.optional() }).optional()
});
const apiError = z.object({ error: z.object({
  status: z.string().optional(), errors: z.array(z.object({ reason: z.string() })).optional()
}) });

function apiFailure(status: number, body: unknown) {
  const parsed = apiError.safeParse(body);
  const reasons = parsed.success ? parsed.data.error.errors?.map(error => error.reason) ?? [] : [];
  if (status === 429 || reasons.some(reason => [
    'quotaExceeded', 'dailyLimitExceeded', 'rateLimitExceeded', 'userRateLimitExceeded'
  ].includes(reason)) || (parsed.success && parsed.data.error.status === 'RESOURCE_EXHAUSTED')) {
    return new Error('YOUTUBE_API_QUOTA: YouTube refused the request due to quota or rate limits.');
  }
  if (reasons.includes('invalidPageToken')) {
    return new Error('INVALID_PAGE_TOKEN: Start again without a page token or keep the original inputs.');
  }
  if (status === 404 || reasons.includes('playlistItemsNotAccessible')) {
    return new Error('YOUTUBE_NOT_FOUND: The channel or playlist does not exist or is not publicly accessible.');
  }
  if (status === 401 || status === 403 || reasons.includes('keyInvalid')) {
    return new Error('YOUTUBE_API_ACCESS: Check the API key, its restrictions, and whether YouTube Data API v3 is enabled.');
  }
  return new Error(`YOUTUBE_API_FAILED: YouTube Data API returned HTTP ${status}.`);
}

async function request<T>(
  endpoint: 'search' | 'channels' | 'playlists' | 'playlistItems',
  params: Record<string, string>,
  schema: z.ZodType<T>,
  signal: AbortSignal
) {
  const key = process.env.YOUTUBE_API_KEY?.trim();
  if (!key) throw new Error('YOUTUBE_API_KEY_REQUIRED: Set YOUTUBE_API_KEY in your MCP server environment to use discovery tools.');
  const url = new URL(`https://youtube.googleapis.com/youtube/v3/${endpoint}`);
  url.search = new URLSearchParams(params).toString();
  const deadline = AbortSignal.timeout(12_000);
  let status = 0;
  let body: unknown;
  try {
    const response = await fetch(url, {
      headers: { 'x-goog-api-key': key },
      signal: AbortSignal.any([signal, deadline]), redirect: 'error'
    });
    status = response.status;
    body = await response.json();
  } catch (error) {
    signal.throwIfAborted();
    if (deadline.aborted) throw new Error('YOUTUBE_API_TIMEOUT: YouTube Data API did not respond in time.');
    if (error instanceof SyntaxError) {
      if (status >= 400) throw apiFailure(status, undefined);
      throw new Error('INVALID_SOURCE: YouTube Data API did not return JSON.');
    }
    if (error instanceof TypeError) throw new Error('YOUTUBE_API_UNAVAILABLE: Could not connect to YouTube Data API.');
    throw error;
  }
  if (status >= 400) throw apiFailure(status, body);
  const result = schema.safeParse(body);
  if (!result.success) throw new Error('INVALID_SOURCE: YouTube Data API returned an unexpected response.');
  return result.data;
}

function pagination(input: { page_size?: number | undefined; page_token?: string | undefined }) {
  return {
    maxResults: String(input.page_size ?? 10),
    ...(input.page_token ? { pageToken: input.page_token } : {})
  };
}

async function getChannel(reference: string, signal: AbortSignal) {
  const filter = reference.startsWith('@') ? { forHandle: reference } : { id: reference };
  const { items } = await request('channels', {
    ...filter, part: 'snippet,contentDetails,statistics',
    fields: 'items(id,snippet(title),contentDetails(relatedPlaylists(uploads)),statistics(subscriberCount,hiddenSubscriberCount))'
  }, page(channelResult), signal);
  const result = items[0];
  if (!result) throw new Error('CHANNEL_NOT_FOUND: No public channel matched this ID or handle.');
  return {
    channelId: result.id, url: `https://www.youtube.com/channel/${result.id}`, title: result.snippet.title,
    uploadsPlaylistId: result.contentDetails?.relatedPlaylists?.uploads ?? null,
    subscriberCount: result.statistics?.hiddenSubscriberCount ? null : result.statistics?.subscriberCount ?? null
  };
}

async function listPlaylist(playlist: string, input: z.infer<z.ZodObject<typeof pageInput>>, signal: AbortSignal) {
  const data = await request('playlistItems', {
    playlistId: playlist, ...pagination(input), part: 'snippet,contentDetails',
    fields: 'nextPageToken,items(snippet(title,resourceId(videoId),videoOwnerChannelId,videoOwnerChannelTitle),contentDetails(videoPublishedAt))'
  }, page(playlistItem), signal);
  return {
    videos: data.items.map(({ snippet, contentDetails }) => ({
      videoId: snippet.resourceId.videoId, url: watchUrl(snippet.resourceId.videoId), title: snippet.title,
      channelId: snippet.videoOwnerChannelId ?? null, channelTitle: snippet.videoOwnerChannelTitle ?? null,
      publishedAt: contentDetails?.videoPublishedAt ?? null
    })),
    next_page_token: data.nextPageToken ?? null
  };
}

export function registerDiscovery(server: McpServer) {
  const annotations = { readOnlyHint: true, destructiveHint: false, openWorldHint: true };
  server.registerTool('search_videos', {
    title: 'Search YouTube videos',
    description: 'Find public videos by keyword. Pass a returned URL to the transcript or evidence tools. Requires YOUTUBE_API_KEY.',
    annotations, inputSchema: searchInput, outputSchema: videoPage
  }, async (input, ctx) => {
    if (input.published_after && input.published_before &&
        Date.parse(input.published_after) > Date.parse(input.published_before)) {
      throw new Error('INVALID_DATE_RANGE: published_after must not be later than published_before.');
    }
    const data = await request('search', {
      q: input.query, type: 'video', part: 'snippet', order: input.order ?? 'relevance', ...pagination(input),
      ...(input.channel_id ? { channelId: input.channel_id } : {}),
      ...(input.published_after ? { publishedAfter: input.published_after } : {}),
      ...(input.published_before ? { publishedBefore: input.published_before } : {}),
      fields: 'nextPageToken,items(id(videoId),snippet(title,channelId,channelTitle,publishedAt))'
    }, page(searchResult), ctx.mcpReq.signal);
    return { structuredContent: {
      videos: data.items.map(({ id, snippet }) => ({ videoId: id.videoId, url: watchUrl(id.videoId), ...snippet })),
      next_page_token: data.nextPageToken ?? null
    } };
  });

  server.registerTool('get_channel_info', {
    title: 'Get YouTube channel information',
    description: 'Look up a public channel by ID or @handle and return its uploads playlist and public subscriber count. Requires YOUTUBE_API_KEY.',
    annotations, inputSchema: z.strictObject({ channel }), outputSchema: channelOutput
  }, async (input, ctx) => ({ structuredContent: await getChannel(input.channel, ctx.mcpReq.signal) }));

  server.registerTool('list_channel_videos', {
    title: 'List YouTube channel uploads',
    description: 'Browse a public channel’s uploads playlist by channel ID or @handle. Requires YOUTUBE_API_KEY.',
    annotations, inputSchema: z.strictObject({ channel, ...pageInput }),
    outputSchema: videoPage.extend({ channelId, playlistId })
  }, async (input, ctx) => {
    const result = await getChannel(input.channel, ctx.mcpReq.signal);
    if (!result.uploadsPlaylistId) throw new Error('UPLOADS_NOT_FOUND: The channel has no accessible uploads playlist.');
    const videos = await listPlaylist(result.uploadsPlaylistId, input, ctx.mcpReq.signal);
    return { structuredContent: { channelId: result.channelId, playlistId: result.uploadsPlaylistId, ...videos } };
  });

  server.registerTool('get_playlist_info', {
    title: 'Get YouTube playlist information',
    description: 'Get the title, channel, and item count of a playlist accessible to the public API. Requires YOUTUBE_API_KEY.',
    annotations, inputSchema: z.strictObject({ playlist_id: playlistId }), outputSchema: playlistOutput
  }, async (input, ctx) => {
    const data = await request('playlists', {
      id: input.playlist_id, part: 'snippet,contentDetails',
      fields: 'items(id,snippet(title,channelTitle),contentDetails(itemCount))'
    }, page(playlistResult), ctx.mcpReq.signal);
    const item = data.items[0];
    if (!item) throw new Error('PLAYLIST_NOT_FOUND: No accessible playlist matched this ID.');
    return { structuredContent: {
      playlistId: item.id, url: `https://www.youtube.com/playlist?list=${item.id}`, title: item.snippet.title,
      channelTitle: item.snippet.channelTitle ?? null, itemCount: item.contentDetails.itemCount
    } };
  });

  server.registerTool('list_playlist_videos', {
    title: 'List videos in a YouTube playlist',
    description: 'Browse videos in playlist order. YouTube may include unavailable items. Requires YOUTUBE_API_KEY.',
    annotations, inputSchema: z.strictObject({ playlist_id: playlistId, ...pageInput }),
    outputSchema: videoPage.extend({ playlistId })
  }, async (input, ctx) => ({
    structuredContent: {
      playlistId: input.playlist_id,
      ...await listPlaylist(input.playlist_id, input, ctx.mcpReq.signal)
    }
  }));
}
