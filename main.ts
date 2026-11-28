// png-squeeze: re-encode 1280x720 RGBA screenshots as the smallest lossless PNG.
//
// Pipeline per instance:
//   1. decode the stored input PNG to raw RGBA pixels;
//   2. analyse the image (unique colours, opacity, greyness, a single transparent key);
//   3. build every lossless form that can hold it (palette / grey / grey+alpha / RGB /
//      RGBA / tRNS-keyed), filter each form's rows several ways, and keep the smallest
//      finished file. The deflate step is pluggable: v1 screens with zlib and finishes
//      with the best zlib stream found; a stronger own deflater can take its place.
//
// Only Node builtins. Deterministic: every choice is a function of the pixels alone
// (work budgets count operations, never the clock).
import { inflateSync, deflateSync, constants } from 'node:zlib';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

// ---------------------------------------------------------------- PNG writing

const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

function crc32(bytes, start, end) {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

const SIGNATURE = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);

/** Assemble a PNG from [type, data] chunks with correct lengths and CRCs. */
function pngOf(chunks) {
  let size = SIGNATURE.length;
  for (const [, data] of chunks) size += 12 + data.length;
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  out.set(SIGNATURE, 0);
  let at = SIGNATURE.length;
  for (const [type, data] of chunks) {
    view.setUint32(at, data.length);
    for (let k = 0; k < 4; k++) out[at + 4 + k] = type.charCodeAt(k);
    out.set(data, at + 8);
    view.setUint32(at + 8 + data.length, crc32(out, at + 4, at + 8 + data.length));
    at += 12 + data.length;
  }
  return out;
}

function ihdrOf(width, height, colourType) {
  const d = new Uint8Array(13);
  const v = new DataView(d.buffer);
  v.setUint32(0, width);
  v.setUint32(4, height);
  d[8] = 8; // bit depth
  d[9] = colourType;
  return d;
}

// ---------------------------------------------------------------- PNG reading

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

/** Decode any PNG the contest reads into { width, height, rgba }. Throws on junk. */
function decodePng(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = SIGNATURE.length;
  let header = null;
  let palette = null;
  let trns = null;
  const idat = [];
  while (at < bytes.length) {
    const len = view.getUint32(at);
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    const data = bytes.subarray(at + 8, at + 8 + len);
    at += 12 + len;
    if (type === 'IHDR') {
      const dv = new DataView(data.buffer, data.byteOffset, 13);
      header = { width: dv.getUint32(0), height: dv.getUint32(4), colourType: data[9] };
    } else if (type === 'PLTE') palette = data;
    else if (type === 'tRNS') trns = data;
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') break;
  }
  const { width, height, colourType } = header;
  const bpp = CHANNELS[colourType];
  const stride = width * bpp;
  const raw = inflateSync(Buffer.concat(idat), { maxOutputLength: height * (stride + 1) + 1 });
  const samples = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const ft = raw[y * (stride + 1)];
    const src = y * (stride + 1) + 1;
    const o = y * stride;
    const p = o - stride;
    if (ft === 0) samples.set(raw.subarray(src, src + stride), o);
    else if (ft === 1) for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (i >= bpp ? samples[o + i - bpp] : 0);
    else if (ft === 2) for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (y > 0 ? samples[p + i] : 0);
    else if (ft === 3) for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (((i >= bpp ? samples[o + i - bpp] : 0) + (y > 0 ? samples[p + i] : 0)) >> 1);
    else for (let i = 0; i < stride; i++) {
      const a = i >= bpp ? samples[o + i - bpp] : 0;
      const b = y > 0 ? samples[p + i] : 0;
      const c = y > 0 && i >= bpp ? samples[p + i - bpp] : 0;
      samples[o + i] = raw[src + i] + paeth(a, b, c);
    }
  }
  const n = width * height;
  const rgba = new Uint8Array(n * 4);
  if (colourType === 6) rgba.set(samples);
  else if (colourType === 2) {
    const key = trns === null ? -1 : (trns[1] << 16) | (trns[3] << 8) | trns[5];
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 3, d += 4) {
      rgba[d] = samples[s]; rgba[d + 1] = samples[s + 1]; rgba[d + 2] = samples[s + 2];
      rgba[d + 3] = ((samples[s] << 16) | (samples[s + 1] << 8) | samples[s + 2]) === key ? 0 : 255;
    }
  } else if (colourType === 0) {
    const key = trns === null ? -1 : trns[1];
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const g = samples[i];
      rgba[d] = rgba[d + 1] = rgba[d + 2] = g;
      rgba[d + 3] = g === key ? 0 : 255;
    }
  } else if (colourType === 4) {
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 2, d += 4) {
      rgba[d] = rgba[d + 1] = rgba[d + 2] = samples[s];
      rgba[d + 3] = samples[s + 1];
    }
  } else {
    const entries = palette.length / 3;
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const e = samples[i];
      rgba[d] = palette[e * 3]; rgba[d + 1] = palette[e * 3 + 1]; rgba[d + 2] = palette[e * 3 + 2];
      rgba[d + 3] = trns !== null && e < trns.length ? trns[e] : 255;
    }
  }
  return { width, height, rgba };
}

// ---------------------------------------------------------------- image forms

function wordsOf(rgba) {
  const at = rgba.byteOffset % 4 === 0 ? rgba : rgba.slice();
  return new Uint32Array(at.buffer, at.byteOffset, rgba.length >>> 2);
}

/** { opaque, grey, colours|null }: colours (with counts) when the image holds at most 256 of them. */
function analyse(rgba) {
  const n = rgba.length >>> 2;
  const u32 = wordsOf(rgba);
  let opaque = true;
  let grey = true;
  const counts = new Map();
  let many = false;
  // A sample of the first pixels settles the <= 256-colour question whenever
  // it already holds more than 256 distinct colours: the full count is then
  // certainly over the limit too, and its Map work can be skipped. When the
  // sample stays within the limit the full count runs exactly as before.
  {
    const sample = new Set();
    const m = Math.min(n, 8192);
    for (let i = 0; i < m; i++) {
      sample.add(u32[i]);
      if (sample.size > 256) { many = true; break; }
    }
  }
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!many) {
      const c = u32[i];
      const k = counts.get(c);
      if (k === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(c, 1);
      } else counts.set(c, k + 1);
    }
  }
  const colours = many ? null : [...counts.keys()].map((c) => {
    const b = new Uint8Array(Uint32Array.of(c).buffer);
    return { rgba: [b[0], b[1], b[2], b[3]], word: c, count: counts.get(c) };
  });
  return { opaque, grey, colours };
}

/** The single fully-transparent value usable as a tRNS key, or null. */
function transparentKey(rgba, grey) {
  let key = -1;
  for (let d = 0; d < rgba.length; d += 4) {
    const a = rgba[d + 3];
    if (a === 255) continue;
    if (a !== 0) return null;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (key === -1) key = v;
    else if (key !== v) return null;
  }
  if (key === -1) return null;
  for (let d = 0; d < rgba.length; d += 4) {
    if (rgba[d + 3] !== 255) continue;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (v === key) return null;
  }
  return key;
}

