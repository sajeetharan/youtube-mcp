import { execFile } from 'node:child_process';
import { mkdtemp, readFile, realpath, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import * as z from 'zod/v4';
import { normalizeCues, watchUrl } from './transcript.ts';
import type { Cue, Transcript } from './transcript.ts';

const exec = promisify(execFile);
const maxBytes = 8 * 1024 * 1024;
const languageTag = /^[a-z]{2,3}(?:-[a-z0-9]{2,8})*$/i;
const track = z.object({ ext: z.string(), url: z.string(), name: z.string().optional() });
const tracks = z.record(z.string(), z.array(track));
const metadata = z.object({
  id: z.string(),
  title: z.string().max(1000),
  channel: z.string().max(1000).nullish(),
  uploader: z.string().max(1000).nullish(),
  duration: z.number().nonnegative().nullish(),
  subtitles: tracks.nullish(),
  automatic_captions: tracks.nullish()
});

const millis = z.number().int().nonnegative();
const captionFile = z.object({
  events: z.array(z.object({
    tStartMs: millis,
    dDurationMs: millis.optional(),
    segs: z.array(z.object({ utf8: z.string().optional() })).optional()
  }))
});
const whisperFile = z.object({
  result: z.object({ language: z.string().regex(languageTag) }),
  transcription: z.array(z.object({
    text: z.string(),
    offsets: z.object({ from: millis, to: millis }).refine(({ from, to }) => to >= from)
  }))
});

function parseJson<T>(schema: z.ZodType<T>, raw: string, message: string): T {
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch (error) {
    if (error instanceof SyntaxError) throw new Error(message);
    throw error;
  }
  const result = schema.safeParse(json);
  if (!result.success) throw new Error(message);
  return result.data;
}

async function run(program: string, args: string[], signal: AbortSignal, timeout: number, label: string) {
  try {
    const env = { ...process.env };
    delete env.YOUTUBE_API_KEY;
    const result = await exec(program, args, { env, signal, timeout, maxBuffer: maxBytes, windowsHide: true });
    return result.stdout;
  } catch (error) {
    signal.throwIfAborted();
    if (!(error instanceof Error)) throw error;
    const code = 'code' in error ? error.code : undefined;
    if (code === 'ENOENT') throw new Error(`MISSING_DEPENDENCY: Install ${label} or configure its executable path.`);
    if (code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') throw new Error(`SOURCE_TOO_LARGE: ${label} exceeded the output limit.`);
    if ('killed' in error && error.killed) throw new Error(`SOURCE_TIMEOUT: ${label} did not finish in time.`);
    const stderr = 'stderr' in error && typeof error.stderr === 'string' ? error.stderr : '';
    if (label === 'yt-dlp' && /HTTP Error (?:403|429)|sign in to confirm|not a bot/i.test(stderr)) {
      throw new Error('YOUTUBE_BLOCKED: YouTube refused automated access. Try again later or use authorized local audio.');
    }
    if (label === 'yt-dlp' && /private video|video unavailable|not available/i.test(stderr)) {
      throw new Error('VIDEO_UNAVAILABLE: This video is not publicly accessible.');
    }
    throw new Error(`SOURCE_FAILED: ${label} failed. ${label === 'yt-dlp' ? 'Check the public video and update yt-dlp.' : 'Check the WAV input and Whisper model.'}`);
  }
}

function nonempty(cues: Cue[]) {
  const normalized = normalizeCues(cues);
  if (!normalized.length) throw new Error('NO_TRANSCRIPT: The source returned no caption or speech text.');
  return normalized;
}

function listTracks(info: z.infer<typeof metadata>) {
  const entries = (items: z.infer<typeof tracks> | null | undefined, source: 'manual' | 'automatic') =>
    Object.entries(items ?? {}).flatMap(([language, formats]) => {
      const format = formats.find(item => item.ext === 'json3');
      return languageTag.test(language) && format
        ? [{ language, source, name: format.name?.slice(0, 160) ?? language, url: format.url }]
        : [];
    });
  return [...entries(info.subtitles, 'manual'), ...entries(info.automatic_captions, 'automatic')];
}

async function captionText(url: URL, signal: AbortSignal) {
  const deadline = AbortSignal.timeout(15_000);
  try {
    const response = await fetch(url, { signal: AbortSignal.any([signal, deadline]), redirect: 'error' });
    if (!response.ok || !response.body) {
      await response.body?.cancel();
      if ([403, 429].includes(response.status)) {
        throw new Error('YOUTUBE_BLOCKED: YouTube refused caption access. Try again later or use authorized local audio.');
      }
      throw new Error(`CAPTION_UNAVAILABLE: YouTube returned HTTP ${response.status}.`);
    }
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let bytes = 0;
    let text = '';
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) return text + decoder.decode();
        bytes += value.byteLength;
        if (bytes > maxBytes) {
          await reader.cancel();
          throw new Error('SOURCE_TOO_LARGE: YouTube caption data exceeded 8 MiB.');
        }
        text += decoder.decode(value, { stream: true });
      }
    } finally {
      reader.releaseLock();
    }
  } catch (error) {
    signal.throwIfAborted();
    if (deadline.aborted) throw new Error('SOURCE_TIMEOUT: YouTube captions did not load in time.');
    if (error instanceof TypeError) throw new Error('CAPTION_UNAVAILABLE: Could not connect to the YouTube caption endpoint.');
    throw error;
  }
}

