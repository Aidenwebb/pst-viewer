// Messaging layer: folders, message lists, messages and attachments.
// Nothing here keeps message content; every call re-reads what it needs.
import { NDB } from './ndb.js';
import { PropertyContext, Row, TableContext, decodeText } from './ltp.js';
import { decompressRtf, readRtf } from './rtf.js';

const ROOT = 0x122;
const NAME_MAP = 0x61;
const TYPE_FOLDER = 0x02;
const TYPE_MESSAGE = 0x04;
const nidType = (nid) => nid & 0x1f;
const sibling = (nid, type) => ((nid & ~0x1f) | type) >>> 0;

const P = {
  subject: 0x0037, sent: 0x0039, received: 0x0e06, flags: 0x0e07, size: 0x0e08, cls: 0x001a,
  fromName: 0x0042, fromAddr: 0x0065, fromType: 0x0064, fromSmtp: 0x5d02,
  senderName: 0x0c1a, senderAddr: 0x0c1f, senderType: 0x0c1e, senderSmtp: 0x5d01,
  displayTo: 0x0e04, displayCc: 0x0e03, displayBcc: 0x0e02, modified: 0x3008,
  headers: 0x007d, messageId: 0x1035, body: 0x1000, rtf: 0x1009, html: 0x1013, htmlCodepage: 0x3fde,
  name: 0x3001, contentCount: 0x3602, attachData: 0x3701, attachShort: 0x3704, attachMethod: 0x3705,
  attachLong: 0x3707, attachMime: 0x370e, attachCid: 0x3712, attachHidden: 0x7ffe, attachFlags: 0x3714,
};
const APPOINTMENT = '00062002', ADDRESS = '00062004', TASK = '00062003';

const cleanSubject = (s) => (s.charCodeAt(0) === 1 ? s.slice(2) : s);
const asDate = (v) => (typeof v === 'number' ? v : null);

export class PstStore {
  /** `codepage` applies only to text the file does not label, i.e. ANSI files. */
  constructor(source, codepage = 1252) {
    this.codepage = codepage;
    this.ndb = new NDB(source);
    this.size = source.size;
    this.format = { ansi: 'PST, Outlook 97-2002', unicode: 'PST/OST', unicode4k: 'OST, Outlook 2013+' }[this.ndb.format];
    this.table = null; // the one open folder table
  }

  /** Folder tree as plain objects: { nid, name, count, children }. */
  folders() {
    const seen = new Set();
    const walk = (nid, name, count, depth) => {
      seen.add(nid);
      const children = [];
      const node = depth < 64 ? this.ndb.node(sibling(nid, 0x0d)) : null;
      if (node) {
        try {
          const t = new TableContext(this.ndb, node, this.codepage);
          for (let i = 0; i < t.count; i++) {
            const row = t.row(i);
            const id = t.ids[i];
            if (nidType(id) !== TYPE_FOLDER || seen.has(id)) continue; // skips search folders
            children.push(walk(id, row?.string(P.name) || this.folderName(id), row?.get(P.contentCount) || 0, depth + 1));
          }
        } catch (err) {
          console.warn(`Folder ${name}: ${err.message}`);
        }
      }
      return { nid, name, count, children };
    };
    return walk(ROOT, '', 0, 0);
  }

  folderName(nid) {
    try {
      return new PropertyContext(this.ndb, this.ndb.node(nid), this.codepage).string(P.name) || '(unnamed folder)';
    } catch {
      return '(unreadable folder)';
    }
  }

  /** The folder's contents table, or null. Throws if it is damaged. */
  contents(nid) {
    const node = this.ndb.node(sibling(nid, 0x0e));
    return node && new TableContext(this.ndb, node, this.codepage);
  }
  /** Whether table rows carry enough to list messages without opening each. */
  readsRows(t) {
    return t.columns.has(P.subject) && (t.columns.has(P.fromName) || t.columns.has(P.senderName));
  }

  /** Bring many messages into cache in disk order, before reading them one by one. */
  async warm(nids, deep, tick) {
    try {
      const nodes = await this.ndb.lookupMany(this.ndb.nbtRoot, [...nids], tick);
      const bids = [];
      for (const [nid, e] of nodes) {
        const node = this.ndb.parseNode(nid, e);
        bids.push(node.bidData);
        if (deep && node.bidSub) bids.push(node.bidSub);
      }
      await this.ndb.loadBlocks(bids.filter(Boolean), (entry, data) => this.ndb.blockCache.set(entry.bid, data), tick);
    } catch (err) {
      if (err.message === 'cancelled') throw err; // otherwise the single reads will report it
    }
  }