function samplesOf(rgba, ct) {
  const n = rgba.length >>> 2;
  if (ct === 6) return rgba;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (ct === 0) out[s] = rgba[d];
    else if (ct === 4) { out[s] = rgba[d]; out[s + 1] = rgba[d + 3]; }
    else { out[s] = rgba[d]; out[s + 1] = rgba[d + 1]; out[s + 2] = rgba[d + 2]; }
  }
  return out;
}

/** Palette entries: transparent ones first (so tRNS stays short), then by `order`. */
function paletteOrder(colours, order, rgba) {
  const lum = (c) => 299 * c.rgba[0] + 587 * c.rgba[1] + 114 * c.rgba[2];
  const arr = [...colours];
  if (order === 'first') {
    const seen = new Map(arr.map((c) => [c.word, -1]));
    const u32 = wordsOf(rgba);
    for (let i = 0; i < u32.length; i++) if (seen.get(u32[i]) === -1) seen.set(u32[i], i);
    arr.sort((x, y) => {
      const ta = x.rgba[3] === 255 ? 1 : 0;
      const tb = y.rgba[3] === 255 ? 1 : 0;
      if (ta !== tb) return ta - tb;
      if (ta === 0 && x.rgba[3] !== y.rgba[3]) return x.rgba[3] - y.rgba[3];
      return seen.get(x.word) - seen.get(y.word);
    });
    return arr;
  }
  arr.sort((x, y) => {
    const ta = x.rgba[3] === 255 ? 1 : 0;
    const tb = y.rgba[3] === 255 ? 1 : 0;
    if (ta !== tb) return ta - tb;
    if (ta === 0 && x.rgba[3] !== y.rgba[3]) return x.rgba[3] - y.rgba[3];
    if (order === 'luminance') return lum(x) - lum(y) || x.word - y.word;
    return y.count - x.count || x.word - y.word;
  });
  return arr;
}

function paletteForm(rgba, colours, order) {
  const entries = paletteOrder(colours, order, rgba);
  const index = new Map(entries.map((c, i) => [c.word, i]));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.rgba[0];
    plte[i * 3 + 1] = c.rgba[1];
    plte[i * 3 + 2] = c.rgba[2];
    if (c.rgba[3] !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.rgba[3]);
  const n = rgba.length >>> 2;
  const u32 = wordsOf(rgba);
  const indices = new Uint8Array(n);
  for (let i = 0; i < n; i++) indices[i] = index.get(u32[i]);
  return { colourType: 3, bpp: 1, samples: indices, plte, trns };
}

/** Every lossless form that can hold the image: [{colourType, bpp, samples, plte, trns}]. */
function formsOf(rgba) {
  const { opaque, grey, colours } = analyse(rgba);
  const forms = [];
  if (colours !== null) {
    for (const order of ['count', 'luminance', 'first']) forms.push(paletteForm(rgba, colours, order));
    if (!grey) return forms;
  }
  const key = opaque ? null : transparentKey(rgba, grey);
  let ct;
  let trns = null;
  if (grey) {
    ct = opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    ct = opaque || key !== null ? 2 : 6;
    if (key !== null) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[ct];
  forms.push({ colourType: ct, bpp, samples: samplesOf(rgba, ct), plte: null, trns });
  return forms;
}

// ---------------------------------------------------------------- filtering

function filterRow(type, cur, prev, bpp, out) {
  const n = cur.length;
  if (type === 0) out.set(cur);
  else if (type === 1) for (let i = 0; i < n; i++) out[i] = cur[i] - (i >= bpp ? cur[i - bpp] : 0);
  else if (type === 2) for (let i = 0; i < n; i++) out[i] = cur[i] - (prev === null ? 0 : prev[i]);
  else if (type === 3) for (let i = 0; i < n; i++) out[i] = cur[i] - (((i >= bpp ? cur[i - bpp] : 0) + (prev === null ? 0 : prev[i])) >> 1);
  else for (let i = 0; i < n; i++) {
    const a = i >= bpp ? cur[i - bpp] : 0;
    const b = prev === null ? 0 : prev[i];
    const c = prev !== null && i >= bpp ? prev[i - bpp] : 0;
    out[i] = cur[i] - paeth(a, b, c);
  }
}

function signedSum(row) {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}

/** Filter `samples` by `choice`: a fixed type 0..4, 'minsum' (least signed sum a row), or 'pairs'. */
function filtered(samples, width, height, bpp, choice) {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const trial = Array.from({ length: 5 }, () => new Uint8Array(stride));
  const seen = new Uint32Array(65536);
  let stamp = 0;
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    if (typeof choice === 'number') {
      raw[at] = choice;
      filterRow(choice, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
      continue;
    }
    let type = 0;
    let best = Infinity;
    stamp++;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trial[t]);
      let cost;
      if (choice === 'minsum') cost = signedSum(trial[t]);
      else {
        cost = 0;
        const row = trial[t];
        for (let i = 1; i < row.length; i++) {
          const pair = (row[i - 1] << 8) | row[i];
          if (seen[pair] !== stamp) { seen[pair] = stamp; cost++; }
        }
      }
      if (cost < best) { best = cost; type = t; }
    }
    raw[at] = type;
    raw.set(trial[type], at + 1);
  }
  return raw;
}

// ---------------------------------------------------------------- own deflater
//
// A zopfli-style optimal-parse deflater, written for this entry:
//   1. find the longest LZ77 match at every position (hash chains, bounded work);
//   2. tokenise lazily for a first symbol statistic;
//   3. run a backward dynamic program that prices every literal and match with the
//      statistic's bit costs, recount the statistic from the parse, and repeat a
//      fixed number of times (a function of the data size only, never the clock);
//   4. emit whichever of a dynamic-Huffman, fixed-Huffman or stored block is
//      smallest, with code lengths from a package-merge limited Huffman build.
// The result is a raw deflate stream; deflateBest wraps it as zlib and keeps it
// only when it beats zlib's own best stream of the same data.

const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];

const LEN_SYM = new Uint16Array(259); // symbols run to 285: wider than a byte
for (let s = 0; s < LEN_BASE.length; s++) {
  const hi = s + 1 < LEN_BASE.length ? LEN_BASE[s + 1] : 259;
  for (let l = LEN_BASE[s]; l < hi; l++) LEN_SYM[l] = s + 257;
}
LEN_SYM[258] = 285;
const LEN_IS_BASE = new Uint8Array(259);
for (const b of LEN_BASE) LEN_IS_BASE[b] = 1;
function distSym(d) {
  let s = 0;
  while (s + 1 < DIST_BASE.length && DIST_BASE[s + 1] <= d) s++;
  return s;
}

const DIST_SYM = new Uint8Array(32769);
for (let d = 1; d <= 32768; d++) DIST_SYM[d] = distSym(d);

