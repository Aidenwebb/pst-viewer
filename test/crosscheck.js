// Cross-check every message against pst-extractor, an independent MIT parser.
// Usage: node test/crosscheck.js <file.pst>
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { PstStore } from '../src/pst/store.js';
import { nodeSource } from './node-source.js';

const require = createRequire(import.meta.url);
const { PSTFile } = require('pst-extractor');
const path = process.argv[2];
const sha = (b) => createHash('sha1').update(b).digest('hex');
console.error = () => {}; // pst-extractor is chatty

const theirs = new Map();
const walk = (folder) => {
  let subs = [];
  try { subs = folder.getSubFolders(); } catch { /* search folders have no subfolder table */ }
  subs.forEach(walk);
  if (folder.getNodeType() !== 2) return;
  folder.moveChildCursorTo(0);
  try {
    for (let m = folder.getNextChild(); m; m = folder.getNextChild()) theirs.set(m.descriptorNodeId.toNumber(), m);
  } catch (err) { console.log(`  reference parser gave up on "${folder.displayName}": ${err.message}`); }
};
walk(new PSTFile(path).getRootFolder());

const store = new PstStore(nodeSource(path));
let mine = 0, attachments = 0, bytes = 0;
const problems = [];
const check = (nid, what, a, b) => { if (a !== b) problems.push(`${nid} ${what}: ours=${JSON.stringify(a)?.slice(0, 90)} theirs=${JSON.stringify(b)?.slice(0, 90)}`); };

const visit = (folder) => {
  const list = store.openFolder(folder.nid);
  for (let i = 0; i < list.count; i++) {
    const nid = list.nid(i);
    const other = theirs.get(nid);
    mine++;
    if (!other) { problems.push(`${nid} only in ours: ${list.summary(i).subject}`); continue; }
    theirs.delete(nid);
    const s = list.summary(i);
    const m = store.message({ nid });
    check(nid, 'list subject', s.subject, m.subject || s.subject);
    check(nid, 'list sender', s.from, other.sentRepresentingName || other.senderName);
    check(nid, 'list recipients', s.to, other.displayTo);
    check(nid, 'list date', s.date, m.received ?? m.sent ?? s.date);
    check(nid, 'subject', m.subject, other.subject);
    check(nid, 'class', m.cls, other.messageClass);
    check(nid, 'sent', m.sent, other.clientSubmitTime?.getTime() ?? null);
    check(nid, 'received', m.received, other.messageDeliveryTime?.getTime() ?? null);
    check(nid, 'recipients', m.to.length + m.cc.length + m.bcc.length, other.numberOfRecipients || m.to.length + m.cc.length + m.bcc.length);
    if (other.body) check(nid, 'body', m.text, other.body.replace(/\0+$/, ''));
    if (other.bodyHTML) check(nid, 'html length', m.html.length > 0, true);
    check(nid, 'attachments', m.attachments.length, other.numberOfAttachments);
    const oursSha = [], theirsSha = []; // compared as sets, since the two list attachments in different orders
    m.attachments.forEach((a, n) => {
      attachments++;
      const o = other.getAttachment(n);
      if (a.message) { check(nid, 'embedded', store.message({ nid, path: [a.nid] }).subject, o.embeddedPSTMessage?.subject); return; }
      const r = store.attachmentReader(store.attachmentProps(store.open({ nid }), a.nid));
      const stream = o.fileInputStream;
      if (!stream) return;
      const b = Buffer.alloc(stream.length.toNumber());
      stream.readCompletely(b);
      bytes += b.length;
      oursSha.push(sha(r.read(0, r.size)));
      theirsSha.push(sha(b));
    });
    check(nid, 'attachment contents', oursSha.sort().join(), theirsSha.sort().join());
  }
  folder.children.forEach(visit);
};
const started = performance.now();
visit(store.folders());
for (const nid of theirs.keys()) problems.push(`${nid} only in theirs`);
console.log(`${path.split(/[\\/]/).pop()} [${store.format}]: ${mine} messages, ${attachments} attachments (${bytes} bytes), ${problems.length} differences, ${Math.round(performance.now() - started)} ms`);
for (const p of problems.slice(0, 12)) console.log('  ' + p);
process.exitCode = problems.length ? 1 : 0;
