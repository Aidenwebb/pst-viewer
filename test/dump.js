// Print a file's folders and messages: node test/dump.js <file.pst> [codepage]
import { PstStore } from '../src/pst/store.js';
import { nodeSource } from './node-source.js';

const store = new PstStore(nodeSource(process.argv[2]), Number(process.argv[3]) || undefined);
console.log(store.format);
const visit = (f, depth) => {
  const list = store.openFolder(f.nid);
  console.log(`${'  '.repeat(depth)}${f.name || '/'} (${list.count})`);
  for (let i = 0; i < Math.min(list.count, 20); i++) {
    const m = store.message({ nid: list.nid(i) });
    console.log(`${'  '.repeat(depth + 1)}- ${JSON.stringify({ subject: m.subject, cls: m.cls, from: m.from, to: m.to.length, text: m.text.slice(0, 40), html: m.html.length, att: m.attachments.map((a) => `${a.name}:${a.size}`), details: m.details }).slice(0, 420)}`);
  }
  f.children.forEach((c) => visit(c, depth + 1));
};
visit(store.folders(), 0);