/**
 * Matches at every position: the longest one, plus the longest ones whose
 * distance stays within a cheap band (<= 2048, and <= 256). The optimal parse
 * prices all of them, so a slightly shorter match at a much cheaper distance
 * can win where the single longest match could not be beaten in round 1.
 */
function findMatches(data, maxChain, triesBudget) {
  const n = data.length;
  const matchLen = new Uint16Array(n);
  const matchDist = new Uint32Array(n);
  const altLen = new Uint16Array(n);
  const altDist = new Uint32Array(n);
  const alt2Len = new Uint16Array(n);
  const alt2Dist = new Uint32Array(n);
  const xLen = new Uint16Array(n);
  const xDist = new Uint32Array(n);
  const x2Len = new Uint16Array(n);
  const x2Dist = new Uint32Array(n);
  const x3Len = new Uint16Array(n);
  const x3Dist = new Uint32Array(n);
  const x4Len = new Uint16Array(n);
  const x4Dist = new Uint32Array(n);
  const poolLen = new Int32Array(24);
  const poolDist = new Int32Array(24);
  let poolN = 0;
  const HASH_BITS = 16;
  const head = new Int32Array(1 << HASH_BITS).fill(-1);
  const prev = new Int32Array(n).fill(-1);
  const hashAt = (i) => (((data[i] << 16) ^ (data[i + 1] << 8) ^ data[i + 2]) * 2654435761 >>> (32 - HASH_BITS)) & ((1 << HASH_BITS) - 1);
  let budget = triesBudget;
  for (let i = 0; i + 2 < n; i++) {
    const maxLen = Math.min(258, n - i);
    let best = 0;
    let bestDist = 0;
    let aBest = 0;
    let aDist = 0;
    let a2Best = 0;
    let a2Dist = 0;
    // Walk the hash chain from its head: candidates come nearest-first, so the
    // first one reaching a given length is also the cheapest in distance bits,
    // and a maximal match (common in flat runs) ends the walk at once. A global
    // budget of candidate visits bounds the whole search on unruly data: once
    // it is spent, each position still gets its head candidate (which is the
    // maximal match in flat runs), just no deeper walk.
    const h = hashAt(i);
    let cand = head[h];
    let tries = budget > 0 ? maxChain : 1;
    let tried = 0;
    poolN = 0;
    while (cand >= 0 && tries > 0) {
      const dist = i - cand;
      if (dist > 32768) break;
      tries--;
      tried++;
      budget--;
      // A walk that stays fruitless is abandoned: counts only, never the clock.
      if (tried === 48 && best < 4) break;
      if (tried === 128 && best < 8) break;
      let l = -1;
      if (data[cand + best] === data[i + best]) {
        l = 0;
        while (l < maxLen && data[cand + l] === data[i + l]) l++;
        if (poolN < 24 && l >= 3) { poolLen[poolN] = l; poolDist[poolN] = dist; poolN++; }
        if (l > best) {
          best = l;
          bestDist = dist;
          if (best < maxLen) {
            // A good match caps the remaining search: counts only, never the clock.
            if (best >= 64) tries = Math.min(tries, 32);
            else if (best >= 16) tries = Math.min(tries, 96);
            else if (best >= 8) tries = Math.min(tries, 192);
          }
        }
      }
      if (dist <= 2048 && tried <= 128) {
        // This candidate cannot beat the longest match, but it may still be
        // the best cheap-distance one: probe it against the band's best.
        // Candidates arrive nearest-first, so past 128 tries a band candidate
        // is too rare to pay for its length computation.
        if (l < 0 && data[cand + aBest] === data[i + aBest]) {
          l = 0;
          while (l < maxLen && data[cand + l] === data[i + l]) l++;
        }
        if (poolN < 24 && l >= 3) { poolLen[poolN] = l; poolDist[poolN] = dist; poolN++; }
        if (l > aBest) { aBest = l; aDist = dist; }
        if (dist <= 256 && l > a2Best) { a2Best = l; a2Dist = dist; }
      }
      if (best >= maxLen) break;
      cand = prev[cand];
    }
    if (best >= 3) {
      matchLen[i] = best;
      matchDist[i] = bestDist;
    }
    if (aBest >= 3) {
      altLen[i] = aBest;
      altDist[i] = aDist;
    }
    if (a2Best >= 3) {
      alt2Len[i] = a2Best;
      alt2Dist[i] = a2Dist;
    }
    // Extra pool candidates: the two longest matches seen at distances other
    // than the main and band candidates'. They give the parse (length,
    // distance) pairs the two fixed bands can miss.
    let xBest = 0;
    let xbDist = 0;
    for (let k = 0; k < poolN; k++) {
      const pl = poolLen[k];
      const pd = poolDist[k];
      if (pl >= 3 && pd !== bestDist && pd !== aDist && pd !== a2Dist && pl > xBest) {
        xBest = pl;
        xbDist = pd;
      }
    }
    if (xBest >= 3) {
      xLen[i] = xBest;
      xDist[i] = xbDist;
      let x2Best = 0;
      let x2bDist = 0;
      for (let k = 0; k < poolN; k++) {
        const pl = poolLen[k];
        const pd = poolDist[k];
        if (pl >= 3 && pd !== bestDist && pd !== aDist && pd !== a2Dist && pd !== xbDist && pl > x2Best) {
          x2Best = pl;
          x2bDist = pd;
        }
      }
      if (x2Best >= 3) {
        x2Len[i] = x2Best;
        x2Dist[i] = x2bDist;
        let x3Best = 0;
        let x3bDist = 0;
        for (let k = 0; k < poolN; k++) {
          const pl = poolLen[k];
          const pd = poolDist[k];
          if (pl >= 3 && pd !== bestDist && pd !== aDist && pd !== a2Dist && pd !== xbDist && pd !== x2bDist && pl > x3Best) {
            x3Best = pl;
            x3bDist = pd;
          }
        }
        if (x3Best >= 3) {
          x3Len[i] = x3Best;
          x3Dist[i] = x3bDist;
          let x4Best = 0;
          let x4bDist = 0;
          for (let k = 0; k < poolN; k++) {
            const pl = poolLen[k];
            const pd = poolDist[k];
            if (pl >= 3 && pd !== bestDist && pd !== aDist && pd !== a2Dist && pd !== xbDist && pd !== x2bDist && pd !== x3bDist && pl > x4Best) {
              x4Best = pl;
              x4bDist = pd;
            }
          }
          if (x4Best >= 3) {
            x4Len[i] = x4Best;
            x4Dist[i] = x4bDist;
          }
        }
      }
    }
    prev[i] = head[h];
    head[h] = i;
  }
  return { matchLen, matchDist, altLen, altDist, alt2Len, alt2Dist, xLen, xDist, x2Len, x2Dist, x3Len, x3Dist, x4Len, x4Dist };
}

