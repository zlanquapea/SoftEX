import { afterEach, describe, expect, it } from 'vitest';
import { addDays, eachDay, localDay, wallClock, weekStart, zonedToUtc } from '../src/hrtime.js';
import { dayFacts, remindForgottenClockOuts, weakPin } from '../src/routes/attendance.js';
import { workingDays } from '../src/routes/hr.js';
import { flushJobs, invite, registerOwner, setup, type TestEnv } from './helpers.js';

let env: TestEnv;
afterEach(async () => env?.cleanup());

describe('HR clock maths', () => {
  it('converts between office time and UTC, across daylight saving', () => {
    expect(zonedToUtc('2026-12-07', '09:00', 'Africa/Monrovia')).toBe('2026-12-07T09:00:00.000Z');
    expect(zonedToUtc('2026-12-07', '09:00', 'Africa/Lagos')).toBe('2026-12-07T08:00:00.000Z');
    expect(zonedToUtc('2026-07-07', '09:00', 'America/New_York')).toBe('2026-07-07T13:00:00.000Z');
    expect(zonedToUtc('2026-12-07', '09:00', 'America/New_York')).toBe('2026-12-07T14:00:00.000Z');
    expect(wallClock('2026-12-07T23:30:00Z', 'Africa/Lagos')).toMatchObject({ day: '2026-12-08', minutes: 30 });
    expect(localDay('2026-12-07T23:30:00Z', 'UTC')).toBe('2026-12-07');
    expect(weekStart('2026-12-13')).toBe('2026-12-07'); // Sunday belongs to the week that began on Monday
    expect(eachDay('2026-12-30', '2027-01-02')).toEqual(['2026-12-30', '2026-12-31', '2027-01-01', '2027-01-02']);
  });

  it('counts leave against each person’s work days and public holidays', () => {
    expect(workingDays('2026-12-07', '2026-12-13')).toBe(5);
    expect(workingDays('2026-12-07', '2026-12-13', [1, 2, 3, 4, 5, 6])).toBe(6);
    expect(workingDays('2026-12-21', '2026-12-27', [1, 2, 3, 4, 5], new Set(['2026-12-25']))).toBe(4);
  });

  it('works out lateness, leaving early, overtime and status for a day', () => {
    const employee = { schedule_start: '09:00', schedule_end: '17:00', work_days: '1,2,3,4,5', start_date: null, end_date: null };
    const settings = { timezone: 'UTC', grace: 10 };
    const nowMs = Date.parse('2026-12-09T20:00:00Z'); // a Wednesday evening
    const s = (a: string, b: string | null) => ({ clock_in: `2026-12-08T${a}:00.000Z`, clock_out: b ? `2026-12-08T${b}:00.000Z` : null });
    const late = dayFacts({ date: '2026-12-08', employee, sessions: [s('09:25', '12:30'), s('13:30', '16:00')], onLeave: false, holiday: null, settings, nowMs });
    expect(late).toMatchObject({ status: 'done', minutes: 335, late_minutes: 25, early_minutes: 60, overtime_minutes: 0, missing_out: false });
    // Within the grace period isn't late; working past the day is overtime.
    expect(dayFacts({ date: '2026-12-08', employee, sessions: [s('09:08', '18:30')], onLeave: false, holiday: null, settings, nowMs })).toMatchObject({ late_minutes: 0, overtime_minutes: 82 });
    // Left open overnight: flagged, and counted only up to a 16-hour cap.
    expect(dayFacts({ date: '2026-12-08', employee, sessions: [s('09:00', null)], onLeave: false, holiday: null, settings, nowMs })).toMatchObject({ status: 'done', missing_out: true, minutes: 960 });
    const none = (date: string, extra = {}) => dayFacts({ date, employee, sessions: [], onLeave: false, holiday: null, settings, nowMs, ...extra }).status;
    expect(none('2026-12-08')).toBe('absent');
    expect(none('2026-12-08', { onLeave: true })).toBe('leave');
    expect(none('2026-12-08', { holiday: 'Founders Day' })).toBe('holiday');
    expect(none('2026-12-06')).toBe('off'); // Sunday
    expect(none('2026-12-10')).toBe('future');
    expect(dayFacts({ date: '2026-12-09', employee, sessions: [], onLeave: false, holiday: null, settings, nowMs: Date.parse('2026-12-09T08:30:00Z') }).status).toBe('expected');
    expect(dayFacts({ date: '2026-12-09', employee, sessions: [], onLeave: false, holiday: null, settings, nowMs: Date.parse('2026-12-09T09:30:00Z') }).status).toBe('absent');
  });

  it('turns down PINs anyone could guess', () => {
    for (const pin of ['0000', '1111', '1234', '4321', '987654', '7890']) expect(weakPin(pin)).toBe(true);
    for (const pin of ['4826', '1357', '20481']) expect(weakPin(pin)).toBe(false);
  });
});

