// One worker per open file. Requests are { id, op, args }; replies are
// { id, result } or { id, error }, with { id, progress } in between for long jobs.
// { event } messages report background work.
import { openCache } from './cache.js';
import { openOutput } from './output.js';
import { FolderIndex } from './pst/folder-index.js';
import { fileSource } from './pst/io.js';
import { PstStore } from './pst/store.js';
import { writeEml, writeMbox } from './pst/eml.js';
import { matches, parseQuery } from './pst/query.js';

const ATTACHMENT_CHUNK = 4 * 1024 * 1024;
const YIELD_EVERY = 40; // ms of work between checks for new messages
const MEMORY_ROWS = 120_000; // rows of folder lists kept in memory
const CACHE_ROWS = 300_000; // larger folders are not saved
const PREVIEW = 25;
const SEARCH_BATCH = 200;

let store;
let file;
let cache = null;
let temp; // folder name for large output
let session = 0; // increments when the file is re-read, which stops older work
let listing = null; // { index, order }
let viewing = null; // nid of the folder on screen
let held = false; // the person is waiting for something, here or in another file
let urgent = 0; // requests in this worker waiting for a folder list
let busy = 0; // short requests that even the folder on screen gives way to
const indexes = new Map(); // nid -> FolderIndex with promises attached
const cancelled = new Set();
const collator = new Intl.Collator(undefined, { sensitivity: 'base', numeric: true });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const stopped = () => new Error('cancelled');

/** Lets the worker answer other requests during a long job. */
function pacer(id) {
  let last = performance.now();
  return async (onYield) => {
    if (performance.now() - last < YIELD_EVERY) return;
    onYield?.();
    await sleep(0);
    last = performance.now();
    if (cancelled.has(id)) throw stopped();
  };
}

// Folder lists

/** Start or join the reading of a folder's list. */
function indexOf(nid) {
  const known = indexes.get(nid);
  if (known) {
    indexes.delete(nid);
    indexes.set(nid, known);
    return known;
  }
  const index = new FolderIndex(store, nid);
  const mine = session;
  index.waiting = 0;
  let last = performance.now();
  // Background reading steps aside for anything the person is waiting for.
  const tick = async () => {
    if (performance.now() - last >= YIELD_EVERY) { await sleep(0); last = performance.now(); }
    const yields = () => busy || (!index.waiting && (held || urgent || (viewing !== nid && viewing !== null && indexes.get(viewing) && !indexes.get(viewing).complete)));
    while (mine === session && yields()) await sleep(20);
    if (mine !== session) throw stopped();
  };
  index.numbers = (async () => {
    const saved = await cache?.read(nid);
    if (saved && index.restore(saved)) return;
    await index.readNumbers(tick);
  })();
  index.text = index.numbers.then(async () => {
    if (index.complete) return;
    await index.readText(tick);
    if (index.count <= CACHE_ROWS) await cache?.write(nid, index.serialise());
    trim();
  });
  index.text.catch(() => { if (indexes.get(nid) === index) indexes.delete(nid); }); // allow a retry
  indexes.set(nid, index);
  return index;
}

function trim() {
  let rows = 0;
  for (const i of indexes.values()) rows += i.count;
  for (const [nid, i] of indexes) {
    if (rows <= MEMORY_ROWS) break;
    if (nid === viewing || i === listing?.index || !i.complete || i.waiting) continue;
    indexes.delete(nid);
    rows -= i.count;
  }
}

/** Wait for part of a folder's list, moving it to the front of the queue. */
async function need(nid, part, id) {
  const index = indexOf(nid);
  index.waiting++;
  urgent++;
  try {
    let done = false;
    const work = index[part].finally(() => { done = true; });
    work.catch(() => {});
    while (!done) {
      await Promise.race([work, sleep(100)]);
      if (cancelled.has(id)) throw stopped();
    }
    await work;
    return index;
  } finally {
    index.waiting--;
    urgent--;
  }
}

/** Read every folder's list once, smallest first, so later visits are instant. */
async function prepare(folders) {
  const mine = session;
  const queue = folders.filter((f) => f.count && f.count <= CACHE_ROWS).sort((a, b) => a.count - b.count).map((f) => f.nid);
  const left = new Set(queue.filter((nid) => !cache.has(nid)));
  const report = () => postMessage({ event: 'preparing', done: queue.length - left.size, total: queue.length });
  report();
  while (left.size && mine === session && cache) {
    // One file at a time: two would fight over the same drive.
    await navigator.locks.request('pst-viewer-prepare', async () => {
      if (mine !== session || !cache) return;
      const nid = left.has(viewing) ? viewing : left.values().next().value;
      left.delete(nid);
      try { await indexOf(nid).text; } catch (err) { if (mine === session) console.warn(`Preparing a folder: ${err.message}`); }
    });
    if (mine === session) report();
  }
}

// Requests

/** Run `fill(emit)` into a file, tidying up if it fails or is cancelled. */
async function output(expected, type, fill) {
  const out = await openOutput(temp, expected);
  try {
    await fill(out.emit);
    return await out.finish(type);
  } catch (err) {
    await out.discard();
    throw err;
  }
}

const flatten = (folder) => folder.children.flatMap((f) => [f, ...flatten(f)]);

