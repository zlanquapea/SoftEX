import { Router } from 'express';
import { z } from 'zod';
import { canViewFile, isAdmin, type Auth } from '../access.js';
import type { Row } from '../db.js';
import { audit, authOf, type Ctx } from '../context.js';
import { badRequest, forbidden, newId, notFound, now, parse, parsePatch, today } from '../util.js';
import { requireApp } from './apps.js';

export const EXPENSE_CATEGORIES = ['Rent', 'Salaries', 'Inventory', 'Software', 'Travel', 'Meals', 'Equipment', 'Marketing', 'Utilities', 'Professional fees', 'Taxes', 'Other'];
export const CURRENCIES = ['USD', 'LRD', 'EUR', 'GBP', 'NGN', 'GHS', 'KES', 'ZAR', 'XOF', 'SLE', 'CAD'];

const DateStr = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const Cents = z.number().int().min(0).max(1e13);
const Line = z.object({ description: z.string().trim().min(1).max(500), quantity: z.number().min(0).max(1e6), unitCents: Cents });
const InvoiceInput = z.object({
  companyId: z.string().nullish(),
  contactId: z.string().nullish(),
  dealId: z.string().nullish(),
  customerName: z.string().trim().max(200).optional(),
  customerDetails: z.string().trim().max(1000).default(''),
  issueDate: DateStr.optional(),
  dueDate: DateStr.optional(),
  taxPercent: z.number().min(0).max(100).default(0),
  notes: z.string().trim().max(5000).default(''),
  lines: z.array(Line).min(1).max(200),
});

/** An invoice's totals from its lines: each line rounded to the cent, tax on the subtotal. */
export function invoiceTotals(lines: { quantity: number; unitCents: number }[], taxBp: number) {
  const amounts = lines.map((l) => Math.round(l.quantity * l.unitCents));
  const subtotal = amounts.reduce((n, a) => n + a, 0);
  const tax = Math.round((subtotal * taxBp) / 10_000);
  return { amounts, subtotal, tax, total: subtotal + tax };
}

/** Where an invoice stands, including the states worked out from dates and payments. */
export function invoiceState(inv: { status: string; due_date: string; total_cents: number; paid_cents: number }, on = today()) {
  if (inv.status === 'void' || inv.status === 'draft' || inv.status === 'paid') return inv.status;
  if (inv.paid_cents >= inv.total_cents && inv.total_cents > 0) return 'paid';
  if (inv.due_date < on) return 'overdue';
  return inv.paid_cents > 0 ? 'partly_paid' : 'sent';
}