describe('Time and attendance', () => {
  const people = async () => {
    env = setup();
    const owner = await registerOwner(env, 'Ada Owner');
    const lead = await invite(env, owner.agent, 'lead', {}, 'Lee Manager');
    const staff = await invite(env, owner.agent, 'member', {}, 'Sia Staff');
    const other = await invite(env, owner.agent, 'member', {}, 'Oz Other');
    const a = owner.agent;
    const mgr = (await a.post('/api/hr/employees').send({ name: 'Lee Manager', userId: lead.id }).expect(201)).body;
    const sia = (await a.post('/api/hr/employees').send({ name: 'Sia Staff', userId: staff.id, managerId: mgr.id, workDays: [0, 1, 2, 3, 4, 5, 6], scheduleStart: '00:00', scheduleEnd: '23:59' }).expect(201)).body;
    const driver = (await a.post('/api/hr/employees').send({ name: 'Joe Driver', managerId: mgr.id, workDays: [0, 1, 2, 3, 4, 5, 6] }).expect(201)).body;
    await a.post('/api/hr/employees').send({ name: 'Oz Other', userId: other.id }).expect(201);
    return { owner, lead, staff, other, a, mgr, sia, driver };
  };

  it('clocks in and out from your own account', async () => {
    const { staff, other, sia } = await people();
    expect(sia).toMatchObject({ schedule_start: '00:00', schedule_end: '23:59', work_days: [0, 1, 2, 3, 4, 5, 6] });
    const before = (await staff.agent.get('/api/hr/clock').expect(200)).body;
    expect(before).toMatchObject({ employee: { id: sia.id }, open: null, timezone: 'UTC' });
    expect(before.week).toHaveLength(7);
    expect((await staff.agent.post('/api/hr/clock').send({ action: 'out' })).status).toBe(400);
    const clockedIn = (await staff.agent.post('/api/hr/clock').send({ action: 'in', note: 'Working from the warehouse' }).expect(200)).body;
    expect(clockedIn).toMatchObject({ action: 'in', name: 'Sia Staff' });
    expect((await staff.agent.post('/api/hr/clock').send({ action: 'in' })).body.error).toContain('Already clocked in');
    const during = (await staff.agent.get('/api/hr/clock')).body;
    expect(during.open).toMatchObject({ source: 'self', note: 'Working from the warehouse' });
    expect(during.today_facts.status).toBe('in');
    expect((await staff.agent.get('/api/apps/status')).body.clocked_in_since).toBe(during.open.clock_in);
    await staff.agent.post('/api/hr/clock').send({ action: 'out' }).expect(200);
    const after = (await staff.agent.get('/api/hr/clock')).body;
    expect(after.open).toBeNull();
    expect(after.today_facts.status).toBe('done');
    expect(after.recent).toHaveLength(1);
    expect((await staff.agent.get('/api/apps/status')).body.clocked_in_since).toBeNull();
    // Someone without an employee record is told how to get one.
    expect((await env.agent().post('/api/hr/clock').send({ action: 'in' })).status).toBe(401);
    await other.agent.post('/api/hr/clock').send({ action: 'in' }).expect(200);
  });

  it('closes a clock-in left open from an earlier day, and reminds people who forget', async () => {
    const { staff, sia, a } = await people();
    const db = env.softex.ctx.db;
    const yesterday = addDays(localDay(Date.now(), 'UTC'), -1);
    await db.insert('attendance', { id: 'stale', workspace_id: (await db.get('SELECT workspace_id FROM employees WHERE id = ?', sia.id))!.workspace_id, employee_id: sia.id, work_date: yesterday, clock_in: `${yesterday}T08:00:00.000Z`, clock_out: null, source: 'self', note: '', created_at: `${yesterday}T08:00:00.000Z`, updated_at: `${yesterday}T08:00:00.000Z` });
    // The manager's register lists it as a missed clock-out.
    expect((await a.get('/api/hr/attendance').expect(200)).body.forgotten.map((f: { id: string }) => f.id)).toEqual(['stale']);
    // The reminder goes out once.
    await remindForgottenClockOuts(env.softex.ctx);
    await remindForgottenClockOuts(env.softex.ctx);
    await flushJobs(env);
    const notes = (await staff.agent.get('/api/notifications')).body.notifications.filter((n: { title: string }) => n.title === 'You’re still clocked in');
    expect(notes).toHaveLength(1);
    // Clocking in today closes yesterday's at the scheduled end and starts afresh.
    const res = (await staff.agent.post('/api/hr/clock').send({ action: 'in' }).expect(200)).body;
    expect(res.closed_forgotten).toBe(`${yesterday}T23:59:00.000Z`);
    const old = await db.get('SELECT * FROM attendance WHERE id = ?', 'stale');
    expect(old!.note).toContain('Clock-out was missed');
    expect((await a.get('/api/hr/attendance')).body.forgotten).toEqual([]);
  });

  it('runs a kiosk with PINs that are hashed, checked and rate-limited', async () => {
    const { a, lead, staff, driver, sia } = await people();
    // Weak PINs are refused; a good one is stored only as a hash.
    expect((await a.patch(`/api/hr/employees/${driver.id}`).send({ kioskPin: '1234' })).status).toBe(400);
    expect((await a.patch(`/api/hr/employees/${driver.id}`).send({ kioskPin: '12a4' })).status).toBe(400);
    expect((await a.patch(`/api/hr/employees/${driver.id}`).send({ kioskPin: '4826' }).expect(200)).body.has_kiosk_pin).toBe(true);
    const row = await env.softex.ctx.db.get('SELECT kiosk_pin_hash FROM employees WHERE id = ?', driver.id);
    expect(row!.kiosk_pin_hash).not.toContain('4826');
    // People set their own.
    expect((await staff.agent.put('/api/hr/me/pin').send({ pin: '0000' })).status).toBe(400);
    await staff.agent.put('/api/hr/me/pin').send({ pin: '7391' }).expect(200);
    // Members can't open the kiosk; a lead can.
    expect((await staff.agent.get('/api/hr/kiosk/roster')).status).toBe(403);
    const roster = (await lead.agent.get('/api/hr/kiosk/roster').expect(200)).body;
    expect(roster.people.find((p: { id: string }) => p.id === driver.id)).toMatchObject({ has_pin: true, in: false });
    expect(roster.people.find((p: { name: string }) => p.name === 'Oz Other').has_pin).toBe(false);
    expect(JSON.stringify(roster)).not.toContain('kiosk_pin_hash');
    // A punch toggles in and out.
    const inRes = (await lead.agent.post('/api/hr/kiosk/punch').send({ employeeId: driver.id, pin: '4826' }).expect(200)).body;
    expect(inRes).toMatchObject({ action: 'in', name: 'Joe Driver' });
    expect((await lead.agent.get('/api/hr/kiosk/roster')).body.people.find((p: { id: string }) => p.id === driver.id).in).toBe(true);
    expect((await lead.agent.post('/api/hr/kiosk/punch').send({ employeeId: driver.id, pin: '4826' }).expect(200)).body.action).toBe('out');
    const sessions = (await a.get(`/api/hr/attendance/sessions?employeeId=${driver.id}&date=${localDay(Date.now(), 'UTC')}`)).body;
    expect(sessions[0]).toMatchObject({ source: 'kiosk' });
    // Wrong PINs count down, then lock that person out for a while; the right one is refused too.
    const wrong = await lead.agent.post('/api/hr/kiosk/punch').send({ employeeId: sia.id, pin: '1111' });
    expect(wrong.status).toBe(400);
    expect(wrong.body.error).toContain('4 tries left');
    for (let i = 0; i < 4; i++) await lead.agent.post('/api/hr/kiosk/punch').send({ employeeId: sia.id, pin: '2222' });
    expect((await lead.agent.post('/api/hr/kiosk/punch').send({ employeeId: sia.id, pin: '7391' })).status).toBe(429);
    // Other people aren't affected.
    await lead.agent.post('/api/hr/kiosk/punch').send({ employeeId: driver.id, pin: '4826' }).expect(200);
    // Leaving kiosk mode takes the opener's own PIN, once they have one.
    expect((await lead.agent.get('/api/hr/kiosk/roster')).body.exit_pin).toBe(false);
    await lead.agent.put('/api/hr/me/pin').send({ pin: '5193' }).expect(200);
    expect((await lead.agent.get('/api/hr/kiosk/roster')).body.exit_pin).toBe(true);
    expect((await lead.agent.post('/api/hr/kiosk/unlock').send({ pin: '4826' })).status).toBe(400);
    await lead.agent.post('/api/hr/kiosk/unlock').send({ pin: '5193' }).expect(200);
  });

  it('shows the register to admins and managers only, and audits corrections', async () => {
    const { a, lead, staff, other, sia, driver } = await people();
    await staff.agent.post('/api/hr/clock').send({ action: 'in' }).expect(200);
    expect((await other.agent.get('/api/hr/attendance')).status).toBe(403);
    expect((await staff.agent.get('/api/hr/attendance')).status).toBe(403);
    const team = (await lead.agent.get('/api/hr/attendance').expect(200)).body;
    expect(team.people.map((p: { employee: { name: string } }) => p.employee.name).sort()).toEqual(['Joe Driver', 'Sia Staff']);
    expect(team.summary.in).toBe(1);
    expect(team.people.find((p: { employee: { id: string } }) => p.employee.id === sia.id).sessions).toHaveLength(1);
    const all = (await a.get('/api/hr/attendance').expect(200)).body;
    expect(all.people).toHaveLength(4);

    // A manager adds a missed day for their driver, with a reason.
    const day = addDays(localDay(Date.now(), 'UTC'), -2);
    expect((await lead.agent.post('/api/hr/attendance').send({ employeeId: driver.id, date: day, start: '08:00', end: '16:00' })).status).toBe(400); // no reason
    expect((await other.agent.post('/api/hr/attendance').send({ employeeId: driver.id, date: day, start: '08:00', end: '16:00', note: 'x' })).status).toBe(403);
    // Managers can't correct their own time.
    const leadOwn = (await a.get('/api/hr/employees')).body.find((e: { name: string }) => e.name === 'Lee Manager');
    expect((await lead.agent.post('/api/hr/attendance').send({ employeeId: leadOwn.id, date: day, start: '08:00', end: '16:00', note: 'x' })).status).toBe(403);
    const added = (await lead.agent.post('/api/hr/attendance').send({ employeeId: driver.id, date: day, start: '08:00', end: '16:00', note: 'Phone died, signed the paper register' }).expect(201)).body;
    expect(added).toMatchObject({ clock_in: `${day}T08:00:00.000Z`, clock_out: `${day}T16:00:00.000Z`, source: 'admin', edited: true });
    expect((await lead.agent.post('/api/hr/attendance').send({ employeeId: driver.id, date: day, start: '15:00', end: '17:00', note: 'dup' })).status).toBe(400); // overlaps
    expect((await lead.agent.post('/api/hr/attendance').send({ employeeId: driver.id, date: addDays(day, 5), start: '08:00', note: 'future' })).status).toBe(400);
    // A night shift runs past midnight.
    const night = (await a.post('/api/hr/attendance').send({ employeeId: driver.id, date: addDays(day, -1), start: '22:00', end: '06:00', note: 'Night run' }).expect(201)).body;
    expect(night.clock_out).toBe(`${day}T06:00:00.000Z`);
    // Edit, then delete with a reason; each step is in the audit log and Sia hears about changes to hers.
    await a.patch(`/api/hr/attendance/${added.id}`).send({ end: '17:30', note: 'Stayed for the delivery' }).expect(200);
    expect((await a.patch(`/api/hr/attendance/${added.id}`).send({ end: '17:30' })).status).toBe(400); // reason needed
    expect((await a.delete(`/api/hr/attendance/${night.id}`).send({})).status).toBe(400);
    await a.delete(`/api/hr/attendance/${night.id}`).send({ note: 'Entered twice' }).expect(200);
    const siaSession = (await a.post('/api/hr/attendance').send({ employeeId: sia.id, date: day, start: '09:00', end: '12:00', note: 'Added from the paper sheet' }).expect(201)).body;
    expect(siaSession.id).toBeTruthy();
    expect((await staff.agent.get('/api/notifications')).body.notifications[0].title).toBe(`Time was added to your attendance for ${day}`);
    const log = (await a.get('/api/admin/audit?action=hr.attendance').expect(200)).body;
    const actions = log.map((e: { action: string }) => e.action);
    expect(actions).toEqual(expect.arrayContaining(['hr.attendance_added', 'hr.attendance_corrected', 'hr.attendance_deleted']));
  });

  it('reports a month per person, as JSON and CSV, and keeps others’ reports private', async () => {
    const { a, lead, staff, other, sia, driver } = await people();
    const day = addDays(localDay(Date.now(), 'UTC'), -1);
    await a.post('/api/hr/attendance').send({ employeeId: driver.id, date: day, start: '09:30', end: '18:00', note: 'From the paper sheet' }).expect(201);
    const month = day.slice(0, 7);
    const report = (await a.get(`/api/hr/attendance/report?month=${month}`).expect(200)).body;
    const joe = report.people.find((p: { employee: { id: string } }) => p.employee.id === driver.id);
    expect(joe.days.find((d: { date: string }) => d.date === day)).toMatchObject({ status: 'done', minutes: 510, late_minutes: 30, overtime_minutes: 30 });
    expect(joe.totals).toMatchObject({ present_days: 1, late_days: 1, late_minutes: 30, worked_minutes: 510 });
    const csv = await a.get(`/api/hr/attendance/report?month=${month}&format=csv`).expect(200);
    expect(csv.headers['content-type']).toContain('text/csv');
    expect(csv.text.split('\r\n')[0]).toContain('Hours worked');
    expect(csv.text).toContain('Joe Driver');
    // Your own report, your team's as a manager, nobody else's.
    await staff.agent.get(`/api/hr/attendance/report?month=${month}&employeeId=${sia.id}`).expect(200);
    await lead.agent.get(`/api/hr/attendance/report?month=${month}&employeeId=${driver.id}`).expect(200);
    expect((await other.agent.get(`/api/hr/attendance/report?month=${month}&employeeId=${sia.id}`)).status).toBe(403);
    expect((await other.agent.get(`/api/hr/attendance/report?month=${month}`)).status).toBe(403);
    expect((await lead.agent.get(`/api/hr/attendance/report?month=${month}`)).body.people).toHaveLength(2);
  });

  it('public holidays and the HR clock: admins set them, leave skips holidays', async () => {
    const { a, staff, sia } = await people();
    expect((await staff.agent.patch('/api/hr/settings').send({ timezone: 'Africa/Lagos' })).status).toBe(403);
    expect((await a.patch('/api/hr/settings').send({ timezone: 'Mars/Olympus' })).status).toBe(400);
    expect((await a.patch('/api/hr/settings').send({ timezone: 'Africa/Lagos', graceMinutes: 5 }).expect(200)).body).toMatchObject({ timezone: 'Africa/Lagos', grace_minutes: 5, overtime_percent: 150, pay_holidays: true, paid_leave_kinds: ['annual', 'sick', 'parental'] });
    expect((await staff.agent.get('/api/hr/settings')).body.grace_minutes).toBe(5);
    expect((await a.patch('/api/hr/settings').send({ graceMinutes: 15 }).expect(200)).body.timezone).toBe('Africa/Lagos');

    const next = new Date();
    next.setUTCFullYear(next.getUTCFullYear() + 1);
    const y = next.getUTCFullYear();
    expect((await staff.agent.post('/api/hr/holidays').send({ date: `${y}-07-26`, name: 'Independence Day' })).status).toBe(403);
    const h = (await a.post('/api/hr/holidays').send({ date: `${y}-07-26`, name: 'Independence Day' }).expect(201)).body;
    expect((await a.post('/api/hr/holidays').send({ date: `${y}-07-26`, name: 'Again' })).status).toBe(400);
    expect((await staff.agent.get(`/api/hr/holidays?year=${y}`)).body).toEqual([{ id: h.id, date: `${y}-07-26`, name: 'Independence Day' }]);
    // Sia works every day of the week, so a week of leave is 7 days less the holiday.
    const preview = (await staff.agent.get(`/api/hr/leave/days?start=${y}-07-20&end=${y}-07-26`).expect(200)).body;
    expect(preview).toMatchObject({ days: 6, holidays: [{ date: `${y}-07-26`, name: 'Independence Day' }] });
    const leave = (await staff.agent.post('/api/hr/leave').send({ kind: 'unpaid', startDate: `${y}-07-20`, endDate: `${y}-07-26` }).expect(201)).body;
    expect(leave.days).toBe(6);
    expect((await staff.agent.post('/api/hr/leave').send({ kind: 'unpaid', startDate: `${y}-07-26`, endDate: `${y}-07-26` })).status).toBe(400);
    await a.delete(`/api/hr/holidays/${h.id}`).expect(200);
    expect(sia.id).toBeTruthy();
  });
});