class Cache<T> {
  private readonly entries = new Map<string, { expires: number; value: T }>();

  get(key: string) {
    const item = this.entries.get(key);
    if (item && item.expires > Date.now()) return item.value;
    this.entries.delete(key);
    return undefined;
  }

  set(key: string, value: T, ttl: number) {
    this.entries.delete(key);
    this.entries.set(key, { expires: Date.now() + ttl, value });
    const oldest = this.entries.keys().next();
    if (this.entries.size > 8 && !oldest.done) this.entries.delete(oldest.value);
    return value;
  }
}

export class YouTubeProvider {
  private readonly command: typeof run;
  private readonly metadata = new Cache<z.infer<typeof metadata>>();
  private readonly captions = new Cache<Transcript>();
  private readonly generated = new Cache<Transcript>();
  private activeTranscription = false;

  constructor(command = run) {
    this.command = command;
  }

  async info(id: string, signal: AbortSignal) {
    const cached = this.metadata.get(id);
    if (cached) return cached;
    const raw = await this.command(process.env.YT_DLP_PATH || 'yt-dlp', [
      '--ignore-config', '--no-plugin-dirs', '--no-playlist', '--skip-download', '--dump-single-json',
      '--socket-timeout', '10', '--retries', '0', '--extractor-retries', '0', '--', watchUrl(id)
    ], signal, 25_000, 'yt-dlp');
    const info = parseJson(metadata, raw, 'INVALID_SOURCE: yt-dlp did not return valid video metadata.');
    if (info.id !== id) throw new Error('INVALID_SOURCE: YouTube returned a different video.');
    return this.metadata.set(id, info, 5 * 60_000);
  }

  async languages(id: string, signal: AbortSignal) {
    return listTracks(await this.info(id, signal)).map(({ language, source, name }) => ({ language, source, name }));
  }

  async transcript(id: string, lang: string, source: 'youtube' | 'local', signal: AbortSignal) {
    if (source === 'local') {
      const local = this.generated.get(id);
      if (!local) throw new Error('NO_LOCAL_TRANSCRIPT: Run generate_transcript for this video first.');
      return local;
    }
    const key = `${id}:${lang.toLowerCase()}`;
    const cached = this.captions.get(key);
    if (cached) return cached;
    const available = listTracks(await this.info(id, signal));
    const match = available.find(item => item.language.toLowerCase() === lang.toLowerCase());
    if (!match) throw new Error('NO_CAPTIONS: No caption track matches this language. Call get_available_languages or use authorized local audio.');
    const url = URL.parse(match.url);
    if (url?.origin !== 'https://www.youtube.com' || url.pathname !== '/api/timedtext' || url.username || url.password) {
      throw new Error('INVALID_SOURCE: Refusing a caption URL outside the YouTube caption endpoint.');
    }
    const raw = await captionText(url, signal);
    if (!raw.trim()) throw new Error('CAPTION_UNAVAILABLE: YouTube returned an empty caption response. Use authorized local audio if available.');
    const { events } = parseJson(captionFile, raw, 'INVALID_SOURCE: YouTube did not return valid JSON3 captions.');
    const cues = nonempty(events.map(event => ({
      text: event.segs?.map(seg => seg.utf8 ?? '').join('') ?? '',
      startMs: event.tStartMs,
      durationMs: event.dDurationMs ?? 0
    })));
    return this.captions.set(key, { language: match.language, source: match.source, cues }, 15 * 60_000);
  }

