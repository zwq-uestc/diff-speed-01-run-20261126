# diff-speed-01: a byte-identical makefun-diff 1.0.0, faster

Entry: `main.ts` (the house driver) + `solve.js` (the implementation) + `search.wasm` (the search's row loop, shipped
beside it) + `package.json`, `LICENSE`, `NOTICE`.
Nothing else the entry runs: no dependency, no network, no file it does not ship.

## Result

Everything below was re-run from scratch on this tree in this session: the instance data was drawn again from the
recorded seeds, every harness was re-run, and both heats were run on this box.

| | |
|---|---|
| Byte-exact on the kit's practice instance | **yes, 4/4 cases** — the kit's own `grade-local` prints `{"cases_passed":4,"cases_total":4,"passed":1}` and "L1 regrade reproduced byte for byte" |
| Byte-exact on 7 further drawn instances | **yes, 28/28 cases** byte for byte against the kit's oracle |
| Byte-exact on the fuzz battery | **yes, 3 060/3 060** random and mutated pairs against `vendor/makefun-diff` itself — **3 092/3 092** with the practice and drawn cases |
| Byte-exact on 12 large adversarial shapes | **yes, 12/12** (up to 5 000 lines a side, D to 5 000) |
| Byte-exact through the entry's own driver | **yes, 8/8 instances** (`answers.json` compared as bytes: practice + the 7 drawn) |
| House baseline, net CPU | **1 590–1 683 ms** (15- and 21-round heats) |
| This entry, net CPU | **299–301 ms** on the same heats |
| **Speedup** | **5.31x–5.59x**; paired per-round median **5.42x–5.74x**, never below 3.98x in 36 rounds |
| The previous build (`work/prev-5.6x`), same heat | 293 ms → paired **1.000x**: the total is unchanged by this round |
| Search cost | **2.94 ns per cell** of the original problem, in situ — down from **3.63** for the build it replaces in the same window (paired 1.24x, faster in 15 of 15 rounds) and 3.9 in the last report |
| The kernel alone | **2.56 ns per cell** (72.2 ms over the practice set), unchanged |
| The previous build kept | `work/prev-5.6x/` (solve.js, main.ts, search.wasm, package.json), and it is also `work/b2/prev56/` |

Two heats of this build, each with the null entry as the control and every run's `answers.json` compared with the
reference bytes (no run ever mismatched):

| heat | baseline net | entry net | speedup (trimmed mean) | paired per-round median | paired spread |
|---|---|---|---|---|---|
| 15 rounds, null + baseline + previous + this | 1 590 ms | 299 ms | **5.31x** | 5.42x | 4.80–6.07 |
| 21 rounds, null + baseline + this | 1 683 ms | 301 ms | **5.59x** | 5.74x | 3.98–6.70 |

The method is the rules' heat shape: one untimed warm-up round, then timed rounds with the baseline, the entry and the
null entry once each, every run pinned to one CPU, each run net of the null entry's median, and the trimmed mean
dropping the two fastest and two slowest. **The box is shared and drifts**: the null median alone read 150–226 ms
across the heats of this session, and the same baseline code read 1 590 ms in one heat and 1 683 ms in the next. Call
the speedup **about 5.3–5.6x**, with the paired per-round ratio (which measures both entries under the same
conditions) the stablest figure.

## What this round changed, and what it was worth

