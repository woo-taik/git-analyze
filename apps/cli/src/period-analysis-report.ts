import { relative } from 'node:path';
import { canonicalJson, type Claim, type EvidencePacket } from '@git-analyze/core';
import type { ClaudeAnalysisResult } from '@git-analyze/providers';
import { escapeMarkdownText as text } from './history-report.js';

export interface PeriodCase {
  id: string;
  title: string;
  commitOids: readonly string[];
  state: 'preview' | 'analyzed' | 'blocked' | 'failed' | 'not_run';
  evidenceFile: string;
  previewFile?: string;
  analysisFile?: string;
  cacheHit?: boolean;
  reason?: string;
  result?: ClaudeAnalysisResult;
  excerpts?: EvidencePacket['excerpts'];
}

interface ReportMeta {
  status: string;
  model: string;
  promptVersion: string;
  accountBlocked?: 'credit_balance' | 'account_access';
  scope: {
    repositoryPath: string; ref: string; tipOid: string; startAt: string; endAt: string; timezone: string;
    pathFilter: string | null; collectedCommits: number; candidateCommits: number; reviewCommits: number; selectedCommits: number;
  };
}

const states = { preview: '전송 미리보기', analyzed: '분석 완료', blocked: '전송 제외', failed: '분석 실패', not_run: '분석 대기' };
const claimStates = { source_supported: '커밋 근거', inferred: '추론·비교용', missing: '근거 부족', user_confirmed: '사용자 확인' };

export function renderPeriodAnalysis({ status, model, promptVersion, scope, accountBlocked }: ReportMeta, cases: readonly PeriodCase[], directory: string) {
  const links = (file: string, label: string) => '[' + label + '](' + relative(directory, file).replaceAll('\\', '/') + ')';
  const fmt = new Intl.DateTimeFormat('sv-SE', { timeZone: scope.timezone, dateStyle: 'short', timeStyle: 'medium' });
  const complete = cases.filter(item => item.state === 'analyzed').length;
  const lines = [
    '# 기간별 문제 해결 분석', '',
    '- 저장소 ' + text(scope.repositoryPath) + ' · ' + text(scope.ref) + ' @ ' + scope.tipOid,
    '- 기간 ' + fmt.format(new Date(scope.startAt)) + ' ~ ' + fmt.format(new Date(scope.endAt)) + ' (' + scope.timezone + ', 종료 시각 미포함)',
    '- 범위 ' + text(scope.pathFilter ?? '전체 저장소 경로') + ' · 수집 ' + scope.collectedCommits + '건 · 작성자 후보 '
      + scope.candidateCommits + '건 · 검토 대상 ' + scope.reviewCommits + '건 · 선택 ' + scope.selectedCommits + '건',
    '- 사례 ' + complete + '/' + cases.length + '개 분석 · ' + text(model) + ' · ' + text(promptVersion),
    '', '[커밋 이력](history/history.md) · [후보와 제외 사유](candidates/candidates.md)', '',
  ];
  if (status === 'preview') lines.push('전송 미리보기입니다. 외부 요청은 0회입니다.', '');
  if (accountBlocked) {
    const problem = accountBlocked === 'credit_balance' ? '계정 크레딧 부족' : '계정 인증 또는 접근 권한 오류';
    lines.push('Claude의 ' + problem + '으로 남은 요청을 중단했습니다. 성공한 사례는 같은 설정으로 실행하면 캐시에서 재사용합니다.', '');
  }
  if (cases.length === 0) lines.push('기간과 작성자 조건에 맞는 분석 후보가 없습니다.', '');
  for (const item of cases) {
    lines.push('## ' + text(item.title), '', item.commitOids.map(oid => oid.slice(0, 12)).join(' · ') + ' · ' + states[item.state], '');
    const artifacts = [links(item.evidenceFile.replace(/\.json$/, '.md'), '원본 근거')];
    if (item.previewFile) artifacts.push(links(item.previewFile, '전송 미리보기'));
    if (item.analysisFile) artifacts.push(links(item.analysisFile, '구조화 분석과 요청 기록'));
    lines.push(artifacts.join(' · '), '');
    if (item.reason) lines.push(text(item.reason), '');
    if (!item.result) continue;
    const value = item.result.value;
    const sections: [string, readonly Claim[]][] = [
      ['문제 정의와 발견 근거', value.problem.filter(claim => !claim.id.startsWith('cause-'))],
      ['원인 탐색', value.problem.filter(claim => claim.id.startsWith('cause-'))],
      ['대안별 트레이드오프', value.alternatives],
      ['적용한 해결과 근거', [...value.decision, ...value.implementation]],
      ['영향과 성과', value.results],
      ['검증 범위', value.verification],
    ];
    const excerpts = new Map((item.excerpts ?? []).map((excerpt, index) => [canonicalJson(excerpt.reference), { ...excerpt, number: index + 1 }]));
    const cited = new Set<number>();
    for (const [label, claims] of sections) {
      lines.push('### ' + label, '');
      if (claims.length === 0) lines.push('이 항목을 뒷받침하는 분석 결과가 없습니다.', '');
      for (const claim of claims) {
        const references = claim.evidence.flatMap(ref => {
          const excerpt = excerpts.get(canonicalJson(ref));
          if (!excerpt) return [];
          cited.add(excerpt.number);
          return ['[근거 ' + excerpt.number + '](#' + item.id + '-e' + excerpt.number + ')'];
        });
        lines.push('- **' + claimStates[claim.status] + '** ' + text(claim.text) + (references.length ? ' ' + references.join(' · ') : ''));
      }
      if (claims.length) lines.push('');
    }
    if (value.missingQuestions.length) lines.push('### 보충 확인 사항', '', ...value.missingQuestions.map(question => '- ' + text(question)), '');
    if (cited.size) {
      lines.push('### 인용 발췌', '');
      for (const excerpt of excerpts.values()) {
        if (!cited.has(excerpt.number)) continue;
        lines.push('- <a id="' + item.id + '-e' + excerpt.number + '"></a>**근거 ' + excerpt.number + '** '
          + excerpt.commitOid.slice(0, 12) + ' · ' + text(excerpt.path ?? '커밋 메시지') + ' · ' + text(excerpt.id)
          + (excerpt.complete ? '' : ' · 부분 발췌 또는 마스킹'));
      }
      lines.push('');
    }
  }
  return lines.join('\n');
}
