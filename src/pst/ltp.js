// Lists, tables and properties layer: heaps, BTHs, property contexts and
// table contexts (MS-PST 2.3).

const view = (u8) => new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
const inHeap = (hnid) => (hnid & 0x1f) === 0;

/** Heap-on-node, plus access to the node's subnodes for values too big for it. */
export class Heap {
  constructor(ndb, node) {
    this.ndb = ndb;
    this.data = ndb.dataTree(node.bidData);
    this.subs = null;
    this.bidSub = node.bidSub;
    const first = this.data.block(0);
    if (first[2] !== 0xec) throw new Error('Damaged file: bad heap signature');
    this.kind = first[3];
    this.root = view(first).getUint32(4, true);
  }
  subnode(nid) {
    if (!this.subs) this.subs = this.ndb.subnodes(this.bidSub);
    return this.subs.get(nid) || null;
  }
  alloc(hid) {
    if (!hid) return new Uint8Array(0);
    return this.allocIn(this.data.block(this.blockOf(hid)), hid);
  }
  blockOf(hid) { return hid >>> (this.ndb.big ? 19 : 16); }
  /** As alloc(), when the caller already has the block. */
  allocIn(block, hid) {
    const index = (hid >>> 5) & (this.ndb.big ? 0x3fff : 0x7ff);
    const dv = view(block);
    const map = dv.getUint16(0, true);
    if (!index || index > dv.getUint16(map, true)) throw new Error('Damaged file: bad heap reference');
    return block.subarray(dv.getUint16(map + 2 + index * 2, true), dv.getUint16(map + 4 + index * 2, true));
  }
  /** A value stored in a subnode, or null. */
  tree(nid) {
    const sub = this.subnode(nid);
    return sub ? this.ndb.dataTree(sub.bidData) : null;
  }
  bytes(hnid) {
    return inHeap(hnid) ? this.alloc(hnid) : this.tree(hnid)?.slice() ?? new Uint8Array(0);
  }
  range(hnid, start, end) {
    return inHeap(hnid) ? this.alloc(hnid).slice(start, end) : this.tree(hnid)?.slice(start, end) ?? new Uint8Array(0);
  }
  size(hnid) {
    return inHeap(hnid) ? this.alloc(hnid).length : this.tree(hnid)?.length ?? 0;
  }
  /** Bring the blocks behind a BTH into cache, in disk order. */
  async prefetchBth(hid, tick) {
    const h = this.alloc(hid);
    let level = h[3];
    let hids = [view(h).getUint32(4, true)].filter(Boolean);
    while (hids.length) {
      await this.data.load(new Set(hids.map((x) => this.blockOf(x))), (i, data) => this.ndb.blockCache.set(this.data.entries[i].bid, data), tick);
      if (!level--) break;
      hids = hids.flatMap((x) => {
        const dv = view(this.alloc(x));
        return Array.from({ length: Math.floor(dv.byteLength / (h[1] + 4)) }, (_, i) => dv.getUint32(i * (h[1] + 4) + h[1], true));
      });
    }
  }
  /** Walk a BTH, calling visit(recordView, offset, keySize) per leaf record. */
  bth(hid, visit) {
    const h = this.alloc(hid);
    if (h[0] !== 0xb5) throw new Error('Damaged file: bad heap tree');
    const keySize = h[1], valueSize = h[2];
    const walk = (at, level) => {
      if (!at) return;
      const rec = this.alloc(at);
      const dv = view(rec);
      const step = keySize + (level ? 4 : valueSize);
      for (let o = 0; o + step <= rec.length; o += step) {
        if (level) walk(dv.getUint32(o + keySize, true), level - 1);
        else visit(dv, o, keySize);
      }
    };
    walk(view(h).getUint32(4, true), h[3]);
  }
}

