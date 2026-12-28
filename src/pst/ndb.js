// Node database layer: header, B-trees, blocks and subnodes (MS-PST 2.2).
import { Disk, LRU } from './io.js';
import { DECODE } from './permute.js';
import { inflate } from './inflate.js';

const MAX_DEPTH = 12; // guards against loops in damaged files

const view = (u8) => new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
const u64 = (dv, o) => dv.getUint32(o, true) + dv.getUint32(o + 4, true) * 2 ** 32;
const cleanBid = (bid) => bid - (bid % 2); // bit 0 is reserved
const isInternal = (bid) => bid % 4 >= 2;

/**
 * The bytes behind a node: one block, or many joined by XBLOCK/XXBLOCK trees.
 * Block positions are looked up only when needed, since each can cost a disk jump.
 */
export class DataTree {
  constructor(ndb, bids, length) {
    this.ndb = ndb;
    this.bids = bids;
    this.length = length;
    this.entries = new Array(bids.length);
    this.starts = null;
  }
  get blockCount() { return this.bids.length; }
  entry(i) {
    if (!(i >= 0 && i < this.bids.length)) throw new Error('Damaged file: missing data block');
    return this.entries[i] ??= this.ndb.blockEntry(this.bids[i]);
  }
  block(i) { return this.ndb.blockData(this.entry(i)); }
  /** Visit blocks by number, in disk order: visit(i, bytes). */
  async load(numbers, visit, tick) {
    const byBid = new Map();
    for (const i of numbers) if (i >= 0 && i < this.bids.length) byBid.set(cleanBid(this.bids[i]), i);
    await this.ndb.loadBlocks([...byBid.keys()], (entry, data) => {
      const i = byBid.get(entry.bid);
      this.entries[i] = entry;
      visit(i, data);
    }, tick);
  }
  locate() {
    if (this.starts) return;
    this.starts = new Array(this.bids.length);
    let total = 0;
    for (let i = 0; i < this.bids.length; i++) { this.starts[i] = total; total += this.entry(i).size; }
  }
  /** Read a range without materialising the rest. */
  slice(start = 0, end = this.length) {
    end = Math.min(end, this.length);
    const out = new Uint8Array(Math.max(0, end - start));
    this.locate();
    let lo = 0, hi = this.bids.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (this.starts[mid] <= start) lo = mid; else hi = mid - 1;
    }
    for (let i = lo; i < this.bids.length && this.starts[i] < end; i++) {
      const data = this.block(i);
      const from = Math.max(0, start - this.starts[i]);
      const to = Math.min(data.length, end - this.starts[i]);
      if (to > from) out.set(data.subarray(from, to), this.starts[i] + from - start);
    }
    return out;
  }
}

export class NDB {
  constructor(source) {
    this.disk = new Disk(source);
    if (this.disk.size < 564) throw new Error('This is not a PST or OST file');
    const h = this.disk.read(0, 564);
    const dv = view(h);
    if (String.fromCharCode(...h.subarray(0, 4)) !== '!BDN') throw new Error('This is not a PST or OST file');
    const ver = dv.getUint16(10, true);
    if (ver === 14 || ver === 15) this.format = 'ansi';
    else if (ver === 36) this.format = 'unicode4k';
    else if (ver >= 23) this.format = 'unicode';
    else throw new Error(`Unsupported PST version ${ver}`);
    this.ansi = this.format === 'ansi';
    this.big = this.format === 'unicode4k';
    this.crypt = h[this.ansi ? 461 : 513];
    if (this.crypt > 1) throw new Error('This file uses "high encryption", which is not supported');
    this.nbtRoot = this.ansi ? dv.getUint32(188, true) : u64(dv, 224);
    this.bbtRoot = this.ansi ? dv.getUint32(196, true) : u64(dv, 240);
    this.pages = new LRU(4 * 1024 * 1024, (p) => p.dv.byteLength + p.keys.byteLength + 200);
    this.blockCache = new LRU(8 * 1024 * 1024, (b) => b.length + 64);
  }

