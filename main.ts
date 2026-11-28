// makefun-diff 1.0.0's driver: the harness runs `node /bot/main.ts` (node22). It reads every case from
// /input/cases.json (a JSON array of {id, input}), answers each one alone with run() from solve.js, and writes
// /output/answers.json: a JSON array of the answers, one per case and in the cases' order. Outside a container
// MAKEFUN_INPUT_DIR and MAKEFUN_OUTPUT_DIR stand in for /input and /output.

import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setFlagsFromString } from 'node:v8';

// V8's incremental marking off, set before solve.js is imported so all of its work runs under it (the rules: the house
// baseline runs with --no-incremental-marking, and an entry may tune V8's flags too). The two tiering flags below let
// the search's hot loop on-stack-replace from Maglev into TurboFan, and let a function tier up after its second call
// instead of its 3000th: a graded run calls each of them four times, so without them most of the run would be spent in
// the baseline and Maglev tiers. An older V8 that does not know a flag just keeps its default.
setFlagsFromString('--no-incremental-marking');
for (const flag of ['--no-liftoff', '--osr-from-maglev', '--invocation-count-for-turbofan=2']) {
  try {
    setFlagsFromString(flag);
  } catch {
    // the flag does not exist in this V8: its default stands
  }
}

/** solve.js, imported by its URL (a .js module carries no types) and typed by its contract. */
const { run } = (await import(new URL('./solve.js', import.meta.url).href)) as { run: (input: unknown) => unknown };

const INPUT_DIR = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

const cases = JSON.parse(readFileSync(join(INPUT_DIR, 'cases.json'), 'utf8')) as { id: string; input: unknown }[];
const answers: unknown[] = [];
for (const c of cases) answers.push(run(c.input));
writeFileSync(join(OUTPUT_DIR, 'answers.json'), JSON.stringify(answers));
