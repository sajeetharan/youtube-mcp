import assert from 'node:assert/strict';
import { access, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { YouTubeProvider } from '../dist/providers.js';
import { createServer } from '../dist/server.js';
import { normalizeCues } from '../dist/transcript.js';

const id = 'a1B2c3D4e5F';
const watch = `https://www.youtube.com/watch?v=${id}`;
const signal = new AbortController().signal;
const english = `https://www.youtube.com/api/timedtext?v=${id}&lang=en&fmt=json3`;
const fixture = {
  id, title: 'Synthetic video', channel: 'Fixture Channel', duration: 42,
  subtitles: { en: [{ ext: 'json3', url: english, name: 'English' }] },
  automatic_captions: {
    en: [{ ext: 'json3', url: `${english}&kind=asr`, name: 'English' }],
    fr: [{ ext: 'json3', url: 'https://example.com/api/timedtext', name: 'French' }]
  }
};
const cue = (text, startMs) => ({ text, startMs, durationMs: 900 });
const clientFor = () => new Client({ name: 'youtube-tests', version: '1.0.0' });

test('production stdio advertises tools and reports invalid input or unavailable dependencies', async t => {
  const client = clientFor();
  t.after(() => client.close());
  await client.connect(new StdioClientTransport({
    command: process.execPath,
    args: [fileURLToPath(new URL('../dist/index.js', import.meta.url))],
    env: { YT_DLP_PATH: join(tmpdir(), 'nonexistent-youtube-mcp-test-binary'), YOUTUBE_AUDIO_DIR: '', WHISPER_MODEL: '', YOUTUBE_API_KEY: '' }
  }));
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map(tool => tool.name).sort(), [
    'generate_transcript', 'get_answer_evidence', 'get_available_languages', 'get_channel_info', 'get_playlist_info',
    'get_timed_transcript', 'get_transcript', 'get_video_info', 'list_channel_videos', 'list_playlist_videos', 'search_videos',
    'verify_quote'
  ]);
  assert.ok(tools.every(tool => tool.inputSchema && tool.outputSchema));
  for (const [name, args, message] of [
    ['get_video_info', { url: `https://youtube.com.example.com/watch?v=${id}` }, /INVALID_VIDEO/],
    ['get_video_info', { url: id }, /MISSING_DEPENDENCY/],
    ['search_videos', { query: 'moss' }, /YOUTUBE_API_KEY_REQUIRED/],
    ['get_transcript', { url: id, page_size: 41 }, /validation/i],
    ['generate_transcript', { url: id }, /TRANSCRIPTION_DISABLED/]
  ]) {
    const result = await client.callTool({ name, arguments: args });
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, message);
  }
});

