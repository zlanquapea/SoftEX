import { csvCell } from '../csv.js';
import { Router } from 'express';
import { z } from 'zod';
import { isActiveMember, isAdmin, type Auth } from '../access.js';
import type { Row } from '../db.js';
import { audit, authOf, notify, type Ctx } from '../context.js';
import { badRequest, forbidden, newId, notFound, now, parse, parsePatch, today } from '../util.js';
import { disabledApps, requireApp } from './apps.js';
import { hashPin, overtimeWaitingCount, payableHours, payForHours, scheduleOf, weakPin } from './attendance.js';
import { HHMM } from '../hrtime.js';
import { LEAVE_KINDS, leaveAllowance, policyOf } from '../leavepolicy.js';

export { LEAVE_KINDS };
const EMPLOYMENT = ['full_time', 'part_time', 'contract', 'intern'] as const;
const DateStr = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const Cents = z.number().int().min(0).max(1e12);

/**
 * Working days from start to end, both included: the person's own work days (Monday to Friday
 * unless their schedule says otherwise), leaving out public holidays.
 */
export function workingDays(start: string, end: string, workDays: number[] = [1, 2, 3, 4, 5], holidays: Set<string> = new Set()) {
  let n = 0;
  let seen = 0;
  for (let d = new Date(`${start}T00:00:00Z`); d <= new Date(`${end}T00:00:00Z`) && seen < 800; d.setUTCDate(d.getUTCDate() + 1), seen++) {
    const iso = d.toISOString().slice(0, 10);
    if (workDays.includes(d.getUTCDay()) && !holidays.has(iso)) n++;
  }
  return n;
}

const monthBounds = (period: string) => {
  const [y, m] = period.split('-').map(Number);
  const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return { first: `${period}-01`, last: `${period}-${String(last).padStart(2, '0')}` };
};

const EmployeeInput = z.object({
  name: z.string().trim().min(1).max(200),
  userId: z.string().nullish(),
  email: z.union([z.literal(''), z.string().trim().email().max(320)]).default(''),
  phone: z.string().trim().max(60).default(''),
  jobTitle: z.string().trim().max(120).default(''),
  department: z.string().trim().max(120).default(''),
  managerId: z.string().nullish(),
  employmentType: z.enum(EMPLOYMENT).default('full_time'),
  startDate: DateStr.nullish(),
  endDate: DateStr.nullish(),
  salaryCents: Cents.default(0),
  /** Paid a monthly salary, or by the hour from their attendance. */
  payType: z.enum(['salary', 'hourly']).default('salary'),
  hourlyRateCents: Cents.default(0),
  annualLeaveDays: z.number().min(0).max(366).default(21),
  /** Take annual leave from the workspace's leave policy (by years of service) instead of annualLeaveDays. */
  leaveFollowsPolicy: z.boolean().optional(),
  paymentDetails: z.string().trim().max(1000).default(''),
  emergencyContact: z.string().trim().max(500).default(''),
  notes: z.string().trim().max(5000).default(''),
  scheduleStart: z.string().regex(HHMM, 'Use a time like 09:00').default('09:00'),
  scheduleEnd: z.string().regex(HHMM, 'Use a time like 17:00').default('17:00'),
  workDays: z.array(z.number().int().min(0).max(6)).min(1, 'Pick at least one work day').max(7).default([1, 2, 3, 4, 5]),
  /** Set or replace the kiosk PIN; null removes it. Stored only as a hash. */
  kioskPin: z.string().regex(/^\d{4,8}$/, 'A PIN is 4 to 8 digits').nullish(),
});

/**
 * HR: the people who work here (with or without a Küü account), their leave, and monthly payroll.
 * Admins manage it all; everyone sees their own record and leave; managers decide on their team's leave.
 */
