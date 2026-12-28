// Compare the fast folder index with row-by-row reading: node test/index-check.js <file.pst> [max rows]
import { FolderIndex } from '../src/pst/folder-index.js';
import { PstStore } from '../src/pst/store.js';
import { nodeSource } from './node-source.js';

console.warn = () => {};
const store = new PstStore(nodeSource(process.argv[2]));
const max = Number(process.argv[3]) || Infinity;
let folders = 0, rows = 0, different = 0;
const visit = async (f) => {
  if (f.count <= max) {
    const index = new FolderIndex(store, f.nid);
    await index.readNumbers(async () => {});
    await index.readText(async () => {});
    const list = store.openFolder(f.nid);
    folders++;
    if (list.count !== index.count) different++;
    for (let i = 0; i < list.count; i++) {
      const { cls, ...s } = list.summary(i);
      rows++;
      if (JSON.stringify(Object.entries(s).sort()) !== JSON.stringify(Object.entries(index.summary(i)).sort())) different++;
    }
  }
  for (const c of f.children) await visit(c);
};
await visit(store.folders());
console.log(`${folders} folders, ${rows} rows, ${different} different`);
process.exitCode = different ? 1 : 0;
