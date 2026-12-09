import { afterEach, describe, expect, it } from 'vitest';
import { invoiceState, invoiceTotals } from '../src/routes/accounting.js';
import { flushJobs, invite, registerOwner, setup, type TestEnv } from './helpers.js';

let env: TestEnv;
afterEach(async () => env?.cleanup());

const day = (n: number) => new Date(Date.now() + n * 86_400_000).toISOString().slice(0, 10);

describe('CRM', () => {
  it('companies, contacts and a deal moving through the pipeline, with its history', async () => {
    env = setup();
    const owner = await registerOwner(env, 'Ada Owner');
    const rep = await invite(env, owner.agent, 'member', {}, 'Bo Rep');
    const a = rep.agent;
    const company = (await a.post('/api/crm/companies').send({ name: 'Lonestar Cell', industry: 'Telecom', website: 'https://lonestar.example' }).expect(201)).body;
    const contact = (await a.post('/api/crm/contacts').send({ name: 'Mary Kollie', email: 'mary@lonestar.example', companyId: company.id, title: 'Head of Procurement' }).expect(201)).body;
    expect((await a.post('/api/crm/contacts').send({ name: 'Bad', email: 'not-an-email' })).status).toBe(400);

    const deal = (await a.post('/api/crm/deals').send({ title: 'Fleet SIM rollout', contactId: contact.id, valueCents: 1_200_000, expectedClose: day(30) }).expect(201)).body;
    // A deal for a contact belongs to their company too, and is owned by whoever made it.
    expect(deal).toMatchObject({ stage: 'lead', company: { id: company.id }, contact: { id: contact.id }, owner: { id: rep.id } });

    await a.post('/api/crm/activities').send({ dealId: deal.id, kind: 'call', body: 'Discussed 200 SIMs' }).expect(201);
    await a.patch(`/api/crm/deals/${deal.id}`).send({ stage: 'proposal' }).expect(200);
    let summary = (await a.get('/api/crm/summary')).body;
    expect(summary).toMatchObject({ open_count: 1, open_value_cents: 1_200_000, forecast_cents: 600_000, contacts: 1, companies: 1 });

    // Giving the deal to someone else tells them.
    await a.patch(`/api/crm/deals/${deal.id}`).send({ ownerId: owner.me.user.id }).expect(200);
    expect((await owner.agent.get('/api/notifications')).body.notifications.some((n: { title: string }) => n.title.includes('Fleet SIM rollout'))).toBe(true);
    await a.patch(`/api/crm/deals/${deal.id}`).send({ stage: 'won' }).expect(200);
    summary = (await a.get('/api/crm/summary')).body;
    expect(summary).toMatchObject({ open_count: 0, won_this_month: { count: 1, value_cents: 1_200_000 } });

    const full = (await a.get(`/api/crm/deals/${deal.id}`)).body;
    expect(full.activities.map((x: { kind: string; body: string }) => `${x.kind}:${x.body}`)).toEqual(['stage:Won', 'stage:Moved to proposal', 'call:Discussed 200 SIMs', 'stage:Created at lead']);
    // The call shows on the contact and the company too.
    expect((await a.get(`/api/crm/contacts/${contact.id}`)).body.activities.some((x: { body: string }) => x.body === 'Discussed 200 SIMs')).toBe(true);
    const co = (await a.get(`/api/crm/companies/${company.id}`)).body;
    expect(co.contacts.map((c: { name: string }) => c.name)).toEqual(['Mary Kollie']);
    expect(co.deals).toHaveLength(1);
    expect((await a.get('/api/crm/contacts?q=mary')).body).toHaveLength(1);
    expect((await a.get('/api/crm/deals?stage=won')).body).toHaveLength(1);
  });

  it('keeps out guests, other workspaces, and anyone once the app is turned off', async () => {
    env = setup();
    const owner = await registerOwner(env);
    const member = await invite(env, owner.agent);
    const shared = (await owner.agent.post('/api/channels').send({ name: 'client-room', kind: 'private' })).body;
    const guest = await invite(env, owner.agent, 'guest', { channelIds: [shared.id], guestDays: 7 });
    const other = await registerOwner(env, 'Other');
    const company = (await owner.agent.post('/api/crm/companies').send({ name: 'Secret Co' })).body;
    expect((await guest.agent.get('/api/crm/companies')).status).toBe(403);
    expect((await other.agent.get(`/api/crm/companies/${company.id}`)).status).toBe(404);
    expect((await other.agent.post('/api/crm/contacts').send({ name: 'X', companyId: company.id })).status).toBe(404);
    expect((await other.agent.get('/api/crm/companies')).body).toEqual([]);
    // Members can't delete what someone else owns; the owner or an admin can.
    expect((await member.agent.delete(`/api/crm/companies/${company.id}`)).status).toBe(403);
    await owner.agent.patch('/api/admin/apps').send({ disabled: ['crm'] }).expect(200);
    expect((await member.agent.get('/api/crm/deals')).status).toBe(403);
    await owner.agent.patch('/api/admin/apps').send({ disabled: [] }).expect(200);
    expect((await member.agent.get('/api/crm/deals')).status).toBe(200);
  });
});