export function hrRouter(ctx: Ctx) {
  const r = Router();
  const { db } = ctx;
  const guard = (auth: Auth) => requireApp(ctx, auth, 'hr', 'HR');
  const adminOnly = (auth: Auth) => {
    if (!isAdmin(auth)) throw forbidden('Only admins and owners can do this in HR');
  };
  const changed = (auth: Auth) => ctx.hub.publish(auth.workspaceId, { type: 'hr.updated' }, { kind: 'workspace' });
  const loadEmployee = async (auth: Auth, id: string | null | undefined) => {
    if (!id) return null;
    const e = await db.get('SELECT * FROM employees WHERE id = ? AND workspace_id = ?', id, auth.workspaceId);
    if (!e) throw notFound('Employee');
    return e;
  };
  const myEmployee = (auth: Auth) => db.get('SELECT * FROM employees WHERE workspace_id = ? AND user_id = ?', auth.workspaceId, auth.userId);
  /** Employees whose manager is this person (through their linked account). */
  const reportIds = async (auth: Auth) => {
    const me = await myEmployee(auth);
    if (!me) return [];
    return (await db.all('SELECT id FROM employees WHERE manager_id = ?', me.id)).map((e) => e.id as string);
  };

  /** What everyone may see about a colleague; pay and personal details only for admins. */
  const serialize = (e: Row, full: boolean, names: Map<string, string>, policy: ReturnType<typeof policyOf>) => ({
    id: e.id,
    name: e.name,
    user_id: e.user_id,
    email: e.email,
    phone: e.phone,
    job_title: e.job_title,
    department: e.department,
    manager: e.manager_id ? { id: e.manager_id, name: names.get(e.manager_id) ?? '' } : null,
    employment_type: e.employment_type,
    start_date: e.start_date,
    end_date: e.end_date,
    active: !e.end_date || e.end_date >= today(),
    annual_leave_days: Number(e.annual_leave_days),
    ...(() => {
      const a = leaveAllowance(e, policy, Number(today().slice(0, 4)));
      return { leave_follows_policy: a.follows, leave_allowance: a.allowance, service_year: a.service_year };
    })(),
    schedule_start: scheduleOf(e).start,
    schedule_end: scheduleOf(e).end,
    work_days: scheduleOf(e).days,
    ...(full
      ? {
          pay_type: e.pay_type === 'hourly' ? 'hourly' : 'salary',
          hourly_rate_cents: Number(e.hourly_rate_cents ?? 0),
          salary_cents: Number(e.salary_cents),
          payment_details: e.payment_details,
          emergency_contact: e.emergency_contact,
          notes: e.notes,
          has_kiosk_pin: !!e.kiosk_pin_hash,
        }
      : {}),
  });
  const leavePolicy = async (workspaceId: string) =>
    policyOf(await db.get('SELECT hr_leave_tiers, hr_leave_prorate FROM workspaces WHERE id = ?', workspaceId));
  const nameMap = async (workspaceId: string) =>
    new Map((await db.all('SELECT id, name FROM employees WHERE workspace_id = ?', workspaceId)).map((e) => [e.id, e.name as string]));

  /** Leave taken (approved) and booked (pending) this year, against the annual allowance. */
  const balance = async (e: Row, year = today().slice(0, 4)) => {
    const rows = await db.all(
      "SELECT kind, status, SUM(days) AS d FROM leave_requests WHERE employee_id = ? AND status IN ('approved','pending') AND substr(start_date, 1, 4) = ? GROUP BY kind, status",
      e.id,
      year,
    );
    const sum = (kind: string, status: string) => Number(rows.find((r) => r.kind === kind && r.status === status)?.d ?? 0);
    const { allowance, follows, service_year } = leaveAllowance(e, await leavePolicy(e.workspace_id), Number(year));
    return {
      follows_policy: follows,
      service_year,
      year: Number(year),
      allowance,
      taken: sum('annual', 'approved'),
      pending: sum('annual', 'pending'),
      remaining: allowance - sum('annual', 'approved') - sum('annual', 'pending'),
      sick_taken: sum('sick', 'approved'),
    };
  };

  // ----- Overview for the signed-in person -----

  r.get('/hr/me', async (req, res) => {
    const auth = authOf(req);
    await guard(auth);
    const me = await myEmployee(auth);
    const names = await nameMap(auth.workspaceId);
    const reports = await reportIds(auth);
    const { year } = parse(
      z.object({
        year: z
          .string()
          .regex(/^[0-9]{4}$/)
          .optional(),
      }),
      req.query,
    );
    res.json({
      employee: me ? serialize(me, true, names, await leavePolicy(auth.workspaceId)) : null,
      balance: me ? await balance(me, year) : null,
      is_admin: isAdmin(auth),
      manages: reports.length,
      overtime_waiting: await overtimeWaitingCount(db, auth),
      pending_for_me: isAdmin(auth)
        ? Number((await db.get("SELECT COUNT(*) AS n FROM leave_requests WHERE workspace_id = ? AND status = 'pending'", auth.workspaceId))!.n)
        : reports.length
          ? Number(
              (await db.get(
                `SELECT COUNT(*) AS n FROM leave_requests WHERE status = 'pending' AND employee_id IN (${reports.map(() => '?').join(',')})`,
                ...reports,
              ))!.n,
            )
          : 0,
    });
  });

  // ----- Employees -----

  r.get('/hr/employees', async (req, res) => {
    const auth = authOf(req);
    await guard(auth);
    const rows = await db.all('SELECT * FROM employees WHERE workspace_id = ? ORDER BY end_date IS NOT NULL, name', auth.workspaceId);
    const names = await nameMap(auth.workspaceId);
    const policy = await leavePolicy(auth.workspaceId);
    res.json(rows.map((e) => serialize(e, isAdmin(auth), names, policy)));
  });

  const checkLinks = async (auth: Auth, body: { userId?: string | null; managerId?: string | null }, self?: string) => {
    if (body.userId) {
      if (!(await isActiveMember(db, auth.workspaceId, body.userId))) throw badRequest('That account isn’t an active member of this workspace');
      const taken = await db.get('SELECT id FROM employees WHERE workspace_id = ? AND user_id = ?', auth.workspaceId, body.userId);
      if (taken && taken.id !== self) throw badRequest('That account is already linked to another employee');
    }
    if (body.managerId) {
      if (body.managerId === self) throw badRequest('Someone can’t be their own manager');
      await loadEmployee(auth, body.managerId);
    }
  };

  r.post('/hr/employees', async (req, res) => {
    const auth = authOf(req);
    await guard(auth);
    adminOnly(auth);
    const b = parse(EmployeeInput, req.body);
    if (b.kioskPin && weakPin(b.kioskPin)) throw badRequest('That PIN is too easy to guess. Avoid repeated digits and runs like 1234.');
    if (b.scheduleStart === b.scheduleEnd) throw badRequest('The working day has to end at a different time from when it starts');
    await checkLinks(auth, b);
    if (b.endDate && b.startDate && b.endDate < b.startDate) throw badRequest('The end date can’t be before the start date');
    const id = newId();
    await db.insert('employees', {
      id,
      workspace_id: auth.workspaceId,
      user_id: b.userId ?? null,
      name: b.name,
      email: b.email,
      phone: b.phone,
      job_title: b.jobTitle,
      department: b.department,
      manager_id: b.managerId ?? null,
      employment_type: b.employmentType,
      start_date: b.startDate ?? null,
      end_date: b.endDate ?? null,
      salary_cents: b.salaryCents,
      pay_type: b.payType,
      hourly_rate_cents: b.hourlyRateCents,
      annual_leave_days: b.annualLeaveDays,
      // New people follow the leave policy when there is one, unless they were given their own number.
      leave_follows_policy: (b.leaveFollowsPolicy ?? !!(await leavePolicy(auth.workspaceId)).tiers) ? 1 : 0,
      payment_details: b.paymentDetails,
      emergency_contact: b.emergencyContact,
      notes: b.notes,
      schedule_start: b.scheduleStart,
      schedule_end: b.scheduleEnd,
      work_days: [...new Set(b.workDays)].sort().join(','),
      kiosk_pin_hash: b.kioskPin ? hashPin(b.kioskPin) : null,
      created_at: now(),
      updated_at: now(),
    });
    await audit(ctx, auth.workspaceId, auth.userId, 'hr.employee_added', 'employee', id, { name: b.name });
    await changed(auth);
    res
      .status(201)
      .json(serialize((await db.get('SELECT * FROM employees WHERE id = ?', id))!, true, await nameMap(auth.workspaceId), await leavePolicy(auth.workspaceId)));
  });

  r.get('/hr/employees/:id', async (req, res) => {
    const auth = authOf(req);
    await guard(auth);
    const e = (await loadEmployee(auth, req.params.id))!;
    const own = e.user_id === auth.userId;
    const full = isAdmin(auth) || own;
    const leave =
      full || (await reportIds(auth)).includes(e.id)
        ? await db.all('SELECT * FROM leave_requests WHERE employee_id = ? ORDER BY start_date DESC LIMIT 100', e.id)
        : [];
    const payslips = full
      ? await db.all(
          'SELECT s.*, r.period, r.status AS run_status FROM payslips s JOIN payroll_runs r ON r.id = s.run_id WHERE s.employee_id = ? AND r.status != ? ORDER BY r.period DESC LIMIT 24',
          e.id,
          isAdmin(auth) ? '' : 'draft',
        )
      : [];
    res.json({
      ...serialize(e, full, await nameMap(auth.workspaceId), await leavePolicy(auth.workspaceId)),
      balance: full ? await balance(e) : null,
      leave: leave.map(serializeLeave),
      payslips: payslips.map((p) => ({
        id: p.id,
        run_id: p.run_id,
        period: p.period,
        status: p.run_status,
        base_cents: Number(p.base_cents),
        allowances_cents: Number(p.allowances_cents),
        deductions_cents: Number(p.deductions_cents),
        net_cents: Number(p.net_cents),
        note: p.note,
        hours: slipHours(p),
      })),
    });
  });

  r.patch('/hr/employees/:id', async (req, res) => {
    const auth = authOf(req);
    await guard(auth);
    adminOnly(auth);
    const e = (await loadEmployee(auth, req.params.id))!;
    const b = parsePatch(EmployeeInput.partial(), req.body);
    if (b.kioskPin && weakPin(b.kioskPin)) throw badRequest('That PIN is too easy to guess. Avoid repeated digits and runs like 1234.');
    if ((b.scheduleStart ?? scheduleOf(e).start) === (b.scheduleEnd ?? scheduleOf(e).end))
      throw badRequest('The working day has to end at a different time from when it starts');
    await checkLinks(auth, b, e.id);
    const start = b.startDate !== undefined ? b.startDate : e.start_date;
    const end = b.endDate !== undefined ? b.endDate : e.end_date;
    if (start && end && end < start) throw badRequest('The end date can’t be before the start date');
    await db.update('employees', e.id, {
      user_id: b.userId,
      name: b.name,
      email: b.email,
      phone: b.phone,
      job_title: b.jobTitle,
      department: b.department,
      manager_id: b.managerId,
      employment_type: b.employmentType,
      start_date: b.startDate,
      end_date: b.endDate,
      salary_cents: b.salaryCents,
      pay_type: b.payType,
      hourly_rate_cents: b.hourlyRateCents,
      annual_leave_days: b.annualLeaveDays,
      leave_follows_policy: b.leaveFollowsPolicy === undefined ? undefined : b.leaveFollowsPolicy ? 1 : 0,
      payment_details: b.paymentDetails,
      emergency_contact: b.emergencyContact,
      notes: b.notes,
      schedule_start: b.scheduleStart,
      schedule_end: b.scheduleEnd,
      work_days: b.workDays ? [...new Set(b.workDays)].sort().join(',') : undefined,
      kiosk_pin_hash: b.kioskPin === undefined ? undefined : b.kioskPin ? hashPin(b.kioskPin) : null,
      updated_at: now(),
    });
    if (b.kioskPin !== undefined)
      await audit(ctx, auth.workspaceId, auth.userId, b.kioskPin ? 'hr.kiosk_pin_set' : 'hr.kiosk_pin_removed', 'employee', e.id, { name: e.name });
    if (
      (b.salaryCents !== undefined && b.salaryCents !== Number(e.salary_cents)) ||
      (b.hourlyRateCents !== undefined && b.hourlyRateCents !== Number(e.hourly_rate_cents)) ||
      (b.payType !== undefined && b.payType !== e.pay_type)
    ) {
      await audit(ctx, auth.workspaceId, auth.userId, 'hr.salary_changed', 'employee', e.id, { name: e.name });
    }
    await changed(auth);
    res.json(
      serialize((await db.get('SELECT * FROM employees WHERE id = ?', e.id))!, true, await nameMap(auth.workspaceId), await leavePolicy(auth.workspaceId)),
    );
  });

  r.delete('/hr/employees/:id', async (req, res) => {
    const auth = authOf(req);
    await guard(auth);
    adminOnly(auth);
    const e = (await loadEmployee(auth, req.params.id))!;
    if (await db.get('SELECT 1 FROM payslips WHERE employee_id = ?', e.id))
      throw badRequest('This person has payslips. Set an end date instead, so their records stay.');
    if (await db.get("SELECT 1 FROM hr_requests WHERE employee_id=? AND kind='credit' AND status='approved'", e.id))
      throw badRequest('Set an end date to preserve the credit history.');
    await db.run('DELETE FROM employees WHERE id = ?', e.id);
    await audit(ctx, auth.workspaceId, auth.userId, 'hr.employee_deleted', 'employee', e.id, { name: e.name });
    await changed(auth);
    res.json({ ok: true });
  });

  // ----- Leave -----

  const serializeLeave = (l: Row) => ({
    id: l.id,
    employee_id: l.employee_id,
    kind: l.kind,
    start_date: l.start_date,
    end_date: l.end_date,
    days: Number(l.days),
    reason: l.reason,
    status: l.status,
    decision_note: l.decision_note,
    awaiting_admin: l.status === 'pending' && !!l.decided_by,
    created_at: l.created_at,
  });

  /** Leave requests this person may see: all (admins), their team's (managers) and their own. */
  r.get('/hr/leave', async (req, res) => {
    const auth = authOf(req);
    await guard(auth);
    const q = parse(
      z.object({ status: z.enum(['pending', 'approved', 'rejected', 'cancelled']).optional(), scope: z.enum(['mine', 'team', 'all']).default('mine') }),
      req.query,
    );
    const me = await myEmployee(auth);
    if (q.scope === 'all') adminOnly(auth);
    // Whose requests: everyone's (admins), a manager's direct reports, or your own. Each is a fixed query,
    // with every value a placeholder; a status of '' means any status.
    const who = q.scope === 'all' || (q.scope === 'team' && isAdmin(auth)) ? 'everyone' : q.scope === 'team' ? 'team' : 'mine';
    if (who !== 'everyone' && !me) return res.json([]);
    const select = 'SELECT l.*, e.name AS employee_name FROM leave_requests l JOIN employees e ON e.id = l.employee_id WHERE l.workspace_id = ?';
    const tail = "AND (? = '' OR l.status = ?) ORDER BY l.start_date DESC LIMIT 500";
    const status = q.status ?? '';
    const rows =
      who === 'everyone'
        ? await db.all(`${select} ${tail}`, auth.workspaceId, status, status)
        : await db.all(`${select} AND ${who === 'team' ? 'e.manager_id' : 'l.employee_id'} = ? ${tail}`, auth.workspaceId, me!.id, status, status);
    res.json(rows.map((l) => ({ ...serializeLeave(l), employee_name: l.employee_name })));
  });

  /** Days of leave a span costs this person: their work days, without public holidays. */
  const leaveLength = async (auth: Auth, e: Row, start: string, end: string) => {
    const holidays = new Set(
      (await db.all('SELECT date FROM holidays WHERE workspace_id = ? AND date >= ? AND date <= ?', auth.workspaceId, start, end)).map((h) => h.date as string),
    );
    return workingDays(start, end, scheduleOf(e).days, holidays);
  };

  /** How many days of leave a span would use, so the form can say before anyone asks. */
  r.get('/hr/leave/days', async (req, res) => {
    const auth = authOf(req);
    await guard(auth);
    const q = parse(z.object({ start: DateStr, end: DateStr, employeeId: z.string().optional() }), req.query);
    const e = q.employeeId ? (await loadEmployee(auth, q.employeeId))! : await myEmployee(auth);
    if (!e) return res.json({ days: workingDays(q.start, q.end) });
    if (q.end < q.start) return res.json({ days: 0 });
    const holidays = await db.all(
      'SELECT date, name FROM holidays WHERE workspace_id = ? AND date >= ? AND date <= ? ORDER BY date',
      auth.workspaceId,
      q.start,
      q.end,
    );
    res.json({ days: await leaveLength(auth, e, q.start, q.end), holidays });
  });

  /** Who is away when (approved leave only): names and dates, never the kind of leave or the reason. */
  r.get('/hr/away', async (req, res) => {
    const auth = authOf(req);
    await guard(auth);
    const q = parse(z.object({ from: DateStr.default(today()), to: DateStr.optional() }), req.query);
    const to = q.to ?? new Date(Date.parse(`${q.from}T00:00:00Z`) + 60 * 86_400_000).toISOString().slice(0, 10);
    const rows = await db.all(
      `SELECT l.start_date, l.end_date, e.id, e.name, e.user_id FROM leave_requests l JOIN employees e ON e.id = l.employee_id
        WHERE l.workspace_id = ? AND l.status = 'approved' AND l.end_date >= ? AND l.start_date <= ? ORDER BY l.start_date`,
      auth.workspaceId,
      q.from,
      to,
    );
    res.json(rows.map((r) => ({ employee: { id: r.id, name: r.name, user_id: r.user_id }, start_date: r.start_date, end_date: r.end_date })));
  });

  /** Ask for leave: for yourself, or (admins) for anyone. */
  r.post('/hr/leave', async (req, res) => {
    const auth = authOf(req);
    await guard(auth);
    const b = parse(
      z.object({
        employeeId: z.string().optional(),
        kind: z.enum(LEAVE_KINDS),
        startDate: DateStr,
        endDate: DateStr,
        reason: z.string().trim().max(1000).default(''),
      }),
      req.body,
    );
    const me = await myEmployee(auth);
    const employee = b.employeeId ? (await loadEmployee(auth, b.employeeId))! : me;
    if (!employee) throw badRequest('Your account isn’t linked to an employee record yet. Ask an admin to add you in HR.');
    if (employee.id !== me?.id) adminOnly(auth);
    if (b.endDate < b.startDate) throw badRequest('The last day can’t be before the first');
    const days = await leaveLength(auth, employee, b.startDate, b.endDate);
    if (!days) throw badRequest('Those dates are all days off or public holidays');
    if (days > 260) throw badRequest('That’s more than a year of working days');
    const overlap = await db.get(
      "SELECT 1 FROM leave_requests WHERE employee_id = ? AND status IN ('pending','approved') AND start_date <= ? AND end_date >= ?",
      employee.id,
      b.endDate,
      b.startDate,
    );
    if (overlap) throw badRequest('This overlaps leave that’s already booked');
    if (b.kind === 'annual') {
      const bal = await balance(employee, b.startDate.slice(0, 4));
      if (days > bal.remaining) throw badRequest(`That’s ${days} days, and only ${bal.remaining} days of annual leave are left for ${bal.year}`);
    }
    const id = newId();
    // An admin booking leave for someone else approves it as they book it.
    const status = employee.id !== me?.id ? 'approved' : 'pending';
    await db.insert('leave_requests', {
      id,
      workspace_id: auth.workspaceId,
      employee_id: employee.id,
      kind: b.kind,
      start_date: b.startDate,
      end_date: b.endDate,
      days,
      reason: b.reason,
      status,
      decided_by: status === 'approved' ? auth.userId : null,
      requested_by: auth.userId,
      created_at: now(),
      updated_at: now(),
    });
    if (status === 'pending') {
      // Their manager decides; without one (or if the manager has no account), the admins do.
      const manager = employee.manager_id ? await db.get('SELECT user_id FROM employees WHERE id = ?', employee.manager_id) : null;
      const deciders = manager?.user_id
        ? [manager.user_id as string]
        : (
            await db.all("SELECT user_id FROM memberships WHERE workspace_id = ? AND role IN ('admin','owner') AND deactivated_at IS NULL", auth.workspaceId)
          ).map((m) => m.user_id as string);
      for (const userId of deciders) {
        await notify(ctx, auth.workspaceId, {
          userId,
          kind: 'hr',
          title: `${employee.name} asked for ${days} day${days === 1 ? '' : 's'} of ${b.kind} leave`,
          body: `${b.startDate} to ${b.endDate}`,
          link: `/hr?tab=leave&request=${id}`,
          actorId: auth.userId,
        });
      }
    }
    await changed(auth);
    res.status(201).json(serializeLeave((await db.get('SELECT * FROM leave_requests WHERE id = ?', id))!));
  });

  /** Approve or turn down leave (the person's manager or an admin), or cancel your own. */
  r.post('/hr/leave/:id/decision', async (req, res) => {
    const auth = authOf(req);
    await guard(auth);
    const l = await db.get('SELECT * FROM leave_requests WHERE id = ? AND workspace_id = ?', req.params.id, auth.workspaceId);
    if (!l) throw notFound('Leave request');
    const b = parse(z.object({ decision: z.enum(['approved', 'rejected', 'cancelled']), note: z.string().trim().max(1000).default('') }), req.body);
    const employee = (await db.get('SELECT * FROM employees WHERE id = ?', l.employee_id))!;
    const own = employee.user_id === auth.userId;
    if (b.decision === 'cancelled') {
      if (!own && !isAdmin(auth)) throw forbidden('Only the person on leave or an admin can cancel it');
      if (!['pending', 'approved'].includes(l.status)) throw badRequest('This leave is already closed');
      if (l.status === 'approved' && l.start_date <= today() && !isAdmin(auth)) throw badRequest('Leave that has started can only be changed by an admin');
    } else {
      if (l.status !== 'pending') throw badRequest('This request has already been decided');
      const manages = (await reportIds(auth)).includes(employee.id);
      if (!isAdmin(auth) && !manages) throw forbidden('Only their manager or an admin can decide on this leave');
      if (own && !isAdmin(auth)) throw forbidden('You can’t approve your own leave');
    }
    if (b.decision === 'approved' && (l.decided_by || Number((await options(auth))?.dual_leave))) {
      if (own || l.decided_by === auth.userId) throw forbidden('Another approver is required');
      if (l.decided_by && !isAdmin(auth)) throw forbidden('An admin must give final approval');
      const manager = await loadEmployee(auth, employee.manager_id);
      if (!l.decided_by && manager?.user_id) {
        if (manager.user_id !== auth.userId) throw forbidden('The manager must review first');
        const result = await db.run(
          "UPDATE leave_requests SET decided_by=?, decision_note=?, updated_at=? WHERE id=? AND status='pending' AND decided_by IS NULL",
          auth.userId,
          'Manager approved · awaiting admin',
          now(),
          l.id,
        );
        if (!result.changes) throw badRequest('Request changed');
        for (const a of await admins(auth))
          await notify(ctx, auth.workspaceId, {
            userId: a.user_id,
            kind: 'hr',
            title: employee.name + ' needs final leave approval',
            link: '/hr?tab=team',
            actorId: auth.userId,
          });
        await changed(auth);
        return res.json(serializeLeave((await db.get('SELECT * FROM leave_requests WHERE id=?', l.id))!));
      }
    }
    const updated = await db.run(
      'UPDATE leave_requests SET status=?, decided_by=?, decision_note=?, updated_at=? WHERE id=? AND status=?',
      b.decision,
      auth.userId,
      b.note,
      now(),
      l.id,
      l.status,
    );
    if (!updated.changes) throw badRequest('Request changed');
    if (!own && employee.user_id) {
      const word = b.decision === 'approved' ? 'approved' : b.decision === 'rejected' ? 'turned down' : 'cancelled';
      await notify(ctx, auth.workspaceId, {
        userId: employee.user_id,
        kind: 'hr',
        title: `Your ${l.kind} leave (${l.start_date} to ${l.end_date}) was ${word}`,
        body: b.note || undefined,
        link: '/hr?tab=leave',
        actorId: auth.userId,
      });
    }
    await changed(auth);
    res.json(serializeLeave((await db.get('SELECT * FROM leave_requests WHERE id = ?', l.id))!));
  });

  // ----- Reviews and employee requests -----
  const visibleReviews = async (auth: Auth) => {
    const me = await myEmployee(auth);
    const reports = new Set(await reportIds(auth));
    const canReview = (id: string) => id !== me?.id && (isAdmin(auth) || reports.has(id));
    const employees = (await db.all('SELECT id,name,department FROM employees WHERE workspace_id=? ORDER BY name', auth.workspaceId)).filter((e) =>
      canReview(e.id),
    );
    const reviews = (
      await db.all(
        'SELECT r.*,e.name,e.department FROM hr_reviews r JOIN employees e ON r.employee_id=e.id WHERE e.workspace_id=? ORDER BY r.period DESC,r.created_at DESC',
        auth.workspaceId,
      )
    ).filter((r) => r.employee_id === me?.id || canReview(r.employee_id));
    return { employees, reviews };
  };
  r.get('/hr/reviews', async (req, res) => {
    const auth = authOf(req);
    await guard(auth);
    res.json(await visibleReviews(auth));
  });
  r.get('/hr/export/:kind', async (req, res) => {
    const auth = authOf(req);
    await guard(auth);
    const kind = parse(z.enum(['payroll', 'reviews']), req.params.kind);
    const month = z
      .string()
      .regex(/^(\d{4}-(0[1-9]|1[0-2]))?$/)
      .default('');
    const q = parse(z.object({ from: month, to: month, person: z.string().max(200).default(''), department: z.string().max(120).default('') }), req.query);
    const lines: unknown[][] = [];
    const include = (row: Row) =>
      (!q.from || row.period >= q.from) &&
      (!q.to || row.period <= q.to) &&
      row.name.toLowerCase().includes(q.person.toLowerCase()) &&
      row.department.toLowerCase().includes(q.department.toLowerCase());
    if (kind === 'payroll') {
      adminOnly(auth);
      lines.push(['Period', 'Employee', 'Department', 'Status', 'Base', 'Allowances', 'Deductions', 'Net']);
      const rows = await db.all(
        'SELECT s.*,r.period,r.status,e.name,e.department FROM payslips s JOIN payroll_runs r ON s.run_id=r.id JOIN employees e ON e.id=s.employee_id WHERE r.workspace_id=? ORDER BY r.period DESC,e.name',
        auth.workspaceId,
      );
      for (const r of rows.filter(include))
        lines.push([
          r.period,
          r.name,
          r.department,
          r.status,
          ...[r.base_cents, r.allowances_cents, r.deductions_cents, r.net_cents].map((n) => (Number(n) / 100).toFixed(2)),
        ]);
    } else {
      lines.push(['Period', 'Employee', 'Department', 'Measure', 'Target', 'Actual', 'Feedback']);
      for (const r of (await visibleReviews(auth)).reviews.filter(include))
        lines.push([r.period, r.name, r.department, r.metric, r.target, r.actual, r.feedback]);
    }
    await audit(ctx, auth.workspaceId, auth.userId, 'hr.export', 'workspace', auth.workspaceId, { kind, count: lines.length - 1 });
    res.setHeader('Content-Disposition', 'attachment; filename="' + kind + '.csv"');
    res.type('text/csv').send(lines.map((l) => l.map(csvCell).join(',')).join('\r\n'));
  });

  r.post('/hr/reviews', async (req, res) => {
    const auth = authOf(req);
    await guard(auth);
    const b = parse(
      z.object({
        employeeId: z.string().min(1),
        period: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/),
        metric: z.string().trim().min(1).max(100),
        target: z.number().positive().max(1e9),
        actual: z.number().nonnegative().max(1e9),
        feedback: z.string().trim().min(1).max(2000),
      }),
      req.body,
    );
    const e = (await loadEmployee(auth, b.employeeId))!;
    if (e.user_id === auth.userId || (!isAdmin(auth) && !(await reportIds(auth)).includes(e.id)))
      throw forbidden('Only a manager or HR admin can review another employee');
    const id = newId();
    await db.insert('hr_reviews', {
      id,
      employee_id: e.id,
      reviewer_id: auth.userId,
      period: b.period,
      metric: b.metric,
      target: b.target,
      actual: b.actual,
      feedback: b.feedback,
      created_at: now(),
    });
    await audit(ctx, auth.workspaceId, auth.userId, 'hr.review_published', 'hr_review', id);
    if (e.user_id)
      await notify(ctx, auth.workspaceId, {
        userId: e.user_id,
        kind: 'hr',
        title: 'Your performance review is available',
        link: '/hr?tab=reviews',
        actorId: auth.userId,
      });
    await changed(auth);
    res.status(201).json({ id });
  });

  const admins = async (auth: Auth) =>
    db.all("SELECT user_id FROM memberships WHERE workspace_id = ? AND role IN ('admin','owner') AND deactivated_at IS NULL", auth.workspaceId);
  const options = (auth: Auth) => db.get('SELECT * FROM hr_options WHERE id = ?', auth.workspaceId);
  r.post('/hr/options', async (req, res) => {
    const auth = authOf(req);
    await guard(auth);
    adminOnly(auth);
    const b = parse(z.object({ dual: z.boolean().optional(), rotate: z.boolean().optional() }), req.body);
    await db.run('INSERT INTO hr_options (id) VALUES (?) ON CONFLICT (id) DO NOTHING', auth.workspaceId);
    if (b.dual !== undefined) await db.update('hr_options', auth.workspaceId, { dual_leave: Number(b.dual) });
    if (b.rotate) await db.update('hr_options', auth.workspaceId, { site_code: newId(), expires_at: new Date(Date.now() + 300000).toISOString() });
    await changed(auth);
    res.json({ ok: true });
  });

  const requestBody = z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('credit'), cents: z.number().int().positive().max(1e10), months: z.number().int().min(1).max(60) }),
    z.object({ kind: z.literal('swap'), peer: z.string().min(1), date: DateStr }),
    z.object({ kind: z.enum(['correction', 'overtime']), date: DateStr, note: z.string().trim().min(1).max(300) }),
  ]);
  const swapTimes = async (auth: Auth, first: Row, second: Row, date: string) => {
    if (date <= today() || !second.user_id || second.id === first.id) throw badRequest('Choose a colleague and a future date');
    const day = new Date(date + 'T00:00:00Z');
    if (!Number.isFinite(day.getTime()) || day.toISOString().slice(0, 10) !== date) throw badRequest('Invalid shift date');
    const pair = [first, second].map((e) => scheduleOf(e));
    if (pair.some((s) => !s.days.includes(day.getUTCDay()))) throw badRequest('Both employees must work that day');
    if (pair[0].start === pair[1].start && pair[0].end === pair[1].end) throw badRequest('These shifts are identical');
    for (const e of [first, second]) {
      if (
        (e.start_date && e.start_date > date) ||
        (e.end_date && e.end_date < date) ||
        (await db.get('SELECT 1 FROM hr_shifts WHERE employee_id = ? AND work_date = ?', e.id, date)) ||
        (await db.get(
          "SELECT 1 FROM leave_requests WHERE employee_id = ? AND status IN ('pending','approved') AND start_date <= ? AND end_date >= ?",
          e.id,
          date,
          date,
        ))
      )
        throw badRequest('Shift unavailable');
    }
    if (await db.get("SELECT 1 FROM payroll_runs WHERE workspace_id = ? AND period = ? AND status != 'draft'", auth.workspaceId, date.slice(0, 7)))
      throw badRequest('Payroll already approved');
    return pair;
  };
  r.get('/hr/requests', async (req, res) => {
    const auth = authOf(req);
    await guard(auth);
    const me = await myEmployee(auth);
    const admin = isAdmin(auth);
    const opt = await options(auth);
    const rows = await db.all(
      'SELECT q.*, e.name, e.user_id FROM hr_requests q JOIN employees e ON e.id=q.employee_id WHERE q.workspace_id=? ORDER BY q.created_at DESC',
      auth.workspaceId,
    );
    const installments = await db.all(
      'SELECT i.*, r.period, r.status FROM hr_installments i JOIN payroll_runs r ON r.id=i.run_id WHERE r.workspace_id=? ORDER BY r.period',
      auth.workspaceId,
    );
    const requests = rows.flatMap((q) => {
      const details = JSON.parse(q.details);
      const own = q.employee_id === me?.id;
      const peer = q.kind === 'swap' && details.peer === me?.id;
      if (!admin && !own && !peer) return [];
      return [
        {
          id: q.id,
          name: q.name,
          details,
          status: q.status,
          decide: q.status === 'invited' ? peer : q.status === 'pending' && admin && !own && !peer,
          installments: installments.filter((i) => i.request_id === q.id).map((i) => ({ period: i.period, status: i.status, cents: Number(i.amount_cents) })),
        },
      ];
    });
    res.json({
      requests,
      dual: !!Number(opt?.dual_leave),
      code: admin && opt && opt.expires_at > now() ? opt.site_code : null,
      expires: admin ? opt?.expires_at : null,
      me: me?.id,
      peers: me
        ? await db.all('SELECT id,name FROM employees WHERE workspace_id=? AND id != ? AND user_id IS NOT NULL ORDER BY name', auth.workspaceId, me.id)
        : [],
    });
  });

  r.post('/hr/requests', async (req, res) => {
    const auth = authOf(req);
    await guard(auth);
    const me = await myEmployee(auth);
    if (!me || (me.end_date && me.end_date < today())) throw forbidden('Active employee required');
    const b = parse(requestBody, req.body);
    if (b.kind === 'credit' && b.cents < b.months) throw badRequest('Each installment must be at least one cent');
    const peer = b.kind === 'swap' ? await loadEmployee(auth, b.peer) : null;
    const details = b.kind === 'swap' && peer ? { ...b, colleague: peer.name, times: await swapTimes(auth, me, peer, b.date) } : b;
    const id = newId();
    await db.insert('hr_requests', {
      id,
      workspace_id: auth.workspaceId,
      employee_id: me.id,
      kind: b.kind,
      details: JSON.stringify(details),
      status: peer ? 'invited' : 'pending',
      created_at: now(),
    });
    for (const person of peer ? [peer] : await admins(auth)) {
      await notify(ctx, auth.workspaceId, {
        userId: person.user_id,
        kind: 'hr',
        title: me.name + ' submitted a ' + b.kind + ' request',
        link: '/hr?tab=requests',
        actorId: auth.userId,
      });
    }
    await changed(auth);
    res.status(201).json({ id });
  });

  r.post('/hr/requests/:id', async (req, res) => {
    const auth = authOf(req);
    await guard(auth);
    const { approve } = parse(z.object({ approve: z.boolean() }), req.body);
    const q = await db.get('SELECT * FROM hr_requests WHERE id=? AND workspace_id=?', req.params.id, auth.workspaceId);
    if (!q) throw notFound('Request');
    const b = JSON.parse(q.details);
    const employee = (await loadEmployee(auth, q.employee_id))!;
    const peer = q.kind === 'swap' ? await loadEmployee(auth, b.peer) : null;
    if (q.status === 'invited') {
      if (peer?.user_id !== auth.userId) throw forbidden('Only the invited colleague can respond');
    } else {
      adminOnly(auth);
      if (employee.user_id === auth.userId || peer?.user_id === auth.userId) throw forbidden('Another admin must review this');
      if (q.status !== 'pending') throw badRequest('Already decided');
    }
    const status = !approve ? 'declined' : q.status === 'invited' ? 'pending' : 'approved';
    await db.transaction(async () => {
      if (status === 'approved' && peer) {
        const times = await swapTimes(auth, employee, peer, b.date);
        if (JSON.stringify(times) !== JSON.stringify(b.times)) throw badRequest('Schedule changed. Request a new swap.');
        for (const [i, e] of [employee, peer].entries()) {
          const other = times[1 - i];
          await db.insert('hr_shifts', { id: newId(), employee_id: e.id, work_date: b.date, schedule_start: other.start, schedule_end: other.end });
        }
      }
      if (status === 'approved' && q.kind === 'credit') b.first = today().slice(0, 7);
      const result = await db.run(
        'UPDATE hr_requests SET status=?, decided_by=?, details=? WHERE id=? AND status=?',
        status,
        auth.userId,
        JSON.stringify(b),
        q.id,
        q.status,
      );
      if (!result.changes) throw badRequest('Already decided');
    });
    await audit(ctx, auth.workspaceId, auth.userId, 'hr.request_decided', 'hr_request', q.id, { status });
    for (const person of [employee, ...(peer ? [peer] : []), ...(status === 'pending' ? await admins(auth) : [])]) {
      if (person.user_id && person.user_id !== auth.userId)
        await notify(ctx, auth.workspaceId, {
          userId: person.user_id,
          kind: 'hr',
          title: q.kind + ' request · ' + status,
          link: '/hr?tab=requests',
          actorId: auth.userId,
        });
    }
    await changed(auth);
    res.json({ status });
  });

  // ----- Payroll -----

  /** The hours behind an hourly payslip (null for a salaried one). */
  const slipHours = (s: Row) =>
    s.hourly_rate_cents === null || s.hourly_rate_cents === undefined
      ? null
      : {
          rate_cents: Number(s.hourly_rate_cents),
          regular_minutes: Number(s.regular_minutes ?? 0),
          overtime_minutes: Number(s.overtime_minutes ?? 0),
          leave_minutes: Number(s.leave_minutes ?? 0),
          holiday_minutes: Number(s.holiday_minutes ?? 0),
          declined_overtime_minutes: Number(s.declined_overtime_minutes ?? 0),
          overtime_percent: Number(s.overtime_percent ?? 150),
        };
  /** The payslip columns for an hourly person's hours. */
  const slipColumns = (h: Awaited<ReturnType<typeof hourlyPay>>) => ({
    hourly_rate_cents: h.rate,
    regular_minutes: h.hours.regular_minutes,
    overtime_minutes: h.hours.overtime_minutes,
    leave_minutes: h.hours.leave_minutes,
    holiday_minutes: h.hours.holiday_minutes,
    declined_overtime_minutes: h.hours.declined_overtime_minutes,
    overtime_percent: h.pct,
  });
  const sameHours = (h: Awaited<ReturnType<typeof hourlyPay>>['hours'], s: Row) =>
    h.regular_minutes === Number(s.regular_minutes) &&
    h.overtime_minutes === Number(s.overtime_minutes) &&
    h.leave_minutes === Number(s.leave_minutes ?? 0) &&
    h.holiday_minutes === Number(s.holiday_minutes ?? 0) &&
    h.declined_overtime_minutes === Number(s.declined_overtime_minutes ?? 0);

  /** Hourly people's pay for a month, from their attendance. */
  const hourlyPay = async (workspaceId: string, e: Row, period: string) => {
    const { first, last } = monthBounds(period);
    const hours = await payableHours(db, workspaceId, e, first, last);
    const ws = await db.get('SELECT hr_overtime_percent FROM workspaces WHERE id = ?', workspaceId);
    const pct = Number(ws?.hr_overtime_percent ?? 150);
    const rate = Number(e.hourly_rate_cents);
    return { hours, pct, rate, pay: payForHours(hours, rate, pct) };
  };

  const serializeRun = async (run: Row) => {
    const slips = await db.all(
      'SELECT s.*, e.name, e.job_title, e.payment_details, e.pay_type, e.hourly_rate_cents AS current_rate, e.schedule_start, e.schedule_end, e.work_days, e.start_date, e.end_date FROM payslips s JOIN employees e ON e.id = s.employee_id WHERE s.run_id = ? ORDER BY e.name',
      run.id,
    );
    // For a draft, check the hours behind each hourly payslip against attendance as it is now.
    const live = new Map<string, Awaited<ReturnType<typeof hourlyPay>>>();
    if (run.status === 'draft') {
      for (const s of slips)
        if (slipHours(s)) live.set(s.id, await hourlyPay(run.workspace_id, { ...s, id: s.employee_id, hourly_rate_cents: s.hourly_rate_cents }, run.period));
    }
    return {
      id: run.id,
      period: run.period,
      status: run.status,
      paid_on: run.paid_on,
      expense_id: run.expense_id,
      total_cents: slips.reduce((n, s) => n + Number(s.net_cents), 0),
      gross_cents: slips.reduce((n, s) => n + Number(s.base_cents) + Number(s.allowances_cents), 0),
      payslips: slips.map((s) => ({
        id: s.id,
        employee: { id: s.employee_id, name: s.name, job_title: s.job_title, payment_details: s.payment_details },
        base_cents: Number(s.base_cents),
        allowances_cents: Number(s.allowances_cents),
        deductions_cents: Number(s.deductions_cents),
        net_cents: Number(s.net_cents),
        note: s.note,
        hours: slipHours(s),
        // Attendance changed since these hours were taken, or there are clock-ins with no clock-out.
        hours_changed: live.has(s.id) ? !sameHours(live.get(s.id)!.hours, s) : false,
        missed_clock_outs: live.get(s.id)?.hours.missed_clock_outs ?? 0,
        // Overtime nobody has approved or turned down yet: not paid, and the payroll can't be approved until it's decided.
        pending_overtime_minutes: live.get(s.id)?.hours.pending_overtime_minutes ?? 0,
      })),
    };
  };
  const loadRun = async (auth: Auth, id: string) => {
    const run = await db.get('SELECT * FROM payroll_runs WHERE id = ? AND workspace_id = ?', id, auth.workspaceId);
    if (!run) throw notFound('Payroll run');
    return run;
  };

  r.get('/hr/payroll', async (req, res) => {
    const auth = authOf(req);
    await guard(auth);
    adminOnly(auth);
    const runs = await db.all('SELECT * FROM payroll_runs WHERE workspace_id = ? ORDER BY period DESC LIMIT 60', auth.workspaceId);
    res.json(
      await Promise.all(
        runs.map(async (r) => {
          const s = await serializeRun(r);
          return { ...s, payslips: undefined, people: s.payslips.length };
        }),
      ),
    );
  });

  /** Start a month's payroll: a payslip for everyone employed that month, at their salary. */
  r.post('/hr/payroll', async (req, res) => {
    const auth = authOf(req);
    await guard(auth);
    adminOnly(auth);
    const { period } = parse(z.object({ period: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/) }), req.body);
    if (await db.get('SELECT 1 FROM payroll_runs WHERE workspace_id = ? AND period = ?', auth.workspaceId, period))
      throw badRequest('There’s already a payroll for that month');
    const { first, last } = monthBounds(period);
    const staff = await db.all(
      "SELECT * FROM employees WHERE workspace_id = ? AND (start_date IS NULL OR start_date <= ?) AND (end_date IS NULL OR end_date >= ?) AND ((pay_type = 'hourly' AND hourly_rate_cents > 0) OR (pay_type <> 'hourly' AND salary_cents > 0))",
      auth.workspaceId,
      last,
      first,
    );
    if (!staff.length) throw badRequest('Nobody with a salary or an hourly rate was employed that month. Add their pay in HR first.');
    // Hourly people are paid for the hours they clocked that month.
    const hourly = new Map<string, Awaited<ReturnType<typeof hourlyPay>>>();
    for (const e of staff) if (e.pay_type === 'hourly') hourly.set(e.id, await hourlyPay(auth.workspaceId, e, period));
    const id = newId();
    await db.transaction(async () => {
      await db.insert('payroll_runs', {
        id,
        workspace_id: auth.workspaceId,
        period,
        status: 'draft',
        created_by: auth.userId,
        created_at: now(),
        updated_at: now(),
      });
      for (const e of staff) {
        const h = hourly.get(e.id);
        const base = h ? h.pay : Number(e.salary_cents);
        let credit = 0;
        // Serialize reservations across drafts. Deleted drafts release their installments via cascade.
        const loans = await db.all("SELECT * FROM hr_requests WHERE employee_id=? AND kind='credit' AND status='approved' ORDER BY id", e.id);
        for (const loan of loans) {
          const terms = JSON.parse(loan.details);
          if (period < terms.first) continue;
          await db.run('UPDATE hr_requests SET status=status WHERE id=?', loan.id);
          const prior = await db.get('SELECT SUM(amount_cents) AS reserved FROM hr_installments WHERE request_id=?', loan.id);
          const reserved = Number(prior?.reserved ?? 0);
          const unit = Math.floor(terms.cents / terms.months);
          const extra = terms.cents % terms.months;
          const amount = Math.min(base - credit, terms.cents - reserved, unit + Number(reserved < extra * (unit + 1)));
          if (amount <= 0) continue;
          await db.insert('hr_installments', { id: newId(), request_id: loan.id, run_id: id, amount_cents: amount });
          credit += amount;
        }
        await db.insert('payslips', {
          id: newId(),
          run_id: id,
          employee_id: e.id,
          base_cents: base,
          allowances_cents: 0,
          deductions_cents: credit,
          net_cents: base - credit,
          note: credit ? 'Includes employee credit repayment of ' + (credit / 100).toFixed(2) : '',
          ...(h ? slipColumns(h) : {}),
        });
      }
    });
    await audit(ctx, auth.workspaceId, auth.userId, 'hr.payroll_started', 'payroll_run', id, { period, people: staff.length });
    await changed(auth);
    res.status(201).json(await serializeRun((await db.get('SELECT * FROM payroll_runs WHERE id = ?', id))!));
  });

  r.get('/hr/payroll/:id', async (req, res) => {
    const auth = authOf(req);
    await guard(auth);
    adminOnly(auth);
    res.json(await serializeRun(await loadRun(auth, req.params.id)));
  });

  r.patch('/hr/payroll/:id/payslips/:payslipId', async (req, res) => {
    const auth = authOf(req);
    await guard(auth);
    adminOnly(auth);
    const run = await loadRun(auth, req.params.id);
    if (run.status !== 'draft') throw badRequest('Only a draft payroll can be changed');
    const slip = await db.get('SELECT * FROM payslips WHERE id = ? AND run_id = ?', req.params.payslipId, run.id);
    if (!slip) throw notFound('Payslip');
    const b = parsePatch(z.object({ baseCents: Cents, allowancesCents: Cents, deductionsCents: Cents, note: z.string().trim().max(500) }).partial(), req.body);
    const base = b.baseCents ?? Number(slip.base_cents);
    const allowances = b.allowancesCents ?? Number(slip.allowances_cents);
    const deductions = b.deductionsCents ?? Number(slip.deductions_cents);
    const reserved = await db.get(
      'SELECT SUM(i.amount_cents) AS amount FROM hr_installments i JOIN hr_requests q ON q.id=i.request_id WHERE i.run_id=? AND q.employee_id=?',
      run.id,
      slip.employee_id,
    );
    if (deductions < Number(reserved?.amount ?? 0)) throw badRequest('Deductions must include the scheduled credit installment');
    const net = base + allowances - deductions;
    if (net < 0) throw badRequest('Deductions can’t be more than the pay');
    await db.update('payslips', slip.id, { base_cents: base, allowances_cents: allowances, deductions_cents: deductions, net_cents: net, note: b.note });
    await db.update('payroll_runs', run.id, { updated_at: now() });
    await changed(auth);
    res.json(await serializeRun(run));
  });

  /** Take the hours for every hourly payslip in a draft again, after attendance has been corrected. Allowances and deductions stay. */
  r.post('/hr/payroll/:id/hours', async (req, res) => {
    const auth = authOf(req);
    await guard(auth);
    adminOnly(auth);
    const run = await loadRun(auth, req.params.id);
    if (run.status !== 'draft') throw badRequest('Only a draft payroll can be recalculated');
    const slips = await db.all(
      'SELECT s.*, e.hourly_rate_cents AS current_rate, e.schedule_start, e.schedule_end, e.work_days, e.pay_type, e.start_date, e.end_date FROM payslips s JOIN employees e ON e.id = s.employee_id WHERE s.run_id = ?',
      run.id,
    );
    let changed_ = 0;
    for (const s of slips) {
      if (!slipHours(s)) continue;
      // The person's current rate, in case it was corrected since the draft was made.
      const h = await hourlyPay(auth.workspaceId, { ...s, id: s.employee_id, hourly_rate_cents: s.current_rate }, run.period);
      const net = h.pay + Number(s.allowances_cents) - Number(s.deductions_cents);
      if (net < 0) throw badRequest('After recalculating, someone’s deductions would be more than their pay. Lower the deductions first.');
      if (h.pay !== Number(s.base_cents)) changed_++;
      await db.update('payslips', s.id, { base_cents: h.pay, net_cents: net, ...slipColumns(h) });
    }
    await db.update('payroll_runs', run.id, { updated_at: now() });
    await audit(ctx, auth.workspaceId, auth.userId, 'hr.payroll_hours_recalculated', 'payroll_run', run.id, { period: run.period, changed: changed_ });
    await changed(auth);
    res.json(await serializeRun((await db.get('SELECT * FROM payroll_runs WHERE id = ?', run.id))!));
  });

  /** Approve (lock) a draft, then record it as paid: that books the total as a Salaries expense in Accounting. */
  r.post('/hr/payroll/:id/status', async (req, res) => {
    const auth = authOf(req);
    await guard(auth);
    adminOnly(auth);
    const run = await loadRun(auth, req.params.id);
    const b = parse(z.object({ status: z.enum(['draft', 'approved', 'paid']), paidOn: DateStr.optional() }), req.body);
    const allowed: Record<string, string[]> = { draft: ['approved'], approved: ['draft', 'paid'], paid: [] };
    if (!allowed[run.status].includes(b.status))
      throw badRequest(run.status === 'paid' ? 'This payroll is already paid' : `A ${run.status} payroll can’t become ${b.status}`);
    if (b.status === 'approved') {
      // Nobody is paid for a guessed shift: missed clock-outs are fixed first, and the hours must match attendance.
      const current = await serializeRun(run);
      const missed = current.payslips.filter((p) => p.missed_clock_outs > 0);
      if (missed.length)
        throw badRequest(
          `${missed.map((p) => p.employee.name).join(', ')} ${missed.length === 1 ? 'has' : 'have'} clock-ins with no clock-out this month. Fix them in Attendance, then recalculate hours.`,
        );
      const waiting = current.payslips.filter((p) => p.pending_overtime_minutes > 0);
      if (waiting.length)
        throw badRequest(
          `${waiting.map((p) => p.employee.name).join(', ')} ${waiting.length === 1 ? 'has' : 'have'} overtime waiting for approval this month. Approve or turn it down in Attendance → Overtime, then recalculate hours.`,
        );
      if (current.payslips.some((p) => p.hours_changed)) throw badRequest('Attendance has changed since these hours were taken. Recalculate hours first.');
    }
    let expenseId: string | null = null;
    if (b.status === 'paid') {
      const total = (await serializeRun(run)).total_cents;
      const ws = (await db.get('SELECT disabled_apps FROM workspaces WHERE id = ?', auth.workspaceId))!;
      if (total > 0 && !disabledApps(ws).includes('accounting')) {
        expenseId = newId();
        await db.insert('expenses', {
          id: expenseId,
          workspace_id: auth.workspaceId,
          spent_on: b.paidOn ?? today(),
          vendor: `Payroll ${run.period}`,
          category: 'Salaries',
          description: 'Net pay from HR payroll',
          amount_cents: total,
          created_by: auth.userId,
          created_at: now(),
          updated_at: now(),
        });
      }
    }
    await db.update('payroll_runs', run.id, {
      status: b.status,
      paid_on: b.status === 'paid' ? (b.paidOn ?? today()) : null,
      expense_id: expenseId ?? undefined,
      updated_at: now(),
    });
    await audit(ctx, auth.workspaceId, auth.userId, `hr.payroll_${b.status}`, 'payroll_run', run.id, { period: run.period });
    if (b.status === 'paid') {
      // Everyone with an account gets a note that their payslip is ready.
      for (const s of await db.all(
        'SELECT e.user_id FROM payslips s JOIN employees e ON e.id = s.employee_id WHERE s.run_id = ? AND e.user_id IS NOT NULL',
        run.id,
      )) {
        await notify(ctx, auth.workspaceId, {
          userId: s.user_id,
          kind: 'hr',
          title: `Your payslip for ${run.period} is ready`,
          link: '/hr',
          actorId: auth.userId,
        });
      }
      await ctx.hub.publish(auth.workspaceId, { type: 'accounting.updated' }, { kind: 'workspace' });
    }
    await changed(auth);
    res.json(await serializeRun((await db.get('SELECT * FROM payroll_runs WHERE id = ?', run.id))!));
  });

  r.delete('/hr/payroll/:id', async (req, res) => {
    const auth = authOf(req);
    await guard(auth);
    adminOnly(auth);
    const run = await loadRun(auth, req.params.id);
    if (run.status !== 'draft') throw badRequest('Only a draft payroll can be deleted');
    await db.run('DELETE FROM payroll_runs WHERE id = ?', run.id);
    await changed(auth);
    res.json({ ok: true });
  });

  return r;
}
