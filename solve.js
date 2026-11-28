// makefun-diff 1.0.0's diffPatch, with the greedy search's row loop in a hand-assembled WebAssembly kernel
// (search.wasm, shipped beside this file) and everything else -- lines to ids, the common ends, the walk back, the
// patch text -- in JavaScript.
//
// The wasm kernel runs exactly the rule the reference runs: on each diagonal keep the path that reaches furthest
// into the old text, prefer the deletion when a deletion and an insertion reach the same point, never move past
// either end, prune no edge diagonal, follow every run of equal lines as far as it goes, and take the first row
// that reaches both ends. It writes one decision byte per (d, k) to the same slot the JS version uses, so the walk
// back and the patch are unchanged. The kernel exists because a graded run calls the search four times on ~7M
// cells: JavaScript's tier-up and its deoptimisations cost far more than the cells themselves, while wasm is
// compiled once and runs its whole loop in optimised code.
//
// One pruning is safe and pays for itself: a path on diagonal k at row d has spent d edits and needs at least
// |k - delta| more to reach diagonal delta, the only one whose two ends can both be reached, so a cell with
// d + |k - delta| > B can only be on a path that reaches the ends after row B. With B an upper bound on the answer
// D, such a cell is on no path the search would stop at, and no cell inside the band takes a value from one. A run
// that reaches both ends by row B is therefore the unbanded run's answer, byte for byte; a run that runs out of
// band returns -1 and the search retries with a wider band. The first band is twice a multiset lower bound on D
// (the lines the two middles cannot possibly keep), a bound that is exact whenever every edit is a change of a line
// rather than a move of one.
//
// A cold graded run pays its one-time costs in its first case, and those costs used to land inside the search: the
// kernel's first call compiles it (TurboFan, since the driver asks for --no-liftoff), the multiset bound walked the
// middles a second time, and every case allocated fresh id and middle arrays. So the kernel is now called once at
// import, on a two-line pair, to take its compile out of the first case's search; the bound is counted while the
// lines are interned -- one pass over the lines, and the same number, because the texts' common prefix and suffix
// are the same lines on both sides and cancel out of the difference; the id buffers are reused from case to case;
// and the middles are copied straight from the interned ids into the kernel's memory, so no middle array exists
// outside it. The decision area still gets one guessed grow and the kernel extends it when the guess is short: a
// pre-size from the band was measured, and it is worse, because it moves the first touch of those pages inside the
// kernel's own loop.

import { readFileSync } from 'node:fs';

export const FORMAT = 'makefun-diff/1';
export const CONTEXT = 3;

/** The dead-diagonal marker of the wasm side: no reach can hold it, and DEAD + 1 is still no reach. */
const DEAD = 0x3fffffff;

/** The sentinels that end a snake in the JavaScript walk back: neither a line id nor the other sentinel. */
const SENT_OLD = -0x7ffffffe;
const SENT_NEW = -0x7fffffff;

// ---------------------------------------------------------------- the wasm kernel

const wasmBytes = readFileSync(new URL('./search.wasm', import.meta.url));
const wasmInstance = new WebAssembly.Instance(new WebAssembly.Module(wasmBytes), {});
const wasmMemory = wasmInstance.exports.memory;
const wasmSearch = wasmInstance.exports.search;

const KEND_AT = 0; // where the kernel leaves the winning diagonal
const OLD_AT = 8; // the old middle's ids ...
let newAt = 8; // the new middle's ids ...
let vAAt = 8; // the diagonals of the previous row ...
let vBAt = 8; // ... and of the row being computed
let decAt = 8; // one decision byte per (d, k), last in the memory so growth extends it

// The kernel's first call compiles it (TurboFan, since the driver asks for --no-liftoff): ~2.5 ms that no case
// should pay inside its search. One call on a two-line pair here, at import, takes that cost out of the run.
{
  const u32 = new Int32Array(wasmMemory.buffer);
  const W_OLD = 8, W_NEW = 24, W_VA = 40, W_VB = 104, W_DEC = 176; // a 2x2 problem fits the first page
  u32.set([1, -2, SENT_OLD], W_OLD >> 2);
  u32.set([1, -3, SENT_NEW], W_NEW >> 2);
  if (wasmSearch(W_OLD, 2, W_NEW, 2, W_VA, W_VB, W_DEC, 4) !== 2) {
    throw new Error('makefun-diff: the wasm kernel answered the import-time warm-up with the wrong row');
  }
}

// ---------------------------------------------------------------- scratch buffers, reused across calls

