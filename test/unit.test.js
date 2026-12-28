import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { deflateSync } from 'node:zlib';
import { base64Lines, encodeWord, writeEml, writeMbox } from '../src/pst/eml.js';
import { FolderIndex } from '../src/pst/folder-index.js';
import { inflate } from '../src/pst/inflate.js';
import { LRU } from '../src/pst/io.js';
import { matches, parseQuery } from '../src/pst/query.js';
import { DICTIONARY, decompressRtf, readRtf } from '../src/pst/rtf.js';
import { PstStore, htmlToText } from '../src/pst/store.js';
import { nodeSource } from './node-source.js';

const COUNT = 1500;
let dir, source, store, inbox;
before(() => {
  dir = mkdtempSync(join(tmpdir(), 'pst-viewer-'));
  const path = join(dir, 'made.pst');
  execFileSync(process.execPath, [fileURLToPath(new URL('make-pst.js', import.meta.url)), path, String(COUNT), '9', '1']);
  source = nodeSource(path);
  store = new PstStore(source);
  inbox = store.folders().children[0].children.find((f) => f.name === 'Inbox');
});
after(() => { source.close(); rmSync(dir, { recursive: true }); });

test('folders and every row of a table that spans many blocks', () => {
  assert.equal(inbox.count, COUNT);
  const list = store.openFolder(inbox.nid);
  assert.equal(list.count, COUNT);
  for (let i = 0; i < COUNT; i++) {
    const s = list.summary(i);
    assert.ok(s.subject.endsWith(` ${i + 1}`), s.subject);
    assert.equal(list.date(i), Date.UTC(2015, 0, 5, 9) + i * 5_400_000);
  }
});

test('message body and non-ASCII names', () => {
  const m = store.message({ nid: store.openFolder(inbox.nid).nid(2) });
  assert.match(m.text, /Reference MSG000002/);
  assert.equal(m.from.name, 'Us\u00ebr Three');
});

test('attachment ranges match the full contents', () => {
  const ref = { nid: store.openFolder(inbox.nid).nid(0) };
  const [a] = store.message(ref).attachments;
  const r = store.attachmentReader(store.attachmentProps(store.open(ref), a.nid));
  assert.equal(r.size, 9 * 1048576);
  const whole = r.read(0, r.size);
  for (const [s, e] of [[0, 1], [8175, 8177], [8176 * 1021 - 3, 8176 * 1021 + 3], [r.size - 5, r.size]]) {
    assert.deepEqual(r.read(s, e), whole.slice(s, e));
  }
});

test('a damaged folder table falls back to the message index', () => {
  const broken = new PstStore(source);
  const original = broken.ndb.node.bind(broken.ndb);
  broken.ndb.node = (nid) => (nid === inbox.nid + 12 ? { nid, bidData: 0, bidSub: 0 } : original(nid));
  const list = broken.openFolder(inbox.nid);
  assert.equal(list.count, COUNT);
  assert.match(list.summary(7).subject, / 8$/);
});

test('non-PST files are refused', () => {
  assert.throws(() => new PstStore({ size: 1000, read: (s, e) => new Uint8Array(e - s) }), /not a PST/);
});

test('inflate agrees with zlib', () => {
  const text = Buffer.from('to be or not to be, that is the question. '.repeat(900));
  for (const input of [Buffer.alloc(0), Buffer.from('a'), text, randomBytes(30000), Buffer.concat([text, randomBytes(9000), text])]) {
    for (const level of [0, 1, 6, 9]) {
      assert.deepEqual(Buffer.from(inflate(deflateSync(input, { level }), input.length)), input);
    }
  }
  assert.throws(() => inflate(deflateSync(text).subarray(0, 60), text.length), /Damaged/);
});

test('LRU stays within its weight', () => {
  const lru = new LRU(100, (v) => v.length);
  for (let i = 0; i < 50; i++) lru.set(i, 'x'.repeat(10));
  assert.equal(lru.map.size, 10);
  assert.equal(lru.weight, 100);
});

test('compressed RTF example from MS-OXRTFCP', () => {
  assert.equal(DICTIONARY.length, 207);
  const hex = '2d0000002b0000004c5a4675f1c5c7a703000a007263706731323542320af32068656c090020627705b06c647d0a800fa0';
  assert.equal(decompressRtf(Uint8Array.from(Buffer.from(hex, 'hex'))), '{\\rtf1\\ansi\\ansicpg1252\\pard hello world}\r\n');
});

test('HTML hidden in RTF, and plain RTF text', () => {
  const rtf = '{\\rtf1\\ansi\\ansicpg1252\\fromhtml1 {\\fonttbl{\\f0 Arial;}}{\\*\\htmltag64 <p>}\\htmlrtf {\\htmlrtf0 caf\\\'e9 \\u8364? 5{\\*\\htmltag84 <b>}x{\\*\\htmltag92 </b>}\\htmlrtf }\\htmlrtf0{\\*\\htmltag72 </p>}}';
  assert.equal(readRtf(rtf).html, '<p>caf\u00e9 \u20ac 5<b>x</b></p>');
  assert.equal(readRtf('{\\rtf1\\ansi{\\fonttbl{\\f0 Arial;}}{\\*\\generator Word;}One\\par Two \\{x\\}}').text, 'One\nTwo {x}');
});

test('search syntax', () => {
  const s = { subject: 'Meeting notes', from: 'User Four', to: 'User Seven', date: Date.UTC(2024, 4, 2), attach: true };
  const hit = (q, deep) => matches(parseQuery(q), s, deep);
  assert.ok(hit('meeting from:four has:attachment after:2024-05-01 before:2024-05-03'));
  assert.ok(hit('"meeting notes"'));
  assert.ok(!hit('"notes meeting"'));
  assert.ok(!hit('from:seven'));
  assert.ok(!hit('agenda'));
  assert.ok(hit('agenda meeting', () => ({ from: '', to: '', all: 'the AGENDA' })));
  assert.ok(hit('from:user4@example.com', () => ({ from: 'user4@example.com', to: '', all: '' })));
  assert.throws(() => parseQuery('after:yesterday'), /YYYY-MM-DD/);
});

