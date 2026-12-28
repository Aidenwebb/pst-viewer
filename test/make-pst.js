// Write a synthetic Unicode PST for scale tests.
// Usage: node test/make-pst.js <out.pst> [messages] [attachment MB] [attachments]
import { closeSync, openSync, writeSync } from 'node:fs';

const [out, messages = '60000', megabytes = '2200', files = '2'] = process.argv.slice(2);
const MAX = 8176;
const fd = openSync(out, 'w');
let pos = 0x4400;
let nextBid = 4;
const nodes = [], blocks = [];
let pending = [], pendingAt = pos;

const flush = () => {
  if (!pending.length) return;
  writeSync(fd, Buffer.concat(pending), 0, undefined, pendingAt);
  pending = [];
  pendingAt = pos;
};
function write(data, align) {
  const size = Math.ceil(data.length / align) * align;
  const at = pos;
  pending.push(data, Buffer.alloc(size - data.length));
  pos += size;
  if (pos - pendingAt > 8e6) flush();
  return at;
}
function block(data, internal = false) {
  const bid = nextBid + (internal ? 2 : 0);
  nextBid += 4;
  const at = write(Buffer.concat([data, Buffer.alloc(16)]), 64);
  blocks.push([bid, at, data.length]);
  return bid;
}
const u64 = (b, v, o) => b.writeBigUInt64LE(BigInt(v), o);

/** Store a node's data from an iterable of blocks (all but the last MAX long). */
function tree(chunks) {
  const leaves = [];
  let total = 0;
  for (const c of chunks) { leaves.push([block(c), c.length]); total += c.length; }
  if (leaves.length === 1) return leaves[0][0];
  const join = (level, kids) => {
    const b = Buffer.alloc(8 + kids.length * 8);
    b[0] = 1; b[1] = level;
    b.writeUInt16LE(kids.length, 2);
    b.writeUInt32LE(kids.reduce((n, k) => n + k[1], 0), 4);
    kids.forEach((k, i) => u64(b, k[0], 8 + i * 8));
    return [block(b, true), b.readUInt32LE(4)];
  };
  const x = [];
  for (let i = 0; i < leaves.length; i += 1021) x.push(join(1, leaves.slice(i, i + 1021)));
  return x.length === 1 ? x[0][0] : join(2, x)[0];
}
const split = (b, size = MAX) => Array.from({ length: Math.max(1, Math.ceil(b.length / size)) }, (_, i) => b.subarray(i * size, (i + 1) * size));

function subnodes(list) {
  if (!list.length) return 0;
  const b = Buffer.alloc(8 + list.length * 24);
  b[0] = 2;
  b.writeUInt16LE(list.length, 2);
  [...list].sort((a, c) => a[0] - c[0]).forEach(([nid, data, sub], i) => {
    u64(b, nid, 8 + i * 24); u64(b, data, 16 + i * 24); u64(b, sub || 0, 24 + i * 24);
  });
  return block(b, true);
}