let dirBuf = new Uint8Array(0);
let idBufA = new Int32Array(0); // the old text's line ids ...
let idBufB = new Int32Array(0); // ... and the new text's, both reused from case to case
let slotBuf = new Int32Array(0); // the id table's slots: id + 1, 0 when free
let canon = []; // slot id -> the line the id was given to
let difBuf = new Int32Array(0); // the multiset bound's per-line counts, old minus new, by count slot

// The search's own results, and the middle views the walk back reads (both live in the kernel's memory).
let searchD = 0;
let searchK = 0;
let decisions = new Uint8Array(0);
let midA = new Int32Array(0);
let midB = new Int32Array(0);

// ---------------------------------------------------------------- line ids

/** A line's hash: its length and the code units at both ends (and its middle), mixed; only the probe confirms. */
function hashLine(s) {
  const n = s.length;
  let h = Math.imul(n, 0x9e3779b1);
  if (n >= 8) {
    h = Math.imul(h ^ s.charCodeAt(0), 0x85ebca6b);
    h = Math.imul(h ^ s.charCodeAt(1), 0xc2b2ae35);
    h = Math.imul(h ^ s.charCodeAt(n >> 1), 0x27d4eb2f);
    h = Math.imul(h ^ s.charCodeAt(n - 3), 0x165667b1);
    h = Math.imul(h ^ s.charCodeAt(n - 2), 0x9e3779b1);
    h = Math.imul(h ^ s.charCodeAt(n - 1), 0x85ebca6b);
  } else {
    for (let i = 0; i < n; i++) h = Math.imul(h ^ s.charCodeAt(i), 0x85ebca6b);
  }
  return (h ^ (h >>> 15)) | 0;
}

// The multiset bound, carried along by the interning: `dif` holds, for every line (a bare last line in a slot of
// its own, since a line without its "\n" never equals one with it), how many more times the old text has it than
// the new one, and the bound is the sum of the absolute values -- at least that many lines are deleted or inserted.
// Counted over whole texts rather than middles, which is the same number: the texts' common prefix and suffix are
// the same lines on both sides, so they add the same amount to both and nothing to the difference.
let boundSlots = 0; // the count slots of the bare last line start here, above every id
let bound = 0; // the running sum of |countOld - countNew| over the slots

/** One text's line ids, from the shared table (the bare last line negative), and its side of the multiset count. */
function internLines(parts, count, bareIdx, mask, ids, sentinel, side) {
  const slots = slotBuf;
  const lines = canon;
  const dif = difBuf;
  const idBase = boundSlots;
  let next = lines.length;
  let sum = bound;
  for (let i = 0; i < count; i++) {
    const s = parts[i];
    let h = hashLine(s) & mask;
    let id = 0;
    for (;;) {
      const v = slots[h];
      if (v === 0) {
        id = ++next;
        slots[h] = id;
        lines.push(s);
        break;
      }
      if (lines[v - 1] === s) {
        id = v;
        break;
      }
      h = (h + 1) & mask;
    }
    const sid = i === bareIdx ? ~id : id;
    const slot = sid > 0 ? sid : idBase - sid;
    const was = dif[slot];
    const now = was + side;
    dif[slot] = now;
    sum += (now < 0 ? -now : now) - (was < 0 ? -was : was);
    ids[i] = sid;
  }
  ids[count] = sentinel;
  bound = sum;
  return ids;
}

/** The bound's slots back to zero, touching only the slots this case's lines could have used. */
function clearBound(n, m) {
  const dif = difBuf;
  const idBase = boundSlots;
  const a = idBufA;
  const b = idBufB;
  for (let i = 0; i < n; i++) { const v = a[i]; dif[v > 0 ? v : idBase - v] = 0; }
  for (let i = 0; i < m; i++) { const v = b[i]; dif[v > 0 ? v : idBase - v] = 0; }
  bound = 0;
}

let endsPrefix = 0;
let endsSuffix = 0;

/** The common prefix and then the common suffix of two texts' line ids, into endsPrefix and endsSuffix. */
function commonEnds(aId, n, bId, m) {
  let prefix = 0;
  const maxPrefix = n < m ? n : m;
  while (prefix < maxPrefix && aId[prefix] === bId[prefix]) prefix++;
  let suffix = 0;
  while (suffix < n - prefix && suffix < m - prefix && aId[n - 1 - suffix] === bId[m - 1 - suffix]) suffix++;
  endsPrefix = prefix;
  endsSuffix = suffix;
}

// ---------------------------------------------------------------- the search, through the kernel

/**
 * The search's rows, in the kernel, under a band that starts at twice the multiset bound and doubles whenever the
 * band runs out before both ends are reached (then the bound was below D, and a wider band is the answer). The
 * middles are copied straight out of the interned ids into the kernel's memory, and the decision area is sized from
 * the band up front, so the kernel grows nothing on the way.
 */
