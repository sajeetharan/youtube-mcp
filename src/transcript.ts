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
    return (text.match(/.{1,600}/gu) ?? []).map(part => ({ ...cue, text: part }));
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

export function answerEvidence(id: string, transcript: Transcript, question: string, limit: number) {
  const query = new Set(words(question).filter(term => !stopWords.has(term)));
  const hits = query.size === 0 ? [] : transcript.cues
    .map(cue => ({
      cue,
      score: [...new Set(words(cue.text))].filter(term => query.has(term)).length
    }))
    .filter(hit => hit.score > 0)
    .sort((a, b) => b.score - a.score || a.cue.startMs - b.cue.startMs)
    .slice(0, limit)
    .map(({ cue }) => cite(id, cue));
  return { videoId: id, language: transcript.language, source: transcript.source, matches: hits };
}
