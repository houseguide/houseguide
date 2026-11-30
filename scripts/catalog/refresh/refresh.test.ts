import { expect, test } from 'bun:test';
import { appendFileSync, mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { RuleCandidate } from '../records.ts';
import { groupSemantically, maxRules, type RuleGroup, refineStructure, selectRules, support } from './curate.ts';
import { discoverRepositories } from './discover.ts';
import { distillSources } from './distill.ts';
import { fetchChangedSources, readBlob } from './fetch.ts';
import type { GitHubRequest } from './github.ts';
import { findStateArtifact } from './restore.ts';
import { discoverSources, type RawRequest } from './sources.ts';

test('restore selects the newest retained checkpoint even after a failed run', async () => {
  const request: GitHubRequest = async <T>(path: string) => {
    if (path.includes('/workflows/')) {
      return { workflow_runs: [{ id: 12 }, { id: 11, conclusion: 'failure' }, { id: 10, conclusion: 'success' }] } as T;
    }
    if (path.includes('/12/')) {
      return { artifacts: [] } as T;
    }
    if (path.includes('/11/')) {
      return {
        artifacts: [
          { name: 'catalog-state-11-1', expired: false, created_at: '2026-11-20' },
          { name: 'catalog-state-11-2', expired: false, created_at: '2026-11-21' },
          { name: 'catalog-state-11-3', expired: true, created_at: '2026-11-22' }
        ]
      } as T;
    }
    throw new Error(`Unexpected fixture request: ${path}`);
  };
  expect(await findStateArtifact(request, 'example/project')).toEqual({ runId: 11, name: 'catalog-state-11-2' });
});

test('collection continuation restores the checkpoint for its own run', async () => {
  const request: GitHubRequest = async <T>(path: string) => {
    expect(path).toBe('/repos/example/project/actions/runs/11/artifacts?per_page=100');
    return {
      artifacts: [
        { name: 'catalog-state-11-3', expired: false, created_at: '2026-11-23' },
        { name: 'catalog-collection-11-2', expired: false, created_at: '2026-11-22' },
        { name: 'catalog-collection-11-1', expired: false, created_at: '2026-11-21' }
      ]
    } as T;
  };
  expect(await findStateArtifact(request, 'example/project', { prefix: 'catalog-collection', runId: 11 })).toEqual({
    runId: 11,
    name: 'catalog-collection-11-2'
  });
});

function searchFixture(
  repositories: { id: number; stars: number; created: number }[],
  options: { phantom?: number } = {}
) {
  const queries: string[] = [];
  const request: GitHubRequest = async <T>(path: string) => {
    const params = new URL(path, 'https://api.github.com').searchParams;
    const q = params.get('q') ?? '';
    queries.push(q);
    const stars = /stars:(?:>=(\d+)|(\d+)\.\.(\d+))/.exec(q);
    const created = /created:(\S+)\.\.(\S+)/.exec(q);
    const [min, max] = stars?.[1] ? [Number(stars[1]), Infinity] : [Number(stars?.[2]), Number(stars?.[3])];
    const [from, to] = created
      ? [Date.parse(created[1] ?? '') / 1000, Date.parse(created[2] ?? '') / 1000]
      : [-Infinity, Infinity];
    const matches = repositories.filter(
      (r) => r.stars >= min && r.stars <= max && r.created >= from && r.created <= to
    );
    const page = Number(params.get('page'));
    const size = Number(params.get('per_page'));
    return {
      total_count: matches.length + (options.phantom ?? 0),
      incomplete_results: false,
      items: matches.slice((page - 1) * size, page * size).map((r) => ({
        id: r.id,
        full_name: `owner/repo-${r.id}`,
        default_branch: 'main',
        stargazers_count: r.stars,
        private: false
      }))
    } as T;
  };
  return { request, queries };
}

test('discovery splits by stars, then by creation date, to enumerate more than the search cap', async () => {
  const repositories = Array.from({ length: 2500 }, (_, index) => ({
    id: index + 1,
    stars: index < 1500 ? 1000 : 1000 + index,
    created: 1_600_000_000 + index * 1000
  }));
  const { request, queries } = searchFixture(repositories);
  const found = await discoverRepositories(request, 1000, () => {});
  expect(found.map(({ id }) => id)).toEqual(repositories.map(({ id }) => id));
  expect(queries.some((q) => q.includes('stars:1000..1000 created:'))).toBe(true);
});

test('discovery reports a search count it cannot reach instead of failing', async () => {
  const repositories = Array.from({ length: 250 }, (_, index) => ({
    id: index + 1,
    stars: 2000,
    created: 1_600_000_000
  }));
  const { request } = searchFixture(repositories, { phantom: 2 });
  const messages: string[] = [];
  const found = await discoverRepositories(request, 1000, (message) => messages.push(message));
  expect(found).toHaveLength(250);
  expect(messages).toContain('Discovery: stars:>=1000 reported 252 results and returned 250.');
});

test('source listing stores root instruction files as verified blobs that fetching reuses', async () => {
  const state = mkdtempSync(join(tmpdir(), 'catalog-sources-'));
  const repositories = [
    { id: 2, name: 'b/repo', defaultBranch: 'main', stars: 1000 },
    { id: 1, name: 'a/repo', defaultBranch: 'trunk', stars: 1000 },
    { id: 3, name: 'c/none', defaultBranch: 'main', stars: 1000 }
  ];
  const files: Record<string, string> = {
    'a/repo/AGENTS.md': '# A\n',
    'b/repo/CLAUDE.md': '# B\n',
    'b/repo/AGENTS.md': ''
  };
  const request: RawRequest = async ({ name }, path) => {
    const content = files[`${name}/${path}`];
    return content === undefined ? undefined : Buffer.from(content);
  };
  const { sources } = await discoverSources(request, state, repositories, { scanId: 'fixture' });
  expect(sources.map(({ repository, path }) => `${repository}/${path}`)).toEqual([
    'a/repo/AGENTS.md',
    'b/repo/CLAUDE.md'
  ]);
  const api: GitHubRequest = async (path) => {
    throw new Error(`Unexpected API request: ${path}`);
  };
  const active = await fetchChangedSources(api, state, sources);
  expect(readBlob(state, active[0]?.blobSha ?? '').toString()).toBe('# A\n');
});

test('collection streams finished checks and reuses them after interruption and rediscovery', async () => {
  const state = mkdtempSync(join(tmpdir(), 'catalog-resume-'));
  const changed = { id: 1, name: 'a/repo', defaultBranch: 'main', stars: 1000, pushedAt: '2026-11-20T00:00:00Z' };
  const stable = { id: 2, name: 'b/repo', defaultBranch: 'main', stars: 1000, pushedAt: '2026-11-20T00:00:00Z' };
  const repositories = [changed, stable];
  const journal = join(state, 'checks.jsonl');
  const blocked = Promise.withResolvers<never>();
  const interrupted = discoverSources(
    async ({ id }, path) => {
      if (id === 1 && path === 'AGENTS.md') {
        return blocked.promise;
      }
      return id === 2 && path === 'AGENTS.md' ? Buffer.from('# Agents\n') : undefined;
    },
    state,
    repositories,
    { scanId: 'first' }
  );
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(readFileSync(journal, 'utf8').trimEnd().split('\n')).toHaveLength(3);
  blocked.reject(new Error('interrupted'));
  await expect(interrupted).rejects.toThrow('interrupted');
  appendFileSync(journal, '["torn record');

  const requests: string[] = [];
  const request: RawRequest = async ({ name }, path) => {
    requests.push(`${name}/${path}`);
    return Buffer.from('# Updated\n');
  };
  const expired = await discoverSources(request, state, repositories, { scanId: 'first', deadline: 0 });
  expect(expired.remaining).toBe(1);
  expect(requests).toEqual([]);
  const resumed = await discoverSources(request, state, repositories, { scanId: 'first' });
  expect(resumed.remaining).toBe(0);
  expect(resumed.sources.map(({ repository }) => repository)).toEqual(['a/repo', 'b/repo']);
  expect(requests).toEqual(['a/repo/AGENTS.md']);

  requests.length = 0;
  const fresh = await discoverSources(request, state, [{ ...changed, pushedAt: '2026-12-01T00:00:00Z' }, stable], {
    scanId: 'fresh'
  });
  expect(requests).toEqual(['a/repo/AGENTS.md', 'a/repo/CLAUDE.md']);
  expect(fresh.sources.map(({ repository }) => repository)).toEqual(['a/repo', 'a/repo', 'b/repo']);
  const reduced = await discoverSources(request, state, [stable], { scanId: 'reduced' });
  expect(reduced.sources.map(({ repository }) => repository)).toEqual(['b/repo']);
});

async function distillFixture(infer: (prompt: string) => Promise<unknown>) {
  const state = mkdtempSync(join(tmpdir(), 'catalog-distill-'));
  const repository = { id: 1, name: 'a/repo', defaultBranch: 'main', stars: 1000 };
  const request: RawRequest = async () => Buffer.from('# Agents\nRun the tests.\n');
  const { sources } = await discoverSources(request, state, [repository], { scanId: 'fixture' });
  const api: GitHubRequest = async (path) => {
    throw new Error(`Unexpected API request: ${path}`);
  };
  const active = await fetchChangedSources(api, state, sources);
  return {
    state,
    run: async () => (await distillSources(state, active, { provider: 'copilot', model: 'auto' }, infer)).findings
  };
}

function keyOf(prompt: string): string {
  return JSON.parse(prompt.slice(prompt.lastIndexOf('\n\n') + 2)).inputs[0].key;
}

test('distillation keeps valid findings and drops a malformed observation', async () => {
  const { run } = await distillFixture(async (prompt) => ({
    results: [
      {
        key: keyOf(prompt),
        rules: [
          { action: 'Run the tests.', trigger: 'always', scope: 'repo', exceptions: [], useCase: 'verify', line: 2 }
        ],
        structure: [{ kind: 'heading', line: 2, topic: 'not-a-topic', level: 1 }]
      }
    ]
  }));
  const findings = await run();
  expect(findings).toHaveLength(1);
  expect(findings[0]?.rules.map(({ action }) => action)).toEqual(['Run the tests.']);
  expect(findings[0]?.structure).toEqual([]);
});

test('distillation skips a batch that keeps failing without caching it, but stops on quota', async () => {
  let calls = 0;
  const failing = await distillFixture(async () => {
    calls++;
    return { results: [] };
  });
  expect(await failing.run()).toEqual([]);
  expect(calls).toBe(3);
  expect(() => readdirSync(join(failing.state, 'distilled'))).toThrow();

  const quota = await distillFixture(async () => {
    throw new Error('Copilot quota or rate limit reached.');
  });
  await expect(quota.run()).rejects.toThrow('quota');
});

test('distillation sends short keys, numbered lines, and headings outside code fences', async () => {
  let sent: { key: string; headings: unknown[]; lines: string[] }[] = [];
  const state = mkdtempSync(join(tmpdir(), 'catalog-format-'));
  const request: RawRequest = async () => Buffer.from('# Agents\n```sh\n# not a heading\n```\n## Testing\nRun it.\n');
  const { sources } = await discoverSources(
    request,
    state,
    [{ id: 1, name: 'a/repo', defaultBranch: 'main', stars: 1000 }],
    { scanId: 'fixture' }
  );
  const api: GitHubRequest = async (path) => {
    throw new Error(`Unexpected API request: ${path}`);
  };
  const active = await fetchChangedSources(api, state, sources);
  const { findings } = await distillSources(state, active, { provider: 'copilot', model: 'auto' }, async (prompt) => {
    sent = JSON.parse(prompt.slice(prompt.lastIndexOf('\n\n') + 2)).inputs;
    return { results: [{ key: '1', rules: [], structure: [{ kind: 'heading', line: 5, topic: 'verification' }] }] };
  });
  expect(sent[0]?.key).toBe('1');
  expect(sent[0]?.lines.slice(0, 2)).toEqual(['1: # Agents', '2: ```sh']);
  expect(sent[0]?.headings).toEqual([
    { line: 1, level: 1, text: 'Agents' },
    { line: 5, level: 2, text: 'Testing' }
  ]);
  expect(findings[0]?.structure).toEqual([{ kind: 'heading', line: 5, topic: 'verification', level: 2 }]);
});

function candidate(action: string, repository: string): RuleCandidate {
  return {
    action,
    trigger: 'always',
    scope: 'repo',
    exceptions: [],
    provenance: [{ sha256: repository, sources: [{ repository, path: 'AGENTS.md' }], line: 1 }]
  };
}

test('curation merges paraphrases, drops rejected rules, and counts support by repository', async () => {
  const candidates = [
    candidate('Run the tests.', 'a/one'),
    candidate('Execute the test suite.', 'b/two'),
    candidate('Use our internal deploy bot.', 'c/three')
  ];
  const groups = await groupSemantically(candidates, async () => ({
    groups: [{ id: 'n1', action: 'Run the tests before handoff.', trigger: 'always', scope: 'repo', exceptions: [] }],
    assignments: [
      { candidate: 'c1', group: 'n1' },
      { candidate: 'c2', group: 'n1' },
      { candidate: 'c3', group: 'drop' }
    ]
  }));
  expect(groups.map(({ id, action, members }) => [id, action, support(members)])).toEqual([
    ['g1', 'Run the tests before handoff.', 2]
  ]);
});

test('curation retries invalid selections and never exceeds the rule cap', async () => {
  const groups: RuleGroup[] = [
    {
      id: 'g1',
      action: 'A',
      trigger: 't',
      scope: 's',
      exceptions: [],
      members: [candidate('A', 'x/1'), candidate('A', 'x/2')]
    }
  ];
  const replies = [
    { rules: [{ group: 'g9', action: 'A', trigger: 't', scope: 's', exceptions: [] }] },
    {
      rules: Array.from({ length: maxRules + 1 }, () => ({
        group: 'g1',
        action: 'A',
        trigger: 't',
        scope: 's',
        exceptions: []
      }))
    },
    { rules: [{ group: 'g1', action: 'Run A.', trigger: 't', scope: 's', exceptions: [] }] }
  ];
  const rules = await selectRules(groups, async () => replies.shift());
  expect(rules).toEqual([{ group: 'g1', support: 2, action: 'Run A.', trigger: 't', scope: 's', exceptions: [] }]);
  await expect(
    selectRules([{ ...groups[0], members: [candidate('A', 'x/1')] } as RuleGroup], async () => ({}))
  ).rejects.toThrow('No rule group is supported');
});

test('curation rewrites all six structure sections or retries', async () => {
  const topics = [
    'scope-and-precedence',
    'setup-and-commands',
    'change-workflow',
    'architecture-and-conventions',
    'verification',
    'handoff-and-contribution'
  ];
  const replies = [
    {
      introduction: 'Intro.',
      sections: topics.slice(1).map((topic) => ({ topic, guidance: `About ${topic}.` })),
      pointer: 'Point.'
    },
    {
      introduction: 'Intro.',
      sections: topics.map((topic) => ({ topic, guidance: `About ${topic}.` })),
      pointer: 'Point.'
    }
  ];
  const guide = await refineStructure({ topics: [], pointerRepositories: 0 }, async () => replies.shift());
  expect(guide).toContain('## Verification\n\nAbout verification.');
  expect(guide.match(/^## /gm)).toHaveLength(6);
});