const addDays = (iso: string, n: number) => new Date(Date.parse(`${iso}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
const csvCell = (v: unknown) => {
  const s = String(v ?? '');
  // Keep spreadsheets from treating a cell as a formula.
  const safe = /^[=+\-@\t\r]/.test(s) ? `'${s}` : s;
  return /[",\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
};

/**
 * Accounting for a small business: invoices and payments, expenses, and the reports that come from them. Finances
 * are sensitive, so only admins and owners can see or change them.
 */
export function accountingRouter(ctx: Ctx) {
  const r = Router();
  const { db } = ctx;
  const guard = async (auth: Auth) => {
    await requireApp(ctx, auth, 'accounting', 'Accounting');
    if (!isAdmin(auth)) throw forbidden('Accounting is for admins and owners');
  };
  const changed = (auth: Auth) => ctx.hub.publish(auth.workspaceId, { type: 'accounting.updated' }, { kind: 'workspace' });
  const loadInvoice = async (auth: Auth, id: string) => {
    const inv = await db.get('SELECT * FROM invoices WHERE id = ? AND workspace_id = ?', id, auth.workspaceId);
    if (!inv) throw notFound('Invoice');
    return inv;
  };
  const serialize = (inv: Row) => ({
    id: inv.id,
    number: inv.number,
    company_id: inv.company_id,
    contact_id: inv.contact_id,
    deal_id: inv.deal_id,
    customer_name: inv.customer_name,
    customer_details: inv.customer_details,
    issue_date: inv.issue_date,
    due_date: inv.due_date,
    status: inv.status,
    state: invoiceState({ status: inv.status, due_date: inv.due_date, total_cents: Number(inv.total_cents), paid_cents: Number(inv.paid_cents) }),
    tax_percent: Number(inv.tax_bp) / 100,
    notes: inv.notes,
    subtotal_cents: Number(inv.subtotal_cents),
    tax_cents: Number(inv.tax_cents),
    total_cents: Number(inv.total_cents),
    paid_cents: Number(inv.paid_cents),
    balance_cents: Math.max(0, Number(inv.total_cents) - Number(inv.paid_cents)),
    created_at: inv.created_at,
    updated_at: inv.updated_at,
  });
  const detail = async (inv: Row) => ({
    ...serialize(inv),
    lines: (await db.all('SELECT * FROM invoice_lines WHERE invoice_id = ? ORDER BY position', inv.id)).map((l) => ({
      id: l.id,
      description: l.description,
      quantity: Number(l.quantity),
      unit_cents: Number(l.unit_cents),
      amount_cents: Number(l.amount_cents),
    })),
    payments: (await db.all('SELECT p.*, u.name AS recorded_by_name FROM invoice_payments p JOIN users u ON u.id = p.recorded_by WHERE p.invoice_id = ? ORDER BY p.paid_on, p.created_at', inv.id)).map((p) => ({
      id: p.id,
      amount_cents: Number(p.amount_cents),
      paid_on: p.paid_on,
      method: p.method,
      reference: p.reference,
      recorded_by: p.recorded_by_name,
    })),
  });

  /** The customer for an invoice: a CRM company or contact (from this workspace), or a name typed in. */
  const customer = async (auth: Auth, body: { companyId?: string | null; contactId?: string | null; dealId?: string | null; customerName?: string }) => {
    const company = body.companyId ? await db.get('SELECT * FROM crm_companies WHERE id = ? AND workspace_id = ?', body.companyId, auth.workspaceId) : null;
    if (body.companyId && !company) throw notFound('Company');
    const contact = body.contactId ? await db.get('SELECT * FROM crm_contacts WHERE id = ? AND workspace_id = ?', body.contactId, auth.workspaceId) : null;
    if (body.contactId && !contact) throw notFound('Contact');
    if (body.dealId && !await db.get('SELECT 1 FROM crm_deals WHERE id = ? AND workspace_id = ?', body.dealId, auth.workspaceId)) throw notFound('Deal');
    const name = body.customerName?.trim() || company?.name || contact?.name;
    if (!name) throw badRequest('Who is the invoice for? Pick a company or contact, or type a name');
    return { company, contact, name };
  };

  /** The next invoice number: INV-0001, INV-0002… */
  const nextNumber = async (workspaceId: string) => {
    const rows = await db.all("SELECT number FROM invoices WHERE workspace_id = ? AND number LIKE 'INV-%'", workspaceId);
    const max = rows.reduce((m, r) => Math.max(m, Number(String(r.number).slice(4)) || 0), 0);
    return `INV-${String(max + 1).padStart(4, '0')}`;
  };

  const writeLines = async (invoiceId: string, lines: z.infer<typeof Line>[], amounts: number[]) => {
    await db.run('DELETE FROM invoice_lines WHERE invoice_id = ?', invoiceId);
    for (const [i, l] of lines.entries()) {
      await db.insert('invoice_lines', { id: newId(), invoice_id: invoiceId, description: l.description, quantity: l.quantity, unit_cents: l.unitCents, amount_cents: amounts[i], position: i });
    }
  };

  // ----- Settings -----

  r.get('/accounting/settings', async (req, res) => {
    const auth = authOf(req);
    await guard(auth);
    const ws = (await db.get('SELECT name, currency, invoice_footer FROM workspaces WHERE id = ?', auth.workspaceId))!;
    res.json({ business_name: ws.name, currency: ws.currency || 'USD', invoice_footer: ws.invoice_footer, currencies: CURRENCIES, expense_categories: EXPENSE_CATEGORIES });
  });

  r.patch('/accounting/settings', async (req, res) => {
    const auth = authOf(req);
    await guard(auth);
    const body = parse(z.object({ currency: z.enum(CURRENCIES as [string, ...string[]]).optional(), invoiceFooter: z.string().trim().max(2000).optional() }), req.body);
    await db.update('workspaces', auth.workspaceId, { currency: body.currency, invoice_footer: body.invoiceFooter });
    await audit(ctx, auth.workspaceId, auth.userId, 'accounting.settings_changed', 'workspace', auth.workspaceId, body);
    res.json({ ok: true });
  });

  // ----- Overview and reports -----

  /**
   * Money in (payments received), money out (expenses) and profit by month for a year; what customers owe,
   * how much of it is late, and the biggest expense categories.
   */
  r.get('/accounting/summary', async (req, res) => {
    const auth = authOf(req);
    await guard(auth);
    const { year } = parse(z.object({ year: z.coerce.number().int().min(2000).max(2100).default(new Date().getUTCFullYear()) }), req.query);
    const from = `${year}-01-01`;
    const to = `${year}-12-31`;
    const income = await db.all(
      `SELECT substr(p.paid_on, 1, 7) AS month, SUM(p.amount_cents) AS n FROM invoice_payments p JOIN invoices i ON i.id = p.invoice_id
        WHERE i.workspace_id = ? AND i.status != 'void' AND p.paid_on BETWEEN ? AND ? GROUP BY substr(p.paid_on, 1, 7)`,
      auth.workspaceId,
      from,
      to,
    );
    const spent = await db.all(
      'SELECT substr(spent_on, 1, 7) AS month, SUM(amount_cents) AS n FROM expenses WHERE workspace_id = ? AND spent_on BETWEEN ? AND ? GROUP BY substr(spent_on, 1, 7)',
      auth.workspaceId,
      from,
      to,
    );
    const months = Array.from({ length: 12 }, (_, i) => {
      const m = `${year}-${String(i + 1).padStart(2, '0')}`;
      const inc = Number(income.find((x) => x.month === m)?.n ?? 0);
      const exp = Number(spent.find((x) => x.month === m)?.n ?? 0);
      return { month: m, income_cents: inc, expense_cents: exp, profit_cents: inc - exp };
    });
    const open = (await db.all("SELECT * FROM invoices WHERE workspace_id = ? AND status IN ('sent') AND paid_cents < total_cents", auth.workspaceId)).map(serialize);
    const t0 = today();
    const aging = { current: 0, d1_30: 0, d31_60: 0, d61_90: 0, d90_plus: 0 };
    for (const inv of open) {
      const late = Math.floor((Date.parse(t0) - Date.parse(inv.due_date)) / 86_400_000);
      const bucket = late <= 0 ? 'current' : late <= 30 ? 'd1_30' : late <= 60 ? 'd31_60' : late <= 90 ? 'd61_90' : 'd90_plus';
      aging[bucket] += inv.balance_cents;
    }
    const categories = await db.all(
      'SELECT category, SUM(amount_cents) AS n FROM expenses WHERE workspace_id = ? AND spent_on BETWEEN ? AND ? GROUP BY category ORDER BY n DESC',
      auth.workspaceId,
      from,
      to,
    );
    const total = (key: 'income_cents' | 'expense_cents' | 'profit_cents') => months.reduce((n, m) => n + m[key], 0);
    res.json({
      year,
      currency: (await db.get('SELECT currency FROM workspaces WHERE id = ?', auth.workspaceId))!.currency || 'USD',
      months,
      income_cents: total('income_cents'),
      expense_cents: total('expense_cents'),
      profit_cents: total('profit_cents'),
      receivable_cents: open.reduce((n, i) => n + i.balance_cents, 0),
      overdue_cents: open.filter((i) => i.state === 'overdue').reduce((n, i) => n + i.balance_cents, 0),
      overdue_count: open.filter((i) => i.state === 'overdue').length,
      draft_count: Number((await db.get("SELECT COUNT(*) AS n FROM invoices WHERE workspace_id = ? AND status = 'draft'", auth.workspaceId))!.n),
      aging,
      categories: categories.map((c) => ({ category: c.category, amount_cents: Number(c.n) })),
    });
  });

  // ----- Invoices -----

  r.get('/accounting/invoices', async (req, res) => {
    const auth = authOf(req);
    await guard(auth);
    const q = parse(z.object({ state: z.enum(['draft', 'sent', 'overdue', 'partly_paid', 'paid', 'void', 'open']).optional() }), req.query);
    const rows = (await db.all('SELECT * FROM invoices WHERE workspace_id = ? ORDER BY issue_date DESC, number DESC LIMIT 2000', auth.workspaceId)).map(serialize);
    const open = ['sent', 'overdue', 'partly_paid'];
    res.json(q.state ? rows.filter((i) => (q.state === 'open' ? open.includes(i.state) : i.state === q.state)) : rows);
  });

  r.post('/accounting/invoices', async (req, res) => {
    const auth = authOf(req);
    await guard(auth);
    const body = parse(InvoiceInput, req.body);
    const who = await customer(auth, body);
    const issue = body.issueDate ?? today();
    const due = body.dueDate ?? addDays(issue, 30);
    if (due < issue) throw badRequest('The due date can’t be before the invoice date');
    const taxBp = Math.round(body.taxPercent * 100);
    const totals = invoiceTotals(body.lines, taxBp);
    const id = newId();
    // Numbers are unique per workspace; if two invoices are made at once, the second takes the next number.
    for (let attempt = 0; ; attempt++) {
      try {
        await db.transaction(async () => {
          await db.insert('invoices', {
            id,
            workspace_id: auth.workspaceId,
            number: await nextNumber(auth.workspaceId),
            company_id: who.company?.id ?? who.contact?.company_id ?? null,
            contact_id: who.contact?.id ?? null,
            deal_id: body.dealId ?? null,
            customer_name: who.name,
            customer_details: body.customerDetails || [who.contact?.email, who.company?.address ?? '', who.company?.phone ?? who.contact?.phone].filter(Boolean).join('\n'),
            issue_date: issue,
            due_date: due,
            status: 'draft',
            tax_bp: taxBp,
            notes: body.notes,
            subtotal_cents: totals.subtotal,
            tax_cents: totals.tax,
            total_cents: totals.total,
            paid_cents: 0,
            created_by: auth.userId,
            created_at: now(),
            updated_at: now(),
          });
          await writeLines(id, body.lines, totals.amounts);
        });
        break;
      } catch (error) {
        if (attempt >= 3) throw error;
      }
    }
    const inv = (await db.get('SELECT * FROM invoices WHERE id = ?', id))!;
    await audit(ctx, auth.workspaceId, auth.userId, 'accounting.invoice_created', 'invoice', id, { number: inv.number, total_cents: totals.total });
    await changed(auth);
    res.status(201).json(await detail(inv));
  });

  r.get('/accounting/invoices/:id', async (req, res) => {
    const auth = authOf(req);
    await guard(auth);
    res.json(await detail(await loadInvoice(auth, req.params.id)));
  });

  r.patch('/accounting/invoices/:id', async (req, res) => {
    const auth = authOf(req);
    await guard(auth);
    const inv = await loadInvoice(auth, req.params.id);
    const body = parsePatch(InvoiceInput.partial().extend({ status: z.enum(['draft', 'sent', 'void']).optional() }), req.body);
    const editing = body.lines || body.taxPercent !== undefined || body.companyId !== undefined || body.contactId !== undefined || body.customerName !== undefined;
    if (inv.status === 'void' && body.status !== 'draft') throw badRequest('This invoice is void');
    if (editing && (Number(inv.paid_cents) > 0 || inv.status === 'paid')) throw badRequest('An invoice with payments can’t be changed. Void it and make a new one.');
    if (body.status === 'void' && Number(inv.paid_cents) > 0) throw badRequest('Remove its payments before voiding an invoice that was paid');
    const patch: Record<string, unknown> = { notes: body.notes, customer_details: body.customerDetails, issue_date: body.issueDate, due_date: body.dueDate, status: body.status, updated_at: now() };
    if (body.companyId !== undefined || body.contactId !== undefined || body.customerName !== undefined) {
      const who = await customer(auth, { companyId: body.companyId ?? inv.company_id, contactId: body.contactId ?? inv.contact_id, customerName: body.customerName ?? inv.customer_name });
      Object.assign(patch, { company_id: who.company?.id ?? null, contact_id: who.contact?.id ?? null, customer_name: who.name });
    }
    if ((body.dueDate ?? inv.due_date) < (body.issueDate ?? inv.issue_date)) throw badRequest('The due date can’t be before the invoice date');
    await db.transaction(async () => {
      if (body.lines || body.taxPercent !== undefined) {
        const lines = body.lines ?? (await db.all('SELECT * FROM invoice_lines WHERE invoice_id = ? ORDER BY position', inv.id)).map((l) => ({ description: l.description, quantity: Number(l.quantity), unitCents: Number(l.unit_cents) }));
        const taxBp = body.taxPercent !== undefined ? Math.round(body.taxPercent * 100) : Number(inv.tax_bp);
        const totals = invoiceTotals(lines, taxBp);
        await writeLines(inv.id, lines, totals.amounts);
        Object.assign(patch, { tax_bp: taxBp, subtotal_cents: totals.subtotal, tax_cents: totals.tax, total_cents: totals.total });
      }
      await db.update('invoices', inv.id, patch);
    });
    if (body.status && body.status !== inv.status) await audit(ctx, auth.workspaceId, auth.userId, `accounting.invoice_${body.status === 'draft' ? 'reopened' : body.status}`, 'invoice', inv.id, { number: inv.number });
    await changed(auth);
    res.json(await detail((await db.get('SELECT * FROM invoices WHERE id = ?', inv.id))!));
  });

  r.delete('/accounting/invoices/:id', async (req, res) => {
    const auth = authOf(req);
    await guard(auth);
    const inv = await loadInvoice(auth, req.params.id);
    if (inv.status !== 'draft') throw badRequest('Only drafts can be deleted. Void a sent invoice instead, so the record stays.');
    await db.run('DELETE FROM invoices WHERE id = ?', inv.id);
    await audit(ctx, auth.workspaceId, auth.userId, 'accounting.invoice_deleted', 'invoice', inv.id, { number: inv.number });
    await changed(auth);
    res.json({ ok: true });
  });

  /** Record money received against an invoice. It's paid once payments cover the total. */
  r.post('/accounting/invoices/:id/payments', async (req, res) => {
    const auth = authOf(req);
    await guard(auth);
    const inv = await loadInvoice(auth, req.params.id);
    if (inv.status === 'void' || inv.status === 'draft') throw badRequest(inv.status === 'void' ? 'This invoice is void' : 'Mark the invoice as sent before recording payments');
    const body = parse(z.object({ amountCents: Cents.min(1), paidOn: DateStr.optional(), method: z.string().trim().max(60).default(''), reference: z.string().trim().max(200).default('') }), req.body);
    const balance = Number(inv.total_cents) - Number(inv.paid_cents);
    if (body.amountCents > balance) throw badRequest('That’s more than what’s owed on this invoice');
    await db.transaction(async () => {
      await db.insert('invoice_payments', { id: newId(), invoice_id: inv.id, amount_cents: body.amountCents, paid_on: body.paidOn ?? today(), method: body.method, reference: body.reference, recorded_by: auth.userId, created_at: now() });
      const paid = Number(inv.paid_cents) + body.amountCents;
      await db.update('invoices', inv.id, { paid_cents: paid, status: paid >= Number(inv.total_cents) ? 'paid' : 'sent', updated_at: now() });
    });
    await audit(ctx, auth.workspaceId, auth.userId, 'accounting.payment_recorded', 'invoice', inv.id, { number: inv.number, amount_cents: body.amountCents });
    await changed(auth);
    res.status(201).json(await detail((await db.get('SELECT * FROM invoices WHERE id = ?', inv.id))!));
  });

  r.delete('/accounting/invoices/:id/payments/:paymentId', async (req, res) => {
    const auth = authOf(req);
    await guard(auth);
    const inv = await loadInvoice(auth, req.params.id);
    const p = await db.get('SELECT * FROM invoice_payments WHERE id = ? AND invoice_id = ?', req.params.paymentId, inv.id);
    if (!p) throw notFound('Payment');
    await db.transaction(async () => {
      await db.run('DELETE FROM invoice_payments WHERE id = ?', p.id);
      await db.update('invoices', inv.id, { paid_cents: Math.max(0, Number(inv.paid_cents) - Number(p.amount_cents)), status: inv.status === 'paid' ? 'sent' : inv.status, updated_at: now() });
    });
    await audit(ctx, auth.workspaceId, auth.userId, 'accounting.payment_removed', 'invoice', inv.id, { number: inv.number, amount_cents: Number(p.amount_cents) });
    await changed(auth);
    res.json(await detail((await db.get('SELECT * FROM invoices WHERE id = ?', inv.id))!));
  });

  // ----- Expenses -----

  const ExpenseInput = z.object({
    spentOn: DateStr,
    vendor: z.string().trim().max(200).default(''),
    category: z.string().trim().min(1).max(60).default('Other'),
    description: z.string().trim().max(1000).default(''),
    amountCents: Cents.min(1),
    projectId: z.string().nullish(),
    fileId: z.string().nullish(),
  });
  const checkExpenseLinks = async (auth: Auth, body: { projectId?: string | null; fileId?: string | null }) => {
    if (body.projectId && !await db.get('SELECT 1 FROM projects WHERE id = ? AND workspace_id = ?', body.projectId, auth.workspaceId)) throw notFound('Project');
    if (body.fileId) {
      const file = await db.get('SELECT * FROM files WHERE id = ?', body.fileId);
      if (!file || !await canViewFile(db, auth, file)) throw notFound('File');
    }
  };
  const serializeExpense = (e: Row) => ({
    id: e.id,
    spent_on: e.spent_on,
    vendor: e.vendor,
    category: e.category,
    description: e.description,
    amount_cents: Number(e.amount_cents),
    project: e.project_id ? { id: e.project_id, name: e.project_name } : null,
    file: e.file_id ? { id: e.file_id, name: e.file_name } : null,
    created_by: e.created_by,
    created_at: e.created_at,
  });
  const expenseRows = (where: string, ...params: unknown[]) =>
    db.all(
      `SELECT e.*, p.name AS project_name, f.name AS file_name FROM expenses e LEFT JOIN projects p ON p.id = e.project_id LEFT JOIN files f ON f.id = e.file_id
        WHERE ${where} ORDER BY e.spent_on DESC, e.created_at DESC LIMIT 2000`,
      ...(params as never[]),
    );

  r.get('/accounting/expenses', async (req, res) => {
    const auth = authOf(req);
    await guard(auth);
    const q = parse(z.object({ from: DateStr.optional(), to: DateStr.optional(), category: z.string().max(60).optional() }), req.query);
    const where = ['e.workspace_id = ?'];
    const params: unknown[] = [auth.workspaceId];
    if (q.from) (where.push('e.spent_on >= ?'), params.push(q.from));
    if (q.to) (where.push('e.spent_on <= ?'), params.push(q.to));
    if (q.category) (where.push('e.category = ?'), params.push(q.category));
    res.json((await expenseRows(where.join(' AND '), ...params)).map(serializeExpense));
  });

  r.post('/accounting/expenses', async (req, res) => {
    const auth = authOf(req);
    await guard(auth);
    const body = parse(ExpenseInput, req.body);
    await checkExpenseLinks(auth, body);
    const id = newId();
    await db.insert('expenses', {
      id,
      workspace_id: auth.workspaceId,
      spent_on: body.spentOn,
      vendor: body.vendor,
      category: body.category,
      description: body.description,
      amount_cents: body.amountCents,
      project_id: body.projectId ?? null,
      file_id: body.fileId ?? null,
      created_by: auth.userId,
      created_at: now(),
      updated_at: now(),
    });
    await audit(ctx, auth.workspaceId, auth.userId, 'accounting.expense_added', 'expense', id, { amount_cents: body.amountCents, category: body.category });
    await changed(auth);
    res.status(201).json(serializeExpense((await expenseRows('e.id = ?', id))[0]));
  });

  r.patch('/accounting/expenses/:id', async (req, res) => {
    const auth = authOf(req);
    await guard(auth);
    const e = await db.get('SELECT * FROM expenses WHERE id = ? AND workspace_id = ?', req.params.id, auth.workspaceId);
    if (!e) throw notFound('Expense');
    const body = parsePatch(ExpenseInput.partial(), req.body);
    await checkExpenseLinks(auth, body);
    await db.update('expenses', e.id, {
      spent_on: body.spentOn,
      vendor: body.vendor,
      category: body.category,
      description: body.description,
      amount_cents: body.amountCents,
      project_id: body.projectId,
      file_id: body.fileId,
      updated_at: now(),
    });
    await changed(auth);
    res.json(serializeExpense((await expenseRows('e.id = ?', e.id))[0]));
  });

  r.delete('/accounting/expenses/:id', async (req, res) => {
    const auth = authOf(req);
    await guard(auth);
    const e = await db.get('SELECT * FROM expenses WHERE id = ? AND workspace_id = ?', req.params.id, auth.workspaceId);
    if (!e) throw notFound('Expense');
    await db.run('DELETE FROM expenses WHERE id = ?', e.id);
    await audit(ctx, auth.workspaceId, auth.userId, 'accounting.expense_deleted', 'expense', e.id, { amount_cents: Number(e.amount_cents) });
    await changed(auth);
    res.json({ ok: true });
  });

  /** Everything for the accountant, as a spreadsheet: invoices, payments and expenses for a year. */
  r.get('/accounting/export.csv', async (req, res) => {
    const auth = authOf(req);
    await guard(auth);
    const { year } = parse(z.object({ year: z.coerce.number().int().min(2000).max(2100).default(new Date().getUTCFullYear()) }), req.query);
    const from = `${year}-01-01`;
    const to = `${year}-12-31`;
    const rows: unknown[][] = [['Type', 'Date', 'Number', 'Party', 'Category', 'Description', 'Amount', 'Status']];
    for (const i of (await db.all('SELECT * FROM invoices WHERE workspace_id = ? AND issue_date BETWEEN ? AND ? ORDER BY issue_date', auth.workspaceId, from, to)).map(serialize)) {
      rows.push(['Invoice', i.issue_date, i.number, i.customer_name, '', i.notes, (i.total_cents / 100).toFixed(2), i.state]);
    }
    for (const p of await db.all(
      `SELECT p.*, i.number, i.customer_name FROM invoice_payments p JOIN invoices i ON i.id = p.invoice_id
        WHERE i.workspace_id = ? AND p.paid_on BETWEEN ? AND ? ORDER BY p.paid_on`,
      auth.workspaceId,
      from,
      to,
    )) {
      rows.push(['Payment', p.paid_on, p.number, p.customer_name, p.method, p.reference, (Number(p.amount_cents) / 100).toFixed(2), '']);
    }
    for (const e of (await expenseRows('e.workspace_id = ? AND e.spent_on BETWEEN ? AND ?', auth.workspaceId, from, to)).map(serializeExpense)) {
      rows.push(['Expense', e.spent_on, '', e.vendor, e.category, e.description, (-e.amount_cents / 100).toFixed(2), '']);
    }
    await audit(ctx, auth.workspaceId, auth.userId, 'accounting.exported', 'workspace', auth.workspaceId, { year });
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="accounting-${year}.csv"`);
    res.send(rows.map((row) => row.map(csvCell).join(',')).join('\n'));
  });

  return r;
}
