export interface Cue {
  text: string;
  startMs: number;
  durationMs: number;
}

export interface Transcript {
  language: string;
  source: 'manual' | 'automatic' | 'local';
  cues: Cue[];
}

export function videoId(input: string): string {
  const idPattern = /^[\w-]{11}$/;
  if (idPattern.test(input)) return input;
  const url = URL.parse(input);
  if (url?.protocol === 'https:' && !url.username && !url.password && !url.port) {
    const parts = url.pathname.split('/');
    let id: string | null | undefined;
    if (url.hostname === 'youtu.be' && parts.length === 2) id = parts[1];
    if (['youtube.com', 'www.youtube.com', 'm.youtube.com'].includes(url.hostname)) {
      if (url.pathname === '/watch') id = url.searchParams.get('v');
      if (parts.length === 3 && ['shorts', 'live', 'embed'].includes(parts[1] ?? '')) id = parts[2];
    }
    if (id && idPattern.test(id)) return id;
  }
  throw new Error('INVALID_VIDEO: Use an 11-character video ID or a supported HTTPS YouTube video URL.');
}

export function watchUrl(id: string) {
  return `https://www.youtube.com/watch?v=${id}`;
}

export function normalizeCues(cues: Cue[]) {
  return cues.flatMap(cue => {
    const text = cue.text.replace(/\s+/gu, ' ').trim();
    const parts = (text.match(/.{1,600}(?=\s|$)|.{1,600}/gu) ?? []).map(part => part.trim()).filter(Boolean);
    if (parts.length <= 1) return parts.map(part => ({ ...cue, text: part }));
    // Long cues are split for paging; spread the original timing across parts by text length.
    const total = parts.reduce((sum, part) => sum + part.length, 0);
    let offset = 0;
    return parts.map(part => {
      const startMs = cue.startMs + Math.round(cue.durationMs * offset / total);
      offset += part.length;
      const endMs = cue.startMs + Math.round(cue.durationMs * offset / total);
      return { text: part, startMs, durationMs: endMs - startMs };
    });
  }).sort((a, b) => a.startMs - b.startMs);
}

function cite(id: string, cue: Cue) {
  return { ...cue, citation: `${watchUrl(id)}&t=${Math.floor(cue.startMs / 1000)}s` };
}

export function transcriptPage(id: string, transcript: Transcript, cursor: number, size: number) {
  const { cues, language, source } = transcript;
  if (cursor >= cues.length) throw new Error('INVALID_CURSOR: Cursor is outside the transcript. Start again without it.');
  const end = Math.min(cues.length, cursor + size);
  return {
    videoId: id, language, source,
    next_cursor: end < cues.length ? end : null,
    segments: cues.slice(cursor, end).map(cue => cite(id, cue))
  };
}

const stopWords = new Set('a an and are did do does for he how i in is it me of on or she that the they this to was were what when where which who why will with you'.split(' '));
const segmenter = new Intl.Segmenter(undefined, { granularity: 'word' });

function words(text: string) {
  return Array.from(segmenter.segment(text.normalize('NFKC').toLowerCase()))
    .filter(token => token.isWordLike)
    .map(token => token.segment);
}

const windowMs = 30_000;
const windowCues = 8;

function endOf(cue: Cue) {
  return cue.startMs + cue.durationMs;
}

function excerpt(id: string, cues: Cue[], first: number, last: number) {
  const segments = cues.slice(first, last + 1);
  const start = segments[0]!.startMs;
  const end = Math.max(...segments.map(endOf));
  return {
    text: segments.map(cue => cue.text).join(' '),
    startMs: start,
    durationMs: end - start,
    citation: cite(id, segments[0]!).citation,
    segments: segments.map(cue => cite(id, cue))
  };
}

// Windows of consecutive cues (max 30s / 8 cues) starting at every cue, so a passage split across
// cue boundaries is scored as one excerpt. Each window that adds a new query term is a candidate.
function rankWindows(cues: Cue[], query: Set<string>, limit: number) {
  if (query.size === 0) return [];
  const terms = cues.map(cue => new Set(words(cue.text)));
  const candidates: { first: number; last: number; score: number; duration: number }[] = [];
  for (let first = 0; first < cues.length; first++) {
    const seen = new Set<string>();
    for (let last = first; last < cues.length && last - first < windowCues; last++) {
      if (last > first && endOf(cues[last]!) - cues[first]!.startMs > windowMs) break;
      const before = seen.size;
      for (const term of terms[last]!) if (query.has(term)) seen.add(term);
      if (seen.size > before) {
        candidates.push({ first, last, score: seen.size, duration: endOf(cues[last]!) - cues[first]!.startMs });
      }
    }
  }
  candidates.sort((a, b) => b.score - a.score || a.duration - b.duration || a.first - b.first);
  const used = new Set<number>();
  const picked: typeof candidates = [];
  for (const candidate of candidates) {
    if (picked.length >= limit) break;
    let overlaps = false;
    for (let index = candidate.first; index <= candidate.last; index++) if (used.has(index)) overlaps = true;
    if (overlaps) continue;
    for (let index = candidate.first; index <= candidate.last; index++) used.add(index);
    picked.push(candidate);
  }
  return picked;
}

export function answerEvidence(id: string, transcript: Transcript, question: string, limit: number) {
  const query = new Set(words(question).filter(term => !stopWords.has(term)));
  const matches = rankWindows(transcript.cues, query, limit)
    .map(({ first, last }) => excerpt(id, transcript.cues, first, last));
  return { videoId: id, language: transcript.language, source: transcript.source, matches };
}

export function parseTimestamp(value: number | string) {
  if (typeof value === 'number') return value;
  return value.split(':').reduce((total, part) => total * 60 + Number(part), 0);
}

export function verifyQuote(
  id: string, transcript: Transcript, quote: string, at: number | undefined, toleranceSeconds: number
) {
  const { cues, language, source } = transcript;
  const needle = words(quote);
  if (needle.length === 0) throw new Error('INVALID_QUOTE: The quote contains no words to match.');
  const tokens: { term: string; cue: number }[] = [];
  cues.forEach((cue, index) => {
    for (const term of words(cue.text)) tokens.push({ term, cue: index });
  });

  // Word-level comparison ignores case, punctuation and whitespace, and spans cue boundaries.
  const found: { first: number; last: number }[] = [];
  for (let start = 0; start + needle.length <= tokens.length && found.length < 5; start++) {
    let index = 0;
    while (index < needle.length && tokens[start + index]!.term === needle[index]) index++;
    if (index === needle.length) {
      found.push({ first: tokens[start]!.cue, last: tokens[start + needle.length - 1]!.cue });
      start += needle.length - 1;
    }
  }
  const matches = found.map(({ first, last }) => excerpt(id, cues, first, last));
  const withinTolerance = (match: { startMs: number; durationMs: number }) => at === undefined ||
    (at >= match.startMs / 1000 - toleranceSeconds && at <= (match.startMs + match.durationMs) / 1000 + toleranceSeconds);
  const status: 'verified' | 'timestamp_mismatch' | 'not_found' =
    matches.length === 0 ? 'not_found' : matches.some(withinTolerance) ? 'verified' : 'timestamp_mismatch';
  const closest = status === 'not_found'
    ? rankWindows(cues, new Set(needle.filter(term => !stopWords.has(term))), 3)
      .map(({ first, last }) => excerpt(id, cues, first, last))
    : [];
  return {
    videoId: id, language, source, status, verified: status === 'verified',
    matches: at === undefined ? matches : [...matches.filter(withinTolerance), ...matches.filter(match => !withinTolerance(match))],
    closest
  };
}