The last report left one number short of its target: the search cost **3.9 ns per cell** in situ while the kernel
alone ran at 2.4–2.6. The difference was once-a-run work landing inside the search: the multiset bound's per-case
allocations, the kernel's TurboFan compile on its first call, and per-case copies. This round attacks exactly that.
Measured with the established instrument (`work/v3/insitu.mjs`, one cold process a sample, the `searchRows` call
wrapped in a CPU timer, the entry's own flags), 15 interleaved rounds:

| build | search ms (median) | ns per cell | best sample |
|---|---|---|---|
| the previous build, `work/prev-5.6x` | 102.3 | 3.631 | 92.8 ms |
| this entry | **82.8** | **2.938** | 77.1 ms |

Paired per round, this entry's search is **1.24x** the previous build's, and it was faster in **15 of 15** rounds
(spread 1.01–1.31x). That is the ~3 ns/cell target, met.

Three changes, in the order they pay:

1. **The multiset bound no longer allocates, fills or scans anything per case.** It used to build two count arrays of
   `2 * distinct + 3` ints (~800 KB for the practice set) per case, fill both, walk the middles twice to count, then
   scan the whole table to sum the differences: **10.9 ms** of the first case's search and 3.0 ms over the set warm.
   The count now rides along the interning loop, which is already looking at every line as it is given its id: one
   slot per line (a bare last line in a slot of its own, since a line without its `"\n"` never equals one with it),
   and the running sum of `|countOld - countNew|` is updated as each line is counted. Nothing is allocated, filled or
   scanned. It is counted over the whole texts rather than the middles, which is the *same number* — the texts'
   common prefix and suffix are the same lines on both sides and cancel out of the difference — and
   `work/v3/boundcheck.mjs` checks that on 3 237 shapes (the practice set, the 7 drawn instances, 3 000 fuzz pairs,
   the mutated copies, and the awkward shapes): **3 237/3 237 equal**, so the band the search starts with is the same
   number as before, not a looser one.
2. **The kernel's first call no longer compiles inside a case's search.** With `--no-liftoff`, the kernel's TurboFan
   compile happens on its first call: a trivial 2×2 call measures **2.2–3.1 ms** against 0.01 ms for the second. The
   module now makes that call itself, at import, on a two-line pair, and checks it answers 2. It costs ~1.5 ms at
   import and takes the compile out of the first case's search. This is a **move, not a saving** — the total is
   where it was, and the report does not claim otherwise — but it is what puts the once-a-run figure on the same
   footing as the per-cell one, which is the whole point of measuring the search in situ.
3. **The copies are gone.** The middles are copied straight out of the interned ids into the kernel's memory, so no
   per-case middle array exists outside it (the old code built a fresh `Int32Array` and copied twice); the id
   buffers, the bound's count table and the direction buffer are reused from case to case. That is 1.6 ms of
   allocation in the first case and ~0.2 ms of copies in each case after.

Inside a cold graded run, the search is now **82.8 ms**, and the kernel alone on the same middles is **72.2 ms**:

| | ms | ns per cell of the original problem |
|---|---|---|
| the kernel alone, warm, on the practice middles (`work/v3/ktime.mjs`, median of 9 rounds a band) | 72.2 | **2.56** |
| the search in situ, cold process (median of 15) | 82.8 | **2.94** |
| of which the first case's one-time cost — the kernel's growth to ~9.5 MB and the first touch of ~1 800 fresh decision pages, the bound's first call, the timer's own first-case JIT | ~10.6 | ~0.38 |

Per case in a cold process the search reads 23.4, 21.9, 15.0 and 23.7 ms (medians of 4 samples), which tracks the
cells each case computes, not a per-case constant: the one-time work really is once a run now.

**What is left in the ~10 ms gap** is the first touch of the decision area, and it was attacked: pre-sizing the area
from the band before the call (one `memory.grow` instead of the kernel's own) measures 1.01x on the search, i.e.
nothing, and pre-growing the memory and *then* letting the kernel write it for the first time reads **63 ms** for
case 0 against **23.5 ms** for the shipped growth pattern, because pre-growing moves ~1 800 first-touch faults into
the kernel's own loop where each costs ~25 µs on this box. Filling the area with zeros before the call makes the
kernel's first call cheap again (14–18 ms) but the fill costs 8–9 ms itself, so the net is 6–8 ms of a ~280 ms
body, and it did not show up in the search timer once the shipped growth pattern was restored. Not adopted.

## What did not work (measured, discarded)

- **Pre-sizing the decision area from the band** (`work/opt/L-exact.js`): one grow instead of the kernel's own
  growth. Paired against the guess, 1.01x on the search — nothing. Pre-grow *and* pre-fill: also nothing in situ.
  Reverted; the kernel still grows its own decision area and the first guess sizes it from the middles.
- **Counting the bound in a separate pass after interning**, with the same reused table (`work/opt/v3-solve.js`):
  byte-identical output and equal in the heat, but the in-situ search read 114 ms against 83 ms for the shipped
  build in the same window — four walks over the ids with a count-slot access each cost more than counting while
  the interning loop already has the id in hand. Discarded.
- **`--invocation-count-for-maglev=2`**: 1.00x on the search, 1.05x on the per-case body, spread 0.74–1.24 — inside
  this box's noise; not adopted. **`--always-turbofan`**: the same, 0.99x; not adopted. Of the three flags the driver
  already set, two were re-measured alone this round: dropping `--no-liftoff` costs **1.50x** on the search and
  **1.11x** on the body, dropping `--invocation-count-for-turbofan=2` costs **1.09x** on the search and 1.03x on the
  body (`--osr-from-maglev` was not dropped alone; it is kept on the earlier measurement). So **all three guarded
  flags stay**, each still in a `try`/`catch` so a V8 that does not know it keeps its default.
- **Sizing the count table to the band instead of the band to the count table**, **unrolling the kernel's row loop by
  two**, **32-bit decision words, `Int8Array`/`Uint8Array` variants, the diagonals in two parity-split arrays** — all
  measured earlier and still within noise of the shipped kernel; each is a rewrite of the loop that has to be
  re-proven cell by cell, and none of them buys anything here.

## What the total does, and why this round's win is a search-cost win

The heat on this box cannot resolve 6%: two byte-identical copies of the previous build, run against each other for
25 rounds, read **1.016x** by trimmed means and **0.981x** by the paired per-round median. The ~20 ms the search gave
back is 6% of the entry's 300 ms net, which sits inside that floor — the heat reads the total as unchanged
(entry 299–301 ms against 293 ms for the build it replaces, paired 1.000x). The honest statement is: **this round
makes the search cheap and leaves the total where it was**; what it buys is that the once-a-run cost is no longer
charged to the search, so the 2.94 ns/cell figure now describes the search rather than the process's first case.

## Why it cannot drift from the reference

- The kernel is the reference's rule, unchanged, and this round did not touch `search.wasm` (1 000 bytes; md5
  `25936ff97c813675fefa2d0da0c16711` in both builds): the same greedy Myers over the lines between the common prefix
  and the common suffix, the same tie-break (the deletion when a deletion and an insertion reach the same point,
  otherwise the candidate further into the old text), the same refusal to step past either end, the same absence of
  edge-diagonal pruning, and the same first path to both ends.
- The band cannot change an answer: it only removes cells no path reaching the ends by row B can pass through, and
  that is *verified*, not assumed — `work/v3/kcheck.mjs` runs the banded kernel against the unbanded one on the
  practice cases and on 3 000 random pairs, and compares D, the winning diagonal and the winning path's move
  sequence for a full band and for every band from |delta|+1 up to D−1 *and* every band at and above D; a band below D
  must return −1, never a different answer. Re-run on this tree: **banded kernel: all match**.
- The bound the band starts from is the same number as before, not a looser one: `work/v3/boundcheck.mjs`,
  3 237/3 237.
- `work/b2/verify-all.mjs` compares `run()` with `vendor/makefun-diff/index.js` itself: the 4 practice cases, 28
  cases from 7 further seeds drawn by the kit's own generator, and 3 060 random/mutated pairs (empty text, one line,
  no final newline on either side, CRLF, runs of repeated lines, moved blocks, swapped pairs, doubled lines,
  inserted lines).