class HeapWriter {
  constructor() {
    this.pages = [{ parts: [], used: 12 }];
    this.alloc(Buffer.alloc(8)); // Outlook always puts the BTH header first, at HID 0x20
  }
  alloc(data) {
    let p = this.pages.at(-1);
    if (p.used + data.length + 4 + (p.parts.length + 2) * 2 > MAX - 2) {
      p = { parts: [], used: 2 };
      this.pages.push(p);
    }
    p.parts.push(data);
    p.used += data.length;
    return (((this.pages.length - 1) << 16) | (p.parts.length << 5)) >>> 0;
  }
  tree(keySize, records) {
    let hid = 0, level = 0;
    if (records.length) {
      const step = records[0].length;
      const per = Math.floor(3500 / step);
      let layer = [];
      for (let i = 0; i < records.length; i += per) {
        layer.push([records[i].subarray(0, keySize), this.alloc(Buffer.concat(records.slice(i, i + per)))]);
      }
      while (layer.length > 1) {
        const up = [];
        for (let i = 0; i < layer.length; i += 400) {
          up.push([layer[i][0], this.alloc(Buffer.concat(layer.slice(i, i + 400).map(([k, h]) => {
            const r = Buffer.alloc(keySize + 4); k.copy(r); r.writeUInt32LE(h, keySize); return r;
          })))]);
        }
        layer = up;
        level++;
      }
      hid = layer[0][1];
    }
    const h = this.pages[0].parts[0];
    Buffer.from([0xb5, keySize, records.length ? records[0].length - keySize : 4, level]).copy(h);
    h.writeUInt32LE(hid, 4);
    return 0x20;
  }
  finish(kind, root) {
    return tree(this.pages.map((p, i) => {
      const body = Buffer.concat(p.parts);
      const start = i ? 2 : 12;
      const mapAt = Math.ceil((start + body.length) / 2) * 2;
      const b = Buffer.alloc(i === this.pages.length - 1 ? mapAt + 6 + p.parts.length * 2 : MAX);
      b.writeUInt16LE(mapAt, 0);
      if (!i) { b[2] = 0xec; b[3] = kind; b.writeUInt32LE(root, 4); }
      body.copy(b, start);
      b.writeUInt16LE(p.parts.length, mapAt);
      let at = start;
      p.parts.forEach((d, n) => { b.writeUInt16LE(at, mapAt + 4 + n * 2); at += d.length; });
      b.writeUInt16LE(at, mapAt + 4 + p.parts.length * 2);
      return b;
    }));
  }
}

const S = (id, s) => [id, 0x1f, Buffer.from(s, 'utf16le')];
const I = (id, n) => [id, 0x03, n];
const time = (ms) => { const b = Buffer.alloc(8); u64(b, (BigInt(ms) + 11644473600000n) * 10000n, 0); return b; };
const T = (id, ms) => [id, 0x40, time(ms)];

/** Property context. Values: numbers inline, Buffers in heap or subnode, { bid } as is. */
function properties(props, subs = []) {
  const h = new HeapWriter();
  let nextSub = 0x8025;
  const records = props.sort((a, b) => a[0] - b[0]).map(([id, type, v]) => {
    const r = Buffer.alloc(8);
    r.writeUInt16LE(id, 0); r.writeUInt16LE(type, 2);
    let ref = v;
    if (typeof v !== 'number') {
      if (v.bid || v.length > 3400) { ref = nextSub; nextSub += 32; subs.push([ref, v.bid || tree(split(v)), 0]); } else ref = v.length ? h.alloc(v) : 0;
    }
    r.writeUInt32LE(ref, 4);
    return r;
  });
  return { data: h.finish(0xbc, h.tree(2, records)), sub: subnodes(subs) };
}