describe('Hourly pay from attendance', () => {
  it('pays hourly staff for the hours they clocked, with overtime, and guards approval', async () => {
    env = setup();
    const owner = await registerOwner(env, 'Ada Owner');
    const staff = await invite(env, owner.agent, 'member', {}, 'Hal Hourly');
    const a = owner.agent;
    // Hal is paid $10.00 an hour, Monday to Friday, 09:00 to 17:00; Sal is salaried.
    const hal = (await a.post('/api/hr/employees').send({ name: 'Hal Hourly', userId: staff.id, payType: 'hourly', hourlyRateCents: 1000 }).expect(201)).body;
    expect(hal).toMatchObject({ pay_type: 'hourly', hourly_rate_cents: 1000 });
    await a.post('/api/hr/employees').send({ name: 'Sal Salaried', salaryCents: 200_000 }).expect(201);
    await a.post('/api/hr/employees').send({ name: 'Rae No Rate', payType: 'hourly' }).expect(201);
    expect((await a.get('/api/hr/settings')).body.overtime_percent).toBe(150);
    expect((await a.patch('/api/hr/settings').send({ overtimePercent: 50 })).status).toBe(400);
    // Overtime approval has its own test; here overtime is paid as soon as it's worked.
    await a.patch('/api/hr/settings').send({ overtimeApproval: false }).expect(200);

    // Last month: a normal Monday, a Tuesday with two hours over, and two hours on a Saturday.
    const d = new Date();
    d.setUTCDate(1);
    d.setUTCMonth(d.getUTCMonth() - 1);
    while (d.getUTCDay() !== 1) d.setUTCDate(d.getUTCDate() + 1);
    const monday = d.toISOString().slice(0, 10);
    const period = monday.slice(0, 7);
    const add = (date: string, start: string, end: string) => a.post('/api/hr/attendance').send({ employeeId: hal.id, date, start, end, note: 'From the paper sheet' }).expect(201);
    await add(monday, '09:00', '17:00');
    await add(addDays(monday, 1), '09:00', '19:00');
    await add(addDays(monday, 5), '10:00', '12:00');

    const run = (await a.post('/api/hr/payroll').send({ period }).expect(201)).body;
    expect(run.payslips.map((p: { employee: { name: string } }) => p.employee.name)).toEqual(['Hal Hourly', 'Sal Salaried']);
    const slip = run.payslips.find((p: { employee: { name: string } }) => p.employee.name === 'Hal Hourly');
    // 16h regular at $10, 4h overtime at $15.
    expect(slip).toMatchObject({ base_cents: 22_000, net_cents: 22_000, hours: { rate_cents: 1000, regular_minutes: 960, overtime_minutes: 240, overtime_percent: 150 }, hours_changed: false });
    expect(run.payslips.find((p: { employee: { name: string } }) => p.employee.name === 'Sal Salaried').hours).toBeNull();

    // An allowance survives a recalculation; a late correction must be picked up before approving.
    await a.patch(`/api/hr/payroll/${run.id}/payslips/${slip.id}`).send({ allowancesCents: 500 }).expect(200);
    await add(addDays(monday, 2), '09:00', '13:00');
    expect((await a.get(`/api/hr/payroll/${run.id}`)).body.payslips.find((p: { id: string }) => p.id === slip.id).hours_changed).toBe(true);
    expect((await a.post(`/api/hr/payroll/${run.id}/status`).send({ status: 'approved' })).body.error).toContain('Recalculate hours');
    const recalculated = (await a.post(`/api/hr/payroll/${run.id}/hours`).expect(200)).body.payslips.find((p: { id: string }) => p.id === slip.id);
    expect(recalculated).toMatchObject({ base_cents: 26_000, allowances_cents: 500, net_cents: 26_500, hours_changed: false });

    // A clock-in with no clock-out blocks approval until it's fixed.
    const db = env.softex.ctx.db;
    await db.insert('attendance', { id: 'open-one', workspace_id: (await db.get('SELECT workspace_id FROM employees WHERE id = ?', hal.id))!.workspace_id, employee_id: hal.id, work_date: addDays(monday, 3), clock_in: `${addDays(monday, 3)}T09:00:00.000Z`, clock_out: null, source: 'self', note: '', created_at: now(), updated_at: now() });
    expect((await a.post(`/api/hr/payroll/${run.id}/status`).send({ status: 'approved' })).body.error).toContain('Hal Hourly has clock-ins with no clock-out');
    await a.patch('/api/hr/attendance/open-one').send({ end: '11:00', note: 'Left at 11' }).expect(200);
    await a.post(`/api/hr/payroll/${run.id}/hours`).expect(200);
    await a.post(`/api/hr/payroll/${run.id}/status`).send({ status: 'approved' }).expect(200);
    expect((await a.post(`/api/hr/payroll/${run.id}/hours`)).status).toBe(400); // locked once approved

    // Hal sees his payslip with the hours, and this week's hours as money.
    await a.post(`/api/hr/payroll/${run.id}/status`).send({ status: 'paid' }).expect(200);
    const mine = (await staff.agent.get(`/api/hr/employees/${hal.id}`)).body.payslips[0];
    expect(mine).toMatchObject({ base_cents: 28_000, hours: { regular_minutes: 22 * 60, overtime_minutes: 240 } });
    await staff.agent.post('/api/hr/clock').send({ action: 'in' }).expect(200);
    expect((await staff.agent.get('/api/hr/clock')).body.pay).toMatchObject({ hourly_rate_cents: 1000, overtime_percent: 150 });
  });
});