- `work/b2/verify-extra.mjs` pushes the same comparison to shapes the grader's sizes do not reach: 4 000-line texts,
  a 2 500 × 2 500 all-distinct pair (D = 5 000, a decision area the kernel must grow), a reversed 1 200-line text, a
  duplicate-heavy 3 000-line pair, and a bare last line at scale.
- `work/b2/verify-entry.sh` runs the entry's own `main.ts` over the practice instance and the 7 drawn ones and
  compares `answers.json` with the reference answers, byte for byte: 8 of 8 pass.
- `node cli/makefun.mjs grade-local --kit . --bot <repo> --worktree --driver process` (the kit's own grader, which
  runs the entry twice and regrades the output) passes 4/4 and prints "L1 regrade reproduced byte for byte".

## Reproducing

```
# 1. the practice input and its reference answers, straight from the kit, and the 7 drawn instances from their seeds
work/b2/prep.sh
for i in 1 2 3 4 5 6 7; do node work/gen-instance.mjs "$(cat work/instances/seed-$i.txt)" work/instances/s$i; done

# 2. correctness: run() against the reference implementation (FUZZ=3000 for the long battery)
FUZZ=3000 node work/b2/verify-all.mjs ./solve.js       # 3092 passed, 0 failed
node work/b2/verify-extra.mjs ./solve.js               # 12 passed, 0 failed

# 3. the entry's own main.ts, byte-compared with the reference answers
work/b2/verify-entry.sh .                              # 8 instances, all byte-identical

# 4. the banded kernel against the unbanded one, cell by cell, and the bound against the previous build's
MAKEFUN_INPUT_DIR=work/b2/in node work/v3/kcheck.mjs work/v3/search-4x.wasm search.wasm
node work/v3/boundcheck.mjs                            # 3237/3237 the same number

# 5. the heat: null, the house baseline, the previous build and this entry, interleaved, one CPU, trimmed means
#    (work/b2/base is the kit's own baselines/makefun-diff, work/b2/null the do-nothing control,
#     work/b2/prev56 the previous build, work/b2/entry this one)
work/b2/heat.sh work/b2/in work/b2/golden/practice.json 15 base prev56 entry
work/b2/heat.sh work/b2/in work/b2/golden/practice.json 21 base entry

# 6. the search's cost per cell: kernel alone, then inside a cold graded run, then the two builds A/B
MAKEFUN_INPUT_DIR=work/b2/in node work/v3/ktime.mjs work/v3/search-4x.wasm search.wasm
for i in 1 2 3 4 5 6 7 8 9; do MAKEFUN_INPUT_DIR=work/b2/in node work/v3/insitu.mjs solve.js; done
bash work/v3/insitu-ab.sh 15 tag work/b2/prev56/solve.js work/b2/entry/solve.js
```

