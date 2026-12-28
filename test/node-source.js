import { closeSync, openSync, readSync, statSync } from 'node:fs';

/** The same interface as fileSource(), backed by a file descriptor. */
export function nodeSource(path) {
  const fd = openSync(path, 'r');
  return {
    size: statSync(path).size,
    read(start, end) {
      const b = new Uint8Array(end - start);
      return b.subarray(0, readSync(fd, b, 0, b.length, start));
    },
    close: () => closeSync(fd),
  };
}
