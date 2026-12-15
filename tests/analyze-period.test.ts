import { execFile } from 'node:child_process';
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { executeAnalyzePeriod } from '../apps/cli/src/analyze-period.js';

const run = promisify(execFile);
let root: string;
let repo: string;
let newCommit: string;
const end = '2026-12-15T13:02:24.084+09:00';

async function git(args: string[], date?: string) {
  const { stdout } = await run('git', args, { cwd: repo, env: { ...process.env,
    ...(date ? { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date } : {}) } });
  return stdout.trim();
}

function argumentsFor(output: string) {
  return ['--repo', repo, '--author', 'author@example.com', '--period', '1w', '--end', end, '--model', 'fixture-model',
    '--context-window', '32000', '--output', join(root, output), '--cache-dir', join(root, 'cache')];
}

beforeAll(async () => {
  root = await mkdtemp(join(await realpath(tmpdir()), 'git-analyze-period-'));
  repo = join(root, 'repo');
  await run('git', ['init', '--quiet', repo]);
  await git(['config', 'user.name', 'Author']);
  await git(['config', 'user.email', 'author@example.com']);
  await writeFile(join(repo, 'restore.ts'), 'return snapshot.turn\n');
  await git(['add', '.']);
  await git(['commit', '-m', 'initial'], '2026-12-06T00:00:00Z');
  await writeFile(join(repo, 'restore.ts'), 'return { turn: snapshot.turn, sessionId: snapshot.sessionId }\n');
  await writeFile(join(repo, '.env'), 'SECRET_FROM_ENV=example\n');
  await git(['add', '.']);
  await git(['commit', '-m', 'WEB-55 reuse snapshot', '-m', 'Co-authored-by: Private Name <private@example.com>'], '2026-12-11T00:00:00Z');
  newCommit = await git(['rev-parse', 'HEAD']);
});

afterAll(async () => {
  if (!root) return;
  if (dirname(root) !== await realpath(tmpdir()) || !basename(root).startsWith('git-analyze-period-')) {
    throw new Error('Unsafe period analysis test cleanup path');
  }
  await rm(root, { recursive: true, force: true });
});