test('EML export carries headers, body and attachment bytes', () => {
  const ref = { nid: store.openFolder(inbox.nid).nid(0) };
  const parts = [];
  writeEml(store, ref, (b) => parts.push(Buffer.from(b)));
  const eml = Buffer.concat(parts).toString('latin1');
  assert.match(eml, /^From: "User One" <user1@example\.com>\r\n/);
  assert.match(eml, /\r\nDate: Mon, 05 Jan 2015 08:59:00 \+0000\r\n/);
  const encoded = eml.slice(eml.indexOf("filename*=utf-8''attachment-1.bin")).split('\r\n\r\n')[1];
  const r = store.attachmentReader(store.attachmentProps(store.open(ref), store.message(ref).attachments[0].nid));
  assert.ok(Buffer.from(encoded.split('--=_pst')[0], 'base64').equals(Buffer.from(r.read(0, r.size))));
  assert.ok(eml.split('\r\n').every((l) => l.length <= 998));
});

test('MBOX entries start with a From line', async () => {
  const parts = [];
  writeMbox(store, { nid: store.openFolder(inbox.nid).nid(3) }, (b) => parts.push(b));
  const text = await new Blob(parts).text();
  assert.match(text, /^From MAILER-DAEMON Mon Jan {2}5 13:30:00 2015\r\nFrom: /);
});

test('header encoding and base64 line lengths', () => {
  assert.equal(encodeWord('plain'), 'plain');
  assert.equal(encodeWord('a\r\nBcc: x'), 'a Bcc: x');
  const word = encodeWord('\u00e9'.repeat(60));
  assert.ok(word.split('\r\n ').every((w) => w.length <= 75));
  assert.equal(word.split('\r\n ').map((w) => Buffer.from(w.slice(10, -2), 'base64').toString()).join(''), '\u00e9'.repeat(60));
  for (const n of [0, 1, 2, 3, 56, 57, 58, 171, 200]) {
    const b = randomBytes(n);
    const out = Buffer.from(base64Lines(b)).toString();
    assert.ok(Buffer.from(out, 'base64').equals(b));
    assert.ok(out.split('\r\n').every((l) => l.length <= 76));
  }
});

test('HTML to text', () => {
  assert.equal(htmlToText('<head><style>p{}</style></head><p>A&amp;B &#8364;</p><p>two<br>three</p>'), 'A&B \u20ac\ntwo\nthree');
});

test('the folder index matches row-by-row reading, and survives saving', async () => {
  const index = new FolderIndex(store, inbox.nid);
  await index.readNumbers(async () => {});
  await index.readText(async () => {}, [5, 900]); // a few rows first, as when scrolling
  assert.match(index.summary(900).subject, / 901$/);
  await index.readText(async () => {});
  const list = store.openFolder(inbox.nid);
  const copy = new FolderIndex(store, inbox.nid);
  assert.ok(copy.restore(index.serialise()));
  for (let i = 0; i < COUNT; i++) {
    const { cls, ...expected } = list.summary(i);
    assert.deepEqual(index.summary(i), expected);
    assert.deepEqual(copy.summary(i), expected);
  }
  assert.ok(!copy.restore('{"v":1'));
});

test('the preview shows the last-added rows', async () => {
  const rows = await new FolderIndex(store, inbox.nid).preview(10, async () => {});
  assert.equal(rows.length, 10);
  assert.match(rows[0].subject, new RegExp(` ${COUNT}$`));
});

test('a damaged folder table still gives an index', async () => {
  const broken = new PstStore(source);
  const original = broken.ndb.node.bind(broken.ndb);
  broken.ndb.node = (nid) => (nid === inbox.nid + 12 ? { nid, bidData: 0, bidSub: 0 } : original(nid));
  const index = new FolderIndex(broken, inbox.nid);
  await index.readNumbers(async () => {});
  await index.readText(async () => {});
  assert.equal(index.count, COUNT);
  assert.match(index.summary(7).subject, / 8$/);
});

test('reading a few rows can overlap the full pass', async () => {
  const index = new FolderIndex(store, inbox.nid);
  await index.readNumbers(async () => {});
  const slow = index.readText(() => new Promise((r) => setTimeout(r, 30)), [3, COUNT - 1]);
  await index.readText(async () => {});
  await slow;
  assert.match(index.summary(3).subject, / 4$/);
  assert.match(index.summary(COUNT - 1).subject, new RegExp(` ${COUNT}$`));
});

test('one damaged block costs speed, not messages', async () => {
  for (const part of ['matrix', 'heap']) {
    const broken = new PstStore(source);
    const original = broken.contents.bind(broken);
    broken.contents = (nid) => {
      const t = original(nid);
      const tree = part === 'matrix' ? t.matrix : t.heap.data;
      const load = tree.load.bind(tree);
      let calls = 0;
      tree.load = (numbers, visit, tick) => (part === 'heap' && !calls++ ? load(numbers, visit, tick) : load(numbers, (i, d) => { if (i === 1) throw new Error('Damaged file'); visit(i, d); }, tick));
      return t;
    };
    const index = new FolderIndex(broken, inbox.nid);
    await index.readNumbers(async () => {});
    await index.readText(async () => {});
    for (const i of [0, 40, 700, COUNT - 1]) assert.match(index.summary(i).subject, new RegExp(` ${i + 1}$`), part);
  }
});
