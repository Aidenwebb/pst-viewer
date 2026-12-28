// Random access over a file, holding only a small LRU of chunks in memory.
// `source` is { size, read(start, end) -> Uint8Array }, synchronous.

const CHUNK = 64 * 1024;
const JOIN = 256 * 1024; // reading through a gap this size beats jumping over it
const RUN = 4 * 1024 * 1024;

/** Wrap a browser File. FileReaderSync exists only inside workers. */
export function fileSource(file) {
  const reader = new FileReaderSync();
  return {
    size: file.size,
    read: (start, end) => new Uint8Array(reader.readAsArrayBuffer(file.slice(start, end))),
  };
}

export class LRU {
  /** Evicts oldest entries once the summed weight passes maxWeight. */
  constructor(maxWeight, weigh = () => 1) {
    this.max = maxWeight;
    this.weigh = weigh;
    this.weight = 0;
    this.map = new Map();
  }
  get(key) {
    const value = this.map.get(key);
    if (value !== undefined) {
      this.map.delete(key);
      this.map.set(key, value);
    }
    return value;
  }
  set(key, value) {
    const old = this.map.get(key);
    if (old !== undefined) {
      this.weight -= this.weigh(old);
      this.map.delete(key);
    }
    this.map.set(key, value);
    this.weight += this.weigh(value);
    for (const [k, v] of this.map) {
      if (this.weight <= this.max || k === key) break;
      this.map.delete(k);
      this.weight -= this.weigh(v);
    }
    return value;
  }
}

export class Disk {
  constructor(source, cacheBytes = 4 * 1024 * 1024) {
    this.source = source;
    this.size = source.size;
    this.chunks = new LRU(cacheBytes, (c) => c.length);
    this.bytesRead = 0;
  }
  chunk(index) {
    let c = this.chunks.get(index);
    if (!c) {
      const start = index * CHUNK;
      c = this.source.read(start, Math.min(start + CHUNK, this.size));
      this.bytesRead += c.length;
      this.chunks.set(index, c);
    }
    return c;
  }
  /**
   * Read many { offset, length } ranges in disk order, joining near neighbours
   * into one read. visit(range, bytes) gets bytes it may keep and modify.
   */
  async readMany(ranges, visit, tick) {
    const sorted = [...ranges].sort((a, b) => a.offset - b.offset);
    for (let i = 0; i < sorted.length;) {
      const start = sorted[i].offset;
      let end = start + sorted[i].length;
      let j = i + 1;
      while (j < sorted.length && sorted[j].offset - end <= JOIN && sorted[j].offset + sorted[j].length - start <= RUN) {
        end = Math.max(end, sorted[j].offset + sorted[j].length);
        j++;
      }
      if (!(start >= 0) || end > this.size) throw new Error('Damaged file: tried to read past the end');
      const run = this.source.read(start, end);
      this.bytesRead += run.length;
      if (run.length !== end - start) throw new Error('The file changed or became unreadable while open');
      for (; i < j; i++) visit(sorted[i], run.slice(sorted[i].offset - start, sorted[i].offset - start + sorted[i].length));
      await tick?.();
    }
  }
  /** Always returns a fresh copy, so callers may decode in place. */
  read(offset, length) {
    if (!(offset >= 0) || !(length >= 0) || offset + length > this.size) {
      throw new Error(`Damaged file: tried to read past the end (offset ${offset}, length ${length})`);
    }
    const out = new Uint8Array(length);
    let done = 0;
    while (done < length) {
      const pos = offset + done;
      const index = Math.floor(pos / CHUNK);
      const c = this.chunk(index);
      const from = pos - index * CHUNK;
      const n = Math.min(c.length - from, length - done);
      if (n <= 0) throw new Error('The file changed or became unreadable while open');
      out.set(c.subarray(from, from + n), done);
      done += n;
    }
    return out;
  }
}
