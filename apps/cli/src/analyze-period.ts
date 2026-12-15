import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import type { LocalEvidencePacket } from '@git-analyze/core';
import { CLAUDE_PROBLEM_ANALYSIS_PROMPT_VERSION, collectLocalHistory, TransmissionError, type analysisProviderFailure } from '@git-analyze/providers';
import { executeAnalyze } from './analyze.js';
import { hash } from './analysis-cache.js';
import { readBoundedJson } from './analysis-input.js';
import { reserveAnalysisDirectory, saveAnalysisReports } from './analysis-report.js';
import type { PreparedCandidateReport } from './candidate-report.js';
import { parseCollectOptions, parsePeriodEnd } from './collect-options.js';
import { executeEvidence } from './evidence.js';
import { writeHistoryReports } from './history-report.js';
import { renderPeriodAnalysis, type PeriodCase } from './period-analysis-report.js';
import { executePrepare } from './prepare.js';
import { loadSavedAnalysis } from './saved-analysis.js';

const MAX_COMMITS_PER_CASE = 8;
const MAX_SELECTED_BYTES = 30_000;
const MAX_SELECTED_EXCERPTS = 24;
const OUTPUT_TOKENS = 8_000;
const CONCURRENT_CASES = 3;
type CaseSelection = { title: string; commitOids: readonly string[] };

function selectCases(report: PreparedCandidateReport, overrides: readonly string[] = []): CaseSelection[] {
  const groups = report.groups.filter(group => group.decision === 'candidate');
  if (overrides.length === 0) {
    return groups.flatMap(group => {
      const chunks: CaseSelection[] = [];
      for (let i = 0; i < group.commitOids.length; i += MAX_COMMITS_PER_CASE) {
        const commitOids = group.commitOids.slice(i, i + MAX_COMMITS_PER_CASE);
        const title = group.commitOids.length <= MAX_COMMITS_PER_CASE ? group.title : group.title + ' (' + (chunks.length + 1) + ')';
        chunks.push({ title, commitOids });
      }
      return chunks;
    });
  }

  const included = new Set<string>();
  return overrides.map(override => {
    const prefixes = override.split(',').map(value => value.trim());
    if (prefixes.length > MAX_COMMITS_PER_CASE) throw new Error('--case accepts at most eight commits');
    const commitOids = prefixes.map(prefix => {
      if (!/^[a-f0-9]{7,64}$/.test(prefix)) throw new Error('--case requires comma-separated commit OIDs or prefixes');
      const matches = report.commits.filter(commit => commit.original.oid.startsWith(prefix));
      const commit = matches[0];
      if (matches.length !== 1 || !commit || commit.decision !== 'candidate') {
        throw new Error('--case must uniquely identify a candidate in the requested period');
      }
      if (included.has(commit.original.oid)) throw new Error('A commit can appear in only one --case');
      included.add(commit.original.oid);
      return commit.original.oid;
    });
    const first = report.commits.find(commit => commit.original.oid === commitOids[0])!;
    return { title: first.original.message.split(/\r?\n/)[0] || '커밋 묶음', commitOids };
  });
}

function selectExcerpts(packet: LocalEvidencePacket) {
  const texts = packet.excerpts.filter(excerpt => excerpt.text.trim());
  const messages = texts.filter(excerpt => excerpt.path === null);
  // Walk each commit's files in turn, giving later commits space even when the first has a large diff.
  const files = packet.commits.map(commit => texts.filter(excerpt => excerpt.commitOid === commit.oid && excerpt.path !== null)
    .sort((left, right) => Number(right.complete) - Number(left.complete)));
  const ordered = [...messages];
  for (let rank = 0; files.some(group => rank < group.length); rank++) {
    for (const group of files) {
      const excerpt = group[rank];
      if (excerpt) ordered.push(excerpt);
    }
  }
  let remaining = MAX_SELECTED_BYTES;
  const selected: LocalEvidencePacket['excerpts'][number][] = [];
  for (const excerpt of ordered) {
    if (selected.length >= MAX_SELECTED_EXCERPTS) break;
    const bytes = Buffer.byteLength(excerpt.text);
    if (bytes > remaining) continue;
    selected.push(excerpt);
    remaining -= bytes;
  }
  return selected;
}

type AnalysisDependencies = Pick<NonNullable<Parameters<typeof executeAnalyze>[1]>, 'env' | 'fetch'>;