describe('accounting', () => {
  it('works out totals to the cent, and what state an invoice is in', () => {
    expect(invoiceTotals([{ quantity: 3, unitCents: 1999 }, { quantity: 0.5, unitCents: 1001 }], 1250)).toEqual({ amounts: [5997, 501], subtotal: 6498, tax: 812, total: 7310 });
    expect(invoiceState({ status: 'sent', due_date: '2026-01-01', total_cents: 100, paid_cents: 0 }, '2026-02-01')).toBe('overdue');
    expect(invoiceState({ status: 'sent', due_date: '2026-03-01', total_cents: 100, paid_cents: 40 }, '2026-02-01')).toBe('partly_paid');
    expect(invoiceState({ status: 'draft', due_date: '2026-01-01', total_cents: 100, paid_cents: 0 }, '2026-02-01')).toBe('draft');
  });

  it('invoices from draft to paid, expenses, and the year’s profit; admins only', async () => {
    env = setup();
    const owner = await registerOwner(env, 'Ada Owner');
    const member = await invite(env, owner.agent);
    const a = owner.agent;
    expect((await member.agent.get('/api/accounting/invoices')).status).toBe(403);
    expect((await member.agent.get('/api/accounting/summary')).status).toBe(403);

    await a.patch('/api/accounting/settings').send({ currency: 'LRD' }).expect(200);
    const company = (await a.post('/api/crm/companies').send({ name: 'Monrovia Builders', address: 'Broad St, Monrovia' })).body;
    const inv = (await a.post('/api/accounting/invoices').send({
      companyId: company.id,
      issueDate: day(-40),
      dueDate: day(-10),
      taxPercent: 10,
      lines: [{ description: 'Site survey', quantity: 2, unitCents: 50_000 }, { description: 'Report', quantity: 1, unitCents: 25_000 }],
    }).expect(201)).body;
    expect(inv).toMatchObject({ number: 'INV-0001', customer_name: 'Monrovia Builders', subtotal_cents: 125_000, tax_cents: 12_500, total_cents: 137_500, state: 'draft' });
    expect(inv.customer_details).toContain('Broad St');
    const second = (await a.post('/api/accounting/invoices').send({ customerName: 'Walk-in', lines: [{ description: 'Consult', quantity: 1, unitCents: 10_000 }] })).body;
    expect(second.number).toBe('INV-0002');
    expect((await a.post('/api/accounting/invoices').send({ lines: [{ description: 'x', quantity: 1, unitCents: 1 }] })).status).toBe(400);

    // Payments only once it's sent; never more than what's owed.
    expect((await a.post(`/api/accounting/invoices/${inv.id}/payments`).send({ amountCents: 1000 })).status).toBe(400);
    await a.patch(`/api/accounting/invoices/${inv.id}`).send({ status: 'sent' }).expect(200);
    expect((await a.get(`/api/accounting/invoices/${inv.id}`)).body.state).toBe('overdue');
    expect((await a.post(`/api/accounting/invoices/${inv.id}/payments`).send({ amountCents: 200_000 })).status).toBe(400);
    let paid = (await a.post(`/api/accounting/invoices/${inv.id}/payments`).send({ amountCents: 37_500, method: 'Orange Money' }).expect(201)).body;
    expect(paid).toMatchObject({ state: 'overdue', paid_cents: 37_500, balance_cents: 100_000 });
    // With payments, lines can't change.
    expect((await a.patch(`/api/accounting/invoices/${inv.id}`).send({ lines: [{ description: 'x', quantity: 1, unitCents: 1 }] })).status).toBe(400);
    paid = (await a.post(`/api/accounting/invoices/${inv.id}/payments`).send({ amountCents: 100_000 }).expect(201)).body;
    expect(paid).toMatchObject({ status: 'paid', state: 'paid', balance_cents: 0 });
    // Only drafts can be deleted.
    expect((await a.delete(`/api/accounting/invoices/${inv.id}`)).status).toBe(400);
    await a.delete(`/api/accounting/invoices/${second.id}`).expect(200);

    await a.post('/api/accounting/expenses').send({ spentOn: day(0), vendor: 'LEC', category: 'Utilities', amountCents: 20_000 }).expect(201);
    await a.post('/api/accounting/expenses').send({ spentOn: day(0), vendor: 'Landlord', category: 'Rent', amountCents: 50_000 }).expect(201);
    const year = new Date().getUTCFullYear();
    const summary = (await a.get(`/api/accounting/summary?year=${year}`)).body;
    expect(summary).toMatchObject({ currency: 'LRD', expense_cents: 70_000, receivable_cents: 0 });
    expect(summary.categories[0]).toEqual({ category: 'Rent', amount_cents: 50_000 });
    // Income counts payments received this year.
    const paidThisYear = [37_500, 100_000].reduce((n, x) => n + x, 0);
    if (day(0).startsWith(String(year))) expect(summary.income_cents).toBe(paidThisYear);

    const csv = await a.get(`/api/accounting/export.csv?year=${year}`).expect(200);
    expect(csv.headers['content-type']).toContain('text/csv');
    expect(csv.text.split('\n')[0]).toBe('Type,Date,Number,Party,Category,Description,Amount,Status');
    expect(csv.text).toContain('Expense');
  });

  it('keeps spreadsheet formulas out of the export', async () => {
    env = setup();
    const owner = await registerOwner(env);
    await owner.agent.post('/api/accounting/expenses').send({ spentOn: day(0), vendor: '=HYPERLINK("http://evil")', amountCents: 100 }).expect(201);
    const csv = (await owner.agent.get(`/api/accounting/export.csv?year=${day(0).slice(0, 4)}`)).text;
    expect(csv).toContain(`"'=HYPERLINK(""http://evil"")"`);
  });
});

