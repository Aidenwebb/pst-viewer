// Minimal synchronous zlib inflate. DecompressionStream is async-only, and
// block reads have to be synchronous. Only 4K-page OST files need this.

const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
const ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

const damaged = () => new Error('Damaged compressed block');

function tree(lengths) {
  const count = new Uint16Array(16);
  const symbol = new Uint16Array(lengths.length);
  for (const l of lengths) count[l]++;
  count[0] = 0;
  const offs = new Uint16Array(16);
  for (let i = 1; i < 16; i++) offs[i] = offs[i - 1] + count[i - 1];
  lengths.forEach((l, i) => { if (l) symbol[offs[l]++] = i; });
  return { count, symbol };
}

const FIXED_LIT = tree(Array.from({ length: 288 }, (_, i) => (i < 144 ? 8 : i < 256 ? 9 : i < 280 ? 7 : 8)));
const FIXED_DIST = tree(new Array(30).fill(5));

export function inflate(src, size) {
  const out = new Uint8Array(size);
  let pos = 2; // zlib header
  let n = 0;
  let bitBuf = 0;
  let bitCount = 0;

  const bits = (need) => {
    while (bitCount < need) {
      if (pos >= src.length) throw damaged();
      bitBuf |= src[pos++] << bitCount;
      bitCount += 8;
    }
    const v = bitBuf & ((1 << need) - 1);
    bitBuf >>>= need;
    bitCount -= need;
    return v;
  };
  const decode = ({ count, symbol }) => {
    let code = 0, first = 0, index = 0;
    for (let len = 1; len < 16; len++) {
      code |= bits(1);
      const c = count[len];
      if (code - c < first) return symbol[index + (code - first)];
      index += c;
      first = (first + c) << 1;
      code <<= 1;
    }
    throw damaged();
  };

  let last;
  do {
    last = bits(1);
    const type = bits(2);
    if (type === 3) throw damaged();
    if (type === 0) {
      bitBuf = 0;
      bitCount = 0;
      const len = src[pos] | (src[pos + 1] << 8);
      pos += 4;
      if (pos + len > src.length || n + len > size) throw damaged();
      out.set(src.subarray(pos, pos + len), n);
      pos += len;
      n += len;
      continue;
    }
    let lit = FIXED_LIT, dist = FIXED_DIST;
    if (type === 2) {
      const nlen = bits(5) + 257, ndist = bits(5) + 1, ncode = bits(4) + 4;
      const lengths = new Array(19).fill(0);
      for (let i = 0; i < ncode; i++) lengths[ORDER[i]] = bits(3);
      const lenTree = tree(lengths);
      const all = [];
      while (all.length < nlen + ndist) {
        const sym = decode(lenTree);
        if (sym < 16) {
          all.push(sym);
        } else {
          if (sym === 16 && !all.length) throw damaged();
          const value = sym === 16 ? all[all.length - 1] : 0;
          let rep = sym === 16 ? 3 + bits(2) : sym === 17 ? 3 + bits(3) : 11 + bits(7);
          while (rep--) all.push(value);
        }
      }
      lit = tree(all.slice(0, nlen));
      dist = tree(all.slice(nlen, nlen + ndist));
    }
    for (;;) {
      const sym = decode(lit);
      if (sym === 256) break;
      if (sym < 256) {
        if (n >= size) throw damaged();
        out[n++] = sym;
        continue;
      }
      if (sym > 285) throw damaged();
      const len = LEN_BASE[sym - 257] + bits(LEN_EXTRA[sym - 257]);
      const ds = decode(dist);
      if (ds > 29) throw damaged();
      const d = DIST_BASE[ds] + bits(DIST_EXTRA[ds]);
      if (d > n || n + len > size) throw damaged();
      for (let i = 0; i < len; i++, n++) out[n] = out[n - d];
    }
  } while (!last);
  return n === size ? out : out.subarray(0, n);
}