  /** Message source for a folder: { count, nid(i), summary(i), date(i) }. */
  openFolder(nid) {
    if (this.table?.nid === nid) return this.table.list;
    let list;
    try {
      const t = this.contents(nid);
      list = t ? this.tableList(t) : this.scanList(nid);
    } catch (err) {
      console.warn(`Folder table unreadable, scanning the index instead: ${err.message}`);
      list = this.scanList(nid);
    }
    this.table = { nid, list };
    return list;
  }

  tableList(t) {
    t.readIndex(); // so a damaged index is found here, where there is a fallback
    const complete = this.readsRows(t);
    return {
      count: t.count,
      nid: (i) => t.ids[i],
      date: (i) => { const r = t.row(i); return r ? asDate(r.get(P.received) ?? r.get(P.sent) ?? r.get(P.modified)) : null; },
      summary: (i) => {
        const row = complete ? t.row(i) : null;
        if (!row) return this.summary(t.ids[i]);
        const s = summarise(t.ids[i], row);
        // 4K-page OSTs keep something undocumented in the sender column, so ask the message.
        if (this.ndb.big) s.from = this.summary(t.ids[i]).from;
        return s;
      },
    };
  }

  /** Fallback for damaged folders: find messages through the node index. */
  scanList(folder) {
    const nids = [];
    const walk = (offset, depth) => {
      if (depth > 12) return;
      const p = this.ndb.page(offset);
      for (let i = 0; i < p.count; i++) {
        const o = i * p.entrySize;
        if (p.level) {
          walk(this.ndb.ansi ? p.dv.getUint32(o + 8, true) : p.dv.getUint32(o + 16, true) + p.dv.getUint32(o + 20, true) * 2 ** 32, depth + 1);
        } else if (nidType(p.keys[i]) === TYPE_MESSAGE && p.dv.getUint32(o + (this.ndb.ansi ? 12 : 24), true) === folder) {
          nids.push(p.keys[i]);
        }
      }
    };
    walk(this.ndb.nbtRoot, 0);
    return {
      count: nids.length,
      nid: (i) => nids[i],
      summary: (i) => this.summary(nids[i]),
      date: (i) => this.summary(nids[i]).date,
    };
  }

  summary(nid) {
    try {
      const node = this.ndb.node(nid);
      if (!node) throw new Error('missing');
      return summarise(nid, new PropertyContext(this.ndb, node, this.codepage));
    } catch {
      return { nid, subject: '(unreadable message)', from: '', to: '', date: null, size: 0, unread: false, attach: false, cls: '' };
    }
  }

  /**
   * Resolve a message reference { nid, path }, where path holds the attachment
   * nids to follow into messages attached to messages.
   */
  open(ref) {
    let node = this.ndb.node(ref.nid);
    if (!node) throw new Error('This message is missing from the file');
    let pc = new PropertyContext(this.ndb, node, this.codepage);
    for (const attNid of ref.path || []) {
      const att = this.attachmentProps(pc, attNid);
      const sub = this.objectNode(att);
      if (!sub) throw new Error('This attached message is missing from the file');
      pc = new PropertyContext(this.ndb, sub, pc.codepage);
    }
    return pc;
  }

  attachmentProps(pc, attNid) {
    const node = pc.heap.subnode(attNid);
    if (!node) throw new Error('This attachment is missing from the file');
    return new PropertyContext(this.ndb, node, pc.codepage);
  }

  /** Node behind an object-typed attachment (embedded message or OLE). */
  objectNode(att) {
    if (att.type(P.attachData) !== 0x0d) return null;
    const b = att.get(P.attachData);
    if (!b || b.length < 4) return null;
    return att.heap.subnode(new DataView(b.buffer, b.byteOffset, 4).getUint32(0, true));
  }

  subTable(pc, nid) {
    const node = pc.heap.subnode(nid);
    return node ? new TableContext(this.ndb, node, pc.codepage) : null;
  }

  attachments(pc) {
    const out = [];
    let t;
    try { t = this.subTable(pc, 0x671); } catch (err) { console.warn(`Attachment list: ${err.message}`); }
    for (let i = 0; i < (t?.count ?? 0); i++) {
      const nid = t.ids[i];
      try {
        const a = this.attachmentProps(pc, nid);
        const method = a.get(P.attachMethod) ?? 1;
        const message = method === 5;
        const name = a.string(P.attachLong) || a.string(P.attachShort) || a.string(P.name) || (message ? 'Attached message' : `attachment-${i + 1}`);
        const cid = a.string(P.attachCid).replace(/^<|>$/g, '');
        out.push({
          nid, name, message, cid,
          mime: a.string(P.attachMime) || 'application/octet-stream',
          size: message ? 0 : this.attachmentReader(a).size,
          stored: message || a.has(P.attachData),
          inline: !!cid && (a.get(P.attachHidden) === true || ((a.get(P.attachFlags) || 0) & 4) !== 0),
        });
      } catch (err) {
        out.push({ nid, name: `Unreadable attachment ${i + 1}`, message: false, cid: '', mime: '', size: 0, stored: false, inline: false });
      }
    }
    return out;
  }