`work/v3/insitu.mjs` writes its timing-instrumented copy of whichever `solve.js` it is given, runs it once, and
deletes the copy; `work/v3/insitu-ab.sh` rotates two or more builds through cold processes so the box's drift lands
on all of them. Note that the instrument reads the entry's own `main.ts` next to the `solve.js` it is given to pick
up the V8 flags — a build copied to a directory without its `main.ts` runs with the default flags and reads ~1.6x
slower, which cost this session an hour. The per-phase profiles live in `work/opt/` (`phaserun2.mjs`, `kcold.mjs`,
`nosearch.mjs`), and `work/opt/final-solve.js` is the shipped `solve.js` byte for byte. `search.wasm` is rebuilt from
`work/v3/gen.py` (`python3 work/v3/gen.py search.wasm`), which needs `work/v3/asm.py`.

## Repository size

The rules cap an entry's repository at 1 MiB. The entry is `main.ts` (1 990 B) + `solve.js` (16 846 B) + `search.wasm`
(1 000 B) + `package.json` (23 B) + `LICENSE` (1 075 B) + `NOTICE` (329 B) — about 21 KB — and this tree, report and
timing/verification tooling and the wasm assembler included, is well under the cap. The multi-megabyte instance data,
goldens and build outputs used during development were removed; `prep.sh`, `gen-instance.mjs` and the kit regenerate
them.
