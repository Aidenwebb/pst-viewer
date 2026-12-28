// Compressed RTF bodies (MS-OXRTFCP) and HTML hidden inside RTF (MS-OXRTFEX).
import { decodeText } from './ltp.js';

export const DICTIONARY =
  '{\\rtf1\\ansi\\mac\\deff0\\deftab720{\\fonttbl;}{\\f0\\fnil \\froman \\fswiss \\fmodern \\fscript ' +
  '\\fdecor MS Sans SerifSymbolArialTimes New RomanCourier{\\colortbl\\red0\\green0\\blue0\r\n\\par ' +
  '\\pard\\plain\\f0\\fs20\\b\\i\\u\\tab\\tx';

/** Returns the RTF as a string of single-byte characters. */
export function decompressRtf(data) {
  if (data.length < 16) return '';
  const dv = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const rawSize = dv.getUint32(4, true);
  const type = dv.getUint32(8, true);
  if (type === 0x414c454d) return binary(data.subarray(16, 16 + rawSize)); // stored
  if (type !== 0x75465a4c) throw new Error('Unknown RTF compression');

  const dict = new Uint8Array(4096);
  for (let i = 0; i < DICTIONARY.length; i++) dict[i] = DICTIONARY.charCodeAt(i);
  let write = DICTIONARY.length;
  const out = [];
  const emit = (b) => { out.push(b); dict[write] = b; write = (write + 1) & 4095; };
  const end = Math.min(data.length, dv.getUint32(0, true) + 4);
  let pos = 16;
  while (pos < end) {
    const control = data[pos++];
    for (let bit = 0; bit < 8 && pos < end; bit++) {
      if (!(control & (1 << bit))) { emit(data[pos++]); continue; }
      const ref = (data[pos] << 8) | data[pos + 1];
      pos += 2;
      let read = ref >> 4;
      if (read === write) return binary(out);
      for (let n = (ref & 15) + 2; n > 0; n--) { emit(dict[read]); read = (read + 1) & 4095; }
    }
  }
  return binary(out);
}

function binary(bytes) {
  let s = '';
  for (let i = 0; i < bytes.length; i += 8192) s += String.fromCharCode(...bytes.slice(i, i + 8192));
  return s;
}

const SKIP = new Set(['fonttbl', 'colortbl', 'stylesheet', 'info', 'pict', 'object', 'header', 'footer', 'listtable', 'listoverridetable', 'themedata']);
const SYMBOLS = {
  par: '\n', line: '\n', row: '\n', tab: '\t', cell: '\t', lquote: '\u2018', rquote: '\u2019',
  ldblquote: '\u201c', rdblquote: '\u201d', bullet: '\u2022', endash: '\u2013', emdash: '\u2014',
};

/** Returns { html } when the RTF encapsulates HTML, otherwise { text }. */
export function readRtf(rtf) {
  const isHtml = /\\fromhtml1/.test(rtf.slice(0, 2000));
  const codepage = Number(rtf.match(/\\ansicpg(\d+)/)?.[1]) || 1252;
  const token = /\\([a-z]+)(-?\d+)? ?|\\'([0-9a-f]{2})|\\([^a-z'])|([{}])|[\r\n]+|([^\\{}\r\n]+)/gi;
  const out = [];
  const stack = [];
  let state = { skip: false, htmltag: false, htmlrtf: false, uc: 1 };
  let pending = []; // \'xx bytes, held so multi-byte characters decode together
  let swallow = 0; // fallback characters to drop after \uN
  let starred = false;

  const flush = () => {
    if (pending.length) { out.push(decodeText(Uint8Array.from(pending), codepage)); pending = []; }
  };
  const visible = () => !state.skip && (!isHtml || state.htmltag || !state.htmlrtf);
  const write = (s) => { if (visible()) { flush(); out.push(s); } };

  for (let m; (m = token.exec(rtf));) {
    const [, word, arg, hex, symbol, brace, text] = m;
    if (brace === '{') { stack.push(state); state = { ...state }; swallow = 0; starred = false; continue; }
    if (brace === '}') { flush(); state = stack.pop() || state; swallow = 0; continue; }
    if (hex) {
      if (swallow) swallow--;
      else if (visible()) pending.push(parseInt(hex, 16));
      continue;
    }
    if (text !== undefined) {
      const kept = text.slice(swallow);
      swallow = Math.max(0, swallow - text.length);
      if (kept) write(kept);
      continue;
    }
    if (symbol) {
      if (symbol === '*') starred = true;
      else if (swallow && '\\{}'.includes(symbol)) swallow--;
      else if ('\\{}'.includes(symbol)) write(symbol);
      else if (symbol === '~') write('\u00a0');
      continue;
    }
    if (!word) continue;
    if (word === 'htmltag') { state.htmltag = true; state.skip = false; }
    else if (word === 'htmlrtf') { flush(); state.htmlrtf = arg !== '0'; }
    else if (word === 'uc') state.uc = Number(arg) || 0;
    else if (word === 'u') { write(String.fromCharCode(Number(arg) & 0xffff)); swallow = state.uc; }
    else if (word === 'bin') token.lastIndex += Number(arg) || 0;
    else if (SKIP.has(word) || starred) state.skip = true;
    else if (word in SYMBOLS) write(isHtml && word === 'par' ? '\r\n' : SYMBOLS[word]);
    starred = false;
  }
  flush();
  return isHtml ? { html: out.join('') } : { text: out.join('').trim() };
}