  /** { size, read(start, end) } over attachment bytes, without loading them. */
  attachmentReader(att) {
    const object = this.objectNode(att);
    if (object) {
      const tree = this.ndb.dataTree(object.bidData);
      return { size: tree.length, read: (s, e) => tree.slice(s, e) };
    }
    const raw = att.raw(P.attachData);
    if (raw & 0x1f) {
      const tree = att.heap.tree(raw);
      if (tree) return { size: tree.length, read: (s, e) => tree.slice(s, e) };
    }
    return { size: att.size(P.attachData), read: (s, e) => att.range(P.attachData, s, e) };
  }

  /** { html, text } for a message; either may be empty. */
  body(pc) {
    let text = pc.string(P.body);
    let html = '';
    const h = pc.get(P.html);
    if (typeof h === 'string') html = h;
    else if (h?.length) html = decodeText(h, pc.get(P.htmlCodepage) || pc.codepage);
    if (!html && pc.has(P.rtf)) {
      try {
        const r = readRtf(decompressRtf(pc.get(P.rtf)));
        html = r.html || '';
        text = text || r.text || '';
      } catch (err) {
        console.warn(`RTF body: ${err.message}`);
      }
    }
    return { html, text };
  }

  recipients(pc) {
    const out = { to: [], cc: [], bcc: [] };
    let t;
    try { t = this.subTable(pc, 0x692); } catch (err) { console.warn(`Recipients: ${err.message}`); }
    for (let i = 0; i < (t?.count ?? 0); i++) {
      const r = t.row(i);
      if (!r) continue;
      const kind = { 1: 'to', 2: 'cc', 3: 'bcc' }[(r.get(0x0c15) ?? 1) & 0xf];
      if (kind) out[kind].push({ name: r.string(P.name), email: r.string(0x39fe) || r.string(0x3003) });
    }
    if (!t?.count) {
      const names = (id) => pc.string(id).split(';').map((s) => s.trim()).filter(Boolean).map((name) => ({ name, email: '' }));
      return { to: names(P.displayTo), cc: names(P.displayCc), bcc: names(P.displayBcc) };
    }
    return out;
  }

  sender(pc) {
    const headers = pc.string(P.headers);
    const pick = (name, addr, type, smtp) => {
      let email = pc.string(smtp) || pc.string(addr);
      if (!pc.string(smtp) && pc.string(type).toUpperCase() === 'EX') {
        email = headers.match(/^from:[^\r\n]*?(?:\r?\n[ \t][^\r\n]*?)?<([^<>\s]+@[^<>\s]+)>/im)?.[1] || email;
      }
      return { name: pc.string(name), email };
    };
    const from = pick(P.fromName, P.fromAddr, P.fromType, P.fromSmtp);
    const actual = pick(P.senderName, P.senderAddr, P.senderType, P.senderSmtp);
    if (!from.name && !from.email) return { from: actual, sentBy: null };
    const differs = actual.email && from.email && actual.email.toLowerCase() !== from.email.toLowerCase();
    return { from, sentBy: differs ? actual : null };
  }

  date(ref) {
    const pc = this.open(ref);
    return asDate(pc.get(P.received) ?? pc.get(P.sent));
  }

  /** Rough size of a message, to decide where an export is assembled. */
  sizeHint(ref) {
    const pc = this.open(ref);
    return Math.max(pc.get(P.size) || 0, this.attachments(pc).reduce((n, a) => n + a.size, 0));
  }

  message(ref) {
    const pc = this.open(ref);
    return {
      ref,
      subject: cleanSubject(pc.string(P.subject)),
      cls: pc.string(P.cls),
      ...this.sender(pc),
      ...this.recipients(pc),
      sent: asDate(pc.get(P.sent)),
      received: asDate(pc.get(P.received)),
      messageId: pc.string(P.messageId),
      headers: pc.string(P.headers),
      ...this.body(pc),
      attachments: this.attachments(pc),
      details: this.details(pc),
    };
  }

