// The basic facts about every message in a folder, held as columns.
//
// Outlook scatters a folder's data all over the file, and on a hard drive each
// jump costs 10 to 30 ms. So this gathers everything it needs first and reads it
// in disk order, in two passes: numbers (dates, sizes, flags), which are enough
// to sort by date, then text (subject, sender, recipients).
import { summarise } from './store.js';
import { decodeValue } from './ltp.js';

const VERSION = 1;
const UNREAD = 1, ATTACH = 2;
const MISSING = 0xffffffff; // row data absent, so ask the message itself
const WARM = 250;
const TEXT = [[0x0037, 0x3001], [0x0042, 0x0c1a], [0x0e04]]; // subject, sender, recipients, best first

const cleanSubject = (s) => (s.charCodeAt(0) === 1 ? s.slice(2) : s);

function decode(table, column, read) {
  try {
    const type = TEXT[column].map((id) => table.columns.get(id)?.type).find((t) => t) ?? 0x1f;
    const s = decodeValue(type, read(), table.codepage) || '';
    return column === 0 ? cleanSubject(s) : s;
  } catch {
    return '';
  }
}

export class FolderIndex {
  constructor(store, nid) {
    this.store = store;
    this.nid = nid;
    this.count = 0;
  }

  allocate(n) {
    this.count = n;
    this.nids = new Uint32Array(n);
    this.dates = new Float64Array(n).fill(NaN);
    this.sizes = new Float64Array(n);
    this.flags = new Uint8Array(n);
    this.subject = new Array(n);
    this.from = new Array(n);
    this.to = new Array(n);
  }

  /** The rows added last, without reading the whole table. Newest first. */
  async preview(limit, tick) {
    const { store } = this;
    const t = store.contents(this.nid);
    if (!t?.matrix || !store.readsRows(t)) return [];
    let rows = [];
    for (let b = t.matrix.blockCount - 1; b >= 0 && b >= t.matrix.blockCount - 2 && rows.length < limit; b--) {
      rows.push(...t.blockRows(b).reverse().filter((r) => (r.id & 0x1f) === 4));
    }
    rows = rows.slice(0, limit);
    // The table can hold rows since deleted, so check the messages still exist.
    const nodes = await store.ndb.lookupMany(store.ndb.nbtRoot, rows.map((r) => r.id), tick);
    rows = rows.filter((r) => nodes.has(r.id));
    const refs = rows.flatMap((r) => TEXT.flatMap((ids) => ids.map((id) => r.ref(id)))).filter((ref) => ref && !(ref & 0x1f));
    await t.heap.data.load(new Set(refs.map((ref) => t.heap.blockOf(ref))), (i, data) => store.ndb.blockCache.set(t.heap.data.entries[i].bid, data), tick);
    return rows.map((r) => {
      const s = summarise(r.id, r);
      if (store.ndb.big) s.from = store.summary(r.id).from; // see PstStore.tableList
      return s;
    }).sort((a, b) => (b.date ?? -Infinity) - (a.date ?? -Infinity));
  }

  /** Pass one. Afterwards the folder can be sorted by date or size. */
  async readNumbers(tick) {
    let t = null;
    try {
      t = this.store.contents(this.nid);
      await t?.prefetchIndex(tick);
    } catch (err) {
      if (err.message === 'cancelled') throw err;
      t = null;
    }
    if (!t || !this.store.readsRows(t)) return this.readSlowly(tick);
    this.table = t;
    this.allocate(t.count);
    this.nids.set(t.ids);
    this.refs = [new Uint32Array(t.count).fill(MISSING), new Uint32Array(t.count), new Uint32Array(t.count)];
    const at = new Map();
    for (let i = 0; i < t.count; i++) at.set(t.indexes[i], i);
    const take = (row, n) => {
      const i = at.get(n);
      if (i === undefined) return;
      const s = row.numbers();
      this.dates[i] = s.date ?? NaN;
      this.sizes[i] = s.size;
      this.flags[i] = (s.unread ? UNREAD : 0) | (s.attach ? ATTACH : 0);
      TEXT.forEach((ids, c) => { this.refs[c][i] = ids.reduce((ref, id) => ref || row.ref(id), 0); });
    };
    try {
      await t.eachRow(take, tick);
    } catch (err) {
      if (err.message === 'cancelled') throw err; // otherwise a damaged block, handled next
    }
    const lost = [];
    for (let i = 0; i < t.count; i++) if (this.refs[0][i] === MISSING) lost.push(i);
    await this.readSingly(lost, tick);
  }