/** Table context. rows: [rowId, [prop...]] sorted by id. */
function table(columns, rows) {
  const h = new HeapWriter();
  const root = h.alloc(Buffer.alloc(22 + (columns.length + 2) * 8));
  const cols = [[0x67f2, 3], [0x67f3, 3], ...columns];
  let at = 8;
  const place = new Map([[0x67f2, 0], [0x67f3, 4]]);
  for (const [id, type] of columns) if (type === 0x40) { place.set(id, at); at += 8; }
  for (const [id, type] of columns) if (type !== 0x40) { place.set(id, at); at += 4; }
  const bitmap = at, rowSize = at + Math.ceil(cols.length / 8);
  const matrix = rows.map(([rowId, props]) => {
    const r = Buffer.alloc(rowSize);
    r.writeUInt32LE(rowId, 0);
    const mark = (n) => { r[bitmap + (n >> 3)] |= 0x80 >> (n & 7); };
    mark(0); mark(1);
    for (const [id, type, v] of props) {
      const n = cols.findIndex((c) => c[0] === id);
      if (n < 0) continue;
      mark(n);
      if (type === 0x40) v.copy(r, place.get(id));
      else r.writeUInt32LE(typeof v === 'number' ? v : v.length ? h.alloc(v) : 0, place.get(id));
    }
    return r;
  });
  const index = h.tree(4, rows.map(([rowId], i) => { const r = Buffer.alloc(8); r.writeUInt32LE(rowId, 0); r.writeUInt32LE(i, 4); return r; }));
  const info = h.pages[0].parts[1];
  info[0] = 0x7c; info[1] = cols.length;
  [bitmap, bitmap, bitmap, rowSize].forEach((v, i) => info.writeUInt16LE(v, 2 + i * 2));
  info.writeUInt32LE(index, 10);
  const subs = [];
  if (rows.length) {
    const per = Math.floor(MAX / rowSize);
    const chunks = [];
    for (let i = 0; i < matrix.length; i += per) {
      const b = Buffer.concat(matrix.slice(i, i + per));
      chunks.push(i + per < matrix.length ? Buffer.concat([b, Buffer.alloc(MAX - b.length)]) : b);
    }
    info.writeUInt32LE(0x801f, 14);
    subs.push([0x801f, tree(chunks), 0]);
  }
  cols.map(([id, type], n) => [id, type, n]).sort((a, b) => ((a[0] << 16) | a[1]) - ((b[0] << 16) | b[1])).forEach(([id, type, n], i) => {
    const o = 22 + i * 8;
    info.writeUInt16LE(type, o); info.writeUInt16LE(id, o + 2);
    info.writeUInt16LE(place.get(id), o + 4); info[o + 6] = type === 0x40 ? 8 : 4; info[o + 7] = n;
  });
  return { data: h.finish(0x7c, root), sub: subnodes(subs) };
}
const node = (nid, { data, sub }, parent = 0) => nodes.push([nid, data, sub, parent]);

// Content

const COLUMNS = [[0x001a, 0x1f], [0x0037, 0x1f], [0x0042, 0x1f], [0x0e04, 0x1f], [0x0e06, 0x40], [0x0e07, 3], [0x0e08, 3]];
const FOLDER_COLUMNS = [[0x3001, 0x1f], [0x3602, 3], [0x3603, 3]];
const NAMES = ['User One', 'User Two', 'Us\u00ebr Three', 'User Four', 'Us\u00f8r Five', 'User Six', 'User Seven'];
const TOPICS = ['Meeting notes', 'Project update', 'Weekly report', 'Question', 'Reminder', 'Draft document', 'Agenda'];
const count = Number(messages);
const FILLER = 'This is filler text, repeated to give each message a realistic length for testing. ';
const first = Date.UTC(2015, 0, 5, 9);

function* attachmentData(size, seed) {
  const base = Buffer.alloc(MAX);
  for (let i = 0; i < MAX; i++) base[i] = (i * 31 + seed) & 255;
  for (let done = 0, n = 0; done < size; n++, done += MAX) {
    const b = Buffer.from(base.subarray(0, Math.min(MAX, size - done)));
    if (b.length >= 4) b.writeUInt32LE(n, 0); // every block is unique
    yield b;
  }
}

const rows = [];
for (let i = 0; i < count; i++) {
  const nid = ((0x10000 + i) << 5) | 4;
  const name = NAMES[i % NAMES.length], to = NAMES[(i * 3 + 1) % NAMES.length];
  const when = first + i * 5_400_000;
  const attached = i < Number(files);
  const props = [
    S(0x001a, 'IPM.Note'), S(0x0037, `${TOPICS[i % TOPICS.length]} ${i + 1}`), S(0x0042, name), S(0x0e04, to),
    T(0x0e06, when), I(0x0e07, (i % 5 ? 1 : 0) | (attached ? 0x10 : 0)), I(0x0e08, 3000),
  ];
  rows.push([nid, props]);
  const text = `Hello ${to},\r\n\r\nReference MSG${String(i).padStart(6, '0')}.\r\n${FILLER.repeat(8 + (i % 9))}\r\n\r\n${name}`;
  const subs = [];
  if (attached) {
    const size = Math.round(Number(megabytes) * 1048576) + i;
    const att = properties([S(0x3707, `attachment-${i + 1}.bin`), I(0x3705, 1), S(0x370e, 'application/octet-stream'), [0x3701, 0x102, { bid: tree(attachmentData(size, i)) }]]);
    const list = table([[0x3705, 3]], [[0x8045, [I(0x3705, 1)]]]);
    subs.push([0x671, list.data, list.sub], [0x8045, att.data, att.sub]);
  }
  node(nid, properties([...props, T(0x0039, when - 60000), S(0x1000, text), S(0x0065, `user${(i % NAMES.length) + 1}@example.com`)], subs), 0x8082);
}