describe('Leave policy by years of service', () => {
  it('admins set tiers; people follow them by start date unless given their own number', async () => {
    env = setup();
    const owner = await registerOwner(env, 'Ada Owner');
    const staff = await invite(env, owner.agent, 'member', {}, 'Nia New');
    const a = owner.agent;
    const year = new Date().getUTCFullYear();
    const veteran = (await a.post('/api/hr/employees').send({ name: 'Vic Veteran', startDate: `${year - 5}-03-01` }).expect(201)).body;
    const second = (await a.post('/api/hr/employees').send({ name: 'Sam Second', startDate: `${year - 1}-11-01`, annualLeaveDays: 30 }).expect(201)).body;
    // Without a policy everyone has their own number.
    expect(veteran).toMatchObject({ leave_follows_policy: false, leave_allowance: 21, service_year: 6 });
    expect((await a.get('/api/hr/settings')).body.leave_policy).toEqual({ tiers: null, prorate_first_year: false, following: 0, custom: 2 });

    expect((await staff.agent.patch('/api/hr/settings').send({ leaveTiers: [{ fromYear: 1, days: 7 }] })).status).toBe(403);
    expect((await a.patch('/api/hr/settings').send({ leaveTiers: [{ fromYear: 2, days: 14 }] })).body.error).toContain('year 1');
    expect((await a.patch('/api/hr/settings').send({ leaveTiers: [{ fromYear: 1, days: 7 }, { fromYear: 1, days: 9 }] })).body.error).toContain('only appear once');
    expect((await a.patch('/api/hr/settings').send({ leaveTiers: [{ fromYear: 1, days: 7.25 }] })).status).toBe(400);
    expect((await a.patch('/api/hr/settings').send({ applyPolicyToEveryone: true })).body.error).toContain('Set up the leave policy');

    const set = (await a.patch('/api/hr/settings').send({ leaveTiers: [{ fromYear: 5, days: 21 }, { fromYear: 1, days: 7 }, { fromYear: 2, days: 14 }] }).expect(200)).body;
    expect(set.leave_policy).toEqual({ tiers: [{ from_year: 1, days: 7 }, { from_year: 2, days: 14 }, { from_year: 5, days: 21 }], prorate_first_year: false, following: 0, custom: 2 });
    // People already here keep their own number until they're moved onto the policy; new people follow it.
    expect((await a.get(`/api/hr/employees/${second.id}`)).body).toMatchObject({ leave_follows_policy: false, leave_allowance: 30 });
    const nia = (await a.post('/api/hr/employees').send({ name: 'Nia New', userId: staff.id, startDate: `${year}-01-05` }).expect(201)).body;
    expect(nia).toMatchObject({ leave_follows_policy: true, leave_allowance: 7, service_year: 1 });

    expect((await a.patch('/api/hr/settings').send({ applyPolicyToEveryone: true }).expect(200)).body.leave_policy).toMatchObject({ following: 3, custom: 0 });
    const list = (await a.get('/api/hr/employees')).body as { name: string; leave_allowance: number }[];
    expect(Object.fromEntries(list.map((e) => [e.name, e.leave_allowance]))).toEqual({ 'Nia New': 7, 'Sam Second': 14, 'Vic Veteran': 21 });

    // The balance and leave requests use the policy's days.
    const me = (await staff.agent.get('/api/hr/me')).body;
    expect(me.balance).toMatchObject({ allowance: 7, follows_policy: true, service_year: 1 });
    const monday = new Date(Date.UTC(year + 1, 0, 1));
    while (monday.getUTCDay() !== 1) monday.setUTCDate(monday.getUTCDate() + 1);
    const m = monday.toISOString().slice(0, 10);
    // Next year Nia is in year 2: 14 days, so two weeks fit.
    await staff.agent.post('/api/hr/leave').send({ kind: 'annual', startDate: m, endDate: addDays(m, 11) }).expect(201);
    expect((await staff.agent.post('/api/hr/leave').send({ kind: 'annual', startDate: addDays(m, 14), endDate: addDays(m, 18) })).body.error).toContain('only 4 days');

    // Someone can be given their own number again.
    expect((await a.patch(`/api/hr/employees/${second.id}`).send({ leaveFollowsPolicy: false, annualLeaveDays: 30 }).expect(200)).body).toMatchObject({ leave_follows_policy: false, leave_allowance: 30 });

    // Prorating the first year: starting on 1 July gives about half of year 1, to the nearest half day.
    await a.patch('/api/hr/settings').send({ prorateFirstYear: true }).expect(200);
    const july = (await a.post('/api/hr/employees').send({ name: 'Jul July', startDate: `${year}-07-01` }).expect(201)).body;
    expect(july.leave_allowance).toBe(3.5);
    expect((await a.get(`/api/hr/employees/${veteran.id}`)).body.leave_allowance).toBe(21);

    // Turning the policy off puts everyone back on their own number.
    await a.patch('/api/hr/settings').send({ leaveTiers: null }).expect(200);
    expect((await a.get(`/api/hr/employees/${nia.id}`)).body).toMatchObject({ leave_follows_policy: false, leave_allowance: 21 });
  });
});