export async function executeAnalyzePeriod(args: readonly string[], dependencies: AnalysisDependencies = {}, now = new Date()) {
  const { values } = parseArgs({
    args: [...args], strict: true, allowPositionals: false, options: {
      repo: { type: 'string' }, ref: { type: 'string' }, path: { type: 'string' }, period: { type: 'string' }, end: { type: 'string' },
      author: { type: 'string', multiple: true }, alias: { type: 'string', multiple: true }, case: { type: 'string', multiple: true },
      model: { type: 'string' }, 'model-epoch': { type: 'string' }, 'context-window': { type: 'string' },
      'redactions-file': { type: 'string' }, 'cache-dir': { type: 'string' }, output: { type: 'string' }, send: { type: 'boolean' },
    },
  });
  const contextWindow = Number(values['context-window']);
  if (!values.author?.length || !values.model?.trim() || !/^[1-9]\d*$/.test(values['context-window'] ?? '')
    || !Number.isSafeInteger(contextWindow)) {
    throw new Error('analyze-period requires --author <email>, --model <claude-model> and --context-window <tokens>');
  }
  if (contextWindow <= OUTPUT_TOKENS) throw new Error('Context window must leave room for input and 8,000 output tokens');
  for (const value of [values.output, values['redactions-file'], values['cache-dir'], values['model-epoch']]) {
    if (value !== undefined && !value.trim()) throw new Error('analyze-period options cannot be empty');
  }
  const collect = parseCollectOptions([
    ...(values.repo === undefined ? [] : ['--repo', values.repo]),
    ...(values.ref === undefined ? [] : ['--ref', values.ref]),
    ...(values.path === undefined ? [] : ['--path', values.path]),
    ...(values.period === undefined ? [] : ['--period', values.period]),
  ], values.end === undefined ? now : parsePeriodEnd(values.end));
  const history = await collectLocalHistory(collect);
  const directory = await reserveAnalysisDirectory(values.output, 'analyze-periods');
  const historyFiles = await writeHistoryReports(history, join(directory, 'history'));
  const candidates = await executePrepare(['--input', historyFiles.jsonPath, '--output', join(directory, 'candidates'),
    ...values.author.flatMap(email => ['--author', email]), ...(values.alias ?? []).flatMap(email => ['--alias', email])]);
  const prepared = await readBoundedJson(candidates.jsonPath, 32 * 1024 * 1024) as PreparedCandidateReport;
  const selections = selectCases(prepared, values.case);
  const repositoryId = 'local-repo-' + hash(history.repositoryPath);
  const ownerId = 'local-author-' + hash([...prepared.identityEmails].sort());
  const cases: PeriodCase[] = [];
  const jobs: (() => Promise<void>)[] = [];
  let accountBlocked: 'credit_balance' | 'account_access' | undefined;

  for (const [index, { title, commitOids }] of selections.entries()) {
    const id = 'case-' + String(index + 1).padStart(3, '0');
    const caseDirectory = join(directory, id);
    const evidence = await executeEvidence([
      '--input', candidates.jsonPath, '--repo', history.repositoryPath, '--title', title, '--output', join(caseDirectory, 'evidence'),
      '--max-file-bytes', '6400', '--max-files', '100', '--max-total-bytes', '400000',
      ...(values['cache-dir'] ? ['--cache-dir', join(values['cache-dir'], 'evidence')] : []),
      ...commitOids.flatMap(oid => ['--commit', oid]),
    ]);
    const { packet } = await readBoundedJson(evidence.jsonPath, 16 * 1024 * 1024) as { packet: LocalEvidencePacket };
    const item: PeriodCase = { id, title, commitOids, state: 'preview', evidenceFile: evidence.jsonPath };
    cases.push(item);
    const excerpts = selectExcerpts(packet);
    if (!excerpts.length) { item.state = 'blocked'; item.reason = 'empty_input'; continue; }
    const redactValues = excerpts.flatMap(({ text }) => [
      ...text.matchAll(/^[ \t]*(?:co-authored-by|signed-off-by|reviewed-by|acked-by):[^\r\n]+/gim),
      ...text.matchAll(/[\w.+-]+@[\w.-]+\.[A-Za-z]{2,}/g),
    ].map(match => match[0]));
    const bindingFile = join(caseDirectory, 'bindings.json');
    await writeFile(bindingFile, JSON.stringify({ schemaVersion: 1, ownerId, repositoryId,
      workItemId: 'period-case-' + hash([...commitOids].sort()),
      sources: commitOids.map(oid => ({ ownerId, repositoryId, commitOid: oid, sourceRecordId: 'local-commit:' + oid, sourceVersion: oid })),
    }) + '\n', { encoding: 'utf8', flag: 'wx', mode: 0o600 });
    const common = ['--input', evidence.jsonPath, '--bindings', bindingFile,
      '--model', values.model, '--model-epoch', values['model-epoch'] ?? values.model, '--context-window', values['context-window']!,
      '--max-input-tokens', String(Math.min(30_000, contextWindow - OUTPUT_TOKENS)), '--max-output-tokens', String(OUTPUT_TOKENS),
      '--prompt-version', CLAUDE_PROBLEM_ANALYSIS_PROMPT_VERSION,
      ...excerpts.flatMap(excerpt => ['--excerpt', excerpt.id]),
      ...(values['cache-dir'] ? ['--cache-dir', join(values['cache-dir'], 'analysis')] : []),
      ...(values['redactions-file'] ? ['--redactions-file', values['redactions-file']] : [])];

    try {
      const preview = await executeAnalyze([...common, '--dry-run', '--output', join(caseDirectory, 'preview')], { redactValues });
      if (preview.status !== 'preview') throw new Error('Expected an offline analysis preview');
      item.previewFile = preview.jsonPath;
      jobs.push(async () => {
        try {
          const result = await executeAnalyze([...common, '--output', join(caseDirectory, 'analysis')],
            { ...dependencies, redactValues, expectedCacheKey: preview.cacheKey });
          if (result.status !== 'analyzed') throw new Error('Expected a completed analysis');
          const saved = await loadSavedAnalysis(result.jsonPath);
          item.state = 'analyzed';
          item.analysisFile = result.jsonPath;
          item.cacheHit = result.cacheHit;
          item.result = saved.result;
          item.excerpts = saved.baseline.packet.excerpts;
        } catch (error) {
          item.state = 'failed';
          item.reason = error instanceof Error ? error.message : 'Analysis failed';
          const failure = (error instanceof Error ? error.cause : undefined) as ReturnType<typeof analysisProviderFailure> | undefined;
          if (failure?.accountIssue === 'credit_balance') {
            accountBlocked = 'credit_balance';
            item.reason = 'Claude credit balance is too low';
          } else if (failure?.httpStatus === 401 || failure?.httpStatus === 403) {
            accountBlocked ??= 'account_access';
          }
        }
      });
    } catch (error) {
      if (!(error instanceof TransmissionError)) throw error;
      item.state = 'blocked';
      item.reason = error.code;
    }
  }

  if (values.send) {
    let next = 0;
    await Promise.all(Array.from({ length: Math.min(CONCURRENT_CASES, jobs.length) }, async () => {
      while (!accountBlocked && next < jobs.length) await jobs[next++]!();
    }));
    if (accountBlocked) {
      for (const item of cases.filter(item => item.state === 'preview')) {
        item.state = 'not_run';
        item.reason = accountBlocked;
      }
    }
  }
  const status = !values.send ? 'preview' : cases.some(item => item.state !== 'analyzed') ? 'partial' : 'analyzed';
  const scope = { repositoryPath: history.repositoryPath, ref: history.ref, tipOid: history.tipOid, period: collect.period,
    startAt: history.startAt, endAt: history.endAt, timezone: history.timezone, pathFilter: history.pathFilter,
    collectedCommits: history.commits.length, candidateCommits: candidates.candidateCommits, reviewCommits: candidates.reviewCommits,
    selectedCommits: selections.reduce((count, item) => count + item.commitOids.length, 0), selection: values.case ? 'specified_cases' : 'candidate_groups' };
  const report = { schemaVersion: 1, status, scope, model: values.model, promptVersion: CLAUDE_PROBLEM_ANALYSIS_PROMPT_VERSION,
    ...(accountBlocked ? { accountBlocked } : {}),
    cases: cases.map(({ excerpts, ...item }) => ({ ...item, excerpts: excerpts?.map(({ text: _text, ...excerpt }) => excerpt) })) };
  const files = await saveAnalysisReports(directory, 'analyze-period', report, renderPeriodAnalysis(report, cases, directory));
  return { status, ...scope, analyzedCases: cases.filter(item => item.state === 'analyzed').length,
    cachedCases: cases.filter(item => item.cacheHit).length, failedCases: cases.filter(item => item.state === 'failed').length,
    blockedCases: cases.filter(item => item.state === 'blocked').length, pendingCases: cases.filter(item => item.state === 'not_run').length,
    ...(accountBlocked ? { accountBlocked } : {}), ...files };
}