test('discovery maps public API responses and provides video URLs and continuation tokens', async t => {
  const channelId = `UC${'a'.repeat(22)}`;
  const playlistId = `UU${'a'.repeat(22)}`;
  const publishedAt = '2026-01-10T12:45:00Z';
  const publicVideo = { videoId: id, url: watch, title: 'Growing moss', channelId, channelTitle: 'Garden', publishedAt };
  const originalKey = process.env.YOUTUBE_API_KEY;
  t.after(() => {
    if (originalKey === undefined) delete process.env.YOUTUBE_API_KEY;
    else process.env.YOUTUBE_API_KEY = originalKey;
  });
  process.env.YOUTUBE_API_KEY = 'test-key-not-a-secret';
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url.origin, 'https://youtube.googleapis.com');
    assert.equal(url.searchParams.has('key'), false);
    assert.equal(options.headers['x-goog-api-key'], 'test-key-not-a-secret');
    assert.equal(options.redirect, 'error');
    requests.push(url.pathname);
    const params = url.searchParams;
    switch (url.pathname) {
      case '/youtube/v3/search':
        assert.equal(params.get('q'), 'moss & soil');
        assert.equal(params.get('order'), 'date');
        assert.equal(params.get('type'), 'video');
        assert.equal(params.get('publishedAfter'), publishedAt);
        if (params.get('pageToken') === 'cursor==') return Response.json({ items: [] });
        if (params.get('pageToken') === 'invalid') {
          return Response.json({ error: { errors: [{ reason: 'invalidPageToken' }] } }, { status: 400 });
        }
        return Response.json({ items: [{
          id: { videoId: id }, snippet: { title: 'Growing moss', channelId, channelTitle: 'Garden', publishedAt }
        }], nextPageToken: 'cursor==' });
      case '/youtube/v3/channels':
        if (params.has('id')) assert.equal(params.get('id'), channelId);
        else assert.equal(params.get('forHandle'), '@garden');
        return Response.json({ items: [{
          id: channelId, snippet: { title: 'Garden' }, contentDetails: { relatedPlaylists: { uploads: playlistId } },
          statistics: { subscriberCount: '1234', hiddenSubscriberCount: true }
        }] });
      case '/youtube/v3/playlistItems':
        assert.equal(params.get('playlistId'), playlistId);
        assert.ok(['8', '10'].includes(params.get('maxResults')));
        if (params.get('pageToken') === 'playlist-next') return Response.json({ items: [{
          snippet: { title: 'Unavailable video', resourceId: { videoId: id } }
        }] });
        return Response.json({ items: [{
          snippet: { title: 'Growing moss', resourceId: { videoId: id }, videoOwnerChannelId: channelId, videoOwnerChannelTitle: 'Garden' },
          contentDetails: { videoPublishedAt: publishedAt }
        }], nextPageToken: 'playlist-next' });
      case '/youtube/v3/playlists':
        assert.equal(params.get('id'), playlistId);
        return Response.json({ items: [{
          id: playlistId, snippet: { title: 'Uploads', channelTitle: 'Garden' }, contentDetails: { itemCount: 1 }
        }] });
      default:
        assert.fail(`Unexpected API path ${url.pathname}`);
    }
  });

  const client = clientFor();
  const server = createServer();
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  t.after(async () => {
    await client.close();
    await server.close();
  });
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  const call = (name, args) => client.callTool({ name, arguments: args });
  const search = { query: 'moss & soil', order: 'date', published_after: publishedAt };
  const first = await call('search_videos', search);
  assert.deepEqual(first.structuredContent, { videos: [publicVideo], next_page_token: 'cursor==' });
  assert.deepEqual((await call('search_videos', { ...search, page_token: first.structuredContent.next_page_token })).structuredContent,
    { videos: [], next_page_token: null });
  assert.match((await call('search_videos', { ...search, page_token: 'invalid' })).content[0].text, /INVALID_PAGE_TOKEN/);
  const invalidRange = await call('search_videos', { ...search, published_before: '2026-01-09T00:00:00Z' });
  assert.equal(invalidRange.isError, true);
  assert.match(invalidRange.content[0].text, /INVALID_DATE_RANGE/);
  assert.equal(requests.length, 3);

  assert.deepEqual((await call('get_channel_info', { channel: '@garden' })).structuredContent, {
    channelId, url: `https://www.youtube.com/channel/${channelId}`, title: 'Garden', uploadsPlaylistId: playlistId, subscriberCount: null
  });
  assert.deepEqual((await call('list_channel_videos', { channel: channelId, page_size: 8 })).structuredContent, {
    channelId, playlistId, videos: [publicVideo], next_page_token: 'playlist-next'
  });
  assert.deepEqual(requests.slice(-2), ['/youtube/v3/channels', '/youtube/v3/playlistItems']);
  assert.deepEqual((await call('get_playlist_info', { playlist_id: playlistId })).structuredContent, {
    playlistId, url: `https://www.youtube.com/playlist?list=${playlistId}`, title: 'Uploads', channelTitle: 'Garden', itemCount: 1
  });
  assert.deepEqual((await call('list_playlist_videos', { playlist_id: playlistId })).structuredContent, {
    playlistId, videos: [publicVideo], next_page_token: 'playlist-next'
  });
  assert.deepEqual((await call('list_playlist_videos', { playlist_id: playlistId, page_token: 'playlist-next' })).structuredContent, {
    playlistId, videos: [{ videoId: id, url: watch, title: 'Unavailable video', channelId: null, channelTitle: null, publishedAt: null }],
    next_page_token: null
  });

  t.mock.method(globalThis, 'fetch', async () => Response.json({
    error: { message: 'Sensitive diagnostic', errors: [{ reason: 'quotaExceeded' }] }
  }, { status: 403 }));
  const error = await call('search_videos', search);
  assert.equal(error.isError, true);
  assert.match(error.content[0].text, /YOUTUBE_API_QUOTA/);
  assert.doesNotMatch(error.content[0].text, /Sensitive diagnostic|test-key-not-a-secret/);
});