describe('Hourly pay for paid leave and holidays', () => {
  it('pays scheduled hours for paid leave and holidays on work days, as the workspace chooses', async () => {
    env = setup();
    const owner = await registerOwner(env, 'Ada Owner');
    const a = owner.agent;
    // Hal: $10.00 an hour, Monday to Friday, 09:00 to 17:00 (8 hours).
    const hal = (await a.post('/api/hr/employees').send({ name: 'Hal Hourly', payType: 'hourly', hourlyRateCents: 1000 }).expect(201)).body;
    await a.patch('/api/hr/settings').send({ overtimeApproval: false }).expect(200);
    const d = new Date();
    d.setUTCDate(1);
    d.setUTCMonth(d.getUTCMonth() - 1);
    while (d.getUTCDay() !== 1) d.setUTCDate(d.getUTCDate() + 1);
    const monday = d.toISOString().slice(0, 10);
    const period = monday.slice(0, 7);
    // Monday worked; Wednesday a public holiday (with two hours worked anyway); Thursday and Friday on
    // annual leave; Saturday a holiday too, but not one of Hal's days; next Monday unpaid leave.
    await a.post('/api/hr/attendance').send({ employeeId: hal.id, date: monday, start: '09:00', end: '17:00', note: 'Sheet' }).expect(201);
    await a.post('/api/hr/holidays').send({ date: addDays(monday, 2), name: 'Midweek Day' }).expect(201);
    await a.post('/api/hr/holidays').send({ date: addDays(monday, 5), name: 'Saturday Day' }).expect(201);
    await a.post('/api/hr/attendance').send({ employeeId: hal.id, date: addDays(monday, 2), start: '10:00', end: '12:00', note: 'Came in' }).expect(201);
    await a.post('/api/hr/leave').send({ employeeId: hal.id, kind: 'annual', startDate: addDays(monday, 3), endDate: addDays(monday, 4) }).expect(201);
    await a.post('/api/hr/leave').send({ employeeId: hal.id, kind: 'unpaid', startDate: addDays(monday, 7), endDate: addDays(monday, 7) }).expect(201);

    const run = (await a.post('/api/hr/payroll').send({ period }).expect(201)).body;
    const slip = run.payslips[0];
    // 8h worked + 8h holiday + 16h leave at $10, and the 2h worked on the holiday at $15.
    expect(slip).toMatchObject({ base_cents: 35_000, hours: { regular_minutes: 480, overtime_minutes: 120, leave_minutes: 960, holiday_minutes: 480 }, hours_changed: false });

    // Pay only sick leave, and no holidays: the draft notices, and recalculating drops them.
    expect((await a.patch('/api/hr/settings').send({ paidLeaveKinds: ['unpaid'] })).status).toBe(400);
    expect((await a.patch('/api/hr/settings').send({ paidLeaveKinds: ['sick'], payHolidays: false }).expect(200)).body).toMatchObject({ paid_leave_kinds: ['sick'], pay_holidays: false });
    expect((await a.get(`/api/hr/payroll/${run.id}`)).body.payslips[0].hours_changed).toBe(true);
    const again = (await a.post(`/api/hr/payroll/${run.id}/hours`).expect(200)).body.payslips[0];
    expect(again).toMatchObject({ base_cents: 11_000, hours: { leave_minutes: 0, holiday_minutes: 0 }, hours_changed: false });
  });
});

