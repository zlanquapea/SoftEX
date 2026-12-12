import { useEffect, useState, type FormEvent } from 'react';
import { Navigate, useSearchParams } from 'react-router-dom';
import { api } from '../api';
import { Icon } from '../components/Icon';
import { useApi, useRealtime } from '../hooks';
import { centsToInput, formatMoney, parseMoney } from '../money';
import { useSession } from '../session';
import {
  Callout,
  DatePicker,
  EmptyState,
  ErrorState,
  FormActions,
  FormField,
  LoadingRows,
  Modal,
  Page,
  PageHeader,
  Segmented,
  Select,
  SidePanel,
  StatCard,
  StatGrid,
  TabBar,
  useAction,
  useConfirm,
} from '@/components/kit';
import { Button, buttonVariants } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { cn } from '@/lib/utils';

// ---------- Types ----------

type State = 'draft' | 'sent' | 'overdue' | 'partly_paid' | 'paid' | 'void';
interface Invoice {
  id: string;
  number: string;
  company_id: string | null;
  contact_id: string | null;
  deal_id: string | null;
  customer_name: string;
  customer_details: string;
  issue_date: string;
  due_date: string;
  status: 'draft' | 'sent' | 'paid' | 'void';
  state: State;
  tax_percent: number;
  notes: string;
  subtotal_cents: number;
  tax_cents: number;
  total_cents: number;
  paid_cents: number;
  balance_cents: number;
}
interface InvoiceDetail extends Invoice {
  lines: { id: string; description: string; quantity: number; unit_cents: number; amount_cents: number }[];
  payments: { id: string; amount_cents: number; paid_on: string; method: string; reference: string; recorded_by: string }[];
}
interface Expense {
  id: string;
  spent_on: string;
  vendor: string;
  category: string;
  description: string;
  amount_cents: number;
  project: { id: string; name: string } | null;
}
interface Summary {
  year: number;
  currency: string;
  months: { month: string; income_cents: number; expense_cents: number; profit_cents: number }[];
  income_cents: number;
  expense_cents: number;
  profit_cents: number;
  receivable_cents: number;
  overdue_cents: number;
  overdue_count: number;
  draft_count: number;
  aging: Record<'current' | 'd1_30' | 'd31_60' | 'd61_90' | 'd90_plus', number>;
  categories: { category: string; amount_cents: number }[];
}
interface Settings {
  business_name: string;
  currency: string;
  invoice_footer: string;
  currencies: string[];
  expense_categories: string[];
}

const STATE: Record<State, { label: string; tone: string }> = {
  draft: { label: 'Draft', tone: 'bg-muted text-muted-foreground' },
  sent: { label: 'Sent', tone: 'bg-info-soft text-info' },
  overdue: { label: 'Overdue', tone: 'bg-destructive/10 text-destructive' },
  partly_paid: { label: 'Part paid', tone: 'bg-warning-soft text-warning' },
  paid: { label: 'Paid', tone: 'bg-success-soft text-success' },
  void: { label: 'Void', tone: 'bg-muted text-muted-foreground line-through' },
};
const StateBadge = ({ state }: { state: State }) => <span className={cn('rounded-full px-2 py-0.5 text-xs font-medium whitespace-nowrap', STATE[state].tone)}>{STATE[state].label}</span>;
const date = (iso: string) => new Date(`${iso}T00:00:00`).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
const today = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

// ---------- Page ----------

type Tab = 'overview' | 'invoices' | 'expenses' | 'settings';

/** Accounting for the workspace's business: invoices and payments, expenses, and how the year is going. Admins only. */
export function Accounting() {
  const { can } = useSession();
  const [params, setParams] = useSearchParams();
  if (!can('admin')) return <Navigate to="/apps" replace />;
  const tab = (params.get('tab') as Tab | null) ?? (params.get('invoice') || params.get('new') ? 'invoices' : 'overview');
  return <AccountingInner tab={tab} params={params} setParams={setParams} />;
}

function AccountingInner({ tab, params, setParams }: { tab: Tab; params: URLSearchParams; setParams: (p: Record<string, string> | URLSearchParams) => void }) {
  const { data: settings, reload: reloadSettings } = useApi<Settings>('/accounting/settings');
  const currency = settings?.currency ?? 'USD';
  const [newInvoice, setNewInvoice] = useState(params.get('new') === 'invoice');
  const [newExpense, setNewExpense] = useState(false);
  const openInvoice = (id: string | null) => setParams(id ? { tab: 'invoices', invoice: id } : { tab: 'invoices' });
  const prefill = { dealId: params.get('deal') ?? undefined, companyId: params.get('company') ?? undefined, contactId: params.get('contact') ?? undefined };
  return (
    <Page width="full" className="max-w-7xl">
      <PageHeader
        title="Accounting"
        description="Invoices, payments and expenses, and how the year is going. Only admins and owners can see this."
        actions={
          <>
            <Button variant="outline" onClick={() => setNewExpense(true)}>
              <Icon name="plus" data-icon="inline-start" /> Expense
            </Button>
            <Button onClick={() => setNewInvoice(true)}>
              <Icon name="plus" data-icon="inline-start" /> New invoice
            </Button>
          </>
        }
      />
      <TabBar
        aria-label="Accounting"
        value={tab}
        onChange={(t) => setParams(t === 'overview' ? {} : { tab: t })}
        tabs={[
          { id: 'overview', label: 'Overview' },
          { id: 'invoices', label: 'Invoices' },
          { id: 'expenses', label: 'Expenses' },
          { id: 'settings', label: 'Settings' },
        ]}
      />
      {tab === 'overview' && <Overview currency={currency} onOpen={openInvoice} />}
      {tab === 'invoices' && <Invoices currency={currency} onOpen={openInvoice} onNew={() => setNewInvoice(true)} />}
      {tab === 'expenses' && settings && <Expenses currency={currency} categories={settings.expense_categories} onNew={() => setNewExpense(true)} />}
      {tab === 'settings' && settings && <SettingsForm settings={settings} onSaved={reloadSettings} />}

      <Modal open={newInvoice} onClose={() => setNewInvoice(false)} title="New invoice" wide>
        <InvoiceEditor
          currency={currency}
          prefill={prefill}
          onDone={(inv) => {
            setNewInvoice(false);
            if (inv) openInvoice(inv.id);
          }}
        />
      </Modal>
      <Modal open={newExpense} onClose={() => setNewExpense(false)} title="Add an expense">
        {settings && <ExpenseForm currency={currency} categories={settings.expense_categories} onDone={() => setNewExpense(false)} />}
      </Modal>
      {params.get('invoice') && <InvoicePanel id={params.get('invoice')!} currency={currency} footer={settings?.invoice_footer ?? ''} business={settings?.business_name ?? ''} onClose={() => openInvoice(null)} />}
    </Page>
  );
}

