import { Router } from 'express';
import { z } from 'zod';
import { atLeast, isAdmin, type Auth } from '../access.js';
import type { Database, Row } from '../db.js';
import { audit, authOf, notify, type Ctx } from '../context.js';
import { csvCell } from '../csv.js';
import { addDays, DAY, eachDay, HHMM, localDay, parseWorkDays, toMinutes, validTimeZone, wallClock, weekday, weekStart, zonedToUtc } from '../hrtime.js';
import { badRequest, forbidden, hashPassword, HttpError, newId, notFound, now, parse, parsePatch, sha256, verifyPassword } from '../util.js';
import { requireApp } from './apps.js';
import { paidKindsOf, PAYABLE_KINDS, policyOf } from '../leavepolicy.js';
import { rateLimit } from './auth.js';

const Pin = z.string().regex(/^\d{4,8}$/, 'A PIN is 4 to 8 digits');
/** PINs anyone could guess at a shared kiosk: one digit repeated, or a straight run up or down. */
export function weakPin(pin: string) {
  if (/^(\d)\1+$/.test(pin)) return true;
  const up = '01234567890123456789';
  const down = '98765432109876543210';
  return up.includes(pin) || down.includes(pin);
}

/** A stretch of work longer than this is almost certainly a missed clock-out. */
const MAX_SHIFT_MINUTES = 16 * 60;
const KIOSK_FAILS = 5;

export interface HrSettings {
  timezone: string;
  grace: number;
}

export interface DayFacts {
  date: string;
  status: 'in' | 'done' | 'absent' | 'expected' | 'leave' | 'holiday' | 'off' | 'not_employed' | 'future';
  minutes: number;
  first_in: string | null;
  last_out: string | null;
  late_minutes: number;
  early_minutes: number;
  overtime_minutes: number;
  missing_out: boolean;
  holiday: string | null;
}

/** Each person's working pattern, with safe defaults for anything unset. */
function withShift(e: Row, shift?: Row | null): Row {
  return shift ? {...e, schedule_start:shift.schedule_start, schedule_end:shift.schedule_end} : e;
}

export function scheduleOf(e: Row) {
  const days = parseWorkDays(e.work_days);
  return {
    start: HHMM.test(String(e.schedule_start)) ? String(e.schedule_start) : '09:00',
    end: HHMM.test(String(e.schedule_end)) ? String(e.schedule_end) : '17:00',
    days: days.length ? days : [1, 2, 3, 4, 5],
  };
}

const scheduledMinutes = (s: ReturnType<typeof scheduleOf>) => {
  const length = toMinutes(s.end) - toMinutes(s.start);
  return length > 0 ? length : length + 24 * 60;
};

/**
 * What happened on one day for one person: hours, lateness, leaving early and overtime, all on the
 * office clock. `sessions` are that person's attendance rows that started that day.
 */
export function dayFacts(input: {
  date: string;
  employee: Row;
  sessions: Row[];
  onLeave: boolean;
  holiday: string | null;
  settings: HrSettings;
  nowMs?: number;
}): DayFacts {
  const { date, employee: e, sessions, onLeave, holiday, settings } = input;
  const nowMs = input.nowMs ?? Date.now();
  const tz = settings.timezone;
  const today = localDay(nowMs, tz);
  const s = scheduleOf(e);
  const workDay = s.days.includes(weekday(date)) && !holiday;
  const employed = (!e.start_date || e.start_date <= date) && (!e.end_date || e.end_date >= date);
  const sorted = [...sessions].sort((a, b) => String(a.clock_in).localeCompare(String(b.clock_in)));
  let minutes = 0;
  for (const x of sorted) {
    const end = x.clock_out ? Date.parse(x.clock_out) : Math.min(nowMs, Date.parse(x.clock_in) + MAX_SHIFT_MINUTES * 60_000);
    minutes += Math.max(0, Math.round((end - Date.parse(x.clock_in)) / 60_000));
  }
  const open = sorted.find((x) => !x.clock_out);
  const missingOut = !!open && (date < today || nowMs - Date.parse(open.clock_in) > MAX_SHIFT_MINUTES * 60_000);
  const firstIn = sorted[0]?.clock_in ?? null;
  const closed = sorted.length && !open ? sorted.reduce((m, x) => (x.clock_out > m ? x.clock_out : m), '') : null;
  const late = workDay && firstIn ? Math.max(0, wallClock(firstIn, tz).minutes - toMinutes(s.start)) : 0;
  const lateMinutes = late > settings.grace ? late : 0;
  let early = 0;
  if (workDay && closed && toMinutes(s.end) > toMinutes(s.start)) {
    const out = wallClock(closed, tz);
    if (out.day === date) early = Math.max(0, toMinutes(s.end) - out.minutes);
  }
  const overtime = Math.max(0, minutes - (workDay ? scheduledMinutes(s) : 0));
  let status: DayFacts['status'];
  if (sorted.length) status = open && !missingOut ? 'in' : 'done';
  else if (!employed) status = 'not_employed';
  else if (date > today) status = 'future';
  else if (onLeave && workDay) status = 'leave';
  else if (holiday && s.days.includes(weekday(date))) status = 'holiday';
  else if (!workDay) status = 'off';
  else if (date < today) status = 'absent';
  else status = wallClock(nowMs, tz).minutes > toMinutes(s.start) + settings.grace ? 'absent' : 'expected';
  return {
    date,
    status,
    minutes,
    first_in: firstIn,
    last_out: closed || null,
    late_minutes: lateMinutes,
    early_minutes: early > settings.grace ? early : 0,
    overtime_minutes: overtime,
    missing_out: missingOut,
    holiday,
  };
}

/** Hours for one person over a span, for pay: closed stretches only, split into regular time and overtime. */
export interface PayableHours {
  regular_minutes: number;
  overtime_minutes: number;
  /** Scheduled hours on work days of approved paid leave (a kind the workspace pays for), at the normal rate. */
  leave_minutes: number;
  /** Scheduled hours on public holidays that fall on the person's work days, at the normal rate. */
  holiday_minutes: number;
  /** Overtime that was turned down: paid at the normal rate (counted in regular_minutes too) or not at all, as the workspace says. */
  declined_overtime_minutes: number;
  /** Overtime nobody has decided on yet: not paid until it is approved or turned down. */
  pending_overtime_minutes: number;
  /** Each day with overtime, and what was decided about it. */
  overtime_days: OvertimeDay[];
  /** Clock-ins from before today with no clock-out: not paid until someone fixes them. */
  missed_clock_outs: number;
}

export interface OvertimeDay {
  date: string;
  worked_minutes: number;
  overtime_minutes: number;
  approved_minutes: number;
  declined_minutes: number;
  pending_minutes: number;
  first_in: string | null;
  last_out: string | null;
  holiday: string | null;
  decision: { note: string; decided_by: string | null; decided_at: string } | null;
}

/**
 * The hours a person is paid for between two dates. Only stretches with both a clock-in and a
 * clock-out count; overtime is time beyond their scheduled day (or any time on a day off or a
 * public holiday), the same rule as the attendance report.
 *
 * Paid time off is added at the person's scheduled hours for the day: each work day of approved leave
 * of a kind the workspace pays (when they didn't also clock in that day), and each public holiday on
 * one of their work days while they were employed, if the workspace pays holidays. Working on a
 * holiday is paid on top, as overtime.
 *
 * When the workspace has overtime approval on (the default), overtime is paid at the overtime rate
 * only once approved, day by day. Overtime that is turned down is paid at the normal rate or not at
 * all (a workspace setting); overtime nobody has decided on yet isn't paid, and is reported so payroll
 * can't be approved until someone decides.
 */
