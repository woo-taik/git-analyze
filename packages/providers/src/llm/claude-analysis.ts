import Anthropic from '@anthropic-ai/sdk';
import { ANALYSIS_CLAIM_FIELDS, ANALYSIS_SCHEMA_VERSION, MAX_ANALYSIS_JSON_BYTES, MAX_CLAIM_EVIDENCE_REFERENCES,
  AnalysisValidationError, canonicalJson, parseWorkItemAnalysis,
  type EvidencePacket, type LlmAnalysisProvider, type LlmAnalysisRequestOptions, type LlmUsage } from '@git-analyze/core';
import { ANALYSIS_INSTRUCTIONS, ANALYSIS_GENERATION_SCHEMA, EXACT_CITATION_INSTRUCTION, NUMBERED_CITATION_SCHEMA, REQUIRED_NUMBERED_CITATION_SCHEMA,
  WORK_ITEM_IMPACT_INSTRUCTIONS } from './analysis-prompt.js';
import type { OpenAiAnalysisErrorCode, OpenAiAnalysisResult } from './openai-analysis.js';
import { prepareAnalysisTransmission } from './transmission.js';

const LEGACY_PROMPT_VERSION = 'claude-analysis-prompt-v1';
export const PREVIOUS_CLAUDE_ANALYSIS_PROMPT_VERSION = 'claude-analysis-prompt-v2';
export const CLAUDE_IMPACT_PROMPT_VERSION = 'claude-analysis-prompt-v3';
const CLAUDE_V6_PROMPT_VERSION = 'claude-analysis-prompt-v6';
const CLAUDE_V7_PROMPT_VERSION = 'claude-analysis-prompt-v7';
const CLAUDE_V8_PROMPT_VERSION = 'claude-analysis-prompt-v8';
const CLAUDE_V9_PROMPT_VERSION = 'claude-analysis-prompt-v9';
const CLAUDE_V10_PROMPT_VERSION = 'claude-analysis-prompt-v10';
const CLAUDE_V11_PROMPT_VERSION = 'claude-analysis-prompt-v11';
const CLAUDE_V12_PROMPT_VERSION = 'claude-analysis-prompt-v12';
const CLAUDE_V12_1_PROMPT_VERSION = 'claude-analysis-prompt-v12.1';
export const CLAUDE_ANALYSIS_PROMPT_VERSION = CLAUDE_V12_1_PROMPT_VERSION;
export const CLAUDE_PROBLEM_ANALYSIS_PROMPT_VERSION = 'claude-problem-analysis-v1';
export const CLAUDE_ANALYSIS_WIRE_SCHEMA_VERSION = 'claude-analysis-wire-v3';
const CLAUDE_V2_INSTRUCTIONS = [
  ANALYSIS_INSTRUCTIONS.replace(EXACT_CITATION_INSTRUCTION,
    'In each claim, evidence is a list of distinct integer citationNumber values copied from the supplied excerpts. A source_supported claim must cite at least one excerpt. Never cite an excerpt that does not directly support the claim.'),
  'Write each claim as one short Korean sentence or phrase about one independently reviewable fact. Split distinct changes, effects or evidence into separate claims. Omit redundant claims.',
  'For library or framework settings, describe the exact code change first. Assert runtime semantics only when the supplied evidence directly shows them. A setting name or value alone does not prove an effect.',
  'Keep data freshness, cache retention, and refetch behavior separate. Never equate immediate staleness with disabled caching. If semantics are unproven, report the setting itself and leave any important effect as a question.',
  'Keep code changes, tests added, tests run and observed outcomes in separate claims. Do not combine an observed change with an inferred benefit in a source_supported claim.',
].join('\n');
const CLAUDE_IMPACT_BASE_INSTRUCTIONS = CLAUDE_V2_INSTRUCTIONS.replace(
  'Do not invent metrics, motives, alternatives, test success, deployment, completion or personal contribution.',
  'Do not invent metrics, motives, historical deliberation, test success, deployment, completion or personal contribution.',
);
const CLAUDE_ANALYSIS_INSTRUCTIONS = [
  CLAUDE_IMPACT_BASE_INSTRUCTIONS,
  WORK_ITEM_IMPACT_INSTRUCTIONS,
].join('\n');
const CLAUDE_PROBLEM_INSTRUCTIONS = [
  CLAUDE_IMPACT_BASE_INSTRUCTIONS,
  'Analyze why the change was necessary, how the cause was investigated, and what the resolution achieved. Write concise Korean for a technical reader.',
  'In problem, use problem-1 for the observed symptom, affected scenario, and evidence used to identify it. Use cause-1 and, only as needed, cause-2 and so on to trace the old execution path or documented diagnosis to the symptom. Distinguish observations, diagnoses attributed to comments, and inferred causes. Mark missing evidence missing rather than inventing a symptom or root cause.',
  'In alternatives, write one alternative-N claim per option, normally two or three options. Each must name the option and compare a concrete benefit and cost for the same problem. Identify the adopted approach, the previous approach when relevant, and any analytical alternative. Mark options proposed for comparison inferred and never imply they were historically considered. Support claims about what the code actually did with citations; label predicted costs as predictions.',
  'In decision and implementation, explain the chosen change and connect it to the cause. Cite the old and new code, a relevant test example, or the documented decision. Do not assume intent or treat a commit title as verification.',
  'In results, separate documented measurements (metric-N), code-derived effects or counts (effect-N), and test expectations (test-N). For a before/after count or measurement preserve the same item, scope, assumptions, unit, values and conditions. Trace the same branch through helpers and caller including cache and returned value. Test expectations do not prove execution. Same-run simulated and observed values are not before/after. For documentation-only changes distinguish recorded figures from new effects.',
  'Do not omit the main result when the before/after is recoverable from the patch. In a repeated call path, count the same operation on the same ID, not all requests in the test. For a fallback shown in code, enumerate the complete previous and new defaults in the same error branch, and retain separate counts for distinct screens. When a test changes a displayed count, compute the old value using the old rule on the new test fixture, report both counts and label the new one a test expectation. Use the remaining results only for consequences of the problem under analysis.',
  'In verification state meaningful gaps without implying test execution, deployment, release, or measured impact. For routine cleanup or sparse evidence mark unsupported sections missing, rather than inventing a problem or comparison. Keep the analysis focused on the supplied group.',
].join('\n');
const CLAUDE_V6_INSTRUCTIONS = [
  CLAUDE_IMPACT_BASE_INSTRUCTIONS,
  'The CLI prints one or two short Korean sentences in total. Center the headline and optional complementary sentence on one decision, without labels or line breaks. Put secondary details in the JSON sections.',
  'Use problem-1 for the observed symptom and cause-1 for the mechanism. Mark unverified causes inferred. For decision-1 name the chosen change and connect it to the problem or cause when documented. Avoid restating the headline.',
  'In alternatives, use alternative-1, alternative-2, ... for options and tradeoff-1, tradeoff-2, ... for their gains and costs. Compare only options for the same decision. Mark deduced options and trade-offs inferred, never historical deliberation.',
  'Use metric-1 only for a meaningful quantity directly tied to the current change. For a measured before/after comparison, cite both values for the same measured target, unit, scope and comparable conditions. A documented delta alone is sufficient; never reconstruct missing totals. State what was measured, its unit and the measurement context, including the environment or date when documented. If evidence records only one local run, say so in the sentence and do not imply production or repeated results.',
  'A count derived from code may be used only when the selected evidence shows both the old and new counts of a relevant behavior, such as the fields passed to a link. Name the counted item and give both counts; do not infer zero from missing context. Keep incidental counts and counts of commits, lines or tests out of the headline.',
  'Keep a generic library benchmark, estimated size, earlier unrelated measurement and rollout target out of metric-1. If useful, record them with their original target, date or scope in constraints or verification. When the work only documents an earlier experiment, report the documentation change rather than claiming its measured results as impact of the current change.',
  'If the current change has no supported quantity, give metric-1 status missing with no evidence. Use effect-1 for the observable, source-supported behavior and what it enables. Mark an uncertain effect inferred; do not infer performance, rollout or test execution from code or configuration alone.',
  'When evidence shows a literal or Unicode range, preserve it or use a name established in the evidence. Do not infer a language or character class from the surrounding context.',
].join('\n');
const CLAUDE_V8_INSTRUCTIONS = [
  CLAUDE_V6_INSTRUCTIONS,
  'Select the headline in this order: a measurement of the changed artifact, a count of the changed behavior, then the directly observed change itself. Check the actual cited lines for the chosen decision before filling metric-1 and effect-1.',
  'For a behavior count, compare the same output and input scenario on both sides of the patch. Enumerate distinct relevant fields carrying supplied values before and after. Explicit empty defaults count as unpopulated; do not count an enablement flag as data. When both counts follow from the patch, put the two numerals, the counted behavior and any input condition in metric-1 even if there is no benchmark. Cite the changed implementation and the example when both establish the count.',
  'For size or performance comparisons, identify the artifact measured on each side. A size difference between library variants is background even when a document mentions it alongside the switch. Only put it in metric-1 if the evidence records the effect on the changed artifact itself. A caveat about unknown measurement conditions does not qualify a background number for the headline.',
  'With no qualifying metric or count, mark metric-1 missing and make effect-1 the verified change from the primary implementation or document diff. Keep it on the same decision as decision-1. Put incidental changes and contextual figures outside the headline.',
].join('\n');
const CLAUDE_V10_INSTRUCTIONS = [
  CLAUDE_V6_INSTRUCTIONS,
  'Use this decision procedure to fill results for the primary decision. First discard contextual numbers from consideration for BOTH headline slots. Library-vs-library figures, estimates, budgets and historical trials belong only in constraints or verification. Merely mentioning a dependency size difference in a document about a particular screen does not measure that screen. To headline a size saving, the excerpt must attribute a before/after measurement or delta to the application artifact built before and after the change. A qualification like "measurement conditions unknown" cannot substitute for that link.',
  'Next check for a recorded current measurement. Preserve its basis, unit, scope and before/after values. If the decision fixes fragmentation, report the changed count of pieces along with the total size when the evidence provides both.',
  'Then check for a behavior count even if the diff contains no numeric literal. Evaluate the removed and added mapping at the SAME destination with one concrete input shown by the test or example. List distinct relevant keys receiving nonempty input data on each side and count them. For example, {a: input.a, b: null, c: null} becoming {a: input.a, b: input.b, c: input.c} with all inputs supplied yields one populated field before and three after. Ignore enablement flags. When this captures the main change, metric-1 is source_supported: give the example condition, counted data and BOTH counts in Korean. Cite the implementation and example; no timing data or test run is required.',
  'If neither check qualifies, set metric-1 to missing with no citations; use effect-1 to describe the main change shown by the code or document. For a dependency substitution with only a library comparison, the first line should name the modified application component and its new dependency. Keep the contextual number entirely out of metric-1 and effect-1, including statements that qualify it or explain why it is missing.',
].join('\n');
const CLAUDE_V12_INSTRUCTIONS = [
  CLAUDE_V10_INSTRUCTIONS,
  'Headline decision: for a documentation-only patch describing earlier work, stop at effect-1: name the section or procedure added. Keep historical measurements in verification, even with attribution.',
  'Otherwise fill results before finalizing. Count the old and new members of any changed accepted set, configuration list or populated payload, including context lines. For a conditional member, give BOTH totals: “기본 A개에서 B개로, 옵션 사용 시 A개에서 C개로”. A list of names alone is incomplete.',
  'For repeated work, trace one item through both versions, under the same explicit branch, cache state and return value. Count the same operation across caller and helper; distinguish it from all network calls. Write “조건 X에서 코드상 Y 호출이 A회에서 B회로 바뀐다”. When the path fixes both counts, this narrowly scoped code fact is source_supported. Cite both sides. Use it as the metric-1 claim in results so the first line gives both counts. Use missing only if the excerpts cannot establish a relevant measurement or count.',
].join('\n');
const instructionsByVersion = new Map([
  [LEGACY_PROMPT_VERSION, ANALYSIS_INSTRUCTIONS],
  [PREVIOUS_CLAUDE_ANALYSIS_PROMPT_VERSION, CLAUDE_V2_INSTRUCTIONS],
  [CLAUDE_IMPACT_PROMPT_VERSION, CLAUDE_ANALYSIS_INSTRUCTIONS],
  ['claude-analysis-prompt-v4', [CLAUDE_ANALYSIS_INSTRUCTIONS,
    'The reader sees exactly seven lines: 성과, 문제, 원인, 해결책들, 트레이드오프, 선택, 효과. Center all seven on ONE decision. Each summary claim should fit in a short Korean phrase without headings, line breaks or process commentary.',
    'Use problem-1 for the user-visible problem, cause-1 for the concrete mechanism, alternative-1 and alternative-2 for short option names, tradeoff-1 for the main gain and cost, decision-1 for the adopted option and its documented reason, and effect-1 for the resulting observable behavior. Keep secondary changes out of these slots.',
    'Use metric-1 for the headline: name the change and its quantified impact. An evidenced delta alone is sufficient. Keep its unit, qualifier and measurement basis; never reverse-engineer before/after totals. If no quantity is supported, use the missing metric convention and let effect-1 describe the verified outcome.',
  ].join('\n')],
  ['claude-analysis-prompt-v5', [CLAUDE_ANALYSIS_INSTRUCTIONS,
    'The CLI prints one or two short Korean sentences in total. Summarize one decision, without section labels, arrows, line breaks or a list of stages. Keep detailed claims in their JSON sections.',
    'For metric-1 write the chosen change and the most meaningful supported effect in one sentence. Keep the unit, qualifier and measurement basis of any measured delta; do not invent before or after totals. If no metric is supported, leave metric-1 missing and use effect-1 for the verified behavior.',
    'For decision-1 write one complementary sentence connecting the problem or cause to the choice. Include the most relevant alternative and trade-off only when evidenced. Avoid repeating the headline. Keep inferred comparisons in alternatives.',
  ].join('\n')],
  [CLAUDE_V6_PROMPT_VERSION, CLAUDE_V6_INSTRUCTIONS],
  [CLAUDE_V7_PROMPT_VERSION, CLAUDE_V6_INSTRUCTIONS],
  [CLAUDE_V8_PROMPT_VERSION, CLAUDE_V8_INSTRUCTIONS],
  [CLAUDE_V9_PROMPT_VERSION, [CLAUDE_V8_INSTRUCTIONS,
    'Before choosing missing for metric-1, evaluate the changed mapping with one concrete input shown in a test or example. At the same destination list the names receiving nonempty input data under the removed code, then under the added code. Count the distinct names in each list. An output key that already existed with a blank value counts only on the side where it actually receives data. For example, old {a: input.a, b: null, c: null}, new {a: input.a, b: input.b, c: input.c} with all three inputs supplied yields one populated field before and three after. Flags and identifiers unrelated to the decision are outside the count.',
    'If those lists differ and the count captures the primary change, metric-1 must be source_supported. In Korean state the concrete input condition, the counted fields or data, and both numeric counts. A code-derived count is sufficient without timing data, numeric literals in the patch, or proof that the test ran. Cite the implementation and the example. Use missing when neither a relevant measurement nor this bounded count is available.',
    'When documentation gives paired measures of the same primary behavior, keep the quantity naming that behavior in the headline; include the companion measure when concise.',
  ].join('\n')],
  [CLAUDE_V10_PROMPT_VERSION, CLAUDE_V10_INSTRUCTIONS],
  [CLAUDE_V12_PROMPT_VERSION, CLAUDE_V12_INSTRUCTIONS],
  [CLAUDE_V12_1_PROMPT_VERSION, [CLAUDE_V10_INSTRUCTIONS,
    'Documentation-only diff recording prior work: headline the new documentation in effect-1; put past measurements only in verification.',
    'Always fill results. For changed allowlists or configured projects, enumerate members on each side including unchanged context, then headline both numeric totals. For optional entries give default BEFORE/AFTER and enabled BEFORE/AFTER, naming the condition. Listing names alone misses the count.',
    'For repeated work, trace one item across caller and helper before and after, holding branch, cache state and returned value fixed. Count calls to the same operation, not total fetches. Write the applicable condition and both numerals directly in metric-1. A deterministic count scoped to that code path is source_supported; cite both sides. Missing runtime measurements do not invalidate a code count.',
  ].join('\n')],
  [CLAUDE_V11_PROMPT_VERSION, [CLAUDE_V6_INSTRUCTIONS,
    'Fill results with metric-1 and effect-1. The reader sees the first supported one. Start with the changed artifact. If the supplied change only adds documentation of earlier work, set metric-1 missing and headline the new documentation or procedure in effect-1. Even accurate measurements attributed to that document belong in verification. If code/build configuration also changed, use a recorded before/after measurement only when tied to that change and that artifact. Preserve companion measures when they describe the same result. Exclude library comparisons, thresholds and budgets from measured savings.',
    'Before declaring a metric missing, reconstruct the old and new behavior using unchanged context plus removed/added lines. Count distinct supported variants in an allowlist, enabled entries in configuration, or fields actually populated for a supplied example. Compare the same input on both sides: explicit empty defaults are unpopulated and flags are not data fields. For optional entries report the old count and both new counts, naming the default and opt-in conditions. Report the totals, even when the diff already names every addition or removal. Do not substitute a nearby setting for a count of the main behavior.',
    'For a changed call path, follow the same concrete branch through the caller and helpers in both versions. Count calls to the same operation for the same item, stating the preconditions such as cache state and a returned value. Distinguish that operation from total requests in a test. A deterministic path or count directly shown by the cited code is source_supported as a code fact without a measured run. If a required branch or baseline is absent, leave it unconfirmed.',
    'When a relevant comparison is supported, put the counted item, condition and explicit before and after numerals in metric-1 itself. Cite the excerpts establishing both sides. Otherwise use missing with no citations and describe the verified primary behavior in effect-1. Keep library size comparisons and past measurements out of both headline claims, even with a caveat. Describe test expectations and configuration as such.',
  ].join('\n')],
]);