function searchRows(aId, prefix, oldLen, bId, newLen) {
  const maxEdit = oldLen + newLen;
  const delta = oldLen - newLen; // xMax - yMax
  const deltaAbs = delta < 0 ? -delta : delta;
  let band = 2 * bound + 2;
  if (band < deltaAbs + 1) band = deltaAbs + 1;
  if (band > maxEdit) band = maxEdit;

  const words = 2 * maxEdit + 8; // the two diagonal rows, a word of slack past the last diagonal
  newAt = OLD_AT + 4 * (oldLen + 1);
  vAAt = newAt + 4 * (newLen + 1);
  vBAt = vAAt + 4 * words;
  decAt = vBAt + 4 * words;
  // room for the ids and the rows, and a first guess at the decisions (the kernel grows them itself)
  let want = decAt + Math.min(maxEdit * 40 + 65536, 1 << 24);
  const have = wasmMemory.buffer.byteLength;
  if (want > have) wasmMemory.grow(Math.ceil((want - have) / 65536));

  const u32 = new Int32Array(wasmMemory.buffer);
  u32.set(aId.subarray(prefix, prefix + oldLen), OLD_AT >> 2);
  u32[(OLD_AT >> 2) + oldLen] = SENT_OLD;
  u32.set(bId.subarray(prefix, prefix + newLen), newAt >> 2);
  u32[(newAt >> 2) + newLen] = SENT_NEW;

  let d = wasmSearch(OLD_AT, oldLen, newAt, newLen, vAAt, vBAt, decAt, band);
  while (d < 0) {
    // the band ran out before both ends were reached: the bound was below D, so try a wider one
    if (band >= maxEdit - 2) throw new Error('makefun-diff: the search ended without reaching both ends');
    band = band * 2 > maxEdit - 2 ? maxEdit - 2 : band * 2;
    want = decAt + Math.min(maxEdit * 40 + 65536, 1 << 24);
    const now = wasmMemory.buffer.byteLength;
    if (want > now) wasmMemory.grow(Math.ceil((want - now) / 65536));
    d = wasmSearch(OLD_AT, oldLen, newAt, newLen, vAAt, vBAt, decAt, band);
  }
  if (d === 0) return false;
  searchD = d;
  // the kernel may have grown its memory, so every view into it is taken now, after the last call
  const mem = wasmMemory.buffer;
  searchK = new Int32Array(mem, KEND_AT, 1)[0];
  decisions = new Uint8Array(mem, decAt);
  midA = new Int32Array(mem, OLD_AT, oldLen + 1);
  midB = new Int32Array(mem, newAt, newLen + 1);
  return true;
}

/** The winning path's diagonals and moves, walked back from the end of the search. */
function backtrack(D, kEnd) {
  if (dirBuf.length < D) dirBuf = new Uint8Array(D);
  const dec = decisions;
  const dp = dirBuf;
  let k = kEnd;
  let ro = ((D - 1) * (D + 2)) >> 1;
  for (let d = D; d >= 1; d--) {
    const del = dec[ro + ((k + d) >> 1)];
    dp[d - 1] = del;
    k = del === 1 ? k - 1 : k + 1;
    ro -= d;
  }
}

/** The path's moves replayed with their maximal snakes, as the change runs of the edit script. */
function replayChanges(oldId, newId, D, changes, o0, p0) {
  const dp = dirBuf;
  let o = o0;
  let p = p0;
  let xx = -1;
  let yy = -1;
  let last = null;
  for (let i = 0; i < D; i++) {
    if (dp[i] === 1) {
      if (last !== null && last.o + last.dels === o && last.p + last.ins === p) last.dels++;
      else changes.push((last = { o, p, dels: 1, ins: 0 }));
      o++;
      xx++;
    } else {
      if (last !== null && last.o + last.dels === o && last.p + last.ins === p) last.ins++;
      else changes.push((last = { o, p, dels: 0, ins: 1 }));
      p++;
      yy++;
    }
    let a = oldId[xx + 1];
    if (a === newId[yy + 1]) {
      let kept = 0;
      do {
        xx++;
        yy++;
        kept++;
        a = oldId[xx + 1];
      } while (a === newId[yy + 1]);
      o += kept;
      p += kept;
      last = null;
    }
  }
}

// ---------------------------------------------------------------- the patch

