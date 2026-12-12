import type { Row } from './db.js';

/**
 * Leave by years of service: a workspace can say "Year 1: 7 days, Year 2: 14 days, Year 5 onward: 21
 * days", and each person's annual allowance then follows their start date. The last tier carries on
 * for every year after it.
 */
export interface LeaveTier {
  from_year: number;
  days: number;
}

export interface LeavePolicy {
  /** Null when the workspace has no policy: everyone has their own number of days. */
  tiers: LeaveTier[] | null;
  /** In someone's first calendar year, give only the share of the year left from their start date. */
  prorate_first_year: boolean;
}

export const LEAVE_KINDS = ['annual', 'sick', 'unpaid', 'parental', 'other'] as const;
/** Kinds of leave an hourly person may be paid for (unpaid leave never is). */
export const PAYABLE_KINDS = ['annual', 'sick', 'parental', 'other'] as const;
export const DEFAULT_PAID_KINDS = ['annual', 'sick', 'parental'];

export function parseTiers(raw: unknown): LeaveTier[] | null {
  if (typeof raw !== 'string' || !raw) return null;
  try {
    const list = JSON.parse(raw);
    if (!Array.isArray(list) || !list.length) return null;
    const tiers = list
      .map((t) => ({ from_year: Math.floor(Number(t?.from_year)), days: Number(t?.days) }))
      .filter((t) => Number.isFinite(t.from_year) && t.from_year >= 1 && Number.isFinite(t.days) && t.days >= 0)
      .sort((a, b) => a.from_year - b.from_year);
    return tiers.length && tiers[0].from_year === 1 ? tiers : null;
  } catch {
    return null;
  }
}

export const policyOf = (ws: Row | undefined): LeavePolicy => ({
  tiers: parseTiers(ws?.hr_leave_tiers),
  prorate_first_year: !!Number(ws?.hr_leave_prorate ?? 0),
});

export function paidKindsOf(ws: Row | undefined): string[] {
  const raw = ws?.hr_paid_leave_kinds;
  if (typeof raw !== 'string') return DEFAULT_PAID_KINDS;
  return raw.split(',').filter((k) => (PAYABLE_KINDS as readonly string[]).includes(k));
}

/** Which year of service someone is in during a calendar year: the year they started is year 1. */
export function serviceYear(startDate: string | null | undefined, year: number) {
  if (!startDate) return 1;
  return Math.max(1, year - Number(startDate.slice(0, 4)) + 1);
}

/** The days a tier list gives in a given year of service. */
export function tierDays(tiers: LeaveTier[], year: number) {
  let days = tiers[0].days;
  for (const t of tiers) if (t.from_year <= year) days = t.days;
  return days;
}

const isLeap = (y: number) => (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;

/**
 * Someone's annual leave for a calendar year. People who follow the policy get the days for the year
 * of service they are in (cut to the part of the year left after they start, if the policy says so,
 * to the nearest half day); everyone else keeps their own number.
 */
export function leaveAllowance(e: Row, policy: LeavePolicy, year: number) {
  const follows = !!Number(e.leave_follows_policy ?? 0) && !!policy.tiers;
  if (!follows) return { allowance: Number(e.annual_leave_days), follows: false, service_year: serviceYear(e.start_date, year) };
  const sy = serviceYear(e.start_date, year);
  let days = tierDays(policy.tiers!, sy);
  const start = e.start_date ? String(e.start_date) : null;
  if (policy.prorate_first_year && start && Number(start.slice(0, 4)) === year) {
    const total = isLeap(year) ? 366 : 365;
    const left = Math.round((Date.UTC(year, 11, 31) - Date.parse(`${start}T00:00:00Z`)) / 86_400_000) + 1;
    days = Math.round(((days * left) / total) * 2) / 2;
  }
  return { allowance: days, follows: true, service_year: sy };
}
