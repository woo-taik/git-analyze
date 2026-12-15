import { parseArgs } from 'node:util';

const PERIODS = ['1w', '1m', '3m', '6m'] as const;
const KST_OFFSET = 9 * 60 * 60 * 1_000;

export function parsePeriodEnd(value: string): Date {
  const day = value.slice(0, 10);
  const midnight = new Date(`${day}T00:00:00Z`);
  const end = new Date(value);
  if (!/^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/.test(value)
    || !Number.isFinite(midnight.getTime()) || midnight.toISOString().slice(0, 10) !== day || !Number.isFinite(end.getTime())) {
    throw new Error('--end must be an ISO 8601 timestamp with a timezone');
  }
  return end;
}

export function parseCollectOptions(args: readonly string[], now = new Date()) {
  const { values } = parseArgs({
    args: [...args], strict: true, allowPositionals: false,
    options: {
      repo: { type: 'string' }, period: { type: 'string', default: '1w' },
      ref: { type: 'string', default: 'HEAD' }, output: { type: 'string' },
      path: { type: 'string' },
    },
  });
  if (!values.repo?.trim()) throw new Error('collect requires --repo <local-path>');
  if (!values.ref?.trim() || values.ref.startsWith('-')) throw new Error('Invalid --ref');
  if (values.output !== undefined && !values.output.trim()) throw new Error('Invalid --output');
  if (values.path !== undefined && !values.path.trim()) throw new Error('Invalid --path');
  return {
    repositoryPath: values.repo, ref: values.ref,
    ...resolveKstPeriod(values.period, now), outputDirectory: values.output,
    ...(values.path === undefined ? {} : { pathFilter: values.path }),
  };
}

export function resolveKstPeriod(value: string | undefined, now: Date) {
  const period = (value ?? '1w') as (typeof PERIODS)[number];
  if (!PERIODS.includes(period)) throw new Error('--period must be 1w, 1m, 3m, or 6m');
  if (!Number.isFinite(now.getTime())) throw new Error('Invalid period end time');

  let start: Date;
  if (period === '1w') {
    start = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1_000);
  } else {
    const local = new Date(now.getTime() + KST_OFFSET);
    const day = local.getUTCDate();
    local.setUTCDate(1);
    local.setUTCMonth(local.getUTCMonth() - Number.parseInt(period, 10));
    const lastDay = new Date(Date.UTC(local.getUTCFullYear(), local.getUTCMonth() + 1, 0)).getUTCDate();
    local.setUTCDate(Math.min(day, lastDay));
    start = new Date(local.getTime() - KST_OFFSET);
  }
  return { period, startAt: start.toISOString(), endAt: now.toISOString() };
}