/** Token counts {litlen[288], dist[30]} of a lazy parse, for a first statistic. */
function lazyTokens(data, matchLen, matchDist) {
  const litlen = new Float64Array(288);
  const dist = new Float64Array(30);
  const n = data.length;
  let i = 0;
  while (i < n) {
    const ml = matchLen[i];
    if (ml >= 3 && i + 1 < n && matchLen[i + 1] > ml) {
      litlen[data[i]]++; // lazy: a longer match starts one byte later
      i++;
      continue;
    }
    if (ml >= 3) {
      litlen[LEN_SYM[ml]]++;
      dist[distSym(matchDist[i])]++;
      i += ml;
    } else {
      litlen[data[i]]++;
      i++;
    }
  }
  litlen[256]++;
  return { litlen, distCounts: dist };
}

/** Bit costs from counts: -log2 of smoothed frequencies. */
function costsOf(counts, size) {
  let total = 0;
  for (let i = 0; i < size; i++) total += counts[i];
  const costs = new Float64Array(size);
  const logTotal = Math.log2(Math.max(1, total));
  for (let i = 0; i < size; i++) {
    costs[i] = counts[i] > 0 ? logTotal - Math.log2(counts[i]) : logTotal + 2;
  }
  return costs;
}

/**
 * The optimal parse under the given costs: returns its tokens as parallel arrays
 * {lits (literal byte or -1), lens, dists} plus the counts they imply. Every
 * position offers up to three matches (the longest, and the longest in each
 * cheap-distance band), each at every length-symbol breakpoint up to its length.
 */
function optimalParse(data, matches, litCost, distCost, full = true) {
  const { matchLen, matchDist, altLen, altDist, alt2Len, alt2Dist, xLen, xDist, x2Len, x2Dist, x3Len, x3Dist, x4Len, x4Dist } = matches;
  const n = data.length;
  const cost = new Float64Array(n + 1);
  const choice = new Uint16Array(n);
  const choiceDist = new Uint32Array(n);
  // Per-position distance cost of each candidate (constant across its lengths).
  const distCostAt = new Float64Array(n);
  const altCostAt = new Float64Array(n);
  const alt2CostAt = new Float64Array(n);
  const xCostAt = new Float64Array(n);
  const x2CostAt = new Float64Array(n);
  const x3CostAt = new Float64Array(n);
  const x4CostAt = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    if (matchLen[i] >= 3) {
      const s = DIST_SYM[matchDist[i]];
      distCostAt[i] = distCost[s] + DIST_EXTRA[s];
    }
    if (!full) continue;
    if (altLen[i] >= 3) {
      const s = DIST_SYM[altDist[i]];
      altCostAt[i] = distCost[s] + DIST_EXTRA[s];
    }
    if (alt2Len[i] >= 3) {
      const s = DIST_SYM[alt2Dist[i]];
      alt2CostAt[i] = distCost[s] + DIST_EXTRA[s];
    }
    if (xLen[i] >= 3) {
      const s = DIST_SYM[xDist[i]];
      xCostAt[i] = distCost[s] + DIST_EXTRA[s];
    }
    if (x2Len[i] >= 3) {
      const s = DIST_SYM[x2Dist[i]];
      x2CostAt[i] = distCost[s] + DIST_EXTRA[s];
    }
    if (x3Len[i] >= 3) {
      const s = DIST_SYM[x3Dist[i]];
      x3CostAt[i] = distCost[s] + DIST_EXTRA[s];
    }
    if (x4Len[i] >= 3) {
      const s = DIST_SYM[x4Dist[i]];
      x4CostAt[i] = distCost[s] + DIST_EXTRA[s];
    }
  }
  // Length cost per length value under the current statistic.
  const lenCost = new Float64Array(259);
  for (let l = 3; l <= 258; l++) {
    const s = LEN_SYM[l];
    lenCost[l] = litCost[s] + LEN_EXTRA[s - 257];
  }
  cost[n] = 0;
  for (let i = n - 1; i >= 0; i--) {
    let best = litCost[data[i]] + cost[i + 1];
    let bl = 1;
    let bd = 0;
    const ml = matchLen[i];
    const al = altLen[i];
    const a2 = alt2Len[i];
    // A candidate is dominated only when another candidate at this position
    // offers its full length too (a length-symbol breakpoint, or the same
    // full length) at no higher distance cost: the parse offers breakpoints
    // plus each candidate's own full length, nothing between.
    if (ml >= 3) {
      const dc = distCostAt[i];
      const md = matchDist[i];
      for (let b = 0; b < LEN_BASE.length; b++) {
        const l = LEN_BASE[b];
        if (l > ml) break;
        const c = lenCost[l] + dc + cost[i + l];
        if (c < best) { best = c; bl = l; bd = md; }
      }
      if (!LEN_IS_BASE[ml]) {
        const c = lenCost[ml] + dc + cost[i + ml];
        if (c < best) { best = c; bl = ml; bd = md; }
      }
    }
    if (full && al >= 3 && altDist[i] !== matchDist[i]
      && !(al <= ml && altCostAt[i] >= distCostAt[i] && (al === ml || LEN_IS_BASE[al]))) {
      const dc = altCostAt[i];
      const ad = altDist[i];
      for (let b = 0; b < LEN_BASE.length; b++) {
        const l = LEN_BASE[b];
        if (l > al) break;
        const c = lenCost[l] + dc + cost[i + l];
        if (c < best) { best = c; bl = l; bd = ad; }
      }
      if (!LEN_IS_BASE[al]) {
        const c = lenCost[al] + dc + cost[i + al];
        if (c < best) { best = c; bl = al; bd = ad; }
      }
    }
    if (full && a2 >= 3 && alt2Dist[i] !== matchDist[i] && alt2Dist[i] !== altDist[i]
      && !(a2 <= ml && alt2CostAt[i] >= distCostAt[i] && (a2 === ml || LEN_IS_BASE[a2]))
      && !(a2 <= al && alt2CostAt[i] >= altCostAt[i] && (a2 === al || LEN_IS_BASE[a2]))) {
      const dc = alt2CostAt[i];
      const ad = alt2Dist[i];
      for (let b = 0; b < LEN_BASE.length; b++) {
        const l = LEN_BASE[b];
        if (l > a2) break;
        const c = lenCost[l] + dc + cost[i + l];
        if (c < best) { best = c; bl = l; bd = ad; }
      }
      if (!LEN_IS_BASE[a2]) {
        const c = lenCost[a2] + dc + cost[i + a2];
        if (c < best) { best = c; bl = a2; bd = ad; }
      }
    }
    // Offer one pool candidate: its full length plus the largest
    // length-symbol base below it (cheap in DP time, captures its value).
    const offerExtra = (xl, xd, xc) => {
      let lb = 0;
      for (let b = 0; b < LEN_BASE.length; b++) {
        if (LEN_BASE[b] > xl) break;
        lb = LEN_BASE[b];
      }
      if (lb >= 3 && lb < xl) {
        const c = lenCost[lb] + xc + cost[i + lb];
        if (c < best) { best = c; bl = lb; bd = xd; }
      }
      const c = lenCost[xl] + xc + cost[i + xl];
      if (c < best) { best = c; bl = xl; bd = xd; }
    };
    const xl = xLen[i];
    if (full && xl >= 3 && xDist[i] !== matchDist[i] && xDist[i] !== altDist[i] && xDist[i] !== alt2Dist[i]
      && !(xl <= ml && xCostAt[i] >= distCostAt[i] && (xl === ml || LEN_IS_BASE[xl]))
      && !(xl <= al && xCostAt[i] >= altCostAt[i] && (xl === al || LEN_IS_BASE[xl]))
      && !(xl <= a2 && xCostAt[i] >= alt2CostAt[i] && (xl === a2 || LEN_IS_BASE[xl]))) {
      offerExtra(xl, xDist[i], xCostAt[i]);
    }
    const x2l = x2Len[i];
    if (full && x2l >= 3 && x2Dist[i] !== matchDist[i] && x2Dist[i] !== altDist[i] && x2Dist[i] !== alt2Dist[i] && x2Dist[i] !== xDist[i]
      && !(x2l <= ml && x2CostAt[i] >= distCostAt[i] && (x2l === ml || LEN_IS_BASE[x2l]))
      && !(x2l <= al && x2CostAt[i] >= altCostAt[i] && (x2l === al || LEN_IS_BASE[x2l]))
      && !(x2l <= a2 && x2CostAt[i] >= alt2CostAt[i] && (x2l === a2 || LEN_IS_BASE[x2l]))) {
      offerExtra(x2l, x2Dist[i], x2CostAt[i]);
    }
    const x3l = x3Len[i];
    if (full && x3l >= 3 && x3Dist[i] !== matchDist[i] && x3Dist[i] !== altDist[i] && x3Dist[i] !== alt2Dist[i] && x3Dist[i] !== xDist[i] && x3Dist[i] !== x2Dist[i]) {
      offerExtra(x3l, x3Dist[i], x3CostAt[i]);
    }
    const x4l = x4Len[i];
    if (full && x4l >= 3 && x4Dist[i] !== matchDist[i] && x4Dist[i] !== altDist[i] && x4Dist[i] !== alt2Dist[i] && x4Dist[i] !== xDist[i] && x4Dist[i] !== x2Dist[i] && x4Dist[i] !== x3Dist[i]) {
      offerExtra(x4l, x4Dist[i], x4CostAt[i]);
    }
    cost[i] = best;
    choice[i] = bl;
    choiceDist[i] = bd;
  }
  // Walk the choices forward into tokens and counts.
  const lits = [];
  const lens = [];
  const dists = [];
  const litlen = new Float64Array(288);
  const distCounts = new Float64Array(30);
  let i = 0;
  while (i < n) {
    const l = choice[i];
    if (l === 1) {
      lits.push(data[i]);
      lens.push(0);
      dists.push(0);
      litlen[data[i]]++;
      i++;
    } else {
      const d = choiceDist[i];
      lits.push(-1);
      lens.push(l);
      dists.push(d);
      litlen[LEN_SYM[l]]++;
      distCounts[DIST_SYM[d]]++;
      i += l;
    }
  }
  litlen[256]++;
  return { lits, lens, dists, litlen, distCounts, totalCost: cost[0] };
}

