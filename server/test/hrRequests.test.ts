import { afterEach, expect, it } from 'vitest';
import { invite, registerOwner, setup, type TestEnv } from './helpers.js';

let env: TestEnv;
afterEach(async () => env?.cleanup());

async function team() {
  env = setup();
  const { agent: admin } = await registerOwner(env);
  const manager = await invite(env, admin, 'lead', {}, 'Lee Manager');
  const staff = await invite(env, admin, 'member', {}, 'Sia Staff');
  const peer = (await admin.post('/api/hr/employees').send({ name: 'Lee', userId: manager.id, scheduleStart: '08:00' }).expect(201)).body;
  const employee = (
    await admin.post('/api/hr/employees').send({ name: 'Sia', userId: staff.id, salaryCents: 100000, managerId: peer.id }).expect(201)
  ).body;
  return { admin, manager: manager.agent, staff: staff.agent, peer, employee };
}

it('reserves installments, releases deleted drafts and counts payment only once', async () => {
  const { admin, staff, manager } = await team();
  const path = '/api/hr/requests';
  const { id } = (await staff.post(path).send({ kind: 'credit', cents: 10000, months: 3 }).expect(201)).body;
  expect((await manager.get(path)).body.requests).toHaveLength(0);
  await staff
    .post(path + '/' + id)
    .send({ approve: true })
    .expect(403);
  await admin
    .post(path + '/' + id)
    .send({ approve: true })
    .expect(200);
  await admin
    .post(path + '/' + id)
    .send({ approve: true })
    .expect(400);
  const period = new Date().toISOString().slice(0, 7);
  const draft = async () => (await admin.post('/api/hr/payroll').send({ period }).expect(201)).body;
  const first = await draft();
  expect(first.total_cents).toBe(96666);
  await admin
    .patch('/api/hr/payroll/' + first.id + '/payslips/' + first.payslips[0].id)
    .send({ deductionsCents: 0 })
    .expect(400);
  await admin.delete('/api/hr/payroll/' + first.id);
  const second = await draft();
  expect(second.total_cents).toBe(96666);
  for (const status of ['approved', 'paid'])
    await admin
      .post('/api/hr/payroll/' + second.id + '/status')
      .send({ status })
      .expect(200);
  expect((await staff.get(path)).body.requests[0].installments).toEqual([{ period, status: 'paid', cents: 3334 }]);
});

it('requires peer consent for swaps and two reviewers for configured leave', async () => {
  const { admin, staff, manager, peer, employee } = await team();
  const monday = new Date();
  monday.setUTCDate(monday.getUTCDate() + 15 - monday.getUTCDay());
  const date = monday.toISOString().slice(0, 10);
  const { id } = (await staff.post('/api/hr/requests').send({ kind: 'swap', date, peer: peer.id }).expect(201)).body;
  const path = '/api/hr/requests/' + id;
  await admin.post(path).send({ approve: true }).expect(403);
  await manager.post(path).send({ approve: true }).expect(200);
  await admin.post(path).send({ approve: true }).expect(200);
  const register = (await admin.get('/api/hr/attendance?date=' + date).expect(200)).body;
  expect(register.people.find((p: any) => p.employee.id === employee.id).schedule.start).toBe('08:00');
  await admin.post('/api/hr/options').send({ dual: true }).expect(200);
  monday.setUTCDate(monday.getUTCDate() + 1);
  const next = monday.toISOString().slice(0, 10);
  const leave = (await staff.post('/api/hr/leave').send({ kind: 'annual', startDate: next, endDate: next }).expect(201)).body;
  const decision = '/api/hr/leave/' + leave.id + '/decision';
  await admin.post(decision).send({ decision: 'approved' }).expect(403);
  expect((await manager.post(decision).send({ decision: 'approved' }).expect(200)).body.status).toBe('pending');
  expect((await admin.post(decision).send({ decision: 'approved' }).expect(200)).body.status).toBe('approved');
});

it('limits rotating site codes to admins and validates location', async () => {
  const { admin, staff } = await team();
  await staff.post('/api/hr/options').send({ rotate: true }).expect(403);
  const rotate = async () => {
    await admin.post('/api/hr/options').send({ rotate: true }).expect(200);
    return (await admin.get('/api/hr/requests')).body.code;
  };
  const old = await rotate();
  const current = await rotate();
  expect((await staff.get('/api/hr/requests')).body.code).toBeNull();
  await staff.post('/api/hr/clock').send({ action: 'in', siteCode: old }).expect(400);
  await staff
    .post('/api/hr/clock')
    .send({ action: 'in', location: { lat: 91, lng: 0 } })
    .expect(400);
  await staff
    .post('/api/hr/clock')
    .send({ action: 'in', siteCode: current, location: { lat: 5, lng: 1 } })
    .expect(200);
  expect((await staff.get('/api/hr/clock')).body.open.note).toContain('GPS 5.00000');
});

it('keeps performance feedback in the reporting relationship and salary exports admin-only', async () => {
  const { admin, staff, manager, employee, peer } = await team();
  const review = { employeeId: employee.id, period: '2026-01', metric: 'Orders', target: 10, actual: 12, feedback: 'Great work' };
  await staff.post('/api/hr/reviews').send(review).expect(403);
  await manager.post('/api/hr/reviews').send(review).expect(201);
  await admin
    .post('/api/hr/reviews')
    .send({ ...review, employeeId: peer.id, feedback: 'Private' })
    .expect(201);
  const csv = (await staff.get('/api/hr/export/reviews').expect(200)).text;
  expect(csv).toContain('Great work');
  expect(csv).not.toContain('Private');
  await manager.get('/api/hr/export/payroll').expect(403);
  await admin.get('/api/hr/export/payroll').expect(200);
});