export async function payableHours(db: Database, workspaceId: string, e: Row, first: string, last: string): Promise<PayableHours> {
  const ws = await db.get('SELECT hr_timezone, hr_grace_minutes, hr_paid_leave_kinds, hr_pay_holidays, hr_overtime_approval, hr_declined_overtime FROM workspaces WHERE id = ?', workspaceId);
  const tz = validTimeZone(String(ws?.hr_timezone ?? 'UTC')) ? String(ws!.hr_timezone) : 'UTC';
  const settings = { timezone: tz, grace: Number(ws?.hr_grace_minutes ?? 10) };
  const today = localDay(Date.now(), tz);
  const holidays = new Map((await db.all('SELECT date, name FROM holidays WHERE workspace_id = ? AND date >= ? AND date <= ?', workspaceId, first, last)).map((h) => [h.date as string, h.name as string]));
  const sessions = await db.all('SELECT * FROM attendance WHERE employee_id = ? AND work_date >= ? AND work_date <= ?', e.id, first, last);
  const paidKinds = paidKindsOf(ws);
  const payHolidays = !!Number(ws?.hr_pay_holidays ?? 1);
  const leave = (await db.all("SELECT kind, start_date, end_date FROM leave_requests WHERE employee_id = ? AND status = 'approved' AND start_date <= ? AND end_date >= ?", e.id, last, first)).filter((l) => paidKinds.includes(l.kind));
  const shifts = new Map((await db.all('SELECT * FROM hr_shifts WHERE employee_id=? AND work_date BETWEEN ? AND ?',e.id,first,last)).map(x => [x.work_date,x]));
  const approval = !!Number(ws?.hr_overtime_approval ?? 1);
  const payDeclined = ws?.hr_declined_overtime !== 'unpaid';
  const decisions = new Map((await db.all('SELECT * FROM overtime_decisions WHERE employee_id = ? AND work_date >= ? AND work_date <= ?', e.id, first, last)).map((d) => [d.work_date as string, d]));
  const out: PayableHours = { regular_minutes: 0, overtime_minutes: 0, leave_minutes: 0, holiday_minutes: 0, declined_overtime_minutes: 0, pending_overtime_minutes: 0, overtime_days: [], missed_clock_outs: 0 };
  for (const date of eachDay(first, last)) {
    const day = sessions.filter((x) => x.work_date === date);
    out.missed_clock_outs += day.filter((x) => !x.clock_out && date < today).length;
    const closed = day.filter((x) => x.clock_out);
    const employed = (!e.start_date || e.start_date <= date) && (!e.end_date || e.end_date >= date);
    const assigned = withShift(e, shifts.get(date));
    const schedule = scheduleOf(assigned);
    const dayLength = scheduledMinutes(schedule);
    const workDay = schedule.days.includes(weekday(date));
    if (employed && workDay) {
      if (holidays.has(date)) {
        if (payHolidays) out.holiday_minutes += dayLength;
      } else if (!day.length && leave.some((l) => l.start_date <= date && l.end_date >= date)) out.leave_minutes += dayLength;
    }
    if (!closed.length) continue;
    const f = dayFacts({ date, employee: { ...assigned, start_date: null, end_date: null }, sessions: closed, onLeave: false, holiday: holidays.get(date) ?? null, settings });
    out.regular_minutes += f.minutes - f.overtime_minutes;
    if (!f.overtime_minutes) continue;
    const d = decisions.get(date);
    // What was decided covers the overtime the decider saw; anything beyond it waits for a new decision.
    // With approval off, all overtime counts as approved.
    const seen = !approval ? f.overtime_minutes : d ? Math.min(f.overtime_minutes, Number(d.overtime_minutes)) : 0;
    const approved = !approval ? seen : d ? Math.min(seen, Number(d.approved_minutes)) : 0;
    const declined = seen - approved;
    const pending = f.overtime_minutes - seen;
    out.overtime_minutes += approved;
    out.declined_overtime_minutes += declined;
    if (payDeclined) out.regular_minutes += declined;
    out.pending_overtime_minutes += pending;
    out.overtime_days.push({
      date,
      worked_minutes: f.minutes,
      overtime_minutes: f.overtime_minutes,
      approved_minutes: approved,
      declined_minutes: declined,
      pending_minutes: pending,
      first_in: f.first_in,
      last_out: f.last_out,
      holiday: f.holiday,
      decision: d ? { note: String(d.note ?? ''), decided_by: d.decided_by ?? null, decided_at: String(d.decided_at) } : null,
    });
  }
  return out;
}

/**
 * Days of hourly staff's overtime (since the start of last month) waiting for this person to decide:
 * everyone's for admins, their team's for managers (never their own). Months whose payroll is already
 * approved or paid are settled, so nothing there waits.
 */
export async function overtimeWaitingCount(db: Database, auth: Auth) {
  const ws = await db.get('SELECT hr_overtime_approval FROM workspaces WHERE id = ?', auth.workspaceId);
  if (!Number(ws?.hr_overtime_approval ?? 1)) return 0;
  let people = await db.all("SELECT * FROM employees WHERE workspace_id = ? AND pay_type = 'hourly' AND hourly_rate_cents > 0", auth.workspaceId);
  if (!isAdmin(auth)) {
    const me = await db.get('SELECT id FROM employees WHERE workspace_id = ? AND user_id = ?', auth.workspaceId, auth.userId);
    people = me ? people.filter((e) => e.manager_id === me.id && e.user_id !== auth.userId) : [];
  }
  if (!people.length) return 0;
  const settled = new Set((await db.all("SELECT s.employee_id, r.period FROM payslips s JOIN payroll_runs r ON r.id = s.run_id WHERE r.workspace_id = ? AND r.status <> 'draft'", auth.workspaceId)).map((x) => `${x.employee_id}|${x.period}`));
  const t = new Date().toISOString().slice(0, 10);
  const first = new Date(Date.UTC(Number(t.slice(0, 4)), Number(t.slice(5, 7)) - 2, 1)).toISOString().slice(0, 10);
  let n = 0;
  for (const e of people) n += (await payableHours(db, auth.workspaceId, e, first, t)).overtime_days.filter((d) => d.pending_minutes > 0 && !settled.has(`${e.id}|${d.date.slice(0, 7)}`)).length;
  return n;
}

/** Pay for hours at a rate, with overtime at `overtimePercent` of the rate (150 = time and a half). Paid leave and holidays are at the normal rate. */
export const payForHours = (h: { regular_minutes: number; overtime_minutes: number; leave_minutes?: number; holiday_minutes?: number }, rateCents: number, overtimePercent: number) =>
  Math.round(((h.regular_minutes + (h.leave_minutes ?? 0) + (h.holiday_minutes ?? 0)) / 60) * rateCents) + Math.round((h.overtime_minutes / 60) * rateCents * (overtimePercent / 100));

/**
 * Time and attendance: clocking in and out (from your own account, or at a shared kiosk with a PIN),
 * the daily register for managers, monthly reports, corrections, public holidays and the HR clock.
 */
