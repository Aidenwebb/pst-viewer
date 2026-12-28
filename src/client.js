// Main-thread handle on one open file and its worker.

const entry = new URL('./worker.js', import.meta.url).href;

// While any file is being read for the person, every worker pauses its
// background work: open files often share one drive.
const everyone = new Set();
let active = 0;
let release;
function hold(change) {
  active += change;
  clearTimeout(release);
  const tell = (on) => everyone.forEach((c) => c.worker.postMessage({ op: 'hold', args: { on } }));
  if (change > 0 && active === 1) tell(true);
  if (!active) release = setTimeout(() => tell(false), 250);
}

export class PstClient {
  constructor(file, dir) {
    this.dir = dir;
    this.file = file;
    this.name = file.name;
    this.pending = new Map();
    this.nextId = 1;
    // Started through a blob: URL so the worker inherits this page's security
    // policy, including the block on network requests. A worker loaded straight
    // from its own URL would not.
    const url = URL.createObjectURL(new Blob([`import ${JSON.stringify(entry)};`], { type: 'text/javascript' }));
    this.worker = new Worker(url, { type: 'module' });
    this.worker.onmessage = ({ data }) => {
      if (data.event) { this.onEvent?.(data); return; }
      const p = this.pending.get(data.id);
      if (!p) return;
      if (data.progress) { p.onProgress?.(data.progress); return; }
      this.settle(data.id);
      if (data.error !== undefined) p.reject(new Error(data.error));
      else p.resolve(data.result);
    };
    this.worker.onerror = (e) => {
      for (const [id, p] of [...this.pending]) { this.settle(id); p.reject(new Error(e.message || 'The file reader stopped unexpectedly')); }
    };
    everyone.add(this);
    if (active) this.worker.postMessage({ op: 'hold', args: { on: true } });
  }

  settle(id) {
    if (this.pending.delete(id)) hold(-1);
  }

  /** Returns a promise with a cancel() method. */
  call(op, args = {}, onProgress) {
    const id = this.nextId++;
    const promise = new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject, onProgress });
      hold(1);
      this.worker.postMessage({ id, op, args });
    });
    promise.cancel = () => this.worker.postMessage({ op: 'cancel', args: { id } });
    return promise;
  }

  async open(codepage) {
    Object.assign(this, await this.call('open', { file: this.file, codepage, dir: this.dir }));
    this.codepage = codepage;
    return this;
  }

  close() {
    this.worker.terminate();
    everyone.delete(this);
    for (const id of [...this.pending.keys()]) this.settle(id);
  }
}