describe('analyze-period CLI', () => {
  it('selects the KST window and prepares sanitized Claude requests without calling the network', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>();
    const result = await executeAnalyzePeriod(argumentsFor('preview'), { fetch, env: {} });
    expect(result).toMatchObject({ status: 'preview', collectedCommits: 1, candidateCommits: 1, selectedCommits: 1, analyzedCases: 0,
      startAt: '2026-12-08T04:02:24.084Z', endAt: '2026-12-15T04:02:24.084Z' });
    expect(fetch).not.toHaveBeenCalled();
    const report = JSON.parse(await readFile(result.jsonPath, 'utf8'));
    expect(report.cases[0].commitOids).toEqual([newCommit]);
    const preview = JSON.parse(await readFile(report.cases[0].previewFile, 'utf8'));
    expect(preview.countRequest.system).toContain('compare a concrete benefit and cost');
    const content = preview.countRequest.messages[0].content;
    expect(content).toContain('sessionId');
    expect(content).not.toMatch(/private@example.com|Private Name|SECRET_FROM_ENV/);
    expect(preview.transmission.omitted).toContainEqual(expect.objectContaining({ reason: 'sensitive_path' }));
  });

  it('stores all problem-solving sections with original citations and reuses a successful result offline', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(async (url, init) => {
      if (new URL(String(url)).pathname.endsWith('/count_tokens')) return Response.json({ input_tokens: 1000 });
      const body = JSON.parse(init!.body as string);
      const input = JSON.parse(body.messages[0].content);
      const citation = input.excerpts.find((excerpt: { text: string }) => excerpt.text.includes('snapshot.sessionId')).citationNumber;
      const claim = (id: string, text: string) => ({ id, text, status: 'source_supported', evidence: [citation] });
      const analysis = { workItemId: input.workItemId, inputVersion: input.inputVersion,
        problem: [claim('problem-1', '세션 정보를 다시 조회'), claim('cause-1', '기존 반환값에서 세션 ID가 누락')],
        constraints: [], alternatives: [claim('alternative-1', '함께 반환해 재사용하며 반환형을 변경'),
          { id: 'alternative-2', text: '비교용 대안으로 캐시를 추가하면 반환형을 유지하나 캐시 관리가 필요', status: 'inferred', evidence: [] }],
        decision: [claim('decision-1', '세션 ID와 차례를 함께 반환')], implementation: [], results: [claim('effect-1', '기존 응답을 재사용할 수 있음')],
        verification: [], contribution: [], missingQuestions: [],
      };
      return Response.json({ type: 'message', role: 'assistant', model: 'fixture-model', stop_reason: 'end_turn',
        content: [{ type: 'text', text: JSON.stringify(analysis) }], usage: { input_tokens: 1000, output_tokens: 300 } },
      { headers: { 'request-id': 'fixture-request' } });
    });
    const selected = ['--send', '--case', newCommit.slice(0, 12)];
    const result = await executeAnalyzePeriod([...argumentsFor('send'), ...selected], { fetch, env: { ANTHROPIC_API_KEY: 'fixture-key' } });
    expect(result).toMatchObject({ status: 'analyzed', analyzedCases: 1, cachedCases: 0 });
    const report = JSON.parse(await readFile(result.jsonPath, 'utf8'));
    expect(report.cases[0].result.usage.requestId).toBe('fixture-request');
    expect(report.cases[0].result.value.problem[1].evidence[0].sourceVersion).toBe(newCommit);
    const markdown = await readFile(result.markdownPath, 'utf8');
    for (const title of ['문제 정의와 발견 근거', '원인 탐색', '대안별 트레이드오프', '적용한 해결과 근거', '영향과 성과']) {
      expect(markdown).toContain('### ' + title);
    }
    expect(markdown).toContain('(#case-001-e2)');
    expect(markdown).toContain('**추론·비교용**');
    expect(await executeAnalyzePeriod([...argumentsFor('repeat'), ...selected], { fetch, env: {} }))
      .toMatchObject({ status: 'analyzed', cachedCases: 1 });
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('reports a rejected generation as a failed case with its original evidence preserved', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(async url => {
      if (new URL(String(url)).pathname.endsWith('/count_tokens')) return Response.json({ input_tokens: 1000 });
      return Response.json({ type: 'error', error: { type: 'overloaded_error', message: 'fixture failure' } }, { status: 529 });
    });
    const result = await executeAnalyzePeriod([...argumentsFor('failure'), '--send', '--model-epoch', 'failure-fixture'],
      { fetch, env: { ANTHROPIC_API_KEY: 'fixture-key' } });
    expect(result).toMatchObject({ status: 'partial', analyzedCases: 0, failedCases: 1 });
    const report = JSON.parse(await readFile(result.jsonPath, 'utf8'));
    expect(report.cases[0]).toMatchObject({ state: 'failed', reason: expect.stringContaining('http_error') });
    await expect(readFile(report.cases[0].evidenceFile, 'utf8')).resolves.toContain(newCommit);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('stops queued requests when Claude reports a depleted account', async () => {
    for (let index = 0; index < 4; index++) {
      await writeFile(join(repo, 'change.ts'), 'export const step = ' + index + '\n');
      await git(['add', 'change.ts']);
      await git(['commit', '-m', 'change ' + index], '2026-12-12T00:00:0' + index + 'Z');
    }
    const fetch = vi.fn<typeof globalThis.fetch>(async () => Response.json({
      type: 'error', error: { type: 'invalid_request_error', message: 'Your credit balance is too low. PRIVATE_PROVIDER_INFO' },
    }, { status: 400 }));
    const result = await executeAnalyzePeriod([...argumentsFor('billing'), '--send', '--model-epoch', 'billing-fixture'],
      { fetch, env: { ANTHROPIC_API_KEY: 'fixture-key' } });
    expect(result).toMatchObject({ status: 'partial', accountBlocked: 'credit_balance', analyzedCases: 0, failedCases: 3, pendingCases: 2 });
    expect(fetch).toHaveBeenCalledTimes(3);
    const report = await readFile(result.jsonPath, 'utf8');
    expect(report).not.toContain('PRIVATE_PROVIDER_INFO');
    expect(JSON.parse(report).cases.filter((item: { state: string }) => item.state === 'not_run')).toHaveLength(2);
  }, 20_000);
});
