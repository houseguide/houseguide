// Stage 2: distill every collected file into rule and structure findings.
// Reads <work>/inventory.json and <work>/blobs, caches results in <work>/distilled, and writes
// <out>/status.json. When complete, also writes <out>/findings.json and the uncurated guides.
import { join, resolve } from 'node:path';
import { argv } from 'node:process';
import { parseArgs } from 'node:util';

import { distillSources } from './distill.ts';
import type { ActiveSource } from './fetch.ts';
import { createInference, readInferenceSettings } from './inference.ts';
import { rebuildGuides } from './rebuild.ts';
import { readState, writeState } from './state.ts';

const { values } = parseArgs({
  args: argv.slice(2),
  options: {
    work: { type: 'string', default: 'out/catalog-refresh/work' },
    out: { type: 'string', default: 'out/catalog-refresh/draft' },
    'budget-minutes': { type: 'string' }
  }
});

const work = resolve(values.work);
const out = resolve(values.out);
const budget = values['budget-minutes'] === undefined ? Number.POSITIVE_INFINITY : Number(values['budget-minutes']);
if (!(budget > 0)) {
  throw new Error('--budget-minutes must be a positive number.');
}
const sources = readState<ActiveSource[]>(join(work, 'inventory.json'));
if (!sources) {
  throw new Error(`No collected inventory in ${work}.`);
}

const settings = readInferenceSettings();
const deadline = Date.now() + budget * 60_000;
const { findings, complete, remaining } = await distillSources(
  work,
  sources,
  settings,
  createInference(settings),
  deadline
);
writeState(join(out, 'status.json'), `${JSON.stringify({ complete, remaining })}\n`);
if (complete) {
  const guides = rebuildGuides(sources, findings);
  writeState(join(out, 'findings.json'), `${JSON.stringify({ sources, findings })}\n`);
  writeState(join(out, 'instructions.md'), guides.instructions);
  writeState(join(out, 'structure.md'), guides.structure);
  console.log(`Drafted ${guides.candidates.length} uncurated rules from ${findings.length} chunks.`);
} else {
  console.log(`Distillation is incomplete with ${remaining} chunks remaining.`);
}