instructionsByVersion.set(CLAUDE_PROBLEM_ANALYSIS_PROMPT_VERSION, CLAUDE_PROBLEM_INSTRUCTIONS);

export type ClaudeAnalysisResult = OpenAiAnalysisResult;
export class ClaudeAnalysisError extends Error {
  readonly validationPath: string | null;
  readonly validationRule: AnalysisValidationError['rule'];

  constructor(readonly code: OpenAiAnalysisErrorCode, readonly stage: 'count' | 'analysis', readonly usage: LlmUsage | null = null,
    readonly httpStatus: number | null = null, readonly validationCode: string | null = null, readonly countedInputTokens: number | null = null,
    validation?: AnalysisValidationError, readonly accountIssue?: 'credit_balance') {
    super(`Claude analysis failed: ${code} (${stage})`); this.name = 'ClaudeAnalysisError';
    this.validationPath = validation?.path ?? null;
    this.validationRule = validation?.rule ?? null;
  }
}
export function prepareClaudeAnalysisRequest(packet: EvidencePacket, model: string, transmission: LlmAnalysisRequestOptions['transmission'],
  promptVersion: string = CLAUDE_ANALYSIS_PROMPT_VERSION) {
  if (typeof model !== 'string' || !model.trim()) throw new ClaudeAnalysisError('invalid_options', 'count');
  const strictCitations = [CLAUDE_PROBLEM_ANALYSIS_PROMPT_VERSION, CLAUDE_V7_PROMPT_VERSION, CLAUDE_V8_PROMPT_VERSION,
    CLAUDE_V9_PROMPT_VERSION, CLAUDE_V10_PROMPT_VERSION, CLAUDE_V11_PROMPT_VERSION,
    CLAUDE_V12_PROMPT_VERSION, CLAUDE_V12_1_PROMPT_VERSION].includes(promptVersion);
  const system = instructionsByVersion.get(promptVersion);
  if (!system) throw new Error('Unsupported saved Claude prompt version');
  const prepared = prepareAnalysisTransmission(structuredClone(packet), structuredClone(transmission));
  const legacy = promptVersion === LEGACY_PROMPT_VERSION;
  const content = legacy ? prepared.input : canonicalJson({ ...prepared.payload,
    excerpts: prepared.payload.excerpts.map((excerpt, index) => ({ ...excerpt, citationNumber: index + 1 })) });
  const wireSchemaVersion = strictCitations ? CLAUDE_ANALYSIS_WIRE_SCHEMA_VERSION
    : legacy ? 'claude-analysis-wire-v1' : 'claude-analysis-wire-v2';
  const schema = strictCitations ? REQUIRED_NUMBERED_CITATION_SCHEMA
    : legacy ? ANALYSIS_GENERATION_SCHEMA : NUMBERED_CITATION_SCHEMA;
  return { ...prepared, promptVersion, wireSchemaVersion,
    body: { model, system,
      messages: [{ role: 'user' as const, content }],
      output_config: { format: { type: 'json_schema' as const,
        schema: structuredClone(schema) } } } };
}
const integer = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;
const object = (value: unknown): Record<string, unknown> | null => value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
function expandCitations(raw: string, packet: EvidencePacket, strictCitations: boolean): string {
  if (Buffer.byteLength(raw, 'utf8') > MAX_ANALYSIS_JSON_BYTES) throw new AnalysisValidationError('output_limit', '/');
  let value;
  try { value = object(JSON.parse(raw)); }
  catch { throw new AnalysisValidationError('invalid_json', '/'); }
  for (const section of ANALYSIS_CLAIM_FIELDS) {
    const claims = value?.[section];
    if (!Array.isArray(claims)) continue;
    for (const [index, rawClaim] of claims.entries()) {
      const claim = object(rawClaim);
      if (!claim || !Array.isArray(claim.evidence)) continue;
      const path = `/${section}/${index}/evidence`;
      const numbers = claim.evidence;
      if (strictCitations && numbers.length > MAX_CLAIM_EVIDENCE_REFERENCES) {
        throw new AnalysisValidationError('invalid_schema', path, 'maxItems');
      }
      const references = numbers.map((number, position) => {
        const excerpt = integer(number) && number > 0 ? packet.excerpts[number - 1] : undefined;
        if (!excerpt) throw new AnalysisValidationError('unknown_evidence', `${path}/${position}`);
        return excerpt.reference;
      });
      // Only collapse repetitions of the same number. Distinct excerpts remain distinct.
      const seen = new Set<number>();
      claim.evidence = strictCitations ? references.filter((_, position) => {
        const number = numbers[position] as number;
        if (seen.has(number)) return false;
        seen.add(number);
        return true;
      }) : references;
    }
  }
  return JSON.stringify(value);
}
function usageOf(response: Record<string, unknown>, requestId: string | null): LlmUsage | null {
  const usage = object(response.usage);
  const created = usage?.cache_creation_input_tokens ?? 0;
  const cached = usage?.cache_read_input_tokens ?? 0;
  const thinking = object(usage?.output_tokens_details)?.thinking_tokens ?? null;
  if (!usage || !integer(usage.input_tokens) || !integer(usage.output_tokens) || !integer(created) || !integer(cached)
    || (thinking !== null && (!integer(thinking) || thinking > usage.output_tokens))
    || typeof response.model !== 'string' || !response.model.trim()) return null;
  const inputTokens = usage.input_tokens + created + cached;
  if (!integer(inputTokens)) return null;
  return { provider: 'anthropic', model: response.model, inputTokens, cachedInputTokens: cached, cacheCreationInputTokens: created,
    outputTokens: usage.output_tokens, reasoningTokens: thinking, requestId };
}