  async generate(id: string, signal: AbortSignal) {
    const cached = this.generated.get(id);
    if (cached) return cached;
    const audioDir = process.env.YOUTUBE_AUDIO_DIR;
    const model = process.env.WHISPER_MODEL;
    if (!audioDir || !model) throw new Error('TRANSCRIPTION_DISABLED: Configure YOUTUBE_AUDIO_DIR and WHISPER_MODEL to enable local transcription.');
    if (this.activeTranscription) throw new Error('TRANSCRIPTION_BUSY: Wait for the active local transcription to finish.');
    this.activeTranscription = true;
    let temp: string | undefined;
    try {
      const file = await this.audioFile(audioDir, id);
      temp = await mkdtemp(join(tmpdir(), 'youtube-mcp-'));
      const output = join(temp, 'transcript');
      await this.command(process.env.WHISPER_CLI_PATH || 'whisper-cli', [
        '-m', model, '-f', file, '-l', 'auto', '-oj', '-of', output, '-np'
      ], signal, 10 * 60_000, 'whisper-cli');
      const result = parseJson(whisperFile, await this.whisperOutput(`${output}.json`, signal),
        'INVALID_SOURCE: Whisper did not return valid transcript JSON.');
      const cues = nonempty(result.transcription.map(({ text, offsets }) => ({
        text, startMs: offsets.from, durationMs: offsets.to - offsets.from
      })));
      return this.generated.set(id, { language: result.result.language, source: 'local', cues }, 60 * 60_000);
    } finally {
      this.activeTranscription = false;
      if (temp) {
        try {
          await rm(temp, { recursive: true, force: true });
        } catch (error) {
          const code = error instanceof Error && 'code' in error ? error.code : 'unknown';
          console.error(`[youtube-mcp] Could not remove temporary Whisper output (${code}).`);
        }
      }
    }
  }

  private async whisperOutput(file: string, signal: AbortSignal) {
    try {
      if ((await stat(file)).size > maxBytes) throw new Error('SOURCE_TOO_LARGE: Whisper output exceeded 8 MiB.');
      return await readFile(file, { encoding: 'utf8', signal });
    } catch (error) {
      signal.throwIfAborted();
      if (error instanceof Error && 'code' in error) {
        throw new Error('INVALID_SOURCE: Whisper did not produce readable transcript output.');
      }
      throw error;
    }
  }

  private async audioFile(audioDir: string, id: string) {
    try {
      const root = await realpath(audioDir);
      const file = await realpath(join(root, `${id}.wav`));
      if (dirname(file) !== root) throw new Error('INVALID_AUDIO: The WAV file must resolve inside YOUTUBE_AUDIO_DIR.');
      const info = await stat(file);
      if (!info.isFile() || info.size > 160 * 1024 * 1024) {
        throw new Error('INVALID_AUDIO: Supply a regular WAV file no larger than 160 MiB.');
      }
      return file;
    } catch (error) {
      if (error instanceof Error && 'code' in error) {
        if (error.code === 'ENOENT') throw new Error('AUDIO_NOT_FOUND: Put an authorized <video-id>.wav in YOUTUBE_AUDIO_DIR.');
        throw new Error('AUDIO_ACCESS_FAILED: Check YOUTUBE_AUDIO_DIR and the WAV file permissions.');
      }
      throw error;
    }
  }
}