const utf16 = new TextDecoder('utf-16le');
const decoders = new Map();
const LABELS = {
  874: 'windows-874', 932: 'shift_jis', 936: 'gbk', 949: 'euc-kr', 950: 'big5', 10000: 'macintosh',
  20866: 'koi8-r', 21866: 'koi8-u', 50220: 'iso-2022-jp', 50221: 'iso-2022-jp', 50222: 'iso-2022-jp',
  51932: 'euc-jp', 51949: 'euc-kr', 54936: 'gb18030', 65001: 'utf-8',
};
export function decodeText(bytes, codepage) {
  let d = decoders.get(codepage);
  if (!d) {
    let label = LABELS[codepage];
    if (codepage >= 1250 && codepage <= 1258) label = `windows-${codepage}`;
    if (codepage >= 28591 && codepage <= 28606) label = `iso-8859-${codepage - 28590}`;
    try {
      d = new TextDecoder(label || 'windows-1252');
    } catch {
      d = new TextDecoder('windows-1252');
    }
    decoders.set(codepage, d);
  }
  return d.decode(bytes);
}

/** FILETIME to epoch milliseconds, or null when unset or absurd. */
export function fileTime(dv, o) {
  const ticks = dv.getUint32(o, true) + dv.getUint32(o + 4, true) * 2 ** 32;
  if (!ticks) return null;
  const ms = ticks / 1e4 - 11644473600000;
  return Math.abs(ms) < 8.64e15 ? Math.floor(ms) : null;
}

/** Decode a variable-size property value. Undefined for unhandled types. */
export function decodeValue(type, bytes, codepage) {
  const dv = view(bytes);
  switch (type) {
    case 0x1f: return utf16.decode(bytes.subarray(0, bytes.length & ~1)).replace(/\0+$/, '');
    case 0x1e: return decodeText(bytes, codepage).replace(/\0+$/, '');
    case 0x40: return bytes.length >= 8 ? fileTime(dv, 0) : null;
    case 0x05: return bytes.length >= 8 ? dv.getFloat64(0, true) : 0;
    case 0x14: return bytes.length >= 8 ? Number(dv.getBigInt64(0, true)) : 0;
    case 0x102: case 0x0d: case 0x48: return bytes;
    default: return undefined;
  }
}

/** Property context: the property bag of a message, folder or attachment. */
export class PropertyContext {
  constructor(ndb, node, codepage) {
    this.node = node;
    this.heap = new Heap(ndb, node);
    if (this.heap.kind !== 0xbc) throw new Error('Damaged file: expected a property list');
    this.props = new Map();
    this.heap.bth(this.heap.root, (dv, o) => {
      this.props.set(dv.getUint16(o, true), { type: dv.getUint16(o + 2, true), raw: dv.getUint32(o + 4, true) });
    });
    this.codepage = this.get(0x3ffd) || codepage || 1252;
  }
  has(id) { return this.props.has(id); }
  type(id) { return this.props.get(id)?.type; }
  raw(id) { return this.props.get(id)?.raw || 0; }
  get(id) {
    const p = this.props.get(id);
    if (!p) return undefined;
    switch (p.type) {
      case 0x02: return (p.raw << 16) >> 16;
      case 0x03: case 0x0a: return p.raw | 0;
      case 0x0b: return (p.raw & 0xff) !== 0;
      default: return p.raw ? decodeValue(p.type, this.heap.bytes(p.raw), this.codepage) : undefined;
    }
  }
  string(id) {
    const v = this.get(id);
    return typeof v === 'string' ? v : '';
  }
  size(id) { return this.raw(id) ? this.heap.size(this.raw(id)) : 0; }
  /** Range read of a large property, so attachments never load whole. */
  range(id, start, end) {
    return this.raw(id) ? this.heap.range(this.raw(id), start, end) : new Uint8Array(0);
  }
}