  /** Folders whose table is damaged or lacks columns: one message at a time. */
  async readSlowly(tick) {
    const list = this.store.openFolder(this.nid);
    this.allocate(list.count);
    for (let i = 0; i < list.count; i++) this.nids[i] = list.nid(i);
    await this.readSingly([...this.nids.keys()], tick);
  }

  /** From the messages themselves. Unreadable ones stay in the list, blank. */
  async readSingly(rows, tick, senderOnly = false) {
    for (let k = 0; k < rows.length; k += WARM) {
      const part = rows.slice(k, k + WARM);
      await this.store.warm(part.map((i) => this.nids[i]), false, tick);
      for (const i of part) {
        try {
          const s = this.store.summary(this.nids[i]);
          if (senderOnly) this.from[i] = s.from; else this.take(i, s);
        } catch {
          for (const column of [this.subject, this.from, this.to]) column[i] ??= '';
        }
        await tick();
      }
    }
  }

  take(i, s) {
    this.dates[i] = s.date ?? NaN;
    this.sizes[i] = s.size;
    this.flags[i] = (s.unread ? UNREAD : 0) | (s.attach ? ATTACH : 0);
    this.subject[i] = s.subject;
    this.from[i] = s.from;
    this.to[i] = s.to;
  }

  /** Pass two, for all rows or just some. Text arrives in disk order. */
  async readText(tick, rows = null) {
    // Held here because a pass for a few rows can overlap the main one, which
    // lets go of these when it finishes.
    const { table, refs } = this;
    const heap = table?.heap;
    const columns = [this.subject, this.from, this.to];
    const { ndb } = this.store;
    const wanted = new Map(); // heap block -> [column, row, column, row...]
    const slow = [];
    const senders = [];
    const each = (i) => {
      if (this.to[i] !== undefined && this.subject[i] !== undefined && this.from[i] !== undefined) return;
      if (!heap || refs[0][i] === MISSING) { slow.push(i); return; }
      for (let c = 0; c < 3; c++) {
        if (columns[c][i] !== undefined) continue;
        if (c === 1 && ndb.big) { senders.push(i); continue; } // see PstStore.tableList
        const ref = refs[c][i];
        if (!ref) { columns[c][i] = ''; continue; }
        if (ref & 0x1f) { columns[c][i] = decode(table, c, () => heap.bytes(ref)); continue; }
        const b = heap.blockOf(ref);
        const list = wanted.get(b);
        if (list) list.push(c, i); else wanted.set(b, [c, i]);
      }
    };
    if (rows) rows.forEach(each); else for (let i = 0; i < this.count; i++) each(i);

    try {
      await heap?.data.load([...wanted.keys()], (b, data) => {
      const list = wanted.get(b);
      for (let k = 0; k < list.length; k += 2) {
        const c = list[k], i = list[k + 1];
        columns[c][i] = decode(table, c, () => heap.allocIn(data, refs[c][i]));
      }
    }, tick);
    } catch (err) {
      if (err.message === 'cancelled') throw err;
      // A damaged block: get whatever is still missing from the messages.
      const lost = new Set([...wanted.values()].flatMap((l) => l.filter((_, k) => k % 2)));
      for (const i of lost) if (columns.some((c) => c[i] === undefined)) slow.push(i);
    }
    await this.readSingly(slow, tick);
    await this.readSingly(senders, tick, true);
    if (!rows) { this.table = null; this.refs = null; this.complete = true; }
  }

  summary(i) {
    return {
      nid: this.nids[i], subject: this.subject[i] ?? '', from: this.from[i] ?? '', to: this.to[i] ?? '',
      date: Number.isNaN(this.dates[i]) ? null : this.dates[i], size: this.sizes[i],
      unread: !!(this.flags[i] & UNREAD), attach: !!(this.flags[i] & ATTACH),
    };
  }

  serialise() {
    return JSON.stringify({
      v: VERSION, n: this.count, nids: [...this.nids], dates: [...this.dates], sizes: [...this.sizes],
      flags: [...this.flags], subject: this.subject, from: this.from, to: this.to,
    });
  }

  /** Returns false if the saved copy is unusable. */
  restore(json) {
    try {
      const d = JSON.parse(json);
      if (d.v !== VERSION || [d.nids, d.dates, d.sizes, d.flags, d.subject, d.from, d.to].some((c) => c.length !== d.n)) return false;
      this.allocate(d.n);
      this.nids.set(d.nids);
      d.dates.forEach((v, i) => { this.dates[i] = v ?? NaN; });
      this.sizes.set(d.sizes);
      this.flags.set(d.flags);
      this.subject = d.subject;
      this.from = d.from;
      this.to = d.to;
      this.complete = true;
      return true;
    } catch {
      return false;
    }
  }
}