interface ClaudeAnalysisConfig {
  readonly apiKey: string;
  readonly model: string;
  readonly contextWindowTokens: number;
  readonly timeoutMs?: number;
  readonly promptVersion?: string;
}

/** Same reviewed-evidence boundary as other adapters; only Anthropic is contacted and retries are disabled. */
export class ClaudeAnalysisProvider implements LlmAnalysisProvider {
  private readonly client: Anthropic;
  private readonly timeoutMs: number;
  private readonly config: ClaudeAnalysisConfig;
  constructor(config: ClaudeAnalysisConfig,
    dependencies: { readonly fetch?: typeof fetch } = {}) {
    this.config = { ...config };
    this.timeoutMs = config.timeoutMs ?? 60_000;
    if (typeof config.apiKey !== 'string' || !config.apiKey.trim() || !config.model?.trim() || !integer(config.contextWindowTokens)
      || config.contextWindowTokens < 1 || !integer(this.timeoutMs) || this.timeoutMs < 1 || this.timeoutMs > 60_000) throw new ClaudeAnalysisError('invalid_options', 'count');
    this.client = new Anthropic({ apiKey: config.apiKey, baseURL: 'https://api.anthropic.com', maxRetries: 0,
      timeout: this.timeoutMs, logLevel: 'off', ...(dependencies.fetch ? { fetch: dependencies.fetch } : {}) });
  }
  async analyze(packet: EvidencePacket, options: LlmAnalysisRequestOptions): Promise<ClaudeAnalysisResult> {
    const { maxInputTokens, maxOutputTokens } = options;
    if (!integer(maxInputTokens) || maxInputTokens < 1 || !integer(maxOutputTokens) || maxOutputTokens < 1
      || maxOutputTokens > this.config.contextWindowTokens) throw new ClaudeAnalysisError('invalid_options', 'count');
    const prepared = prepareClaudeAnalysisRequest(packet, this.config.model, options.transmission, this.config.promptVersion);
    const signal = options.signal ? AbortSignal.any([options.signal, AbortSignal.timeout(this.timeoutMs)]) : AbortSignal.timeout(this.timeoutMs);
    const call = async <T>(stage: 'count' | 'analysis', operation: () => Promise<T>): Promise<T> => {
      try { signal.throwIfAborted(); const value = await operation(); signal.throwIfAborted(); return value; }
      catch (error) {
        if (signal.aborted) throw new ClaudeAnalysisError(options.signal?.aborted ? 'aborted' : 'timeout', stage);
        if (error instanceof Anthropic.APIConnectionTimeoutError) throw new ClaudeAnalysisError('timeout', stage);
        if (error instanceof Anthropic.APIError && integer(error.status)) {
          const accountIssue = error.status === 400 && /credit balance.*too low/i.test(error.message) ? 'credit_balance' : undefined;
          throw new ClaudeAnalysisError('http_error', stage, null, error.status, null, null, undefined, accountIssue);
        }
        throw new ClaudeAnalysisError('transport_error', stage);
      }
    };
    const count = object(await call('count', () => this.client.messages.countTokens(prepared.body, { signal })));
    if (!count || !integer(count.input_tokens)) throw new ClaudeAnalysisError('invalid_response', 'count');
    const countedInputTokens = count.input_tokens;
    if (countedInputTokens > maxInputTokens) throw new ClaudeAnalysisError('input_budget', 'count', null, null, null, countedInputTokens);
    if (countedInputTokens + maxOutputTokens > this.config.contextWindowTokens) throw new ClaudeAnalysisError('context_budget', 'count', null, null, null, countedInputTokens);
    const raw = await call('analysis', () => this.client.messages.create({ ...prepared.body, max_tokens: maxOutputTokens, stream: false }, { signal }).withResponse());
    const response = object(raw.data);
    if (!response) throw new ClaudeAnalysisError('invalid_response', 'analysis');
    const usage = usageOf(response, raw.response.headers.get('request-id'));
    if (response.stop_reason === 'refusal') throw new ClaudeAnalysisError('refused', 'analysis', usage);
    if (response.stop_reason !== 'end_turn') throw new ClaudeAnalysisError('incomplete', 'analysis', usage);
    if (response.type !== 'message' || response.role !== 'assistant' || !Array.isArray(response.content) || !usage) throw new ClaudeAnalysisError('invalid_response', 'analysis', usage);
    const text = response.content.filter((block) => object(block)?.type === 'text');
    if (text.length !== 1 || typeof object(text[0])?.text !== 'string'
      || response.content.some((block) => !['text', 'thinking', 'redacted_thinking'].includes(String(object(block)?.type)))) throw new ClaudeAnalysisError('invalid_response', 'analysis', usage);
    if (usage.inputTokens > maxInputTokens) throw new ClaudeAnalysisError('input_budget', 'analysis', usage);
    if (usage.outputTokens > maxOutputTokens) throw new ClaudeAnalysisError('output_budget', 'analysis', usage);
    if (usage.inputTokens + maxOutputTokens > this.config.contextWindowTokens) throw new ClaudeAnalysisError('context_budget', 'analysis', usage);
    let value;
    try {
      const rawText = object(text[0])!.text as string;
      const analysisJson = prepared.promptVersion === LEGACY_PROMPT_VERSION ? rawText
        : expandCitations(rawText, prepared.validationPacket, prepared.wireSchemaVersion === CLAUDE_ANALYSIS_WIRE_SCHEMA_VERSION);
      value = parseWorkItemAnalysis(analysisJson, { packet: prepared.validationPacket });
    }
    catch (error) {
      const validation = error instanceof AnalysisValidationError ? error : undefined;
      throw new ClaudeAnalysisError('invalid_analysis', 'analysis', usage, null, validation?.code ?? null, countedInputTokens, validation);
    }
    return { value, usage, request: { requestedModel: this.config.model, promptVersion: prepared.promptVersion,
      analysisSchemaVersion: ANALYSIS_SCHEMA_VERSION, wireSchemaVersion: prepared.wireSchemaVersion,
      countedInputTokens, maxInputTokens, maxOutputTokens, contextWindowTokens: this.config.contextWindowTokens, transmission: prepared.receipt } };
  }
}
