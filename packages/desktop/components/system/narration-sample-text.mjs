// Pure selection only. No TTS, filesystem, analyzer, or evidence of listening.
// Policy v1: 3 complete voiced clauses required; select the longest fitting prefix
// ending at the first or second sentence. Never trim, normalize or synthesize text.
import { TextDecoder, types } from 'node:util';

const maxBytes = 4096, maxScalars = 32;
const speech = /[\p{L}\p{N}]/u;
const strong = /^[。！？!?]$/u, close = /^["'”’」』）》〉】〕〗〙〛)\]}]$/u;
const unsafe = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\ufffd\p{Cf}\p{Co}]/u;
const dotAbbreviation = /(?:\b(?:[a-z]|mr|mrs|ms|dr|prof|sr|jr|vs|etc|no|fig|st|e\.g|i\.e))$/iu;
function reject() {
  throw Object.assign(new Error('原稿无法选出可核对的短样。'), { code:'NARRATION_SAMPLE_UNAVAILABLE' });
}

// ASCII dots in numbers, filenames, initialisms and ellipses are not evidence of
// a sentence boundary. Prefer declining an ambiguous sample to inventing a cut.
function period(chars, i, start) {
  if (chars[i] !== '.' || i === start || chars[i - 1] === '.' || chars[i + 1] === '.') return false;
  let after = i + 1;
  while (after < chars.length && close.test(chars[after])) after++;
  if (after < chars.length && !/\s/u.test(chars[after])) return false;
  return !dotAbbreviation.test(chars.slice(Math.max(start, i - 10), i).join(''));
}

/** Return an exact UTF-8 prefix as a string, or throw NARRATION_SAMPLE_UNAVAILABLE. */
export function selectNarrationSample(bytes) {
  if (!types.isUint8Array(bytes) || types.isSharedArrayBuffer(bytes.buffer) ||
      bytes.byteLength === 0 || bytes.byteLength > maxBytes) reject();
  let text;
  try { text = new TextDecoder('utf-8', { fatal:true, ignoreBOM:true }).decode(bytes); } catch { reject(); }
  // A BOM is deliberately retained by the decoder, then refused (not silently stripped).
  if (unsafe.test(text) || /<\/?[A-Za-z][^<>]*>|<!DOCTYPE\b|<\?xml\b|\x60{3}/iu.test(text)) reject();
  const chars = Array.from(text);
  if (chars.some(s => { const n=s.codePointAt(0); return (n & 0xffff) >= 0xfffe || n >= 0xfdd0 && n <= 0xfdef; })) reject();
  let start = 0, voiced = false, count = 0, take = 0;
  for (let i = 0; i < chars.length;) {
    const c = chars[i];
    const insideASCIIWord = (c === '?' || c === '!') && /[a-z0-9]/iu.test(chars[i-1] ?? '') &&
      /[a-z0-9]/iu.test(chars[i+1] ?? '');
    if (!(strong.test(c) && !insideASCIIWord) && !period(chars, i, start)) {
      voiced ||= speech.test(c); i++; continue;
    }
    if (!voiced) reject();
    let end = i + 1;
    // Do not split a repeated terminator or leave its closing quote behind.
    while (end < chars.length && strong.test(chars[end])) end++;
    while (end < chars.length && close.test(chars[end])) end++;
    if (end < chars.length && /\p{M}/u.test(chars[end])) reject();
    count++;
    if (count <= 2 && end <= maxScalars) take = end;
    if (count === 1 && !take) reject();
    start = end; i = end; voiced = false;
  }
  // A trailing unfinished clause is not counted as a third sentence.
  if (count < 3 || !take || take >= chars.length) reject();
  return chars.slice(0, take).join('');
}
