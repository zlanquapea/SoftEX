/** Leave by years of service, as the server works it out (see server/src/leavepolicy.ts). */
export interface LeaveTier {
  from_year: number;
  days: number;
}

export interface HrSettingsData {
  timezone: string;
  grace_minutes: number;
  overtime_percent: number;
  overtime_approval: boolean;
  declined_overtime: 'regular' | 'unpaid';
  leave_policy: { tiers: LeaveTier[] | null; prorate_first_year: boolean; following: number; custom: number };
  paid_leave_kinds: string[];
  pay_holidays: boolean;
}

export const PAYABLE_KINDS = [
  { value: 'annual', label: 'Annual leave' },
  { value: 'sick', label: 'Sick leave' },
  { value: 'parental', label: 'Parental leave' },
  { value: 'other', label: 'Other leave' },
] as const;

export const serviceYear = (startDate: string | null | undefined, year: number) => (startDate ? Math.max(1, year - Number(startDate.slice(0, 4)) + 1) : 1);

export function tierDays(tiers: LeaveTier[], year: number) {
  let days = tiers[0].days;
  for (const t of [...tiers].sort((a, b) => a.from_year - b.from_year)) if (t.from_year <= year) days = t.days;
  return days;
}

/** A person's days this year under the policy. */
export function policyAllowance(policy: HrSettingsData['leave_policy'], startDate: string | null | undefined, year: number) {
  if (!policy.tiers?.length) return null;
  const sy = serviceYear(startDate, year);
  let days = tierDays(policy.tiers, sy);
  if (policy.prorate_first_year && startDate && Number(startDate.slice(0, 4)) === year) {
    const leap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
    const left = Math.round((Date.UTC(year, 11, 31) - Date.parse(`${startDate}T00:00:00Z`)) / 86_400_000) + 1;
    days = Math.round(((days * left) / (leap ? 366 : 365)) * 2) / 2;
  }
  return { days, service_year: sy };
}

const dayWord = (n: number) => `${n} day${n === 1 ? '' : 's'}`;

/** "Year 1: 7 days · Years 2–4: 14 days · Year 5 onward: 21 days". */
export function tierSummary(tiers: LeaveTier[]) {
  const sorted = [...tiers].sort((a, b) => a.from_year - b.from_year);
  return sorted
    .map((t, i) => {
      const next = sorted[i + 1];
      if (!next) return t.from_year === 1 ? `Every year: ${dayWord(t.days)}` : `Year ${t.from_year} onward: ${dayWord(t.days)}`;
      const to = next.from_year - 1;
      return `${to === t.from_year ? `Year ${t.from_year}` : `Years ${t.from_year}–${to}`}: ${dayWord(t.days)}`;
    })
    .join(' · ');
}

export const ordinal = (n: number) => {
  const s = ['th', 'st', 'nd', 'rd'];
  const v = n % 100;
  return `${n}${s[(v - 20) % 10] ?? s[v] ?? s[0]}`;
};