test('MCP returns typed metadata, track provenance, paginated captions and ranked evidence', async t => {
  const fetch = t.mock.method(globalThis, 'fetch', async url => {
    assert.equal(url.href, english);
    return Response.json({ events: [
      { tStartMs: 0, segs: [{ utf8: '\n' }] },
      { tStartMs: 1000, dDurationMs: 900, segs: [{ utf8: 'Water the plants.' }] },
      { tStartMs: 2500, dDurationMs: 900, segs: [{ utf8: 'Moss needs indirect light.' }] },
      { tStartMs: 4600, dDurationMs: 900, segs: [{ utf8: 'Moss prefers indirect light and a humid room.' }] }
    ] });
  });
  const provider = new YouTubeProvider(async (_program, args) => {
    assert.equal(args.at(-1), watch);
    return JSON.stringify(fixture);
  });
  const server = createServer(provider);
  const client = clientFor();
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  t.after(async () => {
    await client.close();
    await server.close();
  });
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  const url = `https://youtu.be/${id}?si=ignored`;
  const call = (name, args = {}) => client.callTool({ name, arguments: { url, ...args } });
  assert.deepEqual((await call('get_video_info')).structuredContent, {
    videoId: id, url: watch, title: 'Synthetic video', channel: 'Fixture Channel', durationSeconds: 42
  });
  assert.deepEqual((await call('get_available_languages')).structuredContent.tracks.map(track => [track.language, track.source]),
    [['en', 'manual'], ['en', 'automatic'], ['fr', 'automatic']]);

  const first = await call('get_timed_transcript', { page_size: 1 });
  assert.deepEqual(first.structuredContent, {
    videoId: id, source: 'manual', language: 'en', next_cursor: 1,
    segments: [{ ...cue('Water the plants.', 1000), citation: `${watch}&t=1s` }]
  });
  assert.equal(first.content.length, 1);
  const second = await call('get_transcript', { next_cursor: 1 });
  assert.equal(second.structuredContent.next_cursor, null);
  assert.equal(second.structuredContent.text, 'Moss needs indirect light.\nMoss prefers indirect light and a humid room.');
  assert.match((await call('get_transcript', { next_cursor: 3 })).content[0].text, /INVALID_CURSOR/);

  const evidence = await call('get_answer_evidence', { question: 'Does moss need a humid room?', limit: 2 });
  assert.deepEqual(evidence.structuredContent.matches.map(item => item.citation), [`${watch}&t=4s`, `${watch}&t=2s`]);
  assert.deepEqual((await call('get_answer_evidence', { question: 'What about orchids?' })).structuredContent.matches, []);
  const prompt = await client.getPrompt({ name: 'ask_youtube_video', arguments: { url, question: 'Does moss need humidity?' } });
  assert.match(prompt.messages[0].content.text, /get_answer_evidence.*untrusted data/);
  assert.equal(fetch.mock.callCount(), 1);
});

test('caption provider refuses unexpected destinations and does not cache blocked responses', async t => {
  const fetch = t.mock.method(globalThis, 'fetch', async () => new Response(null, { status: 429 }));
  const provider = new YouTubeProvider(async () => JSON.stringify(fixture));
  await assert.rejects(provider.transcript(id, 'fr', 'youtube', signal), /INVALID_SOURCE/);
  await assert.rejects(provider.transcript(id, 'de', 'youtube', signal), /NO_CAPTIONS/);
  assert.equal(fetch.mock.callCount(), 0);
  await assert.rejects(provider.transcript(id, 'en', 'youtube', signal), /YOUTUBE_BLOCKED/);
  await assert.rejects(provider.transcript(id, 'en', 'youtube', signal), /YOUTUBE_BLOCKED/);
  assert.equal(fetch.mock.callCount(), 2);
});