/** Package-merge Huffman code lengths, limited to maxLen, for symbols with freq > 0. */
function limitedLengths(freq, maxLen) {
  const size = freq.length;
  const lengths = new Uint8Array(size);
  const syms = [];
  for (let s = 0; s < size; s++) if (freq[s] > 0) syms.push(s);
  if (syms.length === 0) return lengths;
  if (syms.length === 1) { lengths[syms[0]] = 1; return lengths; }
  syms.sort((a, b) => freq[a] - freq[b] || a - b);
  const leaves = syms.map((s) => ({ w: freq[s], s, a: null, b: null }));
  let list = leaves;
  for (let round = 1; round < maxLen; round++) {
    const packages = [];
    for (let i = 0; i + 1 < list.length; i += 2) {
      packages.push({ w: list[i].w + list[i + 1].w, s: -1, a: list[i], b: list[i + 1] });
    }
    const merged = [];
    let x = 0;
    let y = 0;
    while (x < leaves.length || y < packages.length) {
      if (y >= packages.length || (x < leaves.length && leaves[x].w <= packages[y].w)) merged.push(leaves[x++]);
      else merged.push(packages[y++]);
    }
    list = merged;
  }
  const need = 2 * syms.length - 2;
  const stack = [];
  for (let i = 0; i < need; i++) stack.push(list[i]);
  while (stack.length > 0) {
    const node = stack.pop();
    if (node.s >= 0) lengths[node.s]++;
    else { stack.push(node.a); stack.push(node.b); }
  }
  return lengths;
}

/** Canonical codes for `lengths`, bit-reversed so the LSB-first writer emits them correctly. */
function canonicalCodes(lengths) {
  let maxLen = 0;
  for (const l of lengths) if (l > maxLen) maxLen = l;
  const blCount = new Array(maxLen + 1).fill(0);
  for (const l of lengths) if (l > 0) blCount[l]++;
  const next = new Array(maxLen + 1).fill(0);
  let code = 0;
  for (let b = 1; b <= maxLen; b++) {
    code = (code + blCount[b - 1]) << 1;
    next[b] = code;
  }
  const codes = new Uint32Array(lengths.length);
  for (let s = 0; s < lengths.length; s++) {
    const l = lengths[s];
    if (l === 0) continue;
    let v = next[l]++;
    let rev = 0;
    for (let k = 0; k < l; k++) { rev = (rev << 1) | (v & 1); v >>= 1; }
    codes[s] = rev;
  }
  return codes;
}

class BitWriter {
  constructor() {
    this.bytes = [];
    this.buf = 0;
    this.cnt = 0;
  }
  bits(value, length) {
    this.buf |= value << this.cnt;
    this.cnt += length;
    while (this.cnt >= 8) {
      this.bytes.push(this.buf & 0xff);
      this.buf >>= 8;
      this.cnt -= 8;
    }
  }
  finish() {
    if (this.cnt > 0) this.bytes.push(this.buf & 0xff);
    return Uint8Array.from(this.bytes);
  }
}

const FIXED_LITLEN = (() => {
  const l = new Uint8Array(288);
  for (let i = 0; i < 288; i++) l[i] = i < 144 ? 8 : i < 256 ? 9 : i < 280 ? 7 : 8;
  return l;
})();
const FIXED_DIST = new Uint8Array(32).fill(5);

/** Write the token stream (and the end-of-block symbol) with the given codes. */
function emitTokens(w, tokens, litLengths, litCodes, distLengths, distCodes) {
  const { lits, lens, dists } = tokens;
  for (let t = 0; t < lits.length; t++) {
    if (lits[t] >= 0) {
      w.bits(litCodes[lits[t]], litLengths[lits[t]]);
    } else {
      const len = lens[t];
      const ls = LEN_SYM[len];
      w.bits(litCodes[ls], litLengths[ls]);
      if (LEN_EXTRA[ls - 257] > 0) w.bits(len - LEN_BASE[ls - 257], LEN_EXTRA[ls - 257]);
      const ds = distSym(dists[t]);
      w.bits(distCodes[ds], distLengths[ds]);
      if (DIST_EXTRA[ds] > 0) w.bits(dists[t] - DIST_BASE[ds], DIST_EXTRA[ds]);
    }
  }
  w.bits(litCodes[256], litLengths[256]);
}

