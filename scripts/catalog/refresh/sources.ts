import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import type { Repository } from './discover.ts';
import { writeState } from './state.ts';

export const sourceFiles = ['AGENTS.md', 'CLAUDE.md'];
const concurrency = 16;
const attempts = 4;

export interface RemoteSource {
  repositoryId: number;
  repository: string;
  path: string;
  blobSha: string;
}

// Returns the file bytes, or undefined when the repository has no such file.
export type RawRequest = (repository: Repository, path: string) => Promise<Buffer | undefined>;

export function repositoryPath(name: string): string {
  return `/repos/${name.split('/').map(encodeURIComponent).join('/')}`;
}

export function rawRequest(): RawRequest {
  return async (repository, path) => {
    const segments = [...repository.name.split('/'), repository.defaultBranch, path].map(encodeURIComponent);
    const url = `https://raw.githubusercontent.com/${segments.join('/')}`;
    for (let attempt = 1; ; attempt++) {
      try {
        const response = await fetch(url, { signal: AbortSignal.timeout(30_000) });
        if (response.ok) {
          return Buffer.from(await response.arrayBuffer());
        }
        await response.body?.cancel();
        if (response.status === 404) {
          return undefined;
        }
        if (response.status !== 429 && response.status < 500) {
          throw new Error(`GitHub returned HTTP ${response.status} for ${repository.name}/${path}.`);
        }
        if (attempt === attempts) {
          throw new Error(`GitHub kept returning HTTP ${response.status} for ${repository.name}/${path}.`);
        }
      } catch (error) {
        if (attempt === attempts || (error instanceof Error && error.message.startsWith('GitHub returned'))) {
          throw error;
        }
      }
      await new Promise((resolve) => setTimeout(resolve, 1000 * 2 ** attempt));
    }
  };
}

function gitBlobSha(content: Buffer): string {
  return createHash('sha1').update(`blob ${content.length}\0`).update(content).digest('hex');
}

export async function discoverSources(
  request: RawRequest,
  state: string,
  repositories: Repository[],
  { scanId, deadline = Infinity }: { scanId: string; deadline?: number }
): Promise<{ sources: RemoteSource[]; remaining: number }> {
  const sources: RemoteSource[] = [];
  const journal = join(state, 'checks.jsonl');
  const checks = new Map<string, string | null>();
  if (existsSync(journal)) {
    const saved = readFileSync(journal, 'utf8');
    // An interrupted append may leave an unterminated record.
    for (const line of saved.slice(0, saved.lastIndexOf('\n') + 1).split('\n')) {
      if (line) {
        const [key, blobSha] = JSON.parse(line) as [string, string | null];
        checks.set(key, blobSha);
      }
    }
  }

  const queue: { repository: Repository; path: string; key: string }[] = [];
  const retained: string[] = [];
  for (const repository of repositories) {
    for (const path of sourceFiles) {
      const key = JSON.stringify([
        repository.id,
        repository.name,
        repository.defaultBranch,
        repository.pushedAt ?? scanId,
        path
      ]);
      const blobSha = checks.get(key);
      if (blobSha === undefined || (blobSha !== null && !existsSync(join(state, 'blobs', blobSha)))) {
        queue.push({ repository, path, key });
      } else {
        retained.push(JSON.stringify([key, blobSha]));
        if (blobSha !== null) {
          sources.push({ repositoryId: repository.id, repository: repository.name, path, blobSha });
        }
      }
    }
  }
  writeState(journal, retained.length ? `${retained.join('\n')}\n` : '');

  let next = 0;
  let remaining = queue.length;
  let failed = false;
  async function worker(): Promise<void> {
    while (!failed && Date.now() < deadline) {
      const check = queue[next++];
      if (!check) {
        return;
      }
      const { repository, path, key } = check;
      try {
        const content = await request(repository, path);
        const blobSha = content?.length ? gitBlobSha(content) : null;
        if (blobSha !== null && content) {
          writeState(join(state, 'blobs', blobSha), content);
          sources.push({ repositoryId: repository.id, repository: repository.name, path, blobSha });
        }
        appendFileSync(journal, `${JSON.stringify([key, blobSha])}\n`);
        remaining--;
      } catch (error) {
        failed = true;
        throw error;
      }
    }
  }
  const results = await Promise.allSettled(Array.from({ length: concurrency }, worker));
  for (const result of results) {
    if (result.status === 'rejected') {
      throw result.reason;
    }
  }
  sources.sort((a, b) => a.repositoryId - b.repositoryId || a.path.localeCompare(b.path, 'en'));
  return { sources, remaining };
}
