// Export messages as .eml. Output goes to `emit(Uint8Array)` in pieces so large
// attachments never sit in memory whole.

const encoder = new TextEncoder();
const CHUNK = 57 * 16384; // whole base64 lines, a little under 1 MB
const B64 = encoder.encode('ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/');

/** Base64 with CRLF every 76 characters, always ending in CRLF. */
export function base64Lines(bytes) {
  const lines = Math.ceil(bytes.length / 57);
  const out = new Uint8Array(Math.ceil(bytes.length / 3) * 4 + lines * 2);
  let o = 0;
  for (let i = 0; i < bytes.length; i += 3) {
    const b = bytes[i + 1], c = bytes[i + 2];
    out[o++] = B64[bytes[i] >> 2];
    out[o++] = B64[((bytes[i] & 3) << 4) | ((b ?? 0) >> 4)];
    out[o++] = b === undefined ? 61 : B64[((b & 15) << 2) | ((c ?? 0) >> 6)];
    out[o++] = c === undefined ? 61 : B64[c & 63];
    if (i % 57 === 54 || i + 3 >= bytes.length) { out[o++] = 13; out[o++] = 10; }
  }
  return out;
}

const oneLine = (s) => s.replace(/[\r\n\0]+/g, ' ').trim();
const plainB64 = (s) => new TextDecoder().decode(base64Lines(encoder.encode(s))).replace(/\r\n/g, '');

/** RFC 2047 encoded words, split so each stays under 75 characters. */
export function encodeWord(value) {
  const s = oneLine(value);
  if (/^[\x20-\x7e]*$/.test(s)) return s;
  const words = [];
  let part = '';
  for (const ch of s) {
    if (encoder.encode(part + ch).length > 42) { words.push(part); part = ''; }
    part += ch;
  }
  words.push(part);
  return words.map((w) => `=?utf-8?B?${plainB64(w)}?=`).join('\r\n ');
}

function address({ name, email }) {
  const n = oneLine(name);
  const e = oneLine(email).replace(/[<>]/g, '');
  if (!n || n === e) return e.includes('@') ? `<${e}>` : `"${e.replace(/["\\]/g, '')}" <>`;
  const shown = /^[\x20-\x7e]*$/.test(n) ? `"${n.replace(/["\\]/g, '\\$&')}"` : encodeWord(n);
  return `${shown} <${e}>`;
}

export function emlDate(ms) {
  const d = new Date(ms);
  const p = (n) => String(n).padStart(2, '0');
  const day = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][d.getUTCDay()];
  const month = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][d.getUTCMonth()];
  return `${day}, ${p(d.getUTCDate())} ${month} ${d.getUTCFullYear()} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())} +0000`;
}

/** Keep original transport headers, minus the ones describing the old MIME body. */
function originalHeaders(raw) {
  const fields = raw.replace(/\r\n|\r|\n/g, '\n').split(/\n(?![ \t])/);
  return fields
    .filter((f) => /^[!-9;-~]+:/.test(f) && !/^(content-[a-z-]+|mime-version):/i.test(f))
    .map((f) => f.replace(/\n+/g, '\r\n').trimEnd());
}

function headerLines(m) {
  const kept = originalHeaders(m.headers);
  const has = (name) => kept.some((f) => f.toLowerCase().startsWith(`${name}:`));
  const add = (name, value) => { if (value && !has(name.toLowerCase())) kept.push(`${name}: ${value}`); };
  const list = (people) => people.map(address).join(',\r\n ');
  add('From', m.from.name || m.from.email ? address(m.from) : '');
  add('Sender', m.sentBy ? address(m.sentBy) : '');
  add('To', list(m.to));
  add('Cc', list(m.cc));
  add('Bcc', list(m.bcc));
  add('Subject', encodeWord(m.subject));
  const when = m.sent ?? m.received;
  add('Date', when === null ? '' : emlDate(when));
  add('Message-ID', oneLine(m.messageId));
  kept.push('MIME-Version: 1.0');
  return kept;
}

let counter = 0;
export function writeEml(store, ref, emit) {
  const m = store.message(ref);
  const pc = store.open(ref);
  const line = (s = '') => emit(encoder.encode(`${s}\r\n`));
  const mixed = `=_pst_${Date.now().toString(36)}_${++counter}`;
  const alt = `${mixed}_alt`;
  const textPart = (type, body) => {
    line(`Content-Type: ${type}; charset=utf-8`);
    line('Content-Transfer-Encoding: base64');
    line();
    emit(base64Lines(encoder.encode(body)));
  };
  // Calendar items and contacts keep their fields as text, since EML has nowhere else for them.
  const extra = m.details.map((d) => `${d.label}: ${d.value ?? new Date(d.date).toISOString()}`).join('\r\n');
  const text = [extra, m.text].filter(Boolean).join('\r\n\r\n');

  headerLines(m).forEach((h) => line(h));
  line(`Content-Type: multipart/mixed; boundary="${mixed}"`);
  line();
  line(`--${mixed}`);
  if (m.html && text) {
    line(`Content-Type: multipart/alternative; boundary="${alt}"`);
    line();
    line(`--${alt}`);
    textPart('text/plain', text);
    line(`--${alt}`);
    textPart('text/html', m.html);
    line(`--${alt}--`);
  } else {
    textPart(m.html ? 'text/html' : 'text/plain', m.html || text);
  }

  for (const a of m.attachments) {
    if (!a.stored) continue;
    line(`--${mixed}`);
    if (a.message) {
      line('Content-Type: message/rfc822');
      line('Content-Disposition: attachment');
      line();
      writeEml(store, { nid: ref.nid, path: [...(ref.path || []), a.nid] }, emit);
      line();
      continue;
    }
    const type = /^[\w.+-]+\/[\w.+-]+$/.test(a.mime) ? a.mime : 'application/octet-stream';
    const safe = encodeURIComponent(oneLine(a.name)).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
    line(`Content-Type: ${type}`);
    line(`Content-Disposition: ${a.inline ? 'inline' : 'attachment'}; filename*=utf-8''${safe}`);
    if (a.cid) line(`Content-ID: <${oneLine(a.cid)}>`);
    line('Content-Transfer-Encoding: base64');
    line();
    const reader = store.attachmentReader(store.attachmentProps(pc, a.nid));
    for (let at = 0; at < reader.size; at += CHUNK) {
      emit(base64Lines(reader.read(at, Math.min(at + CHUNK, reader.size))));
    }
  }
  line(`--${mixed}--`);
  return m;
}

/** One mbox entry. Bodies are base64, so no line needs "From " quoting. */
export function writeMbox(store, ref, emit) {
  const d = new Date(store.date(ref) ?? 0).toUTCString().match(/(\w+), (\d+) (\w+) (\d+) ([\d:]+)/);
  emit(encoder.encode(`From MAILER-DAEMON ${d[1]} ${d[3]} ${String(Number(d[2])).padStart(2)} ${d[5]} ${d[4]}\r\n`));
  writeEml(store, ref, emit);
  emit(encoder.encode('\r\n'));
}