  page(offset) {
    let p = this.pages.get(offset);
    if (p) return p;
    p = this.parsePage(this.disk.read(offset, this.big ? 4096 : 512));
    this.pages.set(offset, p);
    return p;
  }

  parsePage(data) {
    const size = data.length;
    const dv = view(data);
    let count, entrySize, level;
    if (this.big) {
      count = dv.getUint16(4056, true);
      entrySize = data[4060];
      level = data[4061];
    } else {
      const o = this.ansi ? 496 : 488;
      count = data[o];
      entrySize = data[o + 2];
      level = data[o + 3];
    }
    if (!entrySize || count * entrySize > size) throw new Error('Damaged file: bad index page');
    const keys = new Float64Array(count);
    for (let i = 0; i < count; i++) {
      keys[i] = this.ansi ? dv.getUint32(i * entrySize, true) : u64(dv, i * entrySize);
    }
    return { dv, keys, count, entrySize, level };
  }

  /** Position of the last key at or below `key` in a page, or -1. */
  find(p, key) {
    let lo = 0, hi = p.count - 1, at = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (p.keys[mid] <= key) { at = mid; lo = mid + 1; } else hi = mid - 1;
    }
    return at;
  }
  child(p, at) {
    const o = at * p.entrySize;
    return this.ansi ? p.dv.getUint32(o + 8, true) : u64(p.dv, o + 16);
  }

  lookup(root, key) {
    let offset = root;
    for (let depth = 0; depth < MAX_DEPTH; depth++) {
      const p = this.page(offset);
      const at = this.find(p, key);
      if (at < 0) return null;
      if (p.level === 0) return p.keys[at] === key ? { dv: p.dv, o: at * p.entrySize } : null;
      offset = this.child(p, at);
    }
    throw new Error('Damaged file: index too deep');
  }

  /** Look up many keys together, reading each index level in disk order. */
  async lookupMany(root, keys, tick) {
    const found = new Map();
    let groups = new Map([[root, keys]]);
    for (let depth = 0; groups.size; depth++) {
      if (depth >= MAX_DEPTH) throw new Error('Damaged file: index too deep');
      const pages = new Map();
      const missing = [];
      for (const offset of groups.keys()) {
        const p = this.pages.get(offset);
        if (p) pages.set(offset, p); else missing.push({ offset, length: this.big ? 4096 : 512 });
      }
      await this.disk.readMany(missing, ({ offset }, data) => {
        const p = this.parsePage(data);
        pages.set(offset, p);
        this.pages.set(offset, p);
      }, tick);
      const next = new Map();
      for (const [offset, group] of groups) {
        const p = pages.get(offset);
        for (const key of group) {
          const at = this.find(p, key);
          if (at < 0) continue;
          if (p.level === 0) {
            if (p.keys[at] === key) found.set(key, { dv: p.dv, o: at * p.entrySize });
            continue;
          }
          const c = this.child(p, at);
          const g = next.get(c);
          if (g) g.push(key); else next.set(c, [key]);
        }
      }
      groups = next;
    }
    return found;
  }

  /** Node by NID: { nid, bidData, bidSub } or null. */
  node(nid) {
    const e = this.lookup(this.nbtRoot, nid);
    return e && this.parseNode(nid, e);
  }
  parseNode(nid, { dv, o }) {
    return this.ansi
      ? { nid, bidData: dv.getUint32(o + 4, true), bidSub: dv.getUint32(o + 8, true) }
      : { nid, bidData: u64(dv, o + 8), bidSub: u64(dv, o + 16) };
  }

  /** Block index entry. `stored` is bytes on disk, `size` is bytes once inflated. */
  blockEntry(rawBid) {
    const bid = cleanBid(rawBid);
    const e = this.lookup(this.bbtRoot, bid) || this.lookup(this.bbtRoot, bid + 1);
    if (!e) throw new Error(`Damaged file: missing block ${bid}`);
    return this.parseEntry(bid, e);
  }
  parseEntry(bid, { dv, o }) {
    if (this.ansi) {
      const size = dv.getUint16(o + 8, true);
      return { bid, offset: dv.getUint32(o + 4, true), stored: size, size };
    }
    const stored = dv.getUint16(o + 16, true);
    const size = this.big ? dv.getUint16(o + 18, true) || stored : stored;
    return { bid, offset: u64(dv, o + 8), stored, size };
  }

  /** Decoded block bytes. Shared from cache: callers must not modify them. */
  blockData(entry) {
    let data = this.blockCache.get(entry.bid);
    if (data) return data;
    data = this.decodeBlock(entry, this.disk.read(entry.offset, entry.stored));
    this.blockCache.set(entry.bid, data);
    return data;
  }

  decodeBlock(entry, data) {
    if (entry.size !== entry.stored) data = inflate(data, entry.size);
    if (this.crypt === 1 && !isInternal(entry.bid)) {
      for (let i = 0; i < data.length; i++) data[i] = DECODE[data[i]];
    }
    return data;
  }

  /** Read many blocks in disk order: visit(entry, bytes). */
  async loadBlocks(bids, visit, tick) {
    const clean = [...new Set(bids.map(cleanBid))];
    const ranges = [];
    const missing = [];
    for (const bid of clean) {
      const data = this.blockCache.get(bid);
      if (data) visit(this.blockEntry(bid), data); else missing.push(bid);
    }
    const entries = await this.lookupMany(this.bbtRoot, missing, tick);
    for (const bid of missing) {
      const e = entries.get(bid);
      const entry = e ? this.parseEntry(bid, e) : this.blockEntry(bid);
      ranges.push({ offset: entry.offset, length: entry.stored, entry });
    }
    await this.disk.readMany(ranges, ({ entry }, data) => visit(entry, this.decodeBlock(entry, data)), tick);
  }

  dataTree(bid) {
    const bids = [];
    let length = 0;
    const walk = (b, depth) => {
      if (depth > 3) throw new Error('Damaged file: data tree too deep');
      if (!isInternal(cleanBid(b))) { bids.push(b); return; }
      const data = this.blockData(this.blockEntry(b));
      if (data[0] !== 1) throw new Error('Damaged file: unexpected block type');
      const dv = view(data);
      if (!depth) length = dv.getUint32(4, true);
      const count = dv.getUint16(2, true);
      for (let i = 0; i < count; i++) {
        walk(this.ansi ? dv.getUint32(8 + i * 4, true) : u64(dv, 8 + i * 8), depth + 1);
      }
    };
    if (bid) walk(bid, 0);
    if (bid && !isInternal(cleanBid(bid))) length = this.blockEntry(bid).size;
    return new DataTree(this, bids, length);
  }

  /** Subnodes of a node, as Map<nid, { nid, bidData, bidSub }>. */
  subnodes(bid) {
    const out = new Map();
    const walk = (b, depth) => {
      if (depth > 3) throw new Error('Damaged file: subnode tree too deep');
      const data = this.blockData(this.blockEntry(b));
      if (data[0] !== 2) throw new Error('Damaged file: unexpected subnode block');
      const dv = view(data);
      const leaf = data[1] === 0;
      const count = dv.getUint16(2, true);
      for (let i = 0; i < count; i++) {
        let nid, next, sub;
        if (this.ansi) {
          const o = 4 + i * (leaf ? 12 : 8);
          nid = dv.getUint32(o, true);
          next = dv.getUint32(o + 4, true);
          sub = leaf ? dv.getUint32(o + 8, true) : 0;
        } else {
          const o = 8 + i * (leaf ? 24 : 16);
          nid = dv.getUint32(o, true);
          next = u64(dv, o + 8);
          sub = leaf ? u64(dv, o + 16) : 0;
        }
        if (leaf) out.set(nid, { nid, bidData: next, bidSub: sub });
        else walk(next, depth + 1);
      }
    };
    if (bid) walk(bid, 0);
    return out;
  }
}