/** The deflate stream of `tokens` under one dynamic-Huffman block. */
function emitDynamicW(w, tokens, bfinal = 1) {
  const litLengths = limitedLengths(tokens.litlen, 15);
  let distLengths = limitedLengths(tokens.distCounts, 15);
  // Deflate wants at least two distance codes when any is used; give an unused one length 1.
  let usedDist = 0;
  let lastDist = 0;
  for (let s = 0; s < 30; s++) if (distLengths[s] > 0) { usedDist++; lastDist = s; }
  if (usedDist === 1) {
    distLengths = Uint8Array.from(distLengths);
    distLengths[lastDist === 0 ? 1 : 0] = 1;
  }
  const litCodes = canonicalCodes(litLengths);
  const distCodes = canonicalCodes(distLengths);
  w.bits(bfinal, 1); // final block
  w.bits(2, 2); // dynamic Huffman
  let hlit = 288;
  while (hlit > 257 && litLengths[hlit - 1] === 0) hlit--;
  let hdist = 30; // zlib refuses a dynamic header naming more than 30 distance codes
  while (hdist > 1 && distLengths[hdist - 1] === 0) hdist--;
  const all = new Uint8Array(hlit + hdist);
  all.set(litLengths.subarray(0, hlit), 0);
  all.set(distLengths.subarray(0, hdist), hlit);
  // Run-length encode the code lengths.
  const rle = [];
  let i = 0;
  while (i < all.length) {
    const v = all[i];
    let run = 1;
    while (i + run < all.length && all[i + run] === v) run++;
    i += run;
    if (v === 0) {
      while (run >= 11) {
        const take = Math.min(138, run);
        rle.push([18, take - 11]);
        run -= take;
      }
      if (run >= 3) { rle.push([17, run - 3]); run = 0; }
      while (run-- > 0) rle.push([0, 0]);
    } else {
      rle.push([v, 0]);
      run--;
      while (run >= 3) {
        const take = Math.min(6, run);
        rle.push([16, take - 3]);
        run -= take;
      }
      while (run-- > 0) rle.push([v, 0]);
    }
  }
  const clFreq = new Float64Array(19);
  for (const [sym] of rle) clFreq[sym]++;
  if (clFreq[16] + clFreq[17] + clFreq[18] === 0) clFreq[18] = 0; // nothing to fix; lengths may be all literal
  const clLengths = limitedLengths(clFreq, 7);
  const ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];
  let hclen = 19;
  while (hclen > 4 && clLengths[ORDER[hclen - 1]] === 0) hclen--;
  w.bits(hlit - 257, 5);
  w.bits(hdist - 1, 5);
  w.bits(hclen - 4, 4);
  const clCodes = canonicalCodes(clLengths);
  for (let k = 0; k < hclen; k++) w.bits(clLengths[ORDER[k]], 3);
  for (const [sym, extra] of rle) {
    w.bits(clCodes[sym], clLengths[sym]);
    if (sym === 16) w.bits(extra, 2);
    else if (sym === 17) w.bits(extra, 3);
    else if (sym === 18) w.bits(extra, 7);
  }
  emitTokens(w, tokens, litLengths, litCodes, distLengths, distCodes);
}

/** The deflate stream of `tokens` under one dynamic-Huffman block. */
function emitDynamic(tokens, bfinal = 1) {
  const w = new BitWriter();
  emitDynamicW(w, tokens, bfinal);
  return w.finish();
}

/** The deflate stream of `tokens` under one fixed-Huffman block. */
function emitFixed(tokens) {
  const litCodes = canonicalCodes(FIXED_LITLEN);
  const distCodes = canonicalCodes(FIXED_DIST);
  const w = new BitWriter();
  w.bits(1, 1);
  w.bits(1, 2); // fixed Huffman
  emitTokens(w, tokens, FIXED_LITLEN, litCodes, FIXED_DIST, distCodes);
  return w.finish();
}

/** Counts of a token slice, in the shape emitDynamic/emitFixed expect. */
function sliceTokens(tokens, a, b) {
  const litlen = new Float64Array(288);
  const distCounts = new Float64Array(30);
  for (let t = a; t < b; t++) {
    if (tokens.lits[t] >= 0) litlen[tokens.lits[t]]++;
    else { litlen[LEN_SYM[tokens.lens[t]]]++; distCounts[DIST_SYM[tokens.dists[t]]]++; }
  }
  litlen[256]++;
  return { lits: tokens.lits.slice(a, b), lens: tokens.lens.slice(a, b), dists: tokens.dists.slice(a, b), litlen, distCounts };
}

/**
 * Emit tokens as several dynamic blocks split near every `chunk` input
 * bytes, with cut points rounded up to whole filtered rows when the row
 * length is known: local symbol statistics in screenshots change by band.
 */
function emitSplit(tokens, chunk, rowLen = 0) {
  const n = tokens.lits.length;
  const cuts = [];
  let acc = 0;
  let target = rowLen > 0 ? Math.ceil(chunk / rowLen) * rowLen : chunk;
  for (let t = 0; t < n; t++) {
    acc += tokens.lits[t] >= 0 ? 1 : tokens.lens[t];
    if (acc >= target && t + 1 < n) {
      cuts.push(t + 1);
      target = rowLen > 0 ? Math.ceil((acc + chunk) / rowLen) * rowLen : acc + chunk;
      acc = 0;
    }
  }
  cuts.push(n);
  let prev = 0;
  const w = new BitWriter();
  for (let ci = 0; ci < cuts.length; ci++) {
    const slice = sliceTokens(tokens, prev, cuts[ci]);
    emitDynamicW(w, slice, ci === cuts.length - 1 ? 1 : 0);
    prev = cuts[ci];
  }
  return w.finish();
}

/** The deflate stream of `data` as stored blocks. */
function emitStored(data) {
  const blocks = Math.max(1, Math.ceil(data.length / 65535));
  const out = new Uint8Array(data.length + 5 * blocks);
  let at = 0;
  for (let k = 0; k < blocks; k++) {
    const from = k * 65535;
    const len = Math.min(65535, data.length - from);
    out[at] = k === blocks - 1 ? 1 : 0;
    out[at + 1] = len & 0xff;
    out[at + 2] = len >>> 8;
    out[at + 3] = ~len & 0xff;
    out[at + 4] = (~len >>> 8) & 0xff;
    out.set(data.subarray(from, from + len), at + 5);
    at += 5 + len;
  }
  return out;
}

