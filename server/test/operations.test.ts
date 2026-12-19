import { afterEach, describe, expect, it } from 'vitest';
import { workingDays } from '../src/routes/hr.js';
import { invite, registerOwner, setup, type TestEnv } from './helpers.js';

let env: TestEnv;
afterEach(async () => env?.cleanup());

/** The next Monday at least `weeks` weeks away, as YYYY-MM-DD (keeps leave dates in the future and on weekdays). */
const monday = (weeks = 1) => {
  const d = new Date();
  d.setUTCDate(d.getUTCDate() + 7 * weeks + ((8 - d.getUTCDay()) % 7 || 7));
  return d.toISOString().slice(0, 10);
};
const plus = (iso: string, n: number) => new Date(Date.parse(`${iso}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);

describe('HR', () => {
  it('counts working days only', () => {
    expect(workingDays('2026-12-07', '2026-12-13')).toBe(5); // Monday to Sunday
    expect(workingDays('2026-12-12', '2026-12-13')).toBe(0);
  });

  it('employees, leave through the manager, balances, and who is away', async () => {
    env = setup();
    const owner = await registerOwner(env, 'Ada Owner');
    const lead = await invite(env, owner.agent, 'lead', {}, 'Lee Manager');
    const staff = await invite(env, owner.agent, 'member', {}, 'Sia Staff');
    const other = await invite(env, owner.agent, 'member', {}, 'Oz Other');
    const a = owner.agent;
    // Only admins add people or see pay.
    expect((await staff.agent.post('/api/hr/employees').send({ name: 'X' })).status).toBe(403);
    const mgr = (await a.post('/api/hr/employees').send({ name: 'Lee Manager', userId: lead.id, jobTitle: 'Head of Ops', salaryCents: 300_000 }).expect(201)).body;
    const emp = (await a.post('/api/hr/employees').send({ name: 'Sia Staff', userId: staff.id, managerId: mgr.id, salaryCents: 150_000, annualLeaveDays: 10, paymentDetails: 'Orange Money 0777' }).expect(201)).body;
    expect((await a.post('/api/hr/employees').send({ name: 'Dup', userId: staff.id })).status).toBe(400);
    const list = (await other.agent.get('/api/hr/employees')).body;
    expect(list.find((e: { id: string }) => e.id === emp.id).salary_cents).toBeUndefined();
    expect((await other.agent.get(`/api/hr/employees/${emp.id}`)).body.payment_details).toBeUndefined();
    expect((await staff.agent.get(`/api/hr/employees/${emp.id}`)).body.salary_cents).toBe(150_000);

    // Sia asks for a week off: her manager is told and decides.
    const start = monday(2);
    expect((await other.agent.post('/api/hr/leave').send({ kind: 'annual', startDate: start, endDate: plus(start, 4) })).status).toBe(400); // no employee record
    const req = (await staff.agent.post('/api/hr/leave').send({ kind: 'annual', startDate: start, endDate: plus(start, 6), reason: 'Family visit' }).expect(201)).body;
    expect(req).toMatchObject({ days: 5, status: 'pending' });
    expect((await lead.agent.get('/api/notifications')).body.notifications[0].title).toContain('Sia Staff asked for 5 days of annual leave');
    expect((await staff.agent.post('/api/hr/leave').send({ kind: 'annual', startDate: plus(start, 2), endDate: plus(start, 3) })).status).toBe(400); // overlaps
    expect((await staff.agent.post('/api/hr/leave').send({ kind: 'annual', startDate: plus(start, 14), endDate: plus(start, 28) })).status).toBe(400); // 11 days: over the yearly allowance
    expect((await other.agent.post(`/api/hr/leave/${req.id}/decision`).send({ decision: 'approved' })).status).toBe(403);
    expect((await staff.agent.post(`/api/hr/leave/${req.id}/decision`).send({ decision: 'approved' })).status).toBe(403);
    expect((await lead.agent.get('/api/hr/leave?scope=team&status=pending')).body).toHaveLength(1);
    await lead.agent.post(`/api/hr/leave/${req.id}/decision`).send({ decision: 'approved' }).expect(200);
    expect((await staff.agent.get('/api/notifications')).body.notifications[0].title).toContain('was approved');
    // The balance shown is this year's. Late in December the week off falls in January, so it counts next year.
    const thisYear = start.slice(0, 4) === new Date().toISOString().slice(0, 4);
    expect((await staff.agent.get('/api/hr/me')).body.balance).toMatchObject(thisYear ? { allowance: 10, taken: 5, remaining: 5 } : { allowance: 10, taken: 0, remaining: 10 });

    // Everyone sees who is away, but not why.
    const away = (await other.agent.get(`/api/hr/away?from=${start}`)).body;
    expect(away).toEqual([{ employee: { id: emp.id, name: 'Sia Staff', user_id: staff.id }, start_date: start, end_date: plus(start, 6) }]);
    expect(JSON.stringify(away)).not.toContain('Family');
    expect((await other.agent.get('/api/hr/leave?scope=all')).status).toBe(403);
  });

  it('payroll: one payslip per salaried employee, adjusted, approved, then paid into Accounting', async () => {
    env = setup();
    const owner = await registerOwner(env);
    const staff = await invite(env, owner.agent, 'member', {}, 'Sia Staff');
    const a = owner.agent;
    await a.post('/api/hr/employees').send({ name: 'Sia Staff', userId: staff.id, salaryCents: 150_000 }).expect(201);
    await a.post('/api/hr/employees').send({ name: 'Volunteer', salaryCents: 0 }).expect(201);
    await a.post('/api/hr/employees').send({ name: 'Gone', salaryCents: 90_000, endDate: '2020-01-31' }).expect(201);
    const period = new Date().toISOString().slice(0, 7);
    expect((await staff.agent.post('/api/hr/payroll').send({ period })).status).toBe(403);
    const run = (await a.post('/api/hr/payroll').send({ period }).expect(201)).body;
    expect(run.payslips.map((p: { employee: { name: string } }) => p.employee.name)).toEqual(['Sia Staff']);
    expect((await a.post('/api/hr/payroll').send({ period })).status).toBe(400);
    const slip = run.payslips[0];
    expect((await a.patch(`/api/hr/payroll/${run.id}/payslips/${slip.id}`).send({ deductionsCents: 999_999 })).status).toBe(400);
    const adjusted = (await a.patch(`/api/hr/payroll/${run.id}/payslips/${slip.id}`).send({ allowancesCents: 20_000, deductionsCents: 15_000, note: 'Transport; tax' }).expect(200)).body;
    expect(adjusted).toMatchObject({ total_cents: 155_000 });
    expect((await a.post(`/api/hr/payroll/${run.id}/status`).send({ status: 'paid' })).status).toBe(400); // approve first
    await a.post(`/api/hr/payroll/${run.id}/status`).send({ status: 'approved' }).expect(200);
    expect((await a.patch(`/api/hr/payroll/${run.id}/payslips/${slip.id}`).send({ allowancesCents: 1 })).status).toBe(400);
    const paid = (await a.post(`/api/hr/payroll/${run.id}/status`).send({ status: 'paid' }).expect(200)).body;
    expect(paid.expense_id).toBeTruthy();
    const expenses = (await a.get('/api/accounting/expenses')).body;
    expect(expenses[0]).toMatchObject({ category: 'Salaries', amount_cents: 155_000, vendor: `Payroll ${period}` });
    // Sia sees her payslip once it's paid.
    expect((await staff.agent.get('/api/notifications')).body.notifications[0].title).toContain('payslip');
    const mine = (await staff.agent.get('/api/hr/me')).body.employee;
    const detail = (await staff.agent.get(`/api/hr/employees/${mine.id}`)).body;
    expect(detail.payslips).toMatchObject([{ period, net_cents: 155_000 }]);
  });
});

describe('inventory and purchasing', () => {
  it('stock goes in and out, never below zero, and warns when it runs low', async () => {
    env = setup();
    const owner = await registerOwner(env, 'Ada Owner');
    const member = await invite(env, owner.agent, 'member');
    const lead = await invite(env, owner.agent, 'lead');
    const guest = await invite(env, owner.agent, 'guest', { channelIds: [(await owner.agent.post('/api/channels').send({ name: 'g-room', kind: 'private' })).body.id], guestDays: 7 });
    expect((await member.agent.post('/api/inventory/products').send({ name: 'Paper' })).status).toBe(403);
    const paper = (await owner.agent.post('/api/inventory/products').send({ name: 'A4 paper', sku: 'PAP-A4', unit: 'ream', costCents: 450, priceCents: 700, reorderLevel: 5, quantity: 8 }).expect(201)).body;
    expect(paper).toMatchObject({ quantity: 8, low: false, value_cents: 3600 });
    expect((await owner.agent.post('/api/inventory/products').send({ name: 'Other', sku: 'PAP-A4' })).status).toBe(400);
    expect((await guest.agent.get('/api/inventory/products')).status).toBe(403);

    // A member records what they used; they can't add stock.
    expect((await member.agent.post(`/api/inventory/products/${paper.id}/movements`).send({ kind: 'received', quantity: 5 })).status).toBe(403);
    expect((await member.agent.post(`/api/inventory/products/${paper.id}/movements`).send({ kind: 'used', quantity: 20 })).status).toBe(400);
    await member.agent.post(`/api/inventory/products/${paper.id}/movements`).send({ kind: 'used', quantity: 4, note: 'Printing flyers' }).expect(201);
    const now = (await member.agent.get(`/api/inventory/products/${paper.id}`)).body;
    expect(now).toMatchObject({ quantity: 4, low: true });
    expect(now.movements.map((m: { change: number; balance_after: number }) => [m.change, m.balance_after])).toEqual([[-4, 4], [8, 8]]);
    expect((await lead.agent.get('/api/notifications')).body.notifications.some((n: { title: string }) => n.title.includes('A4 paper is running low'))).toBe(true);
    // A recount sets the number.
    await lead.agent.post(`/api/inventory/products/${paper.id}/movements`).send({ kind: 'counted', quantity: 6 }).expect(201);
    expect((await owner.agent.get('/api/inventory/summary')).body).toMatchObject({ products: 1, low: 0, stock_value_cents: 2700 });
  });

  it('a purchase order adds stock when received and can book the expense', async () => {
    env = setup();
    const owner = await registerOwner(env);
    const lead = await invite(env, owner.agent, 'lead');
    const ink = (await owner.agent.post('/api/inventory/products').send({ name: 'Ink', costCents: 1000, quantity: 1 })).body;
    const supplier = (await lead.agent.post('/api/inventory/suppliers').send({ name: 'Monrovia Office Supply', email: 'sales@mos.example' }).expect(201)).body;
    const po = (await lead.agent.post('/api/inventory/orders').send({ supplierId: supplier.id, lines: [{ productId: ink.id, quantity: 10, unitCostCents: 1200 }] }).expect(201)).body;
    expect(po).toMatchObject({ number: 'PO-0001', status: 'draft', total_cents: 12_000 });
    expect((await lead.agent.post(`/api/inventory/orders/${po.id}/status`).send({ status: 'received' })).status).toBe(400); // order it first
    await lead.agent.post(`/api/inventory/orders/${po.id}/status`).send({ status: 'ordered' }).expect(200);
    expect((await owner.agent.get('/api/inventory/summary')).body.open_orders).toBe(1);
    // Only admins book expenses.
    expect((await lead.agent.post(`/api/inventory/orders/${po.id}/status`).send({ status: 'received', recordExpense: true })).status).toBe(403);
    expect((await owner.agent.get(`/api/inventory/products/${ink.id}`)).body.quantity).toBe(1); // nothing half-done
    const received = (await owner.agent.post(`/api/inventory/orders/${po.id}/status`).send({ status: 'received', recordExpense: true }).expect(200)).body;
    expect(received.expense_id).toBeTruthy();
    const after = (await owner.agent.get(`/api/inventory/products/${ink.id}`)).body;
    expect(after).toMatchObject({ quantity: 11, cost_cents: 1200 });
    expect((await owner.agent.get('/api/accounting/expenses')).body[0]).toMatchObject({ category: 'Inventory', amount_cents: 12_000, vendor: 'Monrovia Office Supply' });
    expect((await owner.agent.post(`/api/inventory/orders/${po.id}/status`).send({ status: 'cancelled' })).status).toBe(400);
  });
});