describe('Overtime approval for hourly staff', () => {
  it('pays overtime at the overtime rate only once approved, and holds payroll until it is decided', async () => {
    env = setup();
    const owner = await registerOwner(env, 'Ada Owner');
    const lead = await invite(env, owner.agent, 'member', {}, 'Lou Lead');
    const hourly = await invite(env, owner.agent, 'member', {}, 'Hal Hourly');
    const a = owner.agent;
    const lou = (await a.post('/api/hr/employees').send({ name: 'Lou Lead', userId: lead.id, payType: 'hourly', hourlyRateCents: 2000 }).expect(201)).body;
    // Hal: $10.00 an hour, 09:00 to 17:00 on weekdays, managed by Lou.
    const hal = (await a.post('/api/hr/employees').send({ name: 'Hal Hourly', userId: hourly.id, managerId: lou.id, payType: 'hourly', hourlyRateCents: 1000 }).expect(201)).body;
    expect((await a.get('/api/hr/settings')).body).toMatchObject({ overtime_approval: true, declined_overtime: 'regular' });

    const d = new Date();
    d.setUTCDate(1);
    d.setUTCMonth(d.getUTCMonth() - 1);
    while (d.getUTCDay() !== 1) d.setUTCDate(d.getUTCDate() + 1);
    const mon = d.toISOString().slice(0, 10);
    const period = mon.slice(0, 7);
    const add = (who: string, date: string, start: string, end: string) => a.post('/api/hr/attendance').send({ employeeId: who, date, start, end, note: 'Sheet' }).expect(201);
    await add(hal.id, mon, '09:00', '19:00'); // 2h over
    await add(hal.id, addDays(mon, 1), '09:00', '18:00'); // 1h over
    await add(hal.id, addDays(mon, 5), '10:00', '13:00'); // 3h on a Saturday: all overtime
    await add(lou.id, mon, '09:00', '18:00'); // Lou's own hour over

    // Lou decides on Hal's overtime, not his own; Hal can't see the queue.
    const queue = (await lead.agent.get(`/api/hr/overtime?from=${period}-01&to=${addDays(mon, 6)}`).expect(200)).body;
    expect(queue.rows.map((r: { employee: { name: string }; date: string; pending_minutes: number }) => [r.employee.name, r.date, r.pending_minutes])).toEqual([
      ['Hal Hourly', addDays(mon, 5), 180],
      ['Hal Hourly', addDays(mon, 1), 60],
      ['Hal Hourly', mon, 120],
    ]);
    expect((await hourly.agent.get('/api/hr/overtime')).status).toBe(403);
    expect((await lead.agent.post('/api/hr/overtime/decisions').send({ decision: 'approve', items: [{ employeeId: lou.id, date: mon }] })).body.error).toContain('your own overtime');
    expect((await lead.agent.get('/api/hr/me')).body.overtime_waiting).toBe(3);
    expect((await lead.agent.get('/api/apps/status')).body.overtime_to_decide).toBe(3);

    // Nothing decided: the draft pays regular hours only, and can't be approved.
    const run = (await a.post('/api/hr/payroll').send({ period }).expect(201)).body;
    const slip = () => a.get(`/api/hr/payroll/${run.id}`).then((r) => r.body.payslips.find((p: { employee: { name: string } }) => p.employee.name === 'Hal Hourly'));
    expect(await slip()).toMatchObject({ base_cents: 16_000, pending_overtime_minutes: 360, hours: { regular_minutes: 960, overtime_minutes: 0 } });
    expect((await a.post(`/api/hr/payroll/${run.id}/status`).send({ status: 'approved' })).body.error).toContain('overtime waiting for approval');

    // Approve Monday in full, an hour of the Saturday, and turn Tuesday down.
    expect((await lead.agent.post('/api/hr/overtime/decisions').send({ decision: 'approve', items: [{ employeeId: hal.id, date: addDays(mon, 5), minutes: 240 }] })).body.error).toContain('only 180 minutes');
    expect((await lead.agent.post('/api/hr/overtime/decisions').send({ decision: 'approve', items: [{ employeeId: hal.id, date: addDays(mon, 2) }] })).body.error).toContain('no overtime');
    await lead.agent.post('/api/hr/overtime/decisions').send({ decision: 'approve', items: [{ employeeId: hal.id, date: mon }, { employeeId: hal.id, date: addDays(mon, 5), minutes: 60 }], note: 'Stock count' }).expect(200);
    await lead.agent.post('/api/hr/overtime/decisions').send({ decision: 'decline', items: [{ employeeId: hal.id, date: addDays(mon, 1) }], note: 'Not needed' }).expect(200);
    await a.post('/api/hr/overtime/decisions').send({ decision: 'approve', items: [{ employeeId: lou.id, date: mon }] }).expect(200);
    const decided = (await lead.agent.get(`/api/hr/overtime?from=${period}-01&to=${addDays(mon, 6)}&status=decided`)).body.rows;
    expect(decided.find((r: { date: string }) => r.date === mon)).toMatchObject({ approved_minutes: 120, pending_minutes: 0, decision: { note: 'Stock count', decided_by_name: 'Lou Lead' } });
    const titles = (await env.softex.ctx.db.all('SELECT title FROM notifications WHERE user_id = ?', hourly.id)).map((n) => n.title);
    expect(titles).toContain('Your overtime (2 days) was approved');
    expect(titles).toContain(`Your overtime (${addDays(mon, 1)}) was turned down`);

    // Turned-down and unapproved Saturday hours are paid at the normal rate (the default):
    // 16h + 1h turned down + 2h of Saturday at $10, and 3h approved at $15.
    expect((await slip()).hours_changed).toBe(true);
    await a.post(`/api/hr/payroll/${run.id}/hours`).expect(200);
    expect(await slip()).toMatchObject({ base_cents: 23_500, pending_overtime_minutes: 0, hours: { regular_minutes: 960 + 60 + 120, overtime_minutes: 180, declined_overtime_minutes: 180 } });
    // Or not paid at all, if the workspace says so.
    await a.patch('/api/hr/settings').send({ declinedOvertime: 'unpaid' }).expect(200);
    await a.post(`/api/hr/payroll/${run.id}/hours`).expect(200);
    expect(await slip()).toMatchObject({ base_cents: 20_500, hours: { regular_minutes: 960, overtime_minutes: 180, declined_overtime_minutes: 180 } });

    // More overtime after a decision waits for a new one.
    await add(hal.id, mon, '19:30', '20:00');
    expect((await slip()).pending_overtime_minutes).toBe(30);
    await lead.agent.post('/api/hr/overtime/decisions').send({ decision: 'approve', items: [{ employeeId: hal.id, date: mon }] }).expect(200);
    await a.post(`/api/hr/payroll/${run.id}/hours`).expect(200);
    await a.post(`/api/hr/payroll/${run.id}/status`).send({ status: 'approved' }).expect(200);
    // Once the payroll is approved the month is settled.
    expect((await lead.agent.post('/api/hr/overtime/decisions').send({ decision: 'reopen', items: [{ employeeId: hal.id, date: mon }] })).body.error).toContain('already approved');

    // With approval off, overtime is paid straight away and decisions aren't taken.
    await a.patch('/api/hr/settings').send({ overtimeApproval: false }).expect(200);
    expect((await lead.agent.post('/api/hr/overtime/decisions').send({ decision: 'approve', items: [{ employeeId: hal.id, date: mon }] })).body.error).toContain('turned off');
    expect((await lead.agent.get('/api/hr/me')).body.overtime_waiting).toBe(0);
    expect((await lead.agent.get('/api/apps/status')).body.overtime_to_decide).toBe(0);
  });
});

const now = () => new Date().toISOString();