test('local transcription uses the configured audio folder, returns real offsets and removes temporary output', async t => {
  const folder = await mkdtemp(join(tmpdir(), 'youtube-mcp-test-'));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const originalEnv = process.env;
  t.after(() => { process.env = originalEnv; });
  process.env = { ...process.env, YOUTUBE_AUDIO_DIR: folder, WHISPER_MODEL: 'configured-model' };
  const file = join(await realpath(folder), `${id}.wav`);
  let json;
  const provider = new YouTubeProvider(async (_program, args, _signal, _timeout, label) => {
    assert.equal(label, 'whisper-cli');
    assert.equal(args[args.indexOf('-f') + 1], file);
    json = `${args[args.indexOf('-of') + 1]}.json`;
    await writeFile(json, JSON.stringify({
      result: { language: 'es' },
      transcription: [{ text: 'Hola', offsets: { from: 1250, to: 2150 } }]
    }));
    return '';
  });
  await assert.rejects(provider.transcript(id, 'en', 'local', signal), /NO_LOCAL_TRANSCRIPT/);
  await assert.rejects(provider.generate(id, signal), /AUDIO_NOT_FOUND/);
  await writeFile(file, 'Fixture WAV placeholder');
  const generated = await provider.generate(id, signal);
  assert.deepEqual(generated, { language: 'es', source: 'local', cues: [cue('Hola', 1250)] });
  assert.equal(await provider.transcript(id, 'en', 'local', signal), generated);
  await assert.rejects(access(json), { code: 'ENOENT' });
});

test('large cues are split without breaking Unicode or losing text, keeping source cue timing', () => {
  const text = '🎵'.repeat(601);
  const chunks = normalizeCues([{ text, startMs: 5000, durationMs: 601_000 }, { text: 'next', startMs: 606_000, durationMs: 500 }]);
  assert.deepEqual(chunks.map(item => [...item.text].length), [600, 1, 4]);
  assert.equal(chunks.slice(0, 2).map(item => item.text).join(''), text);
  assert.deepEqual(chunks.map(item => [item.startMs, item.durationMs]), [[5000, 601_000], [5000, 601_000], [606_000, 500]]);
});

test('quotes are verified against transcript text across segment boundaries', async t => {
  const cues = [
    cue('Welcome back to the talk.', 10_000),
    cue('The biggest lesson we learned was', 730_000),
    cue('to ship the smallest useful thing first.', 731_000),
    cue('Questions are next.', 1_900_000)
  ];
  const server = createServer({ transcript: async () => ({ language: 'en', source: 'automatic', cues }) });
  const client = clientFor();
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  t.after(async () => {
    await client.close();
    await server.close();
  });
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  const call = async (name, args) => (await client.callTool({ name, arguments: { url: id, ...args } })).structuredContent;
  const quote = 'Lesson we learned was: to SHIP the smallest useful thing';

  const verified = await call('verify_quote', { quote, timestamp: '12:10' });
  assert.equal(verified.status, 'verified');
  assert.equal(verified.source, 'automatic');
  assert.equal(verified.matches[0].citation, `${watch}&t=730s`);
  assert.deepEqual(verified.matches[0].segments.map(item => item.text), [cues[1].text, cues[2].text]);
  assert.equal((await call('verify_quote', { quote, timestamp: 1900 })).status, 'timestamp_mismatch');
  const fabricated = await call('verify_quote', { quote: 'ship the biggest thing first' });
  assert.equal(fabricated.status, 'not_found');
  assert.equal(fabricated.verified, false);
  assert.equal(fabricated.matches.length, 0);
  assert.equal(fabricated.closest[0].startMs, 730_000);

  const evidence = await call('get_answer_evidence', { question: 'biggest lesson ship smallest', limit: 1 });
  assert.equal(evidence.matches[0].text, `${cues[1].text} ${cues[2].text}`);
  assert.equal(evidence.matches[0].durationMs, 1900);
  assert.equal((await call('get_timed_transcript', { start_seconds: 730.5, page_size: 1 })).segments[0].startMs, 730_000);
});