const ops = {
  async open({ file: f, codepage, dir }) {
    session++;
    temp = dir;
    file = f;
    listing = null;
    viewing = null;
    indexes.clear();
    store = new PstStore(fileSource(f), codepage);
    cache = await openCache(f, codepage);
    let tree = null;
    try { tree = JSON.parse(await cache?.read('tree') ?? 'null'); } catch { /* read it again */ }
    if (!tree) {
      tree = store.folders();
      await cache?.write('tree', JSON.stringify(tree));
    }
    if (cache) prepare(flatten(tree)).catch((err) => console.warn(err.message));
    return { tree, format: store.format, ansi: store.ndb.ansi, size: f.size };
  },

  async list({ folder, count, sort, descending }, id, progress) {
    viewing = folder;
    if (sort === 'date' && descending && count > 200 && !indexes.get(folder)?.complete && !cache?.has(folder)) {
      try { progress({ preview: await new FolderIndex(store, folder).preview(PREVIEW, pacer(id)) }); } catch (err) { if (err.message === 'cancelled') throw err; }
    }
    const byText = sort === 'from' || sort === 'subject';
    const index = await need(folder, byText ? 'text' : 'numbers', id);
    const order = Uint32Array.from({ length: index.count }, (_, i) => i);
    const direction = descending ? -1 : 1;
    if (byText) {
      const keys = index[sort];
      order.sort((a, b) => direction * collator.compare(keys[a], keys[b]) || a - b);
    } else {
      const keys = sort === 'date' ? index.dates.map((d) => (Number.isNaN(d) ? -Infinity : d)) : index.sizes;
      order.sort((a, b) => (keys[a] === keys[b] ? a - b : keys[a] < keys[b] ? -direction : direction));
    }
    listing = { index, order };
    trim();
    return { count: index.count };
  },

  /** Resolves once a folder's senders and subjects are all read. */
  async ready({ folder }, id) { await need(folder, 'text', id); },

  forget() { cache = null; },

  async rows({ start, end }, id) {
    const { index, order } = listing;
    const wanted = [...order.subarray(start, end)];
    if (!index.complete) await index.readText(pacer(id), wanted);
    return wanted.map((i) => index.summary(i));
  },

  /** Where a message sits in the current order, or -1. */
  position: ({ nid }) => listing.order.findIndex((i) => listing.index.nids[i] === nid),

  message: ({ ref }) => store.message(ref),

  attachment({ ref, nid, mime }, id) {
    const reader = store.attachmentReader(store.attachmentProps(store.open(ref), nid));
    const tick = pacer(id);
    return output(reader.size, mime, async (emit) => {
      for (let at = 0; at < reader.size; at += ATTACHMENT_CHUNK) {
        emit(reader.read(at, Math.min(at + ATTACHMENT_CHUNK, reader.size)));
        await tick();
      }
    });
  },

  eml: ({ ref }) => output(store.sizeHint(ref), 'message/rfc822', (emit) => writeEml(store, ref, emit)),

  /** Export the open folder, or an explicit list of message nids. */
  async mbox({ nids }, id, progress) {
    const tick = pacer(id);
    const { index, order } = listing || {};
    const total = nids ? nids.length : order.length;
    let skipped = 0;
    const blob = await output(Infinity, 'application/mbox', async (emit) => {
      for (let i = 0; i < total; i++) {
        try {
          writeMbox(store, { nid: nids ? nids[i] : index.nids[order[i]] }, emit);
        } catch (err) {
          if (/disk space/.test(err.message)) throw err;
          skipped++;
        }
        await tick(() => progress({ done: i + 1, total }));
      }
    });
    return { blob, total, skipped };
  },

  /** Stream matches. `folders` limits the search; bodies are read only if asked. */
  async search({ query, folders, deep, limit }, id, progress) {
    const q = parseQuery(query);
    const tick = pacer(id);
    let batch = [], scanned = 0, found = 0, unreadable = 0;
    const total = folders.reduce((n, f) => n + f.count, 0);
    const send = () => { progress({ batch, scanned, total }); batch = []; };
    const add = (s, f) => { batch.push({ ...s, folder: f.name }); found++; };
    send();
    for (const f of folders) {
      let index;
      try {
        index = await need(f.nid, 'text', id);
      } catch (err) {
        if (err.message === 'cancelled') throw err;
        console.warn(`Skipped a folder: ${err.message}`);
        continue;
      }
      for (let from = 0; from < index.count; from += SEARCH_BATCH) {
        const unsure = [];
        const to = Math.min(index.count, from + SEARCH_BATCH);
        for (let i = from; i < to; i++) {
          const s = index.summary(i);
          let needsText = false;
          if (matches(q, s, deep ? () => { needsText = true; return { from: '', to: '', all: '' }; } : null)) add(s, f);
          else if (needsText) unsure.push(s);
        }
        if (unsure.length) await store.warm(unsure.map((s) => s.nid), true, tick);
        for (const s of unsure) {
          try {
            if (matches(q, s, () => store.searchText(s.nid))) add(s, f);
          } catch {
            unreadable++;
          }
          await tick(send);
        }
        scanned += to - from;
        if (found >= limit) { batch.length -= found - limit; send(); return { scanned, found: limit, unreadable, capped: true }; }
        await tick(send);
      }
    }
    send();
    return { scanned, found, unreadable, capped: false };
  },
};

function explain(err) {
  if (err?.name === 'NotReadableError' || err?.name === 'NotFoundError') {
    return `${file?.name ?? 'The file'} can no longer be read. If Outlook has it open, close Outlook, then open the file here again.`;
  }
  return err?.message || String(err);
}

onmessage = async ({ data: { id, op, args } }) => {
  if (op === 'cancel') { cancelled.add(args.id); return; }
  if (op === 'hold') { held = args.on; return; }
  const quick = op === 'rows' || op === 'message' || op === 'attachment' || op === 'eml';
  if (quick) busy++;
  try {
    const result = await ops[op](args, id, (progress) => postMessage({ id, progress }));
    postMessage({ id, result });
  } catch (err) {
    postMessage({ id, error: explain(err) });
  }
  if (quick) busy--;
  cancelled.delete(id);
};