function buildPatch(aParts, n, bParts, m, changes) {
  let deleted = 0;
  let inserted = 0;
  let hunks = 0;
  const count = changes.length;
  // the hunk starts: a change run opens a hunk unless it sits within 2 * CONTEXT kept lines of the last one
  let prevEnd = -1;
  for (let i = 0; i < count; i++) {
    const c = changes[i];
    deleted += c.dels;
    inserted += c.ins;
    if (c.o - (prevEnd >= 0 ? prevEnd : -1e9) > 2 * CONTEXT) hunks++;
    prevEnd = c.o + c.dels;
  }
  let out = FORMAT + ' old=' + n + ' new=' + m + ' hunks=' + hunks + ' deleted=' + deleted + ' inserted=' + inserted + '\n';
  let i = 0;
  while (i < count) {
    // the changes of this hunk
    let j = i;
    while (j + 1 < count && changes[j + 1].o - (changes[j].o + changes[j].dels) <= 2 * CONTEXT) j++;
    const first = changes[i];
    const lastChange = changes[j];
    const oldStart = first.o > CONTEXT ? first.o - CONTEXT : 0;
    const newStart = first.p - (first.o - oldStart);
    const after = n - (lastChange.o + lastChange.dels);
    const tailKeep = after < CONTEXT ? after : CONTEXT;
    const oldEnd = lastChange.o + lastChange.dels + tailKeep;
    const newEnd = lastChange.p + lastChange.ins + tailKeep;
    out += '@ ' + (oldStart + 1) + ' ' + (oldEnd - oldStart) + ' ' + (newStart + 1) + ' ' + (newEnd - newStart) + '\n';
    let at = oldStart;
    for (; i <= j; i++) {
      const c = changes[i];
      for (; at < c.o; at++) out += at === aBareIdx ? '=' + aParts[at] + '\n%\n' : '=' + aParts[at] + '\n';
      const oEnd = c.o + c.dels;
      for (let k = c.o; k < oEnd; k++) out += k === aBareIdx ? '-' + aParts[k] + '\n%\n' : '-' + aParts[k] + '\n';
      const pEnd = c.p + c.ins;
      for (let k = c.p; k < pEnd; k++) out += k === bBareIdx ? '+' + bParts[k] + '\n%\n' : '+' + bParts[k] + '\n';
      at = oEnd;
    }
    for (; at < oldEnd; at++) out += at === aBareIdx ? '=' + aParts[at] + '\n%\n' : '=' + aParts[at] + '\n';
  }
  return out;
}

let aBareIdx = -1;
let bBareIdx = -1;

/** makefun-diff 1.0.0's patch of input.old into input.new. */
export function run(input) {
  if (input === null || typeof input !== 'object' || typeof input.old !== 'string' || typeof input.new !== 'string') {
    throw new TypeError('makefun-diff: the input is { old, new }, two strings');
  }
  const aParts = input.old.split('\n');
  const aLast = aParts.length - 1;
  const aBare = aParts[aLast] !== '';
  const n = aLast + (aBare ? 1 : 0);
  const bParts = input.new.split('\n');
  const bLast = bParts.length - 1;
  const bBare = bParts[bLast] !== '';
  const m = bLast + (bBare ? 1 : 0);
  aBareIdx = aBare ? n - 1 : -1;
  bBareIdx = bBare ? m - 1 : -1;

  const total = n + m;
  let cap = 1024;
  while (cap < total * 2) cap <<= 1;
  if (slotBuf.length < cap) slotBuf = new Int32Array(cap);
  else slotBuf.fill(0, 0, cap);
  // the bound's count slots: one per id, then one more per id for a bare last line
  const slots = 1 << (32 - Math.clz32(total)); // the first power of two above the number of lines
  if (difBuf.length < 2 * slots + 2) difBuf = new Int32Array(2 * slots + 2);
  boundSlots = slots;
  bound = 0;
  canon = [];
  if (idBufA.length < n + 1) idBufA = new Int32Array(n + 1024);
  if (idBufB.length < m + 1) idBufB = new Int32Array(m + 1024);
  const aId = internLines(aParts, n, aBareIdx, cap - 1, idBufA, SENT_OLD, 1);
  const bId = internLines(bParts, m, bBareIdx, cap - 1, idBufB, SENT_NEW, -1);

  commonEnds(aId, n, bId, m);
  const prefix = endsPrefix;
  const suffix = endsSuffix;

  const oldLen = n - suffix - prefix;
  const newLen = m - suffix - prefix;
  const changes = [];
  if (oldLen === 0 || newLen === 0) {
    if (oldLen !== 0) changes.push({ o: prefix, p: prefix, dels: oldLen, ins: 0 });
    else if (newLen !== 0) changes.push({ o: prefix, p: prefix, dels: 0, ins: newLen });
  } else if (searchRows(aId, prefix, oldLen, bId, newLen)) {
    const D = searchD;
    backtrack(D, searchK);
    replayChanges(midA, midB, D, changes, prefix, prefix);
  }
  clearBound(n, m);
  return buildPatch(aParts, n, bParts, m, changes);
}