// ---------- Overview ----------

function Overview({ currency, onOpen }: { currency: string; onOpen: (id: string) => void }) {
  const [year, setYear] = useState(new Date().getFullYear());
  const { data, error, reload } = useApi<Summary>(`/accounting/summary?year=${year}`);
  const { data: overdue } = useApi<Invoice[]>('/accounting/invoices?state=overdue');
  useRealtime((e) => e.type === 'accounting.updated' && reload());
  if (error) return <ErrorState error={error} retry={reload} />;
  if (!data) return <LoadingRows rows={4} />;
  const m = (c: number) => formatMoney(c, currency, { compact: true });
  const peak = Math.max(1, ...data.months.flatMap((x) => [x.income_cents, x.expense_cents]));
  const agingTotal = Object.values(data.aging).reduce((n, v) => n + v, 0);
  return (
    <div className="flex flex-col gap-5">
      <div className="flex flex-wrap items-center gap-2">
        <Segmented aria-label="Year" value={String(year)} onChange={(v) => setYear(Number(v))} options={[year - 1, new Date().getFullYear()].filter((y, i, a) => a.indexOf(y) === i).concat(year < new Date().getFullYear() ? [] : []).map((y) => ({ value: String(y), label: String(y) }))} />
        <Button size="sm" variant="ghost" onClick={() => setYear(year - 1)} aria-label="Earlier year">
          <Icon name="chevronLeft" />
        </Button>
        <Button size="sm" variant="ghost" onClick={() => setYear(year + 1)} disabled={year >= new Date().getFullYear()} aria-label="Later year">
          <Icon name="chevronRight" />
        </Button>
        <a href={`/api/accounting/export.csv?year=${year}`} className={cn(buttonVariants({ variant: 'outline', size: 'sm' }), 'ml-auto')} download>
          <Icon name="download" data-icon="inline-start" /> Export {year} (CSV)
        </a>
      </div>
      <StatGrid>
        <StatCard label="Money in" value={m(data.income_cents)} hint={`Payments received in ${year}`} />
        <StatCard label="Money out" value={m(data.expense_cents)} hint={`Expenses in ${year}`} />
        <StatCard label="Profit" value={formatMoney(data.profit_cents, currency, { compact: true })} tone={data.profit_cents < 0 ? 'danger' : data.profit_cents > 0 ? 'success' : 'default'} hint="Money in less money out" />
        <StatCard label="Customers owe" value={m(data.receivable_cents)} tone={data.overdue_count ? 'warning' : 'default'} hint={data.overdue_count ? `${m(data.overdue_cents)} overdue on ${data.overdue_count} invoice${data.overdue_count === 1 ? '' : 's'}` : 'Nothing overdue'} />
      </StatGrid>

      <section aria-labelledby="by-month" className="rounded-3xl border bg-card p-4">
        <div className="mb-3 flex flex-wrap items-center gap-3">
          <h2 id="by-month" className="font-heading text-sm font-semibold">
            By month
          </h2>
          <span className="flex items-center gap-1 text-xs text-muted-foreground">
            <span className="size-2.5 rounded-sm bg-[var(--c-green)]" /> In
          </span>
          <span className="flex items-center gap-1 text-xs text-muted-foreground">
            <span className="size-2.5 rounded-sm bg-[var(--c-coral)]" /> Out
          </span>
        </div>
        <MonthBars months={data.months} peak={peak} currency={currency} />
        <div className="sr-only">
        <table>
          <caption>Money in and out by month, {year}</caption>
          <thead>
            <tr>
              <th>Month</th>
              <th>In</th>
              <th>Out</th>
              <th>Profit</th>
            </tr>
          </thead>
          <tbody>
            {data.months.map((x) => (
              <tr key={x.month}>
                <td>{x.month}</td>
                <td>{formatMoney(x.income_cents, currency)}</td>
                <td>{formatMoney(x.expense_cents, currency)}</td>
                <td>{formatMoney(x.profit_cents, currency)}</td>
              </tr>
            ))}
          </tbody>
        </table>
        </div>
      </section>

      <div className="grid grid-cols-[minmax(0,1fr)] gap-4 lg:grid-cols-2">
        <section aria-labelledby="owed" className="flex min-w-0 flex-col gap-3 rounded-3xl border bg-card p-4">
          <h2 id="owed" className="font-heading text-sm font-semibold">
            What customers owe, by how late
          </h2>
          {!agingTotal && <p className="text-sm text-muted-foreground">Nothing outstanding.</p>}
          {!!agingTotal &&
            ([
              ['current', 'Not due yet'],
              ['d1_30', '1–30 days late'],
              ['d31_60', '31–60 days late'],
              ['d61_90', '61–90 days late'],
              ['d90_plus', 'Over 90 days late'],
            ] as const).map(([k, label]) => (
              <div key={k} className="flex flex-col gap-1">
                <div className="flex justify-between text-sm">
                  <span>{label}</span>
                  <span className="font-medium tabular-nums">{formatMoney(data.aging[k], currency)}</span>
                </div>
                <div className="h-1.5 overflow-hidden rounded-full bg-muted">
                  <div className={cn('h-full rounded-full', k === 'current' ? 'bg-primary' : 'bg-destructive')} style={{ width: `${(data.aging[k] / agingTotal) * 100}%` }} />
                </div>
              </div>
            ))}
          {!!overdue?.length && (
            <ul className="flex flex-col border-t pt-2">
              {overdue.slice(0, 5).map((i) => (
                <li key={i.id}>
                  <button type="button" onClick={() => onOpen(i.id)} className="flex w-full items-center gap-2 rounded-lg px-1 py-1.5 text-left text-sm hover:bg-muted">
                    <span className="font-medium">{i.number}</span>
                    <span className="min-w-0 flex-1 truncate text-muted-foreground">{i.customer_name}</span>
                    <span className="text-xs whitespace-nowrap text-destructive max-sm:hidden">due {date(i.due_date)}</span>
                    <span className="tabular-nums">{formatMoney(i.balance_cents, currency)}</span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </section>
        <section aria-labelledby="spend" className="flex min-w-0 flex-col gap-3 rounded-3xl border bg-card p-4">
          <h2 id="spend" className="font-heading text-sm font-semibold">
            Where the money went
          </h2>
          {!data.categories.length && <p className="text-sm text-muted-foreground">No expenses in {year}.</p>}
          {data.categories.slice(0, 7).map((c) => (
            <div key={c.category} className="flex flex-col gap-1">
              <div className="flex justify-between text-sm">
                <span>{c.category}</span>
                <span className="font-medium tabular-nums">{formatMoney(c.amount_cents, currency)}</span>
              </div>
              <div className="h-1.5 overflow-hidden rounded-full bg-muted">
                <div className="h-full rounded-full bg-[var(--c-coral)]" style={{ width: `${(c.amount_cents / data.expense_cents) * 100}%` }} />
              </div>
            </div>
          ))}
        </section>
      </div>
      {data.draft_count > 0 && (
        <Callout tone="info">
          {data.draft_count} draft invoice{data.draft_count === 1 ? ' hasn’t' : 's haven’t'} been sent yet.
        </Callout>
      )}
    </div>
  );
}

// ---------- Invoices ----------

function Invoices({ currency, onOpen, onNew }: { currency: string; onOpen: (id: string) => void; onNew: () => void }) {
  const [filter, setFilter] = useState<'all' | 'open' | 'overdue' | 'draft' | 'paid'>('all');
  const { data, error, reload } = useApi<Invoice[]>(`/accounting/invoices${filter === 'all' ? '' : `?state=${filter}`}`);
  useRealtime((e) => e.type === 'accounting.updated' && reload());
  if (error) return <ErrorState error={error} retry={reload} />;
  return (
    <section aria-label="Invoices" className="flex flex-col gap-3">
      <Segmented
        aria-label="Show"
        value={filter}
        onChange={setFilter}
        options={[
          { value: 'all', label: 'All' },
          { value: 'open', label: 'Unpaid' },
          { value: 'overdue', label: 'Overdue' },
          { value: 'draft', label: 'Drafts' },
          { value: 'paid', label: 'Paid' },
        ]}
      />
      {!data && <LoadingRows rows={4} />}
      {data && !data.length && (
        <EmptyState icon="billing" title={filter === 'all' ? 'No invoices yet' : 'Nothing here'} action={filter === 'all' && <Button onClick={onNew}>Create an invoice</Button>}>
          {filter === 'all' ? 'Bill a customer: add what you did or sold, and Küü works out the totals and tracks payment.' : 'No invoices match this filter.'}
        </EmptyState>
      )}
      {!!data?.length && (
        <ul className="flex flex-col divide-y rounded-2xl border bg-card">
          {data.map((i) => (
            <li key={i.id}>
              <button type="button" onClick={() => onOpen(i.id)} className="invoice-row flex w-full flex-wrap items-center gap-x-3 gap-y-1 p-3 text-left hover:bg-muted/50 focus-visible:bg-muted/50 focus-visible:outline-none">
                <span className="w-20 text-sm font-medium tabular-nums">{i.number}</span>
                <span className="min-w-0 flex-1 truncate text-sm">{i.customer_name}</span>
                <StateBadge state={i.state} />
                <span className="w-28 text-xs text-muted-foreground max-sm:order-last max-sm:w-auto">due {date(i.due_date)}</span>
                <span className="w-28 text-right text-sm font-medium tabular-nums">{formatMoney(i.total_cents, currency)}</span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

interface LineDraft {
  key: string;
  description: string;
  quantity: string;
  unit: string;
}
const blankLine = (): LineDraft => ({ key: Math.random().toString(36).slice(2), description: '', quantity: '1', unit: '' });

/** Make or change an invoice: who it's for, what's on it, tax and dates. Totals add up as you type. */
function InvoiceEditor({ currency, invoice, prefill, onDone }: { currency: string; invoice?: InvoiceDetail; prefill?: { dealId?: string; companyId?: string; contactId?: string }; onDone: (inv?: InvoiceDetail) => void }) {
  const act = useAction();
  const { data: companies } = useApi<{ id: string; name: string }[]>('/crm/companies');
  const { data: contacts } = useApi<{ id: string; name: string; company_id: string | null }[]>('/crm/contacts');
  const [companyId, setCompanyId] = useState(invoice?.company_id ?? prefill?.companyId ?? '');
  const [contactId, setContactId] = useState(invoice?.contact_id ?? prefill?.contactId ?? '');
  const [name, setName] = useState(invoice && !invoice.company_id && !invoice.contact_id ? invoice.customer_name : '');
  const [details, setDetails] = useState(invoice?.customer_details ?? '');
  const [issue, setIssue] = useState(invoice?.issue_date ?? today());
  const [due, setDue] = useState(invoice?.due_date ?? (() => {
    const d = new Date(Date.now() + 30 * 86_400_000);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  })());
  const [tax, setTax] = useState(invoice ? String(invoice.tax_percent) : '0');
  const [notes, setNotes] = useState(invoice?.notes ?? '');
  const [lines, setLines] = useState<LineDraft[]>(invoice?.lines.map((l) => ({ key: l.id, description: l.description, quantity: String(l.quantity), unit: centsToInput(l.unit_cents) })) ?? [blankLine()]);
  const parsed = lines.map((l) => ({ description: l.description.trim(), quantity: Number(l.quantity), unitCents: parseMoney(l.unit) }));
  const lineOk = (p: (typeof parsed)[number]) => p.description && Number.isFinite(p.quantity) && p.quantity >= 0 && p.unitCents !== null;
  const taxNum = Number(tax);
  const subtotal = parsed.reduce((n, p) => n + (lineOk(p) ? Math.round(p.quantity * (p.unitCents ?? 0)) : 0), 0);
  const taxCents = Number.isFinite(taxNum) ? Math.round((subtotal * Math.round(taxNum * 100)) / 10_000) : 0;
  const valid = parsed.length > 0 && parsed.every(lineOk) && Number.isFinite(taxNum) && taxNum >= 0 && taxNum <= 100 && (companyId || contactId || name.trim()) && due >= issue;
  const set = (key: string, patch: Partial<LineDraft>) => setLines((ls) => ls.map((l) => (l.key === key ? { ...l, ...patch } : l)));

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!valid) return;
    const body = {
      companyId: companyId || null,
      contactId: contactId || null,
      customerName: name.trim() || undefined,
      customerDetails: details,
      issueDate: issue,
      dueDate: due,
      taxPercent: taxNum,
      notes,
      lines: parsed.map((p) => ({ description: p.description, quantity: p.quantity, unitCents: p.unitCents! })),
      ...(invoice ? {} : { dealId: prefill?.dealId ?? null }),
    };
    const saved = await act(() => (invoice ? api.patch<InvoiceDetail>(`/accounting/invoices/${invoice.id}`, body) : api.post<InvoiceDetail>('/accounting/invoices', body)), invoice ? 'Invoice saved' : 'Invoice created as a draft');
    if (saved) onDone(saved);
  };

  return (
    <form onSubmit={submit} className="flex flex-col gap-4">
      <fieldset className="grid grid-cols-[repeat(auto-fit,minmax(11rem,1fr))] gap-4">
        <legend className="sr-only">Customer</legend>
        <FormField label="Company">
          <Select value={companyId} onValueChange={setCompanyId} placeholder="None" options={(companies ?? []).map((c) => ({ value: c.id, label: c.name }))} />
        </FormField>
        <FormField label="Contact">
          <Select value={contactId} onValueChange={setContactId} placeholder="None" options={(contacts ?? []).filter((c) => !companyId || c.company_id === companyId).map((c) => ({ value: c.id, label: c.name }))} />
        </FormField>
        <FormField label="Or bill to" hint="For a customer who isn’t in the CRM">
          <Input value={name} maxLength={200} onChange={(e) => setName(e.target.value)} placeholder="Customer name" />
        </FormField>
      </fieldset>
      <FormField label="Billing details (optional)" hint="Address, email or tax number, as it should appear on the invoice. Filled in from the CRM if empty.">
        <Textarea rows={2} maxLength={1000} value={details} onChange={(e) => setDetails(e.target.value)} />
      </FormField>
      <div className="grid grid-cols-[repeat(auto-fit,minmax(10rem,1fr))] gap-4">
        <FormField label="Invoice date">
          <DatePicker value={issue} onChange={(v) => v && setIssue(v)} clearable={false} />
        </FormField>
        <FormField label="Due" error={due < issue ? 'Can’t be before the invoice date' : undefined}>
          <DatePicker value={due} onChange={(v) => v && setDue(v)} min={issue} clearable={false} />
        </FormField>
        <FormField label="Tax (%)">
          <Input inputMode="decimal" value={tax} onChange={(e) => setTax(e.target.value)} />
        </FormField>
      </div>

      <fieldset className="flex flex-col gap-2">
        <legend className="mb-1 text-sm font-medium">What’s on the invoice</legend>
        <div className="hidden grid-cols-[minmax(0,1fr)_5rem_8rem_7rem_2rem] gap-2 px-1 text-xs text-muted-foreground sm:grid">
          <span>Description</span>
          <span>Qty</span>
          <span>Price ({currency})</span>
          <span className="text-right">Amount</span>
          <span />
        </div>
        {lines.map((l, i) => {
          const p = parsed[i];
          return (
            <div key={l.key} className="grid grid-cols-[minmax(0,1fr)_5rem] gap-2 rounded-xl border p-2 sm:grid-cols-[minmax(0,1fr)_5rem_8rem_7rem_2rem] sm:rounded-none sm:border-0 sm:p-0">
              <Input aria-label={`Line ${i + 1} description`} className="col-span-2 sm:col-span-1" value={l.description} maxLength={500} onChange={(e) => set(l.key, { description: e.target.value })} placeholder="e.g. Website design" />
              <Input aria-label={`Line ${i + 1} quantity`} inputMode="decimal" value={l.quantity} onChange={(e) => set(l.key, { quantity: e.target.value })} />
              <Input aria-label={`Line ${i + 1} price`} inputMode="decimal" value={l.unit} onChange={(e) => set(l.key, { unit: e.target.value })} placeholder="0.00" aria-invalid={!!l.unit && p.unitCents === null} />
              <span className="flex items-center justify-end text-sm tabular-nums">{lineOk(p) ? formatMoney(Math.round(p.quantity * (p.unitCents ?? 0)), currency) : '—'}</span>
              <Button type="button" size="icon-sm" variant="ghost" aria-label={`Remove line ${i + 1}`} disabled={lines.length === 1} onClick={() => setLines((ls) => ls.filter((x) => x.key !== l.key))}>
                <Icon name="x" />
              </Button>
            </div>
          );
        })}
        <Button type="button" variant="outline" size="sm" className="self-start" onClick={() => setLines((ls) => [...ls, blankLine()])} disabled={lines.length >= 200}>
          <Icon name="plus" data-icon="inline-start" /> Add a line
        </Button>
      </fieldset>
      <dl className="ml-auto grid w-full max-w-xs grid-cols-2 gap-1 text-sm">
        <dt className="text-muted-foreground">Subtotal</dt>
        <dd className="text-right tabular-nums">{formatMoney(subtotal, currency)}</dd>
        <dt className="text-muted-foreground">Tax</dt>
        <dd className="text-right tabular-nums">{formatMoney(taxCents, currency)}</dd>
        <dt className="font-semibold">Total</dt>
        <dd className="text-right font-semibold tabular-nums">{formatMoney(subtotal + taxCents, currency)}</dd>
      </dl>
      <FormField label="Notes (optional)" hint="Payment instructions, thanks, terms.">
        <Textarea rows={2} maxLength={5000} value={notes} onChange={(e) => setNotes(e.target.value)} />
      </FormField>
      <FormActions>
        <Button type="button" variant="outline" onClick={() => onDone()}>
          Cancel
        </Button>
        <Button type="submit" disabled={!valid}>
          {invoice ? 'Save invoice' : 'Save as draft'}
        </Button>
      </FormActions>
    </form>
  );
}

/** One invoice: the document itself (printable), its payments, and what to do next. */
function InvoicePanel({ id, currency, footer, business, onClose }: { id: string; currency: string; footer: string; business: string; onClose: () => void }) {
  const act = useAction();
  const confirm = useConfirm();
  const { data, error, reload } = useApi<InvoiceDetail>(`/accounting/invoices/${id}`);
  const [editing, setEditing] = useState(false);
  const [paying, setPaying] = useState(false);
  useRealtime((e) => e.type === 'accounting.updated' && reload());
  const setStatus = async (status: 'sent' | 'void' | 'draft', done: string) => {
    if (await act(() => api.patch(`/accounting/invoices/${id}`, { status }), done)) reload();
  };
  const print = () => {
    document.body.classList.add('printing-invoice');
    window.print();
    window.setTimeout(() => document.body.classList.remove('printing-invoice'), 500);
  };
  return (
    <SidePanel open onClose={onClose} title={data ? `Invoice ${data.number}` : 'Invoice'} eyebrow="Invoice" aria-label="Invoice" className="data-[side=right]:sm:max-w-2xl">
      {error && <ErrorState error={error} />}
      {!data && !error && <LoadingRows rows={5} />}
      {data && (
        <div className="flex flex-col gap-5">
          <div className="flex flex-wrap items-center gap-2">
            <StateBadge state={data.state} />
            {data.balance_cents > 0 && data.status !== 'draft' && data.status !== 'void' && <span className="text-sm text-muted-foreground">{formatMoney(data.balance_cents, currency)} to pay</span>}
            <div className="ml-auto flex flex-wrap gap-1">
              {data.status === 'draft' && (
                <>
                  <Button size="sm" variant="outline" onClick={() => setEditing(true)}>
                    <Icon name="edit" data-icon="inline-start" /> Edit
                  </Button>
                  <Button size="sm" onClick={() => setStatus('sent', 'Marked as sent')}>
                    <Icon name="send" data-icon="inline-start" /> Mark as sent
                  </Button>
                </>
              )}
              {(data.state === 'sent' || data.state === 'overdue' || data.state === 'partly_paid') && (
                <Button size="sm" onClick={() => setPaying(true)}>
                  <Icon name="billing" data-icon="inline-start" /> Record payment
                </Button>
              )}
              <Button size="sm" variant="outline" onClick={print}>
                <Icon name="download" data-icon="inline-start" /> Print / PDF
              </Button>
            </div>
          </div>
          {data.status === 'draft' && <Callout tone="info">This is a draft. Küü doesn’t email invoices: print or save it as a PDF and send it to your customer, then mark it as sent.</Callout>}

          {/* The invoice as the customer sees it (this is what prints). */}
          <article className="invoice-print flex flex-col gap-5 rounded-2xl border bg-white p-5 text-[#2b2118] shadow-xs" aria-label={`Invoice ${data.number}`}>
            <header className="flex flex-wrap justify-between gap-4">
              <div>
                <p className="text-lg font-semibold">{business}</p>
              </div>
              <div className="text-right">
                <p className="text-2xl font-semibold tracking-tight">INVOICE</p>
                <p className="text-sm">{data.number}</p>
              </div>
            </header>
            <div className="grid gap-4 text-sm sm:grid-cols-2">
              <div>
                <p className="text-xs font-semibold tracking-wide text-[#6b5b4e] uppercase">Bill to</p>
                <p className="font-medium">{data.customer_name}</p>
                <p className="whitespace-pre-line text-[#6b5b4e]">{data.customer_details}</p>
              </div>
              <dl className="grid grid-cols-2 gap-x-3 gap-y-1 sm:justify-self-end">
                <dt className="text-[#6b5b4e]">Issued</dt>
                <dd>{date(data.issue_date)}</dd>
                <dt className="text-[#6b5b4e]">Due</dt>
                <dd>{date(data.due_date)}</dd>
              </dl>
            </div>
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b text-left text-xs text-[#6b5b4e]">
                  <th className="py-2 font-medium">Description</th>
                  <th className="py-2 text-right font-medium">Qty</th>
                  <th className="py-2 text-right font-medium">Price</th>
                  <th className="py-2 text-right font-medium">Amount</th>
                </tr>
              </thead>
              <tbody>
                {data.lines.map((l) => (
                  <tr key={l.id} className="border-b border-dashed">
                    <td className="py-2 pr-2">{l.description}</td>
                    <td className="py-2 text-right tabular-nums">{l.quantity}</td>
                    <td className="py-2 text-right tabular-nums">{formatMoney(l.unit_cents, currency)}</td>
                    <td className="py-2 text-right tabular-nums">{formatMoney(l.amount_cents, currency)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            <dl className="ml-auto grid w-full max-w-60 grid-cols-2 gap-1 text-sm">
              <dt className="text-[#6b5b4e]">Subtotal</dt>
              <dd className="text-right tabular-nums">{formatMoney(data.subtotal_cents, currency)}</dd>
              <dt className="text-[#6b5b4e]">Tax ({data.tax_percent}%)</dt>
              <dd className="text-right tabular-nums">{formatMoney(data.tax_cents, currency)}</dd>
              <dt className="font-semibold">Total</dt>
              <dd className="text-right font-semibold tabular-nums">{formatMoney(data.total_cents, currency)}</dd>
              {data.paid_cents > 0 && (
                <>
                  <dt className="text-[#6b5b4e]">Paid</dt>
                  <dd className="text-right tabular-nums">−{formatMoney(data.paid_cents, currency)}</dd>
                  <dt className="font-semibold">Balance due</dt>
                  <dd className="text-right font-semibold tabular-nums">{formatMoney(data.balance_cents, currency)}</dd>
                </>
              )}
            </dl>
            {data.notes && <p className="text-sm whitespace-pre-line">{data.notes}</p>}
            {footer && <footer className="border-t pt-3 text-xs whitespace-pre-line text-[#6b5b4e]">{footer}</footer>}
          </article>

          <section aria-labelledby="payments-h" className="flex flex-col gap-2">
            <h3 id="payments-h" className="text-sm font-semibold">
              Payments
            </h3>
            {!data.payments.length && <p className="text-sm text-muted-foreground">No payments recorded.</p>}
            <ul className="flex flex-col">
              {data.payments.map((p) => (
                <li key={p.id} className="flex items-center gap-2 py-1 text-sm">
                  <Icon name="check" size={14} className="text-success" />
                  <span>{date(p.paid_on)}</span>
                  <span className="min-w-0 flex-1 truncate text-muted-foreground">{[p.method, p.reference].filter(Boolean).join(' · ')}</span>
                  <span className="tabular-nums">{formatMoney(p.amount_cents, currency)}</span>
                  <Button
                    size="icon-xs"
                    variant="ghost"
                    aria-label="Remove payment"
                    onClick={async () => {
                      if (!(await confirm({ title: 'Remove this payment?', confirmLabel: 'Remove', destructive: true }))) return;
                      if (await act(() => api.del(`/accounting/invoices/${id}/payments/${p.id}`), 'Payment removed')) reload();
                    }}
                  >
                    <Icon name="x" />
                  </Button>
                </li>
              ))}
            </ul>
          </section>

          <div className="flex flex-wrap gap-2 border-t pt-3">
            {data.status === 'draft' && (
              <Button
                size="sm"
                variant="ghost"
                className="text-destructive"
                onClick={async () => {
                  if (!(await confirm({ title: `Delete draft ${data.number}?`, confirmLabel: 'Delete', destructive: true }))) return;
                  if (await act(() => api.del(`/accounting/invoices/${id}`), 'Draft deleted')) onClose();
                }}
              >
                Delete draft
              </Button>
            )}
            {data.status === 'sent' && data.paid_cents === 0 && (
              <>
                <Button size="sm" variant="ghost" onClick={() => setStatus('draft', 'Back to draft')}>
                  Back to draft
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  className="text-destructive"
                  onClick={async () => {
                    if (await confirm({ title: `Void ${data.number}?`, description: 'It stays on record, marked void, and no longer counts as owed.', confirmLabel: 'Void invoice', destructive: true })) await setStatus('void', 'Invoice voided');
                  }}
                >
                  Void
                </Button>
              </>
            )}
          </div>
        </div>
      )}
      <Modal open={editing} onClose={() => setEditing(false)} title={`Edit ${data?.number ?? 'invoice'}`} wide>
        {data && <InvoiceEditor currency={currency} invoice={data} onDone={(inv) => (setEditing(false), inv && reload())} />}
      </Modal>
      <Modal open={paying} onClose={() => setPaying(false)} title="Record a payment">
        {data && <PaymentForm invoice={data} currency={currency} onDone={(ok) => (setPaying(false), ok && reload())} />}
      </Modal>
    </SidePanel>
  );
}

function PaymentForm({ invoice, currency, onDone }: { invoice: InvoiceDetail; currency: string; onDone: (ok: boolean) => void }) {
  const act = useAction();
  const [amount, setAmount] = useState(centsToInput(invoice.balance_cents));
  const [paidOn, setPaidOn] = useState(today());
  const [method, setMethod] = useState('');
  const [reference, setReference] = useState('');
  const cents = parseMoney(amount);
  const tooMuch = cents !== null && cents > invoice.balance_cents;
  return (
    <form
      className="flex flex-col gap-4"
      onSubmit={async (e) => {
        e.preventDefault();
        if (!cents || tooMuch) return;
        onDone(!!(await act(() => api.post(`/accounting/invoices/${invoice.id}/payments`, { amountCents: cents, paidOn, method, reference }), 'Payment recorded')));
      }}
    >
      <div className="grid grid-cols-[repeat(auto-fit,minmax(10rem,1fr))] gap-4">
        <FormField label={`Amount (${currency})`} error={tooMuch ? `More than the ${formatMoney(invoice.balance_cents, currency)} owed` : cents === null && amount ? 'Enter an amount' : undefined}>
          <Input autoFocus inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} />
        </FormField>
        <FormField label="Received on">
          <DatePicker value={paidOn} onChange={(v) => v && setPaidOn(v)} clearable={false} />
        </FormField>
        <FormField label="How">
          <Input value={method} maxLength={60} onChange={(e) => setMethod(e.target.value)} placeholder="Bank, cash, mobile money…" list="payment-methods" />
          <datalist id="payment-methods">
            {['Bank transfer', 'Cash', 'Mobile money', 'Orange Money', 'MTN MoMo', 'Card', 'Cheque'].map((m) => (
              <option key={m} value={m} />
            ))}
          </datalist>
        </FormField>
        <FormField label="Reference">
          <Input value={reference} maxLength={200} onChange={(e) => setReference(e.target.value)} />
        </FormField>
      </div>
      <FormActions>
        <Button type="button" variant="outline" onClick={() => onDone(false)}>
          Cancel
        </Button>
        <Button type="submit" disabled={!cents || tooMuch}>
          Record payment
        </Button>
      </FormActions>
    </form>
  );
}

// ---------- Expenses ----------

function Expenses({ currency, categories, onNew }: { currency: string; categories: string[]; onNew: () => void }) {
  const act = useAction();
  const confirm = useConfirm();
  const [category, setCategory] = useState('');
  const { data, error, reload } = useApi<Expense[]>(`/accounting/expenses${category ? `?category=${encodeURIComponent(category)}` : ''}`);
  const [editing, setEditing] = useState<Expense | null>(null);
  useRealtime((e) => e.type === 'accounting.updated' && reload());
  if (error) return <ErrorState error={error} retry={reload} />;
  const total = (data ?? []).reduce((n, e) => n + e.amount_cents, 0);
  return (
    <section aria-label="Expenses" className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center gap-2">
        <Select aria-label="Category" className="max-w-56" value={category} onValueChange={setCategory} placeholder="All categories" options={categories.map((c) => ({ value: c, label: c }))} />
        {data && <span className="ml-auto text-sm text-muted-foreground">Total {formatMoney(total, currency)}</span>}
      </div>
      {!data && <LoadingRows rows={4} />}
      {data && !data.length && (
        <EmptyState icon="billing" title="No expenses" action={<Button onClick={onNew}>Add an expense</Button>}>
          Record what the business spends to see where the money goes and what’s left as profit.
        </EmptyState>
      )}
      {!!data?.length && (
        <ul className="flex flex-col divide-y rounded-2xl border bg-card">
          {data.map((e) => (
            <li key={e.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 p-3">
              <span className="w-24 text-xs text-muted-foreground">{date(e.spent_on)}</span>
              <span className="flex min-w-0 flex-1 flex-col">
                <span className="truncate text-sm font-medium">{e.vendor || e.description || e.category}</span>
                <span className="truncate text-xs text-muted-foreground">{[e.category, e.description && e.vendor ? e.description : '', e.project?.name].filter(Boolean).join(' · ')}</span>
              </span>
              <span className="text-sm font-medium tabular-nums">{formatMoney(e.amount_cents, currency)}</span>
              <span className="flex gap-0.5">
                <Button size="icon-xs" variant="ghost" aria-label={`Edit expense ${e.vendor || e.category}`} onClick={() => setEditing(e)}>
                  <Icon name="edit" />
                </Button>
                <Button
                  size="icon-xs"
                  variant="ghost"
                  aria-label={`Delete expense ${e.vendor || e.category}`}
                  onClick={async () => {
                    if (!(await confirm({ title: 'Delete this expense?', confirmLabel: 'Delete', destructive: true }))) return;
                    if (await act(() => api.del(`/accounting/expenses/${e.id}`), 'Expense deleted')) reload();
                  }}
                >
                  <Icon name="trash" />
                </Button>
              </span>
            </li>
          ))}
        </ul>
      )}
      <Modal open={!!editing} onClose={() => setEditing(null)} title="Edit expense">
        {editing && <ExpenseForm currency={currency} categories={categories} expense={editing} onDone={() => (setEditing(null), reload())} />}
      </Modal>
    </section>
  );
}

function ExpenseForm({ currency, categories, expense, onDone }: { currency: string; categories: string[]; expense?: Expense; onDone: () => void }) {
  const act = useAction();
  const [spentOn, setSpentOn] = useState(expense?.spent_on ?? today());
  const [vendor, setVendor] = useState(expense?.vendor ?? '');
  const [category, setCategory] = useState(expense?.category ?? 'Other');
  const [description, setDescription] = useState(expense?.description ?? '');
  const [amount, setAmount] = useState(centsToInput(expense?.amount_cents, true));
  const cents = parseMoney(amount);
  return (
    <form
      className="flex flex-col gap-4"
      onSubmit={async (e) => {
        e.preventDefault();
        if (!cents) return;
        const body = { spentOn, vendor, category, description, amountCents: cents };
        if (await act(() => (expense ? api.patch(`/accounting/expenses/${expense.id}`, body) : api.post('/accounting/expenses', body)), expense ? 'Expense saved' : 'Expense added')) onDone();
      }}
    >
      <div className="grid grid-cols-[repeat(auto-fit,minmax(10rem,1fr))] gap-4">
        <FormField label={`Amount (${currency})`} error={amount && !cents ? 'Enter an amount' : undefined}>
          <Input autoFocus inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} placeholder="0.00" />
        </FormField>
        <FormField label="Date">
          <DatePicker value={spentOn} onChange={(v) => v && setSpentOn(v)} clearable={false} />
        </FormField>
        <FormField label="Paid to">
          <Input value={vendor} maxLength={200} onChange={(e) => setVendor(e.target.value)} placeholder="e.g. Landlord" />
        </FormField>
        <FormField label="Category">
          <Select value={category} onValueChange={setCategory} options={categories.map((c) => ({ value: c, label: c }))} />
        </FormField>
      </div>
      <FormField label="What for (optional)">
        <Input value={description} maxLength={1000} onChange={(e) => setDescription(e.target.value)} />
      </FormField>
      <FormActions>
        <Button type="button" variant="outline" onClick={onDone}>
          Cancel
        </Button>
        <Button type="submit" disabled={!cents}>
          {expense ? 'Save' : 'Add expense'}
        </Button>
      </FormActions>
    </form>
  );
}

// ---------- Settings ----------

function SettingsForm({ settings, onSaved }: { settings: Settings; onSaved: () => void }) {
  const act = useAction();
  const { me, setMe } = useSession();
  const [currency, setCurrency] = useState(settings.currency);
  const [footer, setFooter] = useState(settings.invoice_footer);
  useEffect(() => {
    setCurrency(settings.currency);
    setFooter(settings.invoice_footer);
  }, [settings]);
  return (
    <form
      className="flex max-w-xl flex-col gap-4"
      onSubmit={async (e) => {
        e.preventDefault();
        if (await act(() => api.patch('/accounting/settings', { currency, invoiceFooter: footer }), 'Accounting settings saved')) {
          setMe({ ...me!, workspace: { ...me!.workspace, currency } });
          onSaved();
        }
      }}
    >
      <FormField label="Currency" hint="Used for invoices, expenses, reports and deal values. Changing it doesn’t convert amounts already entered.">
        <Select value={currency} onValueChange={setCurrency} options={settings.currencies.map((c) => ({ value: c, label: c === 'LRD' ? 'LRD — Liberian dollar' : c === 'USD' ? 'USD — US dollar' : c }))} />
      </FormField>
      <FormField label="Invoice footer" hint="Bank details, mobile money number, tax ID — printed at the bottom of every invoice.">
        <Textarea rows={4} maxLength={2000} value={footer} onChange={(e) => setFooter(e.target.value)} />
      </FormField>
      <FormActions className="justify-start">
        <Button type="submit">Save settings</Button>
      </FormActions>
    </form>
  );
}

/** Money in and out for each month: bars that grow in, the current month marked, exact figures on hover or tap. */
function MonthBars({ months, peak, currency }: { months: { month: string; income_cents: number; expense_cents: number; profit_cents: number }[]; peak: number; currency: string }) {
  const [hover, setHover] = useState<number | null>(null);
  const thisMonth = new Date().toISOString().slice(0, 7);
  const label = (m: string, style: 'narrow' | 'long') => new Date(`${m}-01T00:00:00`).toLocaleDateString(undefined, { month: style });
  return (
    // The figures are in the table below for screen readers; this is the picture of them.
    <div className="relative grid h-44 grid-cols-12 items-end gap-1 sm:gap-2" aria-hidden="true" onPointerLeave={() => setHover(null)}>
      {months.map((x, i) => {
        const active = hover === i;
        return (
          <div
            key={x.month}
            className={cn('relative flex h-full cursor-default flex-col justify-end gap-1 rounded-lg transition-colors', active && 'bg-muted/60')}
            onPointerEnter={(e) => e.pointerType === 'mouse' && setHover(i)}
            onClick={() => setHover(active ? null : i)}
          >
            <div className="flex flex-1 items-end justify-center gap-0.5">
              <span className="bar-grow w-1/2 max-w-4 rounded-t bg-[var(--c-green)]" style={{ height: `${(x.income_cents / peak) * 100}%`, animationDelay: `${i * 35}ms` }} />
              <span className="bar-grow w-1/2 max-w-4 rounded-t bg-[var(--c-coral)]" style={{ height: `${(x.expense_cents / peak) * 100}%`, animationDelay: `${i * 35 + 60}ms` }} />
            </div>
            <span className={cn('text-center text-[10px] text-muted-foreground', x.month === thisMonth && 'font-semibold text-foreground')}>{label(x.month, 'narrow')}</span>
            {active && (
              <div
                className={cn(
                  'pointer-events-none absolute top-0 z-10 w-40 rounded-xl border bg-popover p-2.5 text-xs text-popover-foreground shadow-lg [animation:pop-up_0.15s_var(--ease-out)]',
                  i < 3 ? 'left-0' : i > 8 ? 'right-0' : 'left-1/2 -translate-x-1/2',
                )}
              >
                <p className="mb-1 font-semibold">{label(x.month, 'long')}</p>
                <p className="flex justify-between gap-2"><span className="text-muted-foreground">In</span><span className="tabular-nums">{formatMoney(x.income_cents, currency)}</span></p>
                <p className="flex justify-between gap-2"><span className="text-muted-foreground">Out</span><span className="tabular-nums">{formatMoney(x.expense_cents, currency)}</span></p>
                <p className="mt-1 flex justify-between gap-2 border-t pt-1 font-medium"><span>Profit</span><span className={cn('tabular-nums', x.profit_cents < 0 ? 'text-destructive' : 'text-success')}>{formatMoney(x.profit_cents, currency)}</span></p>
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}