/** Table context: folder contents, recipients, attachments. Rows load on demand. */
export class TableContext {
  constructor(ndb, node, codepage) {
    this.codepage = codepage || 1252;
    this.heap = new Heap(ndb, node);
    if (this.heap.kind !== 0x7c) throw new Error('Damaged file: expected a table');
    const info = this.heap.alloc(this.heap.root);
    const dv = view(info);
    this.bitmapAt = dv.getUint16(6, true);
    this.rowSize = dv.getUint16(8, true);
    this.columns = new Map();
    for (let i = 0; i < info[1]; i++) {
      const o = 22 + i * 8;
      this.columns.set(dv.getUint16(o + 2, true), {
        type: dv.getUint16(o, true), at: dv.getUint16(o + 4, true), size: info[o + 6], bit: info[o + 7],
      });
    }
    this.rowIndex = dv.getUint32(10, true);
    const rows = dv.getUint32(14, true);
    if (!rows) {
      this.flat = new Uint8Array(0);
    } else if (inHeap(rows)) {
      this.flat = this.heap.alloc(rows);
    } else {
      this.matrix = this.heap.tree(rows);
      if (!this.matrix?.blockCount) throw new Error('Damaged file: missing table rows');
      this.perBlock = Math.floor(this.matrix.entry(0).size / this.rowSize);
    }
  }
  // The row index is authoritative: the matrix can still hold deleted rows. It is
  // read on first use, because a big one is spread over many blocks.
  get ids() { this.readIndex(); return this.rowIds; }
  get indexes() { this.readIndex(); return this.rowNumbers; }
  get count() { return this.ids.length; }
  readIndex() {
    if (this.rowIds) return;
    const ids = [], numbers = [];
    this.heap.bth(this.rowIndex, (rec, o, k) => {
      ids.push(rec.getUint32(o, true));
      numbers.push(this.heap.ndb.ansi ? rec.getUint16(o + k, true) : rec.getUint32(o + k, true));
    });
    this.rowIds = Uint32Array.from(ids);
    this.rowNumbers = Uint32Array.from(numbers);
  }
  async prefetchIndex(tick) {
    await this.heap.prefetchBth(this.rowIndex, tick);
    this.readIndex();
  }
  /** Every row slot in one matrix block, deleted rows included. */
  blockRows(b, data = this.matrix.block(b)) {
    const n = Math.min(this.perBlock, Math.floor(data.length / this.rowSize));
    return Array.from({ length: n }, (_, i) => this.slot(data, i));
  }
  slot(data, i) {
    const bytes = data.subarray(i * this.rowSize, (i + 1) * this.rowSize);
    return new Row(this, view(bytes).getUint32(0, true), bytes);
  }
  /** visit(row, rowNumber) for every slot, reading blocks in disk order. */
  async eachRow(visit, tick) {
    if (!this.matrix) {
      for (let i = 0; (i + 1) * this.rowSize <= this.flat.length; i++) visit(this.slot(this.flat, i), i);
      return;
    }
    await this.matrix.load(this.matrix.bids.keys(), (b, data) => {
      this.blockRows(b, data).forEach((row, i) => visit(row, b * this.perBlock + i));
    }, tick);
  }
  /** Row by position, or null if its data is missing. */
  row(i) {
    const n = this.indexes[i];
    let data = this.flat, at = n;
    if (this.matrix) {
      const b = Math.floor(n / this.perBlock);
      if (!(b < this.matrix.blockCount)) return null;
      data = this.matrix.block(b);
      at = n % this.perBlock;
    }
    const o = at * this.rowSize;
    return o + this.rowSize > data.length ? null : new Row(this, this.ids[i], data.subarray(o, o + this.rowSize));
  }
}

export class Row {
  constructor(table, id, data) {
    this.table = table;
    this.id = id;
    this.data = data;
  }
  has(c) { return !!(this.data[this.table.bitmapAt + (c.bit >> 3)] & (0x80 >> (c.bit & 7))); }
  /** The raw heap or subnode reference of a text cell, or 0. */
  ref(id) {
    const c = this.table.columns.get(id);
    return c && this.has(c) ? view(this.data).getUint32(c.at, true) : 0;
  }
  get(id) {
    const c = this.table.columns.get(id);
    if (!c) return undefined;
    if (!this.has(c)) return undefined;
    const dv = view(this.data);
    switch (c.type) {
      case 0x0b: return this.data[c.at] !== 0;
      case 0x02: return dv.getInt16(c.at, true);
      case 0x03: case 0x0a: return dv.getInt32(c.at, true);
      case 0x40: return fileTime(dv, c.at);
      case 0x14: return Number(dv.getBigInt64(c.at, true));
      default: {
        if (c.size !== 4) return undefined;
        const ref = dv.getUint32(c.at, true);
        return ref ? decodeValue(c.type, this.table.heap.bytes(ref), this.table.codepage) : undefined;
      }
    }
  }
  string(id) {
    const v = this.get(id);
    return typeof v === 'string' ? v : '';
  }
}