const folder = (nid, name, items, kids, parent) => {
  node(nid, properties([S(0x3001, name), I(0x3602, items.length), I(0x3603, 0), [0x360a, 0x0b, kids.length ? 1 : 0]]), parent);
  node(nid + 11, table(FOLDER_COLUMNS, kids.map(([id, n, c]) => [id, [S(0x3001, n), I(0x3602, c), I(0x3603, 0)]])));
  node(nid + 12, table(COLUMNS, items));
};
folder(0x122, '', [], [[0x8022, 'Top of Personal Folders', 0]], 0x122);
folder(0x8022, 'Top of Personal Folders', [], [[0x8062, 'Archive', 0], [0x8082, 'Inbox', count]], 0x122);
folder(0x8062, 'Archive', [], [], 0x8022);
folder(0x8082, 'Inbox', rows, [], 0x8022);
node(0x21, properties([S(0x3001, 'Synthetic mailbox')]));
node(0x61, properties([I(0x0001, 251), [0x0002, 0x102, Buffer.from('0220060000000000c000000000000046', 'hex')], [0x0003, 0x102, Buffer.from('0d82000006000000', 'hex')], [0x0004, 0x102, Buffer.alloc(4)]]));

// Indexes

function index(entries, size, type, encode) {
  const page = (level, entrySize, items) => {
    const b = Buffer.alloc(512);
    items.forEach((it, i) => (level ? (u64(b, it[0], i * 24), u64(b, it[1], i * 24 + 16)) : encode(b, it, i * size)));
    b[488] = items.length; b[489] = Math.floor(488 / entrySize); b[490] = entrySize; b[491] = level;
    b[496] = b[497] = type;
    return [items[0][0], write(b, 512)];
  };
  flush();
  pos = Math.ceil(pos / 512) * 512;
  pendingAt = pos;
  entries.sort((a, b) => a[0] - b[0]);
  let layer = [];
  const per = Math.floor(488 / size);
  for (let i = 0; i < entries.length; i += per) layer.push(page(0, size, entries.slice(i, i + per)));
  for (let level = 1; layer.length > 1; level++) {
    const up = [];
    for (let i = 0; i < layer.length; i += 20) up.push(page(level, 24, layer.slice(i, i + 20)));
    layer = up;
  }
  return layer[0][1];
}
const nbt = index(nodes, 32, 0x81, (b, [nid, data, sub, parent], o) => { u64(b, nid, o); u64(b, data, o + 8); u64(b, sub, o + 16); b.writeUInt32LE(parent, o + 24); });
const bbt = index(blocks, 24, 0x80, (b, [bid, at, size], o) => { u64(b, bid, o); u64(b, at, o + 8); b.writeUInt16LE(size, o + 16); b.writeUInt16LE(2, o + 18); });
flush();

const header = Buffer.alloc(564);
header.write('!BDN', 0, 'latin1');
header.write('SM', 8, 'latin1');
header.writeUInt16LE(23, 10);
u64(header, pos, 184);
u64(header, nbt, 224);
u64(header, bbt, 240);
header[512] = 0x80;
writeSync(fd, header, 0, undefined, 0);
closeSync(fd);
console.log(`${out}: ${(pos / 1e9).toFixed(2)} GB, ${count} messages, ${blocks.length} blocks`);