function adler32(bytes) {
  let a = 1;
  let b = 0;
  for (let i = 0; i < bytes.length;) {
    const end = Math.min(bytes.length, i + 5552);
    for (; i < end; i++) { a += bytes[i]; b += a; }
    a %= 65521;
    b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}

/** Wrap a raw deflate stream as a zlib stream. */
function zlibWrap(deflate, data) {
  const out = new Uint8Array(deflate.length + 6);
  out[0] = 0x78;
  out[1] = 0x9c;
  out.set(deflate, 2);
  new DataView(out.buffer).setUint32(out.length - 4, adler32(data));
  return out;
}

/**
 * Our own deflate of `data` as a zlib stream: longest matches, an iterated
 * optimal parse, then the smallest of dynamic / fixed / stored emission.
 * Budgets are pure functions of the data size, so the output is deterministic.
 */
function deflateOwnR(data, rowLen = 0, lean = false, dense = false, passesHint = 0) {
  const n = data.length;
  const maxChain = dense ? 48 : n > 3000000 ? 256 : n > 1500000 ? 384 : 512;
  const passes = passesHint > 0 ? passesHint : lean || dense ? 2 : n > 3000000 ? 2 : 3;
  const matches = findMatches(data, maxChain, dense ? 200 * n + 300000 : lean ? 600 * n + 800000 : 400 * n + 600000);
  let stats = lazyTokens(data, matches.matchLen, matches.matchDist);
  let tokens = null;
  let prevCost = Infinity;
  for (let p = 0; p < passes; p++) {
    // Early passes only steer the symbol statistics: they price the main
    // match candidate alone, which is much cheaper per pass. The last two
    // passes run the full candidate set, so the emitted parse is priced
    // exactly as before; the statistics they start from have converged
    // nearly as far.
    const full = p >= passes - 2;
    tokens = optimalParse(data, matches, costsOf(stats.litlen, 288), costsOf(stats.distCounts, 30), full);
    stats = tokens;
    // Stop at the fixed point: once a full iteration improves the
    // estimated cost by less than 0.05%, further passes repeat it.
    if (full) {
      if (prevCost - tokens.totalCost < prevCost * 0.0005) break;
      prevCost = tokens.totalCost;
    }
  }
  let best = emitDynamic(tokens);
  // A fixed-Huffman block can only beat the dynamic one on barely
  // compressible data (its header saving is bounded); skip the trial when
  // the dynamic stream is already far below the raw size.
  if (best.length > (n >> 2)) {
    const fixed = emitFixed(tokens);
    if (fixed.length < best.length) best = fixed;
  }
  for (const chunk of (n > 3000000 ? [262144, 131072, 49152] : [262144, 131072, 65536, 49152, 32768])) {
    const split = emitSplit(tokens, chunk, rowLen);
    if (split.length < best.length) best = split;
  }
  if (best.length > n * 0.95) {
    const stored = emitStored(data);
    if (stored.length < best.length) best = stored;
  }
  return { stream: zlibWrap(best, data), litlen: tokens.litlen, distCounts: tokens.distCounts };
}

function deflateOwn(data, rowLen = 0, lean = false, dense = false, passesHint = 0) {
  return deflateOwnR(data, rowLen, lean, dense, passesHint).stream;
}



// ---------------------------------------------------------- Viterbi filter DP
//
// Per-row greedy filter choice ignores that a row's filtered bytes are also
// the LZ context for the next row. The DP further below picks each row's
// filter by the estimated cost of encoding the row given the previous row's
// filtered bytes: state = the row's filter, transition cost = a greedy LZ
// parse of the row whose dictionary is the previous row plus the row's own
// prefix, priced with the real cost tables of the main parse (round 4: the
// flat-cost estimator of round 3 misranked candidates). Candidates per row:
// the screened filter, the smallest signed sum, and the pairs strategy's
// choice, so the screened path is always inside the search space.

const vHead = new Int32Array(16384);
const vStamp = new Uint32Array(16384);
let vStampNow = 0;
const vPrev = new Int32Array(1048576);

function vHash3(b, i) {
  return (((b[i] << 16) ^ (b[i + 1] << 8) ^ b[i + 2]) * 2654435761 >>> 18) & 16383;
}

/** Greedy-parse cost of `cur` given preceding stream bytes `prev` (or null), real tables. */
function rowEncCost2(prev, cur, litCost, lenCost, distFull) {
  const S = cur.length;
  const off = prev === null ? 0 : S;
  vStampNow++;
  const stamp = vStampNow;
  const insert = (bytes, p, base) => {
    const h = vHash3(bytes, p);
    const gp = base + p;
    vPrev[gp] = vStamp[h] === stamp ? vHead[h] : -1;
    vHead[h] = gp;
    vStamp[h] = stamp;
  };
  if (prev !== null) for (let p = 0; p + 2 < S; p++) insert(prev, p, 0);
  let cost = 0;
  let p = 0;
  while (p < S) {
    let bestLen = 0;
    let bestCost = Infinity;
    if (p + 2 < S) {
      const h = vHash3(cur, p);
      let cand = vStamp[h] === stamp ? vHead[h] : -1;
      let tries = 4;
      const gp = off + p;
      while (cand >= 0 && tries-- > 0) {
        const dist = gp - cand;
        if (dist <= 32768) {
          let l = 0;
          const maxL = Math.min(258, S - p);
          if (cand < off) { const cs = cand; while (l < maxL && prev[cs + l] === cur[p + l]) l++; }
          else { const cs = cand - off; while (l < maxL && cur[cs + l] === cur[p + l]) l++; }
          if (l >= 3) {
            const c = lenCost[l] + distFull[dist];
            if (c < bestCost) { bestCost = c; bestLen = l; }
          }
        }
        cand = vPrev[cand];
      }
    }
    if (bestLen >= 3) {
      let litSum = 0;
      let q = 0;
      while (q < bestLen && litSum <= bestCost) { litSum += litCost[cur[p + q]]; q++; }
      if (litSum > bestCost) {
        cost += bestCost;
        for (let q2 = p; q2 < p + bestLen && q2 + 2 < S; q2++) insert(cur, q2, off);
        p += bestLen;
        continue;
      }
    }
    cost += litCost[cur[p]];
    if (p + 2 < S) insert(cur, p, off);
    p++;
  }
  return cost;
}

/** DP filter choice per row priced with the real cost tables of the main parse. */
function viterbiFiltered2(samples, width, height, bpp, tables, screenFilters, pairsFilters) {
  const { litCost, lenCost, distFull } = tables;
  const stride = width * bpp;
  const trial = Array.from({ length: 5 }, () => new Uint8Array(stride));
  const back = new Int8Array(height * 5).fill(-1);
  const choice = new Uint8Array(height);
  let prevVariants = null;
  let dp = null;
  let estTotal = 0;
  let screenPath = 0;
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    let sumBest = 0;
    let sumBestVal = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trial[t]);
      const s = signedSum(trial[t]);
      if (s < sumBestVal) { sumBestVal = s; sumBest = t; }
    }
    const cand = [];
    const push = (t) => { if (!cand.includes(t)) cand.push(t); };
    push(screenFilters[y]);
    push(sumBest);
    if (pairsFilters !== null) push(pairsFilters[y]);
    const variants = new Map();
    for (const t of cand) {
      const bytes = new Uint8Array(stride);
      filterRow(t, cur, prev, bpp, bytes);
      variants.set(t, bytes);
    }
    const ndp = new Map();
    for (const f of cand) {
      const fb = variants.get(f);
      if (y === 0) {
        const c0 = litCost[f] + rowEncCost2(null, fb, litCost, lenCost, distFull);
        ndp.set(f, c0);
        if (f === screenFilters[0]) screenPath += c0;
      } else {
        let bestCost = Infinity;
        let bestG = -1;
        for (const [g, gBytes] of prevVariants) {
          const tc = litCost[f] + rowEncCost2(gBytes, fb, litCost, lenCost, distFull);
          if (f === screenFilters[y] && g === screenFilters[y - 1]) screenPath += tc;
          const c = dp.get(g) + tc;
          if (c < bestCost) { bestCost = c; bestG = g; }
        }
        ndp.set(f, bestCost);
        back[y * 5 + f] = bestG;
      }
    }
    dp = ndp;
    prevVariants = variants;
    if (y === height - 1) {
      let bestF = -1;
      let bestCost = Infinity;
      for (const [f2, c] of dp) if (c < bestCost) { bestCost = c; bestF = f2; }
      estTotal = bestCost;
      let f = bestF;
      for (let yy = height - 1; yy >= 0; yy--) {
        choice[yy] = f;
        f = back[yy * 5 + f];
      }
    }
  }
  const raw = new Uint8Array(height * (stride + 1));
  const tmp = new Uint8Array(stride);
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    raw[at] = choice[y];
    filterRow(choice[y], cur, prev, bpp, tmp);
    raw.set(tmp, at + 1);
  }
  return { data: raw, est: estTotal, screenEst: screenPath };
}