  /** Extra fields for calendar items, contacts and tasks. */
  details(pc) {
    const cls = pc.string(P.cls).toLowerCase();
    const out = [];
    const add = (label, value) => { if (value !== undefined && value !== null && value !== '') out.push({ label, value }); };
    const when = (label, ms) => { if (typeof ms === 'number') out.push({ label, date: ms }); };
    const named = (guid, id) => pc.get(this.namedId(guid, id));
    if (cls.startsWith('ipm.appointment') || cls.startsWith('ipm.schedule')) {
      when('Starts', named(APPOINTMENT, 0x820d));
      when('Ends', named(APPOINTMENT, 0x820e));
      add('Location', named(APPOINTMENT, 0x8208));
    } else if (cls.startsWith('ipm.contact')) {
      add('Name', pc.string(P.name));
      add('Job title', pc.string(0x3a17));
      add('Company', pc.string(0x3a16));
      for (const id of [0x8083, 0x8093, 0x80a3]) add('Email', named(ADDRESS, id));
      add('Mobile', pc.string(0x3a1c));
      add('Business phone', pc.string(0x3a08));
      add('Home phone', pc.string(0x3a09));
      add('Address', pc.string(0x3a15));
    } else if (cls.startsWith('ipm.task')) {
      when('Due', named(TASK, 0x8105));
      when('Starts', named(TASK, 0x8104));
    }
    return out;
  }

  /** Property id a file assigned to a named property, or -1. */
  namedId(guidStart, id) {
    if (!this.names) {
      this.names = new Map();
      try {
        const pc = new PropertyContext(this.ndb, this.ndb.node(NAME_MAP));
        const guids = pc.get(0x0002) || new Uint8Array(0);
        const entries = pc.get(0x0003) || new Uint8Array(0);
        const g = new DataView(guids.buffer, guids.byteOffset, guids.byteLength);
        const e = new DataView(entries.buffer, entries.byteOffset, entries.byteLength);
        for (let o = 0; o + 8 <= entries.length; o += 8) {
          const kind = e.getUint16(o + 4, true);
          const at = ((kind >> 1) - 3) * 16;
          if (kind & 1 || at < 0 || at + 16 > guids.length) continue; // string-named or built-in set
          const key = `${g.getUint32(at, true).toString(16).padStart(8, '0')}:${e.getUint32(o, true)}`;
          this.names.set(key, 0x8000 + e.getUint16(o + 6, true));
        }
      } catch (err) {
        console.warn(`Named properties: ${err.message}`);
      }
    }
    return this.names.get(`${guidStart}:${id}`) ?? -1;
  }

  /** Plain text used for body search. */
  searchText(nid) {
    const pc = this.open({ nid });
    const { html, text } = this.body(pc);
    const r = this.recipients(pc);
    const people = [...r.to, ...r.cc, ...r.bcc].map((p) => `${p.name} ${p.email}`).join('\n');
    const s = this.sender(pc);
    const files = this.attachments(pc).map((a) => a.name).join('\n');
    return {
      from: `${s.from.name} ${s.from.email} ${s.sentBy ? `${s.sentBy.name} ${s.sentBy.email}` : ''}`,
      to: people,
      all: [text || htmlToText(html), files].join('\n'),
    };
  }
}

function numbers(r) {
  const flags = r.get(P.flags) ?? 1;
  return {
    date: asDate(r.get(P.received) ?? r.get(P.sent) ?? r.get(P.modified)),
    size: r.get(P.size) || 0,
    unread: !(flags & 1),
    attach: !!(flags & 0x10),
  };
}
Row.prototype.numbers = function () { return numbers(this); };

export function summarise(nid, r) {
  return {
    nid,
    ...numbers(r),
    subject: cleanSubject(r.string(P.subject)) || r.string(P.name),
    from: r.string(P.fromName) || r.string(P.senderName),
    to: r.string(P.displayTo),
    cls: r.string(P.cls),
  };
}

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
export function htmlToText(html) {
  return html
    .replace(/<!--[\s\S]*?-->|<(style|script|head)\b[\s\S]*?<\/\1\s*>/gi, ' ')
    .replace(/<\/?(?:p|div|br|tr|td|th|li|ul|ol|table|h[1-6]|hr|blockquote)\b[^>]*>/gi, '\n')
    .replace(/<[^>]*>/g, '')
    .replace(/&(?:#x([0-9a-f]+)|#(\d+)|([a-z]+));/gi, (all, hex, dec, name) => {
      if (name) return ENTITIES[name.toLowerCase()] ?? all;
      const code = hex ? parseInt(hex, 16) : Number(dec);
      return code <= 0x10ffff ? String.fromCodePoint(code) : all;
    })
    .replace(/[ \t\r\f\v\u00a0]+/g, ' ')
    .replace(/ ?\n[\n ]*/g, '\n')
    .trim();
}