describe('social media', () => {
  it('a post goes from draft through review to published, with a reminder when it is due', async () => {
    env = setup();
    const owner = await registerOwner(env, 'Ada Owner');
    const writer = await invite(env, owner.agent, 'member', {}, 'Cy Writer');
    expect((await writer.agent.post('/api/social/accounts').send({ network: 'x', handle: '@kuu' })).status).toBe(403);
    const x = (await owner.agent.post('/api/social/accounts').send({ network: 'x', handle: '@kuu' }).expect(201)).body;
    const ig = (await owner.agent.post('/api/social/accounts').send({ network: 'instagram', handle: '@kuu.app' }).expect(201)).body;

    // Too long for X.
    expect((await writer.agent.post('/api/social/posts').send({ body: 'a'.repeat(281), accountIds: [x.id] })).status).toBe(400);
    const soon = new Date(Date.now() - 60_000).toISOString();
    const post = (await writer.agent.post('/api/social/posts').send({ body: 'Küü 2.0 is here 🎉', accountIds: [x.id, ig.id], campaign: 'Launch', scheduledAt: soon }).expect(201)).body;
    expect(post).toMatchObject({ status: 'draft', campaign: 'Launch', accounts: [{ network: 'x' }, { network: 'instagram' }] });

    // Can't approve your own post, can't publish before approval.
    expect((await writer.agent.post(`/api/social/posts/${post.id}/submit`).send({ approverId: writer.id })).status).toBe(400);
    await writer.agent.post(`/api/social/posts/${post.id}/submit`).send({ approverId: owner.me.user.id }).expect(200);
    expect((await writer.agent.post(`/api/social/posts/${post.id}/review`).send({ approve: true })).status).toBe(403);
    expect((await writer.agent.post(`/api/social/posts/${post.id}/published`).send({})).status).toBe(400);
    await owner.agent.post(`/api/social/posts/${post.id}/review`).send({ approve: false }).expect(400);
    await owner.agent.post(`/api/social/posts/${post.id}/review`).send({ approve: false, note: 'Add the link' }).expect(200);
    expect((await writer.agent.get('/api/notifications')).body.notifications[0].title).toContain('asked for changes');
    await writer.agent.patch(`/api/social/posts/${post.id}`).send({ body: 'Küü 2.0 is here 🎉 https://kuu.example' }).expect(200);
    await writer.agent.post(`/api/social/posts/${post.id}/submit`).send({ approverId: owner.me.user.id }).expect(200);
    const approved = (await owner.agent.post(`/api/social/posts/${post.id}/review`).send({ approve: true }).expect(200)).body;
    expect(approved.status).toBe('approved');

    // Its time has come: the writer is reminded once.
    await flushJobs(env);
    await flushJobs(env);
    const reminders = (await writer.agent.get('/api/notifications')).body.notifications.filter((n: { title: string }) => n.title.startsWith('Time to publish'));
    expect(reminders).toHaveLength(1);
    expect(reminders[0].title).toContain('X (@kuu)');

    expect((await writer.agent.post(`/api/social/posts/${post.id}/published`).send({ url: 'javascript:alert(1)' })).status).toBe(400);
    const done = (await writer.agent.post(`/api/social/posts/${post.id}/published`).send({ url: 'https://x.com/kuu/status/1' }).expect(200)).body;
    expect(done).toMatchObject({ status: 'published', published_url: 'https://x.com/kuu/status/1' });
    expect((await writer.agent.patch(`/api/social/posts/${post.id}`).send({ body: 'edit' })).status).toBe(400);
    const copy = (await writer.agent.post(`/api/social/posts/${post.id}/duplicate`).expect(201)).body;
    expect(copy).toMatchObject({ status: 'draft', scheduled_at: null });
    expect((await writer.agent.get('/api/social/posts?status=published')).body).toHaveLength(1);
  });

  it('is private to the workspace and closed to guests', async () => {
    env = setup();
    const owner = await registerOwner(env);
    const shared = (await owner.agent.post('/api/channels').send({ name: 'client-room', kind: 'private' })).body;
    const guest = await invite(env, owner.agent, 'guest', { channelIds: [shared.id], guestDays: 7 });
    const other = await registerOwner(env, 'Other');
    const post = (await owner.agent.post('/api/social/posts').send({ body: 'hi' })).body;
    expect((await guest.agent.get('/api/social/posts')).status).toBe(403);
    expect((await other.agent.patch(`/api/social/posts/${post.id}`).send({ body: 'x' })).status).toBe(404);
    expect((await other.agent.get('/api/social/posts')).body).toEqual([]);
  });
});