// ---------------------------------------------------------------- compression

const SCREEN_OPTS = { level: 6, memLevel: 8, strategy: constants.Z_DEFAULT_STRATEGY };

/** The smallest finished zlib stream we can make of `data`: zlib's best against our own deflater's. */
function deflateBest(data, rowLen = 0) {
  let best = deflateSync(data, SCREEN_OPTS);
  const screenLen = best.length;
  let stats = null;
  // On large data the own deflater has won every measured comparison and the
  // level-9 finishes cost about a second each; keep them for small data only.
  const level9 = data.length > 1500000 ? [] : [
    { level: 9, memLevel: 9, strategy: constants.Z_DEFAULT_STRATEGY },
    { level: 9, memLevel: 8, strategy: constants.Z_DEFAULT_STRATEGY },
  ];
  for (const opts of level9) {
    const z = deflateSync(data, opts);
    if (z.length < best.length) best = z;
  }
  if (data.length >= 1024) {
    // Dense data (a large screen stream) is where the finder and parse get
    // expensive; cap their work there so a heavy unseen set stays well
    // inside the sandbox wall. The flag is a function of the data alone.
    const dense = best.length > 200000;
    // Parse-iteration hint from the screen size: streams that stay large
    // after zlib 6 are the ones whose parse had not converged in 3 passes.
    const hint = data.length > 3000000 ? 3 : screenLen > 120000 ? 7 : 0;
    const own = deflateOwnR(data, rowLen, false, dense, hint);
    if (own.stream.length < best.length) { best = own.stream; stats = own; }
  }
  return { stream: best, stats };
}

const chunkBytes = (form) => (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);

/** Filter choices screened per form: palettes compress best near-unfiltered; channels take the strong set. */
function filterChoices(form) {
  if (form.colourType === 3) return [0, 'minsum'];
  return [0, 2, 4, 'minsum', 'pairs'];
}

/** The smallest PNG (bytes) of one image: screen every form x filter with zlib 6, finish the winner. */
function squeeze(image) {
  const { width, height, rgba } = image;
  let best = null;
  for (const form of formsOf(rgba)) {
    const chunks = chunkBytes(form);
    for (const choice of filterChoices(form)) {
      const data = filtered(form.samples, width, height, form.bpp, choice);
      const z = deflateSync(data, SCREEN_OPTS);
      const bytes = z.length + chunks;
      if (best === null || bytes < best.bytes) best = { form, data, bytes };
    }
  }
  const main = deflateBest(best.data, width * best.form.bpp + 1);
  let idat = main.stream;
  // Grey forms get a Viterbi filter DP pass priced with the REAL cost
  // tables of the main parse (round 4: the flat-cost estimator of round 3
  // misranked candidates; with real tables the grey winner is worth
  // measurably more, and the finish is still compared on real bytes).
  // Measured on the other forms, a row-local estimator — however priced —
  // is exploited by the DP at the expense of long-range matches, and its
  // finishes lose; grey's single byte per pixel is the exception.
  if (best.form.colourType === 0 && width * best.form.bpp <= 1280 && main.stats !== null) {
    const form = best.form;
    const stride = width * form.bpp;
    const litCost = costsOf(main.stats.litlen, 288);
    const distCost = costsOf(main.stats.distCounts, 30);
    const lenCost = new Float64Array(259);
    for (let l = 3; l <= 258; l++) {
      const s = LEN_SYM[l];
      lenCost[l] = litCost[s] + LEN_EXTRA[s - 257];
    }
    const distFull = new Float64Array(32769);
    for (let d = 1; d <= 32768; d++) {
      const s = DIST_SYM[d];
      distFull[d] = distCost[s] + DIST_EXTRA[s];
    }
    const screenFilters = new Uint8Array(height);
    for (let y = 0; y < height; y++) screenFilters[y] = best.data[y * (stride + 1)];
    const pd = filtered(form.samples, width, height, form.bpp, 'pairs');
    const pairsFilters = new Uint8Array(height);
    for (let y = 0; y < height; y++) pairsFilters[y] = pd[y * (stride + 1)];
    const vit = viterbiFiltered2(form.samples, width, height, form.bpp, { litCost, lenCost, distFull }, screenFilters, pairsFilters);
    if (vit.est < vit.screenEst * 0.97) {
      const z = deflateOwn(vit.data, stride + 1, true);
      if (z.length < idat.length) idat = z;
    }
  }
  const parts = [['IHDR', ihdrOf(width, height, best.form.colourType)]];
  if (best.form.plte !== null) parts.push(['PLTE', best.form.plte]);
  if (best.form.trns !== null) parts.push(['tRNS', best.form.trns]);
  parts.push(['IDAT', idat]);
  parts.push(['IEND', new Uint8Array(0)]);
  return pngOf(parts);
}

// ---------------------------------------------------------------- main

for (const id of readdirSync(I).sort()) {
  const image = decodePng(new Uint8Array(readFileSync(join(I, id, 'image.png'))));
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'image.png'), squeeze(image));
}