export function attendanceRouter(ctx: Ctx) {
  const r = Router();
  const { db } = ctx;
  const guard = (auth: Auth) => requireApp(ctx, auth, 'hr', 'HR');
  const changed = (workspaceId: string) => ctx.hub.publish(workspaceId, { type: 'hr.updated' }, { kind: 'workspace' });

  const settingsOf = async (workspaceId: string): Promise<HrSettings> => {
    const ws = await db.get('SELECT hr_timezone, hr_grace_minutes FROM workspaces WHERE id = ?', workspaceId);
    const tz = String(ws?.hr_timezone ?? 'UTC');
    return { timezone: validTimeZone(tz) ? tz : 'UTC', grace: Number(ws?.hr_grace_minutes ?? 10) };
  };
  const overtimePercent = async (workspaceId: string) => Number((await db.get('SELECT hr_overtime_percent FROM workspaces WHERE id = ?', workspaceId))?.hr_overtime_percent ?? 150);
  const holidaysBetween = async (workspaceId: string, first: string, last: string) =>
    new Map((await db.all('SELECT date, name FROM holidays WHERE workspace_id = ? AND date >= ? AND date <= ?', workspaceId, first, last)).map((h) => [h.date as string, h.name as string]));
  const myEmployee = (auth: Auth) => db.get('SELECT * FROM employees WHERE workspace_id = ? AND user_id = ?', auth.workspaceId, auth.userId);
  const reportIds = async (auth: Auth) => {
    const me = await myEmployee(auth);
    if (!me) return [];
    return (await db.all('SELECT id FROM employees WHERE manager_id = ?', me.id)).map((e) => e.id as string);
  };
  const loadEmployee = async (auth: Auth, id: string) => {
    const e = await db.get('SELECT * FROM employees WHERE id = ? AND workspace_id = ?', id, auth.workspaceId);
    if (!e) throw notFound('Employee');
    return e;
  };
  /** Admins see everyone; managers see the people who report to them; anyone else, only themselves. */
  const canSee = async (auth: Auth, employee: Row) => isAdmin(auth) || employee.user_id === auth.userId || (await reportIds(auth)).includes(employee.id);
  const canCorrect = async (auth: Auth, employee: Row) => isAdmin(auth) || (employee.user_id !== auth.userId && (await reportIds(auth)).includes(employee.id));

  const serializeSession = (x: Row) => ({
    id: x.id,
    employee_id: x.employee_id,
    work_date: x.work_date,
    clock_in: x.clock_in,
    clock_out: x.clock_out,
    source: x.source,
    note: x.note,
    edited: !!x.edited_by,
  });

  /** Close a stretch that was left open on an earlier day at that day's scheduled end, and say so. */
  const closeForgotten = async (employee: Row, open: Row, settings: HrSettings) => {
    const s = scheduleOf(employee);
    let out = zonedToUtc(open.work_date, s.end, settings.timezone);
    if (out <= open.clock_in) out = new Date(Date.parse(open.clock_in) + 60_000).toISOString();
    const maxOut = new Date(Date.parse(open.clock_in) + MAX_SHIFT_MINUTES * 60_000).toISOString();
    if (out > maxOut) out = maxOut;
    const note = [open.note, 'Clock-out was missed, so it was closed at the scheduled end of the day.'].filter(Boolean).join(' ');
    await db.update('attendance', open.id, { clock_out: out, note: note.slice(0, 500), updated_at: now() });
    return out;
  };

  /** Clock someone in or out. Returns what happened, for the person and the kiosk to show. */
  const punch = async (workspaceId: string, employee: Row, action: 'in' | 'out' | 'toggle', source: 'self' | 'kiosk', note: string) => {
    const settings = await settingsOf(workspaceId);
    const today = localDay(Date.now(), settings.timezone);
    if (employee.end_date && employee.end_date < today) throw badRequest('This person no longer works here');
    const open = await db.get('SELECT * FROM attendance WHERE employee_id = ? AND clock_out IS NULL ORDER BY clock_in DESC', employee.id);
    const stale = open && (open.work_date < today || Date.now() - Date.parse(open.clock_in) > MAX_SHIFT_MINUTES * 60_000);
    let closedForgotten: string | null = null;
    if (stale) closedForgotten = await closeForgotten(employee, open, settings);
    const isIn = open && !stale;
    const doing = action === 'toggle' ? (isIn ? 'out' : 'in') : action;
    if (doing === 'in' && isIn) throw badRequest(`Already clocked in since ${wallClockLabel(open.clock_in, settings.timezone)}`);
    if (doing === 'out' && !isIn) {
      if (!closedForgotten) throw badRequest('Not clocked in');
      // The only open clock-in was from an earlier day: closing that is the clock-out.
      await changed(workspaceId);
      return { action: 'out' as const, at: closedForgotten, name: employee.name, today_minutes: 0, late_minutes: 0, closed_forgotten: closedForgotten };
    }
    const at = now();
    if (doing === 'in' || !open) {
      await db.insert('attendance', { id: newId(), workspace_id: workspaceId, employee_id: employee.id, work_date: today, clock_in: at, clock_out: null, source, note, created_at: at, updated_at: at });
    } else {
      const merged = [open.note, note].filter(Boolean).join(' · ').slice(0, 500);
      await db.update('attendance', open.id, { clock_out: at, note: merged, updated_at: at });
    }
    await changed(workspaceId);
    const sessions = await db.all('SELECT * FROM attendance WHERE employee_id = ? AND work_date = ?', employee.id, today);
    const assigned = withShift(employee, await db.get('SELECT * FROM hr_shifts WHERE employee_id=? AND work_date=?',employee.id,today));
    const facts = dayFacts({ date: today, employee:assigned, sessions, onLeave: false, holiday: null, settings });
    return { action: doing, at, name: employee.name, today_minutes: facts.minutes, late_minutes: doing === 'in' && sessions.length === 1 ? facts.late_minutes : 0, closed_forgotten: closedForgotten };
  };
  const wallClockLabel = (iso: string, tz: string) => {
    const w = wallClock(iso, tz);
    return `${String(Math.floor(w.minutes / 60)).padStart(2, '0')}:${String(w.minutes % 60).padStart(2, '0')}`;
  };

  /** Days in [first, last] each employee was on approved leave. */
  // The workspace's rows for the dates are read with fixed SQL, then narrowed to these people here.
  const leaveDays = async (workspaceId: string, ids: string[], first: string, last: string) => {
    const out = new Map<string, Set<string>>();
    const wanted = new Set(ids);
    if (!wanted.size) return out;
    const rows = (await db.all("SELECT employee_id, start_date, end_date FROM leave_requests WHERE workspace_id = ? AND status = 'approved' AND end_date >= ? AND start_date <= ?", workspaceId, first, last)).filter((l) => wanted.has(l.employee_id));
    for (const l of rows) {
      const set = out.get(l.employee_id) ?? new Set<string>();
      for (const d of eachDay(l.start_date > first ? l.start_date : first, l.end_date < last ? l.end_date : last)) set.add(d);
      out.set(l.employee_id, set);
    }
    return out;
  };
  const sessionsBetween = async (workspaceId: string, ids: string[], first: string, last: string) => {
    const out = new Map<string, Row[]>();
    const wanted = new Set(ids);
    if (!wanted.size) return out;
    const rows = (await db.all('SELECT * FROM attendance WHERE workspace_id = ? AND work_date >= ? AND work_date <= ? ORDER BY clock_in', workspaceId, first, last)).filter((x) => wanted.has(x.employee_id));
    for (const x of rows) out.set(`${x.employee_id}|${x.work_date}`, [...(out.get(`${x.employee_id}|${x.work_date}`) ?? []), x]);
    return out;
  };

  /** Day-by-day facts and totals for each person over a range of dates. */
  const summarize = async (workspaceId: string, employees: Row[], first: string, last: string, settings: HrSettings) => {
    const ids = employees.map((e) => e.id as string);
    const [holidays, leave, sessions] = await Promise.all([holidaysBetween(workspaceId, first, last), leaveDays(workspaceId, ids, first, last), sessionsBetween(workspaceId, ids, first, last)]);
    const shifts = new Map((await db.all('SELECT s.* FROM hr_shifts s JOIN employees e ON s.employee_id=e.id WHERE e.workspace_id=? AND s.work_date BETWEEN ? AND ?',workspaceId, first,last)).map(x => [x.employee_id+'|'+x.work_date,x]));
    const days = eachDay(first, last);
    return employees.map((e) => {
      const facts = days.map((date) => dayFacts({ date, employee: withShift(e,shifts.get(e.id+'|'+date)), sessions: sessions.get(`${e.id}|${date}`) ?? [], onLeave: leave.get(e.id)?.has(date) ?? false, holiday: holidays.get(date) ?? null, settings }));
      const count = (status: DayFacts['status']) => facts.filter((f) => f.status === status).length;
      const s = scheduleOf(first === last ? withShift(e,shifts.get(e.id+'|'+first)) : e);
      return {
        employee: { id: e.id, name: e.name, user_id: e.user_id, job_title: e.job_title, department: e.department },
        schedule: s,
        days: facts,
        totals: {
          // Work days so far (days still ahead aren't counted until they come).
          scheduled_days: facts.filter((f) => !['not_employed', 'off', 'holiday', 'future'].includes(f.status) && s.days.includes(weekday(f.date)) && !f.holiday).length,
          present_days: facts.filter((f) => f.status === 'in' || f.status === 'done').length,
          late_days: facts.filter((f) => f.late_minutes > 0).length,
          late_minutes: facts.reduce((n, f) => n + f.late_minutes, 0),
          early_days: facts.filter((f) => f.early_minutes > 0).length,
          absent_days: count('absent'),
          leave_days: count('leave'),
          worked_minutes: facts.reduce((n, f) => n + f.minutes, 0),
          overtime_minutes: facts.reduce((n, f) => n + f.overtime_minutes, 0),
          missing_outs: facts.filter((f) => f.missing_out).length,
        },
      };
    });
  };

  /** The people whose attendance this person may look at as a register (admins: all, managers: their team). */
  const registerScope = async (auth: Auth, day: string) => {
    let rows: Row[];
    if (isAdmin(auth)) rows = await db.all('SELECT * FROM employees WHERE workspace_id = ? ORDER BY department, name', auth.workspaceId);
    else {
      // The people whose manager is linked to this account.
      rows = await db.all('SELECT e.* FROM employees e JOIN employees m ON m.id = e.manager_id WHERE e.workspace_id = ? AND m.user_id = ? ORDER BY e.department, e.name', auth.workspaceId, auth.userId);
      if (!rows.length) throw forbidden('Only managers and admins can see the attendance register');
    }
    return rows.filter((e) => (!e.start_date || e.start_date <= day) && (!e.end_date || e.end_date >= day));
  };

  // ----- Your own clock -----

  /** What an hourly person's week comes to so far: time worked, plus paid leave and holidays up to today. */
  const weekPay = async (workspaceId: string, me: Row, monday: string, today: string) => {
    const pct = await overtimePercent(workspaceId);
    const h = await payableHours(db, workspaceId, me, monday, today);
    const rate = Number(me.hourly_rate_cents);
    return { hourly_rate_cents: rate, overtime_percent: pct, leave_minutes: h.leave_minutes, holiday_minutes: h.holiday_minutes, pending_overtime_minutes: h.pending_overtime_minutes, week_cents: payForHours(h, rate, pct) };
  };

  r.get('/hr/clock', async (req, res) => {
    const auth = authOf(req);
    await guard(auth);
    const settings = await settingsOf(auth.workspaceId);
    const today = localDay(Date.now(), settings.timezone);
    const me = await myEmployee(auth);
    if (!me) return res.json({ employee: null, timezone: settings.timezone, today });
    const monday = weekStart(today);
    const [summary] = await summarize(auth.workspaceId, [me], monday, addDays(monday, 6), settings);
    const open = await db.get('SELECT * FROM attendance WHERE employee_id = ? AND clock_out IS NULL ORDER BY clock_in DESC', me.id);
    const recent = await db.all('SELECT * FROM attendance WHERE employee_id = ? ORDER BY clock_in DESC LIMIT 12', me.id);
    const todayFacts = summary.days.find((d) => d.date === today)!;
    res.json({
      employee: { id: me.id, name: me.name, has_kiosk_pin: !!me.kiosk_pin_hash },
      // Your own pay, so hourly staff can see what this week's hours come to.
      pay: me.pay_type === 'hourly' && Number(me.hourly_rate_cents) > 0 ? await weekPay(auth.workspaceId, me, monday, today) : null,
      timezone: settings.timezone,
      grace_minutes: settings.grace,
      today,
      schedule: scheduleOf(withShift(me,await db.get('SELECT * FROM hr_shifts WHERE employee_id=? AND work_date=?',me.id,today))),
      open: open ? serializeSession(open) : null,
      forgotten: !!open && todayFacts.date !== open.work_date,
      today_facts: todayFacts,
      week: summary.days,
      week_minutes: summary.totals.worked_minutes,
      recent: recent.map(serializeSession),
    });
  });

  r.post('/hr/clock', async (req, res) => {
    const auth = authOf(req);
    await guard(auth);
    const b = parse(z.object({ action: z.enum(['in', 'out']), siteCode:z.string().max(128).optional(), location:z.object({lat:z.number().min(-90).max(90),lng:z.number().min(-180).max(180)}).optional(), note: z.string().trim().max(300).default('') }), req.body);
    const me = await myEmployee(auth);
    if (!me) throw badRequest('Your account isn’t linked to an employee record yet. Ask an admin to add you in HR.');
    if (b.siteCode && !await db.get('SELECT 1 FROM hr_options WHERE id=? AND site_code=? AND expires_at>?',auth.workspaceId,b.siteCode,now())) throw badRequest('Site code expired or invalid. Scan the latest code.');
    const gps = b.location ? 'GPS ' + b.location.lat.toFixed(5) + ', ' + b.location.lng.toFixed(5) : '';
    const note = [b.siteCode && 'Site QR', gps, b.note].filter(Boolean).join(' · ');
    res.json(await punch(auth.workspaceId, me, b.action, 'self', note));
  });

  /** Set your own kiosk PIN (admins can also set anyone's from their employee record). */
  r.put('/hr/me/pin', async (req, res) => {
    const auth = authOf(req);
    await guard(auth);
    const { pin } = parse(z.object({ pin: Pin }), req.body);
    if (weakPin(pin)) throw badRequest('That PIN is too easy to guess. Avoid repeated digits and runs like 1234.');
    const me = await myEmployee(auth);
    if (!me) throw badRequest('Your account isn’t linked to an employee record yet');
    await db.update('employees', me.id, { kiosk_pin_hash: hashPin(pin), updated_at: now() });
    await audit(ctx, auth.workspaceId, auth.userId, 'hr.kiosk_pin_set', 'employee', me.id, { name: me.name });
    res.json({ ok: true });
  });

  // ----- Kiosk: a shared device at the door, opened by a lead or admin -----

  const kioskGuard = async (auth: Auth) => {
    await guard(auth);
    if (!atLeast(auth, 'lead')) throw forbidden('A lead, admin or owner opens the kiosk on the shared device');
  };

  r.get('/hr/kiosk/roster', async (req, res) => {
    const auth = authOf(req);
    await kioskGuard(auth);
    const settings = await settingsOf(auth.workspaceId);
    const today = localDay(Date.now(), settings.timezone);
    const staff = (await db.all('SELECT * FROM employees WHERE workspace_id = ? ORDER BY name', auth.workspaceId)).filter((e) => (!e.start_date || e.start_date <= today) && (!e.end_date || e.end_date >= today));
    const open = new Map((await db.all('SELECT employee_id, clock_in, work_date FROM attendance WHERE workspace_id = ? AND clock_out IS NULL', auth.workspaceId)).map((x) => [x.employee_id, x]));
    const ws = await db.get('SELECT name FROM workspaces WHERE id = ?', auth.workspaceId);
    const me = await myEmployee(auth);
    res.json({
      workspace: ws?.name ?? '',
      // Whoever opens the kiosk needs their own PIN to leave it.
      exit_pin: !!me?.kiosk_pin_hash,
      timezone: settings.timezone,
      people: staff.map((e) => {
        const o = open.get(e.id);
        const isIn = !!o && o.work_date === today;
        return { id: e.id, name: e.name, job_title: e.job_title, department: e.department, has_pin: !!e.kiosk_pin_hash, in: isIn, since: isIn ? o!.clock_in : null };
      }),
    });
  });

  /**
   * Leaving kiosk mode takes the PIN of whoever opened it, so nobody at the shared device can walk
   * away into their account. Wrong PINs count towards the same lock-out as punches.
   */
  r.post('/hr/kiosk/unlock', async (req, res) => {
    const auth = authOf(req);
    await kioskGuard(auth);
    const { pin } = parse(z.object({ pin: z.string().max(20) }), req.body);
    const me = await myEmployee(auth);
    if (!me?.kiosk_pin_hash) return res.json({ ok: true });
    await checkPin(auth, me, pin);
    res.json({ ok: true });
  });

  /** Check someone's kiosk PIN; only wrong PINs count, so people who punch all day are never locked out. */
  const checkPin = async (auth: Auth, e: Row, pin: string) => {
    const key = sha256(`kiosk:${e.id}`);
    const tries = await db.get('SELECT count FROM rate_limits WHERE key = ? AND reset_at >= ?', key, now());
    if (tries && Number(tries.count) >= KIOSK_FAILS) throw new HttpError(429, 'Too many wrong PINs. Wait 15 minutes, or ask an admin to reset it.');
    if (!/^\d{4,8}$/.test(pin) || !verifyPassword(pin, e.kiosk_pin_hash)) {
      await rateLimit(ctx, `kiosk:${e.id}`, KIOSK_FAILS + 1).catch(() => undefined);
      const left = KIOSK_FAILS - Number(tries?.count ?? 0) - 1;
      if (left <= 0) await audit(ctx, auth.workspaceId, auth.userId, 'hr.kiosk_locked', 'employee', e.id, { name: e.name });
      throw badRequest(left > 0 ? `That PIN isn’t right. ${left} ${left === 1 ? 'try' : 'tries'} left.` : 'Too many wrong PINs. Wait 15 minutes, or ask an admin to reset it.');
    }
    await db.run('DELETE FROM rate_limits WHERE key = ?', key);
  };

  r.post('/hr/kiosk/punch', async (req, res) => {
    const auth = authOf(req);
    await kioskGuard(auth);
    const b = parse(z.object({ employeeId: z.string(), pin: z.string().max(20) }), req.body);
    const e = await loadEmployee(auth, b.employeeId);
    if (!e.kiosk_pin_hash) throw badRequest(`${e.name} has no kiosk PIN yet. They can set one in HR, or an admin can.`);
    await checkPin(auth, e, b.pin);
    res.json(await punch(auth.workspaceId, e, 'toggle', 'kiosk', ''));
  });

  // ----- Register, reports and corrections -----

  r.get('/hr/attendance', async (req, res) => {
    const auth = authOf(req);
    await guard(auth);
    const settings = await settingsOf(auth.workspaceId);
    const q = parse(z.object({ date: z.string().regex(DAY).optional() }), req.query);
    const date = q.date ?? localDay(Date.now(), settings.timezone);
    const staff = await registerScope(auth, date);
    const rows = await summarize(auth.workspaceId, staff, date, date, settings);
    const ids = staff.map((e) => e.id as string);
    const sessions = await sessionsBetween(auth.workspaceId, ids, date, date);
    // Clock-ins left open from earlier days, for whoever is in this register.
    const inRegister = new Set(ids);
    const forgotten = (await db.all('SELECT a.*, e.name FROM attendance a JOIN employees e ON e.id = a.employee_id WHERE a.workspace_id = ? AND a.clock_out IS NULL AND a.work_date < ? ORDER BY a.clock_in', auth.workspaceId, date)).filter((a) => inRegister.has(a.employee_id));
    const people = rows.map((row) => ({ ...row, day: row.days[0], days: undefined, sessions: (sessions.get(`${row.employee.id}|${date}`) ?? []).map(serializeSession) }));
    const tally = (s: string) => people.filter((p) => p.day.status === s).length;
    res.json({
      date,
      timezone: settings.timezone,
      holiday: (await holidaysBetween(auth.workspaceId, date, date)).get(date) ?? null,
      summary: {
        in: tally('in'),
        done: tally('done'),
        late: people.filter((p) => p.day.late_minutes > 0).length,
        absent: tally('absent'),
        expected: tally('expected'),
        leave: tally('leave'),
        off: tally('off') + tally('holiday'),
        scheduled: people.filter((p) => !['off', 'holiday', 'not_employed'].includes(p.day.status)).length,
      },
      people,
      forgotten: forgotten.map((x) => ({ ...serializeSession(x), employee_name: x.name })),
      can_correct: isAdmin(auth) ? 'all' : 'team',
    });
  });

  const Month = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/);
  r.get('/hr/attendance/report', async (req, res) => {
    const auth = authOf(req);
    await guard(auth);
    const settings = await settingsOf(auth.workspaceId);
    const q = parse(z.object({ month: Month.optional(), employeeId: z.string().optional(), format: z.enum(['json', 'csv']).default('json') }), req.query);
    const month = q.month ?? localDay(Date.now(), settings.timezone).slice(0, 7);
    const [y, m] = month.split('-').map(Number);
    const first = `${month}-01`;
    const last = `${month}-${String(new Date(Date.UTC(y, m, 0)).getUTCDate()).padStart(2, '0')}`;
    let staff: Row[];
    if (q.employeeId) {
      const e = await loadEmployee(auth, q.employeeId);
      if (!(await canSee(auth, e))) throw forbidden('You can see your own attendance, and your team’s if you manage people');
      staff = [e];
    } else {
      staff = (await registerScope(auth, last)).concat(); // everyone employed at some point this month
      const extra = isAdmin(auth) ? await db.all('SELECT * FROM employees WHERE workspace_id = ? AND end_date >= ? AND end_date < ?', auth.workspaceId, first, last) : [];
      for (const e of extra) if (!staff.some((s) => s.id === e.id)) staff.push(e);
      staff = staff.filter((e) => !e.start_date || e.start_date <= last);
    }
    const rows = await summarize(auth.workspaceId, staff, first, last, settings);
    if (q.format === 'csv') {
      const hours = (n: number) => (n / 60).toFixed(2);
      const lines = [
        ['Name', 'Department', 'Job title', 'Scheduled days', 'Days present', 'Days late', 'Minutes late', 'Left early (days)', 'Absent days', 'Leave days', 'Hours worked', 'Overtime hours', 'Missed clock-outs'],
        ...rows.map((r) => [r.employee.name, r.employee.department, r.employee.job_title, r.totals.scheduled_days, r.totals.present_days, r.totals.late_days, r.totals.late_minutes, r.totals.early_days, r.totals.absent_days, r.totals.leave_days, hours(r.totals.worked_minutes), hours(r.totals.overtime_minutes), r.totals.missing_outs]),
      ];
      await audit(ctx, auth.workspaceId, auth.userId, 'hr.attendance_exported', 'workspace', auth.workspaceId, { month, people: rows.length });
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="attendance-${month}.csv"`);
      return res.send(lines.map((l) => l.map((c) => csvCell(String(c))).join(',')).join('\r\n'));
    }
    res.json({ month, first, last, timezone: settings.timezone, people: rows });
  });

  /** The sessions behind one person's day, for the correction panel. */
  r.get('/hr/attendance/sessions', async (req, res) => {
    const auth = authOf(req);
    await guard(auth);
    const q = parse(z.object({ employeeId: z.string(), date: z.string().regex(DAY) }), req.query);
    const e = await loadEmployee(auth, q.employeeId);
    if (!(await canSee(auth, e))) throw forbidden('You can’t see this person’s attendance');
    res.json((await db.all('SELECT * FROM attendance WHERE employee_id = ? AND work_date = ? ORDER BY clock_in', e.id, q.date)).map(serializeSession));
  });

  const Correction = z.object({
    date: z.string().regex(DAY),
    start: z.string().regex(HHMM, 'Use a time like 09:00'),
    end: z.string().regex(HHMM, 'Use a time like 17:30').nullable().default(null),
    note: z.string().trim().min(1, 'Say why this is being corrected').max(300),
  });
  /** Turn a day and office-clock times into UTC moments; an end before the start runs past midnight. */
  const toRange = (b: { date: string; start: string; end: string | null }, tz: string) => {
    const clockIn = zonedToUtc(b.date, b.start, tz);
    if (clockIn > now()) throw badRequest('That start time hasn’t happened yet');
    if (b.end === null) return { clockIn, clockOut: null };
    const clockOut = zonedToUtc(b.end > b.start ? b.date : addDays(b.date, 1), b.end, tz);
    if (b.end === b.start) throw badRequest('The end has to be after the start');
    if (clockOut > now()) throw badRequest('That end time hasn’t happened yet. Leave it empty while they’re still at work.');
    return { clockIn, clockOut };
  };
  const checkOverlap = async (employeeId: string, clockIn: string, clockOut: string | null, self?: string) => {
    const others = await db.all('SELECT * FROM attendance WHERE employee_id = ? AND id != ?', employeeId, self ?? '');
    const endA = clockOut ?? '9999';
    for (const o of others) {
      const endB = o.clock_out ?? '9999';
      if (o.clock_in < endA && clockIn < endB) throw badRequest('This overlaps another time on their record. Change or delete that one first.');
    }
  };
  const tellThem = async (auth: Auth, e: Row, title: string) => {
    if (e.user_id && e.user_id !== auth.userId) await notify(ctx, auth.workspaceId, { userId: e.user_id, kind: 'hr', title, link: '/hr', actorId: auth.userId });
  };

  r.post('/hr/attendance', async (req, res) => {
    const auth = authOf(req);
    await guard(auth);
    const b = parse(Correction.extend({ employeeId: z.string() }), req.body);
    const e = await loadEmployee(auth, b.employeeId);
    if (!(await canCorrect(auth, e))) throw forbidden('Only an admin or this person’s manager can add time for them');
    const settings = await settingsOf(auth.workspaceId);
    const { clockIn, clockOut } = toRange(b, settings.timezone);
    await checkOverlap(e.id, clockIn, clockOut);
    const id = newId();
    await db.insert('attendance', { id, workspace_id: auth.workspaceId, employee_id: e.id, work_date: b.date, clock_in: clockIn, clock_out: clockOut, source: 'admin', note: b.note, edited_by: auth.userId, created_at: now(), updated_at: now() });
    await audit(ctx, auth.workspaceId, auth.userId, 'hr.attendance_added', 'employee', e.id, { name: e.name, date: b.date, start: b.start, end: b.end, note: b.note });
    await tellThem(auth, e, `Time was added to your attendance for ${b.date}`);
    await changed(auth.workspaceId);
    res.status(201).json(serializeSession((await db.get('SELECT * FROM attendance WHERE id = ?', id))!));
  });

  const loadSession = async (auth: Auth, id: string) => {
    const x = await db.get('SELECT * FROM attendance WHERE id = ? AND workspace_id = ?', id, auth.workspaceId);
    if (!x) throw notFound('Attendance record');
    const e = (await db.get('SELECT * FROM employees WHERE id = ?', x.employee_id))!;
    if (!(await canCorrect(auth, e))) throw forbidden('Only an admin or this person’s manager can correct their attendance');
    return { x, e };
  };

  r.patch('/hr/attendance/:id', async (req, res) => {
    const auth = authOf(req);
    await guard(auth);
    const { x, e } = await loadSession(auth, req.params.id);
    const b = parsePatch(Correction.partial().required({ note: true }), req.body);
    const settings = await settingsOf(auth.workspaceId);
    const label = (iso: string | null) => (iso ? wallClockLabel(iso, settings.timezone) : null);
    const next = {
      date: b.date ?? x.work_date,
      start: b.start ?? label(x.clock_in)!,
      end: b.end !== undefined ? b.end : label(x.clock_out),
    };
    const { clockIn, clockOut } = toRange(next, settings.timezone);
    await checkOverlap(e.id, clockIn, clockOut, x.id);
    await db.update('attendance', x.id, { work_date: next.date, clock_in: clockIn, clock_out: clockOut, note: b.note, edited_by: auth.userId, updated_at: now() });
    await audit(ctx, auth.workspaceId, auth.userId, 'hr.attendance_corrected', 'employee', e.id, {
      name: e.name,
      before: { date: x.work_date, start: label(x.clock_in), end: label(x.clock_out) },
      after: next,
      note: b.note,
    });
    await tellThem(auth, e, `Your attendance for ${next.date} was corrected`);
    await changed(auth.workspaceId);
    res.json(serializeSession((await db.get('SELECT * FROM attendance WHERE id = ?', x.id))!));
  });

  r.delete('/hr/attendance/:id', async (req, res) => {
    const auth = authOf(req);
    await guard(auth);
    const { x, e } = await loadSession(auth, req.params.id);
    const { note } = parse(z.object({ note: z.string().trim().min(1, 'Say why this is being removed').max(300) }), req.body ?? {});
    await db.run('DELETE FROM attendance WHERE id = ?', x.id);
    await audit(ctx, auth.workspaceId, auth.userId, 'hr.attendance_deleted', 'employee', e.id, { name: e.name, date: x.work_date, clock_in: x.clock_in, clock_out: x.clock_out, note });
    await tellThem(auth, e, `Time was removed from your attendance for ${x.work_date}`);
    await changed(auth.workspaceId);
    res.json({ ok: true });
  });

  // ----- Public holidays and the HR clock -----

  r.get('/hr/holidays', async (req, res) => {
    const auth = authOf(req);
    await guard(auth);
    const { year } = parse(z.object({ year: z.string().regex(/^\d{4}$/).optional() }), req.query);
    const y = year ?? new Date().getUTCFullYear().toString();
    res.json(await db.all('SELECT id, date, name FROM holidays WHERE workspace_id = ? AND date >= ? AND date <= ? ORDER BY date', auth.workspaceId, `${y}-01-01`, `${y}-12-31`));
  });

  r.post('/hr/holidays', async (req, res) => {
    const auth = authOf(req);
    await guard(auth);
    if (!isAdmin(auth)) throw forbidden('Only admins and owners can change public holidays');
    const b = parse(z.object({ date: z.string().regex(DAY), name: z.string().trim().min(1).max(120) }), req.body);
    if (await db.get('SELECT 1 FROM holidays WHERE workspace_id = ? AND date = ?', auth.workspaceId, b.date)) throw badRequest('There’s already a holiday on that day');
    const id = newId();
    await db.insert('holidays', { id, workspace_id: auth.workspaceId, date: b.date, name: b.name });
    await audit(ctx, auth.workspaceId, auth.userId, 'hr.holiday_added', 'holiday', id, b);
    await changed(auth.workspaceId);
    res.status(201).json({ id, ...b });
  });

  r.delete('/hr/holidays/:id', async (req, res) => {
    const auth = authOf(req);
    await guard(auth);
    if (!isAdmin(auth)) throw forbidden('Only admins and owners can change public holidays');
    const h = await db.get('SELECT * FROM holidays WHERE id = ? AND workspace_id = ?', req.params.id, auth.workspaceId);
    if (!h) throw notFound('Holiday');
    await db.run('DELETE FROM holidays WHERE id = ?', h.id);
    await audit(ctx, auth.workspaceId, auth.userId, 'hr.holiday_removed', 'holiday', h.id, { date: h.date, name: h.name });
    await changed(auth.workspaceId);
    res.json({ ok: true });
  });

  // ----- Overtime approval (hourly staff) -----

  /** Hourly people whose overtime this person decides on: everyone for admins, their team for managers (never themselves). */
  const overtimeScope = async (auth: Auth) => {
    const hourly = await db.all("SELECT * FROM employees WHERE workspace_id = ? AND pay_type = 'hourly' AND hourly_rate_cents > 0 ORDER BY name", auth.workspaceId);
    if (isAdmin(auth)) return hourly;
    const team = new Set(await reportIds(auth));
    return hourly.filter((e) => team.has(e.id) && e.user_id !== auth.userId);
  };
  /** "employee|YYYY-MM" for payslips in a payroll that's approved or paid: those days' overtime is settled. */
  const settledMonths = async (workspaceId: string) =>
    new Set((await db.all("SELECT s.employee_id, r.period FROM payslips s JOIN payroll_runs r ON r.id = s.run_id WHERE r.workspace_id = ? AND r.status <> 'draft'", workspaceId)).map((x) => `${x.employee_id}|${x.period}`));
  const approvalOn = async (workspaceId: string) => !!Number((await db.get('SELECT hr_overtime_approval FROM workspaces WHERE id = ?', workspaceId))?.hr_overtime_approval ?? 1);

  /** Days with overtime for the hourly people you decide on: waiting for a decision, or already decided. */
  r.get('/hr/overtime', async (req, res) => {
    const auth = authOf(req);
    await guard(auth);
    const settings = await settingsOf(auth.workspaceId);
    const today = localDay(Date.now(), settings.timezone);
    const q = parse(z.object({ from: z.string().regex(DAY).optional(), to: z.string().regex(DAY).optional(), status: z.enum(['waiting', 'decided', 'all']).default('waiting') }), req.query);
    const from = q.from ?? `${addDays(`${today.slice(0, 7)}-01`, -1).slice(0, 7)}-01`;
    const to = q.to ?? today;
    if (to < from) throw badRequest('The end of the range is before its start');
    if (eachDay(from, to).length > 93) throw badRequest('Pick at most three months at a time');
    const people = await overtimeScope(auth);
    if (!isAdmin(auth) && !people.length && !(await reportIds(auth)).length) throw forbidden('Only managers and admins decide on overtime');
    const settled = await settledMonths(auth.workspaceId);
    const deciders = new Map((await db.all('SELECT id, name FROM users WHERE id IN (SELECT decided_by FROM overtime_decisions WHERE workspace_id = ?)', auth.workspaceId)).map((u) => [u.id as string, u.name as string]));
    const rows = [];
    for (const e of people) {
      const h = await payableHours(db, auth.workspaceId, e, from, to);
      for (const d of h.overtime_days) {
        const isSettled = settled.has(`${e.id}|${d.date.slice(0, 7)}`);
        // A month whose payroll is already approved or paid is settled: nothing there waits for a decision.
        const waiting = d.pending_minutes > 0 && !isSettled;
        if ((q.status === 'waiting' && !waiting) || (q.status === 'decided' && !d.decision)) continue;
        rows.push({
          employee: { id: e.id, name: e.name, job_title: e.job_title, user_id: e.user_id },
          schedule: scheduleOf(e),
          ...d,
          decision: d.decision ? { ...d.decision, decided_by_name: d.decision.decided_by ? (deciders.get(d.decision.decided_by) ?? '') : '' } : null,
          settled: isSettled,
        });
      }
    }
    rows.sort((a, b) => b.date.localeCompare(a.date) || a.employee.name.localeCompare(b.employee.name));
    res.json({ approval: await approvalOn(auth.workspaceId), timezone: settings.timezone, from, to, rows });
  });

  /**
   * Approve overtime (all of a day's, or some minutes of it), turn it down, or reopen a decision.
   * Admins decide for anyone, managers for their team; nobody but an admin decides on their own.
   * Months whose payroll is approved or paid are settled and can't change.
   */
  r.post('/hr/overtime/decisions', async (req, res) => {
    const auth = authOf(req);
    await guard(auth);
    const b = parse(
      z.object({
        decision: z.enum(['approve', 'decline', 'reopen']),
        items: z.array(z.object({ employeeId: z.string(), date: z.string().regex(DAY), minutes: z.number().int().min(0).max(24 * 60).optional() })).min(1).max(200),
        note: z.string().trim().max(500).default(''),
      }),
      req.body,
    );
    if (!(await approvalOn(auth.workspaceId))) throw badRequest('Overtime approval is turned off in HR settings');
    const scope = new Map((await overtimeScope(auth)).map((e) => [e.id as string, e]));
    const settled = await settledMonths(auth.workspaceId);
    const touched = new Map<string, { e: Row; days: string[] }>();
    // Check everything first, so a batch either all goes through or none of it does.
    const plan: { e: Row; date: string; overtime: number; approved: number }[] = [];
    for (const item of b.items) {
      const e = scope.get(item.employeeId);
      if (!e) {
        const exists = await db.get('SELECT user_id FROM employees WHERE id = ? AND workspace_id = ?', item.employeeId, auth.workspaceId);
        if (!exists) throw notFound('Employee');
        throw forbidden(exists.user_id === auth.userId ? 'Someone else has to decide on your own overtime' : 'Only their manager or an admin can decide on this overtime');
      }
      if (settled.has(`${e.id}|${item.date.slice(0, 7)}`)) throw badRequest(`${e.name}’s payroll for ${item.date.slice(0, 7)} is already approved, so that overtime is settled`);
      const day = (await payableHours(db, auth.workspaceId, e, item.date, item.date)).overtime_days[0];
      if (b.decision !== 'reopen' && !day) throw badRequest(`${e.name} has no overtime on ${item.date}`);
      const overtime = day?.overtime_minutes ?? 0;
      if (item.minutes !== undefined && item.minutes > overtime) throw badRequest(`${e.name} has only ${overtime} minutes of overtime on ${item.date}`);
      plan.push({ e, date: item.date, overtime, approved: b.decision === 'approve' ? (item.minutes ?? overtime) : 0 });
    }
    await db.transaction(async () => {
      for (const p of plan) {
        await db.run('DELETE FROM overtime_decisions WHERE employee_id = ? AND work_date = ?', p.e.id, p.date);
        if (b.decision !== 'reopen') {
          await db.insert('overtime_decisions', { id: newId(), workspace_id: auth.workspaceId, employee_id: p.e.id, work_date: p.date, overtime_minutes: p.overtime, approved_minutes: p.approved, note: b.note, decided_by: auth.userId, decided_at: now() });
        }
        const t = touched.get(p.e.id) ?? { e: p.e, days: [] };
        t.days.push(p.date);
        touched.set(p.e.id, t);
      }
    });
    const word = { approve: 'approved', decline: 'turned down', reopen: 'reopened' }[b.decision];
    for (const { e, days } of touched.values()) {
      await audit(ctx, auth.workspaceId, auth.userId, `hr.overtime_${b.decision === 'approve' ? 'approved' : b.decision === 'decline' ? 'declined' : 'reopened'}`, 'employee', e.id, { name: e.name, days, note: b.note || undefined });
      if (e.user_id && b.decision !== 'reopen') {
        const when = days.length === 1 ? days[0] : `${days.length} days`;
        await notify(ctx, auth.workspaceId, { userId: e.user_id, kind: 'hr', title: `Your overtime (${when}) was ${word}`, body: b.note || undefined, link: '/hr', actorId: auth.userId });
      }
    }
    await changed(auth.workspaceId);
    res.json({ ok: true, decided: plan.length });
  });

  const settingsOut = async (workspaceId: string) => {
    const s = await settingsOf(workspaceId);
    const ws = await db.get('SELECT hr_overtime_percent, hr_leave_tiers, hr_leave_prorate, hr_paid_leave_kinds, hr_pay_holidays, hr_overtime_approval, hr_declined_overtime FROM workspaces WHERE id = ?', workspaceId);
    const policy = policyOf(ws);
    const counts = await db.all('SELECT leave_follows_policy AS f, COUNT(*) AS n FROM employees WHERE workspace_id = ? AND (end_date IS NULL OR end_date >= ?) GROUP BY leave_follows_policy', workspaceId, localDay(Date.now(), s.timezone));
    return {
      timezone: s.timezone,
      grace_minutes: s.grace,
      overtime_percent: Number(ws?.hr_overtime_percent ?? 150),
      overtime_approval: !!Number(ws?.hr_overtime_approval ?? 1),
      declined_overtime: ws?.hr_declined_overtime === 'unpaid' ? 'unpaid' : 'regular',
      leave_policy: {
        tiers: policy.tiers,
        prorate_first_year: policy.prorate_first_year,
        following: Number(counts.find((c) => Number(c.f) === 1)?.n ?? 0),
        custom: Number(counts.find((c) => Number(c.f) !== 1)?.n ?? 0),
      },
      paid_leave_kinds: paidKindsOf(ws),
      pay_holidays: !!Number(ws?.hr_pay_holidays ?? 1),
    };
  };

  r.get('/hr/settings', async (req, res) => {
    const auth = authOf(req);
    await guard(auth);
    res.json(await settingsOut(auth.workspaceId));
  });

  const Tier = z.object({ fromYear: z.number().int().min(1).max(60), days: z.number().min(0).max(366).multipleOf(0.5, 'Use whole or half days') });
  r.patch('/hr/settings', async (req, res) => {
    const auth = authOf(req);
    await guard(auth);
    if (!isAdmin(auth)) throw forbidden('Only admins and owners can change HR settings');
    const b = parsePatch(
      z.object({
        timezone: z.string().max(64),
        graceMinutes: z.number().int().min(0).max(120),
        overtimePercent: z.number().int().min(100).max(300),
        /** Overtime for hourly staff is paid at the overtime rate only once approved. */
        overtimeApproval: z.boolean(),
        /** Turned-down overtime is paid at the normal rate, or not at all. */
        declinedOvertime: z.enum(['regular', 'unpaid']),
        /** Leave by years of service; null turns the policy off (everyone keeps their own number). */
        leaveTiers: z.array(Tier).min(1).max(20).nullable(),
        prorateFirstYear: z.boolean(),
        /** Put everyone (current staff) on the policy, replacing their own numbers. */
        applyPolicyToEveryone: z.boolean(),
        paidLeaveKinds: z.array(z.enum(PAYABLE_KINDS)).max(PAYABLE_KINDS.length),
        payHolidays: z.boolean(),
      }).partial(),
      req.body,
    );
    if (b.timezone !== undefined && !validTimeZone(b.timezone)) throw badRequest('That isn’t a time zone we know. Try one like Africa/Monrovia.');
    let tiers: string | null | undefined;
    if (b.leaveTiers === null) tiers = null;
    else if (b.leaveTiers) {
      const sorted = [...b.leaveTiers].sort((x, y) => x.fromYear - y.fromYear);
      if (sorted[0].fromYear !== 1) throw badRequest('Start the leave policy at year 1, so new people have an allowance too');
      if (new Set(sorted.map((t) => t.fromYear)).size !== sorted.length) throw badRequest('Each year can only appear once in the leave policy');
      tiers = JSON.stringify(sorted.map((t) => ({ from_year: t.fromYear, days: t.days })));
    }
    const hasPolicy = tiers !== undefined ? tiers !== null : !!policyOf(await db.get('SELECT hr_leave_tiers FROM workspaces WHERE id = ?', auth.workspaceId)).tiers;
    if (b.applyPolicyToEveryone && !hasPolicy) throw badRequest('Set up the leave policy before moving everyone onto it');
    await db.update('workspaces', auth.workspaceId, {
      hr_timezone: b.timezone,
      hr_grace_minutes: b.graceMinutes,
      hr_overtime_percent: b.overtimePercent,
      hr_overtime_approval: b.overtimeApproval === undefined ? undefined : b.overtimeApproval ? 1 : 0,
      hr_declined_overtime: b.declinedOvertime,
      hr_leave_tiers: tiers,
      hr_leave_prorate: b.prorateFirstYear === undefined ? undefined : b.prorateFirstYear ? 1 : 0,
      hr_paid_leave_kinds: b.paidLeaveKinds ? PAYABLE_KINDS.filter((k) => b.paidLeaveKinds!.includes(k)).join(',') : undefined,
      hr_pay_holidays: b.payHolidays === undefined ? undefined : b.payHolidays ? 1 : 0,
    });
    if (b.applyPolicyToEveryone) {
      await db.run('UPDATE employees SET leave_follows_policy = 1, updated_at = ? WHERE workspace_id = ? AND leave_follows_policy = 0', now(), auth.workspaceId);
    }
    await audit(ctx, auth.workspaceId, auth.userId, 'hr.settings_changed', 'workspace', auth.workspaceId, b);
    await changed(auth.workspaceId);
    res.json(await settingsOut(auth.workspaceId));
  });

  return r;
}

export const hashPin = (pin: string) => hashPassword(pin);

/**
 * Background check: anyone still clocked in two hours after their day should have ended gets one
 * reminder, so a forgotten clock-out is fixed the same day rather than at the end of the month.
 */
export async function remindForgottenClockOuts(ctx: Ctx) {
  const rows = await ctx.db.all(
    `SELECT a.id, a.workspace_id, a.work_date, a.clock_in, e.user_id, e.name, e.schedule_end, e.schedule_start, w.hr_timezone
       FROM attendance a JOIN employees e ON e.id = a.employee_id JOIN workspaces w ON w.id = a.workspace_id
      WHERE a.clock_out IS NULL AND a.reminded_at IS NULL AND a.clock_in < ?`,
    new Date(Date.now() - 2 * 60 * 60_000).toISOString(),
  );
  for (const x of rows) {
    const tz = validTimeZone(String(x.hr_timezone)) ? String(x.hr_timezone) : 'UTC';
    const s = scheduleOf(x);
    const endDay = toMinutes(s.end) > toMinutes(s.start) ? x.work_date : addDays(x.work_date, 1);
    const due = Date.parse(zonedToUtc(endDay, s.end, tz)) + 2 * 60 * 60_000;
    if (Date.now() < Math.max(due, Date.parse(x.clock_in) + 2 * 60 * 60_000)) continue;
    await ctx.db.update('attendance', x.id, { reminded_at: now() });
    if (x.user_id) {
      await notify(ctx, x.workspace_id, { userId: x.user_id, kind: 'hr', title: 'You’re still clocked in', body: 'Clock out in HR if you’ve finished for the day.', link: '/hr' });
    }
  }
}
