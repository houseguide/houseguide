import { randomUUID } from 'node:crypto';
import { join, resolve } from 'node:path';
import { argv, env } from 'node:process';
import { parseArgs } from 'node:util';

import { discoverRepositories, parseCutoff, type Repository } from './discover.ts';
import { fetchChangedSources } from './fetch.ts';
import { githubRequest } from './github.ts';
import { discoverSources, rawRequest } from './sources.ts';
import { readState, writeState } from './state.ts';

interface CollectionSnapshot {
  cutoff: number;
  scanId: string;
  repositories: Repository[];
}

const { values } = parseArgs({
  args: argv.slice(2),
  options: {
    cutoff: { type: 'string' },
    out: { type: 'string', default: 'out/catalog-refresh/raw' },
    resume: { type: 'boolean' },
    'budget-minutes': { type: 'string' }
  }
});

const cutoff = parseCutoff(values.cutoff);
const out = resolve(values.out);
const budget = values['budget-minutes'] === undefined ? Infinity : Number(values['budget-minutes']);
if (!(budget > 0) || (values['budget-minutes'] !== undefined && !Number.isFinite(budget))) {
  throw new Error('--budget-minutes must be a positive finite number.');
}
const deadline = Date.now() + budget * 60_000;
const request = githubRequest(env.CATALOG_GITHUB_TOKEN || env.GH_TOKEN);
const snapshotPath = join(out, 'repositories.json');
let snapshot = readState<CollectionSnapshot>(snapshotPath);
if (values.resume) {
  if (!snapshot || snapshot.cutoff !== cutoff) {
    throw new Error('Resuming collection requires a repository snapshot with the same cutoff.');
  }
} else {
  const repositories = await discoverRepositories(request, cutoff);
  snapshot = { cutoff, scanId: randomUUID(), repositories };
  writeState(snapshotPath, `${JSON.stringify(snapshot)}\n`);
}

console.log(`Collecting from ${snapshot.repositories.length} public repositories with at least ${cutoff} stars.`);
const { sources, remaining } = await discoverSources(rawRequest(), out, snapshot.repositories, {
  scanId: snapshot.scanId,
  deadline
});
if (remaining === 0) {
  const active = await fetchChangedSources(request, out, sources);
  console.log(
    `Collected ${active.length} instruction files from ${new Set(active.map((s) => s.repository)).size} repositories.`
  );
} else {
  console.log(`Collection checkpoint saved with ${remaining} file checks remaining.`);
}
writeState(join(out, 'collection-status.json'), `${JSON.stringify({ complete: remaining === 0, remaining })}\n`);
