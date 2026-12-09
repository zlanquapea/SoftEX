/**
 * Wall-clock helpers for HR. Attendance is stored in UTC, but "late", "today" and "this week" are
 * about the office's own clock, so every rule is worked out in the workspace's HR time zone.
 */

export const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;
export const DAY = /^\d{4}-\d{2}-\d{2}$/;

export function validTimeZone(tz: string) {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

const formatters = new Map<string, Intl.DateTimeFormat>();
function formatter(tz: string) {
  let f = formatters.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' });
    formatters.set(tz, f);
  }
  return f;
}

/** The calendar date and clock time a moment shows on a wall clock in `tz`. */
export function wallClock(at: Date | string | number, tz: string) {
  const parts: Record<string, string> = {};
  for (const p of formatter(tz).formatToParts(new Date(at))) parts[p.type] = p.value;
  const day = `${parts.year}-${parts.month}-${parts.day}`;
  const minutes = Number(parts.hour) * 60 + Number(parts.minute);
  return { day, minutes, seconds: Number(parts.second) };
}

export const localDay = (at: Date | string | number, tz: string) => wallClock(at, tz).day;

/** 0 = Sunday … 6 = Saturday, for a YYYY-MM-DD date. */
export const weekday = (day: string) => new Date(`${day}T00:00:00Z`).getUTCDay();

export const addDays = (day: string, n: number) => new Date(Date.parse(`${day}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);

export const toMinutes = (hhmm: string) => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5));

/** Every date from `first` to `last`, both included (at most a little over a year). */
export function eachDay(first: string, last: string) {
  const out: string[] = [];
  for (let d = first; d <= last && out.length < 400; d = addDays(d, 1)) out.push(d);
  return out;
}

/** How far `tz` is ahead of UTC at a moment, in milliseconds. */
function offsetAt(ms: number, tz: string) {
  const w = wallClock(ms, tz);
  const [y, m, d] = w.day.split('-').map(Number);
  const asUtc = Date.UTC(y, m - 1, d, Math.floor(w.minutes / 60), w.minutes % 60, w.seconds);
  return asUtc - Math.floor(ms / 1000) * 1000;
}

/** The UTC moment when clocks in `tz` show `hhmm` on `day`. Times skipped by a daylight-saving jump land just after it. */
export function zonedToUtc(day: string, hhmm: string, tz: string) {
  const [y, m, d] = day.split('-').map(Number);
  const guess = Date.UTC(y, m - 1, d, Number(hhmm.slice(0, 2)), Number(hhmm.slice(3, 5)));
  let ms = guess - offsetAt(guess, tz);
  // A second pass settles moments next to a daylight-saving change.
  ms = guess - offsetAt(ms, tz);
  return new Date(ms).toISOString();
}

/** The Monday on or before `day`. */
export const weekStart = (day: string) => addDays(day, -((weekday(day) + 6) % 7));

/** "1,2,3,4,5" → [1,2,3,4,5]. */
export const parseWorkDays = (value: unknown) =>
  String(value ?? '')
    .split(',')
    .map(Number)
    .filter((n) => Number.isInteger(n) && n >= 0 && n <= 6);
