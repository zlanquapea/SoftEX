import { useEffect, useMemo, useRef, useState, type DragEvent, type FormEvent } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { api } from '../api';
import { Avatar } from '../components/Avatar';
import { Icon } from '../components/Icon';
import { timeAgo } from '../format';
import { useApi, useRealtime } from '../hooks';
import { centsToInput, formatMoney, parseMoney } from '../money';
import { burstFrom } from '../motion';
import { usePeople, useSession } from '../session';
import {
  DatePicker,
  EmptyState,
  ErrorState,
  FormActions,
  FormField,
  LoadingRows,
  Modal,
  Page,
  PageHeader,
  SearchField,
  Segmented,
  Select,
  SidePanel,
  StatCard,
  StatGrid,
  TabBar,
  useAction,
  useConfirm,
} from '@/components/kit';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { cn } from '@/lib/utils';

// ---------- Types ----------

type Stage = 'lead' | 'qualified' | 'proposal' | 'negotiation' | 'won' | 'lost';
type Ref = { id: string; name: string; color?: string };
export interface Deal {
  id: string;
  title: string;
  stage: Stage;
  value_cents: number;
  expected_close: string | null;
  lost_reason: string;
  closed_at: string | null;
  company: Ref | null;
  contact: (Ref & { email?: string }) | null;
  owner: Ref | null;
  created_at: string;
  updated_at: string;
}
interface Activity {
  id: string;
  kind: 'note' | 'call' | 'email' | 'meeting' | 'stage';
  body: string;
  created_at: string;
  user: Ref;
}
interface Company {
  id: string;
  name: string;
  website: string;
  industry: string;
  phone: string;
  address: string;
  notes: string;
  owner?: Ref | null;
  contact_count?: number;
  open_value_cents?: number;
}
interface Contact {
  id: string;
  name: string;
  email: string;
  phone: string;
  title: string;
  notes: string;
  company_id: string | null;
  company?: Ref | null;
  owner?: Ref | null;
}
interface Summary {
  stages: { stage: Stage; count: number; value_cents: number }[];
  open_count: number;
  open_value_cents: number;
  forecast_cents: number;
  won_this_month: { count: number; value_cents: number };
  lost_this_month: { count: number; value_cents: number };
  contacts: number;
  companies: number;
}

export const STAGES: { id: Stage; label: string; color: string }[] = [
  { id: 'lead', label: 'Lead', color: 'sky' },
  { id: 'qualified', label: 'Qualified', color: 'blue' },
  { id: 'proposal', label: 'Proposal', color: 'purple' },
  { id: 'negotiation', label: 'Negotiation', color: 'gold' },
  { id: 'won', label: 'Won', color: 'green' },
  { id: 'lost', label: 'Lost', color: 'coral' },
];
const stageLabel = (s: Stage) => STAGES.find((x) => x.id === s)?.label ?? s;
const KINDS = [
  { value: 'note', label: 'Note', icon: 'edit' },
  { value: 'call', label: 'Call', icon: 'chat' },
  { value: 'email', label: 'Email', icon: 'send' },
  { value: 'meeting', label: 'Meeting', icon: 'video' },
] as const;
const KIND_ICON: Record<string, string> = { note: 'edit', call: 'chat', email: 'send', meeting: 'video', stage: 'arrow' };

function useCurrency() {
  const { me } = useSession();
  return me!.workspace.currency ?? 'USD';
}

// ---------- Page ----------

type Tab = 'pipeline' | 'contacts' | 'companies';

/** The CRM: a deal pipeline, the people and companies you sell to, and everything that happened with them. */
export function Crm() {
  const [params, setParams] = useSearchParams();
  const tab = (params.get('tab') as Tab | null) ?? 'pipeline';
  const currency = useCurrency();
  const { data: summary, reload: reloadSummary } = useApi<Summary>('/crm/summary');
  const [creating, setCreating] = useState<'deal' | 'contact' | 'company' | null>(null);
  useRealtime((e) => e.type === 'crm.updated' && reloadSummary());
  const open = (key: 'deal' | 'contact' | 'company', id: string | null) => {
    const next = new URLSearchParams(params);
    for (const k of ['deal', 'contact', 'company']) next.delete(k);
    if (id) next.set(key, id);
    setParams(next);
  };
  const setTab = (t: Tab) => setParams(t === 'pipeline' ? {} : { tab: t });
  const money = (c: number) => formatMoney(c, currency, { compact: true });

  return (
    <Page width="full" className="max-w-7xl">
      <PageHeader
        title="CRM"
        description="Your pipeline, the people and companies you work with, and every call, email and meeting with them."
        actions={
          <>
            <Button variant="outline" onClick={() => setCreating(tab === 'companies' ? 'company' : 'contact')}>
              <Icon name="plus" data-icon="inline-start" /> {tab === 'companies' ? 'Company' : 'Contact'}
            </Button>
            <Button onClick={() => setCreating('deal')}>
              <Icon name="plus" data-icon="inline-start" /> New deal
            </Button>
          </>
        }
      />
      {summary && (
        <StatGrid>
          <StatCard label="Open pipeline" value={money(summary.open_value_cents)} hint={`${summary.open_count} open deal${summary.open_count === 1 ? '' : 's'}`} />
          <StatCard label="Weighted forecast" value={money(summary.forecast_cents)} hint="Value × chance of closing at each stage" />
          <StatCard label="Won this month" value={money(summary.won_this_month.value_cents)} hint={`${summary.won_this_month.count} deal${summary.won_this_month.count === 1 ? '' : 's'}`} tone={summary.won_this_month.count ? 'success' : 'default'} />
          <StatCard label="Contacts" value={summary.contacts} hint={`${summary.companies} compan${summary.companies === 1 ? 'y' : 'ies'}`} />
        </StatGrid>
      )}
      <TabBar
        aria-label="CRM"
        value={tab}
        onChange={setTab}
        tabs={[
          { id: 'pipeline', label: 'Pipeline', count: summary?.open_count },
          { id: 'contacts', label: 'Contacts', count: summary?.contacts },
          { id: 'companies', label: 'Companies', count: summary?.companies },
        ]}
      />
      {tab === 'pipeline' && <Pipeline currency={currency} onOpen={(id) => open('deal', id)} />}
      {tab === 'contacts' && <ContactList onOpen={(id) => open('contact', id)} onNew={() => setCreating('contact')} />}
      {tab === 'companies' && <CompanyList currency={currency} onOpen={(id) => open('company', id)} onNew={() => setCreating('company')} />}

      <Modal open={creating === 'deal'} onClose={() => setCreating(null)} title="New deal">
        <DealForm currency={currency} onDone={(d) => (setCreating(null), d && open('deal', d.id))} />
      </Modal>
      <Modal open={creating === 'contact'} onClose={() => setCreating(null)} title="New contact">
        <ContactForm onDone={(c) => (setCreating(null), c && open('contact', c.id))} />
      </Modal>
      <Modal open={creating === 'company'} onClose={() => setCreating(null)} title="New company">
        <CompanyForm onDone={(c) => (setCreating(null), c && open('company', c.id))} />
      </Modal>

      {params.get('deal') && <DealPanel id={params.get('deal')!} currency={currency} onClose={() => open('deal', null)} onOpen={open} />}
      {params.get('contact') && <ContactPanel id={params.get('contact')!} currency={currency} onClose={() => open('contact', null)} onOpen={open} />}
      {params.get('company') && <CompanyPanel id={params.get('company')!} currency={currency} onClose={() => open('company', null)} onOpen={open} />}
    </Page>
  );
}

// ---------- Pipeline ----------

function Pipeline({ currency, onOpen }: { currency: string; onOpen: (id: string) => void }) {
  const act = useAction();
  const [mine, setMine] = useState<'all' | 'me'>('all');
  const [q, setQ] = useState('');
  const { data: deals, error, reload } = useApi<Deal[]>(`/crm/deals${mine === 'me' ? '?ownerId=me' : ''}`);
  const [list, setList] = useState<Deal[] | null>(null);
  const [over, setOver] = useState<Stage | null>(null);
  const [dragging, setDragging] = useState<string | null>(null);
  const [landed, setLanded] = useState<string | null>(null);
  useEffect(() => setList(deals ?? null), [deals]);
  // A deal moved from the keyboard keeps focus, even when the board re-renders with fresh data.
  const refocus = useRef<{ id: string; until: number } | null>(null);
  useEffect(() => {
    const r = refocus.current;
    if (!r || Date.now() > r.until) return;
    const card = document.querySelector<HTMLElement>(`[data-deal="${r.id}"]`);
    if (card && document.activeElement !== card && (!document.activeElement || document.activeElement === document.body)) card.focus();
  });
  useRealtime((e) => e.type === 'crm.updated' && reload());
  const shown = (list ?? []).filter((d) => !q || `${d.title} ${d.company?.name ?? ''} ${d.contact?.name ?? ''}`.toLowerCase().includes(q.toLowerCase()));

  const move = async (id: string, stage: Stage, focusAfter = false) => {
    const deal = list?.find((d) => d.id === id);
    if (!deal || deal.stage === stage) return;
    setList((l) => l!.map((d) => (d.id === id ? { ...d, stage } : d)));
    setLanded(id);
    // Once the card has moved column: keep focus on it, and celebrate a win.
    if (focusAfter) refocus.current = { id, until: Date.now() + 3000 };
    requestAnimationFrame(() => {
      const card = document.querySelector<HTMLElement>(`[data-deal="${id}"]`);
      if (card && focusAfter) card.focus();
      if (card && stage === 'won') burstFrom(card, 28);
    });
    if (!(await act(() => api.patch(`/crm/deals/${id}`, { stage }), `Moved to ${stageLabel(stage)}`))) reload();
  };

  if (error) return <ErrorState error={error} retry={reload} />;
  return (
    <section aria-label="Pipeline" className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center gap-2">
        <SearchField value={q} onChange={setQ} placeholder="Find a deal" />
        <Segmented aria-label="Whose deals" value={mine} onChange={setMine} options={[{ value: 'all', label: 'Everyone' }, { value: 'me', label: 'Mine' }]} />
        <p className="ml-auto text-xs text-muted-foreground max-sm:hidden">
          Drag a deal to another stage, or press <kbd className="rounded border bg-background px-1 font-mono text-foreground">Alt</kbd> + <kbd className="rounded border bg-background px-1 font-mono text-foreground">←</kbd>/<kbd className="rounded border bg-background px-1 font-mono text-foreground">→</kbd> on a deal.
        </p>
      </div>
      {!list && <LoadingRows rows={3} />}
      {list && (
        <div className="-mx-4 overflow-x-auto px-4 pb-2 md:-mx-8 md:px-8" tabIndex={0} aria-label="Stages">
          <ol className="grid auto-cols-[minmax(15rem,1fr)] grid-flow-col gap-3">
            {STAGES.map((s) => {
              const inStage = shown.filter((d) => d.stage === s.id);
              const total = inStage.reduce((n, d) => n + d.value_cents, 0);
              return (
                <li
                  key={s.id}
                  aria-label={`${s.label}: ${inStage.length} deal${inStage.length === 1 ? '' : 's'}, ${formatMoney(total, currency)}`}
                  className={cn('flex min-h-48 flex-col gap-2 rounded-2xl border bg-muted/30 p-2 transition-colors', over === s.id && 'border-primary bg-accent/50')}
                  onDragOver={(e) => {
                    if (!dragging) return;
                    e.preventDefault();
                    e.dataTransfer.dropEffect = 'move';
                    setOver(s.id);
                  }}
                  onDragLeave={(e) => {
                    if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;
                    setOver((o) => (o === s.id ? null : o));
                  }}
                  onDrop={(e: DragEvent) => {
                    e.preventDefault();
                    setOver(null);
                    setDragging(null);
                    const id = e.dataTransfer.getData('text/deal');
                    if (id) void move(id, s.id);
                  }}
                >
                  <header className="flex items-center gap-2 px-1 pt-1">
                    <span className="size-2.5 rounded-full" style={{ background: `var(--c-${s.color})` }} aria-hidden="true" />
                    <h3 className="text-sm font-semibold">{s.label}</h3>
                    <span className="text-xs text-muted-foreground">{inStage.length}</span>
                    <span className="ml-auto text-xs font-medium tabular-nums text-muted-foreground">{formatMoney(total, currency, { compact: true })}</span>
                  </header>
                  <ul className="flex flex-col gap-2">
                    {inStage.map((d) => (
                      <li key={d.id}>
                        <button
                          type="button"
                          draggable
                          data-deal={d.id}
                          aria-keyshortcuts="Alt+ArrowLeft Alt+ArrowRight"
                          onDragStart={(e) => {
                            e.dataTransfer.setData('text/deal', d.id);
                            e.dataTransfer.effectAllowed = 'move';
                            setDragging(d.id);
                          }}
                          onDragEnd={() => (setDragging(null), setOver(null))}
                          onAnimationEnd={() => landed === d.id && setLanded(null)}
                          onKeyDown={(e) => {
                            if (!e.altKey || (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight')) return;
                            e.preventDefault();
                            const i = STAGES.findIndex((x) => x.id === s.id) + (e.key === 'ArrowRight' ? 1 : -1);
                            if (STAGES[i]) void move(d.id, STAGES[i].id, true);
                          }}
                          onClick={() => onOpen(d.id)}
                          className={cn(
                            'deal-card flex w-full flex-col gap-1.5 rounded-xl border bg-card p-3 text-left shadow-xs transition-shadow hover:shadow-md focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none',
                            dragging === d.id && 'is-dragging',
                            landed === d.id && 'is-landed',
                          )}
                        >
                          <span className="text-sm font-medium">{d.title}</span>
                          {(d.company || d.contact) && <span className="truncate text-xs text-muted-foreground">{[d.company?.name, d.contact?.name].filter(Boolean).join(' · ')}</span>}
                          <span className="flex items-center gap-2 text-xs">
                            <strong className="font-semibold tabular-nums">{formatMoney(d.value_cents, currency)}</strong>
                            {d.expected_close && s.id !== 'won' && s.id !== 'lost' && (
                              <span className={cn('text-muted-foreground', d.expected_close < new Date().toISOString().slice(0, 10) && 'text-destructive')}>
                                · closes {new Date(`${d.expected_close}T00:00:00`).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })}
                              </span>
                            )}
                            {d.owner && <Avatar user={d.owner} size="xs" className="ml-auto" />}
                          </span>
                        </button>
                      </li>
                    ))}
                  </ul>
                  {over === s.id && dragging && list.find((d) => d.id === dragging)?.stage !== s.id && (
                    <div className="deal-drop-slot rounded-xl border-2 border-dashed border-primary/50 bg-primary/5 py-5 text-center text-xs font-medium text-primary" aria-hidden="true">
                      Drop to move to {s.label}
                    </div>
                  )}
                  {!inStage.length && !(over === s.id && dragging) && <p className="px-1 py-4 text-center text-xs text-muted-foreground">No deals here</p>}
                </li>
              );
            })}
          </ol>
        </div>
      )}
      {list && !list.length && (
        <EmptyState icon="target" title="Your pipeline is empty">
          Add a deal for each opportunity: who it’s with, what it’s worth, and when you expect to close.
        </EmptyState>
      )}
    </section>
  );
}

// ---------- Lists ----------

function ContactList({ onOpen, onNew }: { onOpen: (id: string) => void; onNew: () => void }) {
  const [q, setQ] = useState('');
  const { data, error, reload } = useApi<Contact[]>(`/crm/contacts${q ? `?q=${encodeURIComponent(q)}` : ''}`);
  useRealtime((e) => e.type === 'crm.updated' && reload());
  if (error) return <ErrorState error={error} retry={reload} />;
  return (
    <section aria-label="Contacts" className="flex flex-col gap-3">
      <SearchField value={q} onChange={setQ} placeholder="Search by name, email or phone" />
      {!data && <LoadingRows rows={4} />}
      {data && !data.length && (
        <EmptyState icon="users" title={q ? 'No contacts match' : 'No contacts yet'} action={!q && <Button onClick={onNew}>Add a contact</Button>}>
          {q ? 'Try another name, email or phone number.' : 'Keep the people you sell to and work with in one place.'}
        </EmptyState>
      )}
      {!!data?.length && (
        <ul className="flex flex-col divide-y rounded-2xl border bg-card">
          {data.map((c) => (
            <li key={c.id}>
              <button type="button" onClick={() => onOpen(c.id)} className="flex w-full items-center gap-3 p-3 text-left hover:bg-muted/50 focus-visible:bg-muted/50 focus-visible:outline-none">
                <Avatar user={{ name: c.name, color: 'sky' }} size="md" />
                <span className="flex min-w-0 flex-1 flex-col">
                  <span className="truncate text-sm font-medium">{c.name}</span>
                  <span className="truncate text-xs text-muted-foreground">{[c.title, c.company?.name].filter(Boolean).join(' · ') || 'No company'}</span>
                </span>
                <span className="hidden min-w-0 flex-col text-right text-xs text-muted-foreground sm:flex">
                  <span className="truncate">{c.email}</span>
                  <span className="truncate">{c.phone}</span>
                </span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

function CompanyList({ currency, onOpen, onNew }: { currency: string; onOpen: (id: string) => void; onNew: () => void }) {
  const [q, setQ] = useState('');
  const { data, error, reload } = useApi<Company[]>(`/crm/companies${q ? `?q=${encodeURIComponent(q)}` : ''}`);
  useRealtime((e) => e.type === 'crm.updated' && reload());
  if (error) return <ErrorState error={error} retry={reload} />;
  return (
    <section aria-label="Companies" className="flex flex-col gap-3">
      <SearchField value={q} onChange={setQ} placeholder="Search companies" />
      {!data && <LoadingRows rows={4} />}
      {data && !data.length && (
        <EmptyState icon="folder" title={q ? 'No companies match' : 'No companies yet'} action={!q && <Button onClick={onNew}>Add a company</Button>}>
          {q ? 'Try another name or industry.' : 'Add the organisations you sell to, with their people and deals.'}
        </EmptyState>
      )}
      {!!data?.length && (
        <ul className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
          {data.map((c) => (
            <li key={c.id}>
              <button type="button" onClick={() => onOpen(c.id)} className="flex w-full flex-col gap-1 rounded-2xl border bg-card p-4 text-left shadow-xs hover:shadow-md focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none">
                <span className="font-medium">{c.name}</span>
                <span className="text-xs text-muted-foreground">{c.industry || 'No industry'}</span>
                <span className="mt-1 flex flex-wrap gap-x-3 text-xs">
                  <span>
                    {c.contact_count ?? 0} contact{c.contact_count === 1 ? '' : 's'}
                  </span>
                  {!!c.open_value_cents && <span className="font-medium">{formatMoney(c.open_value_cents, currency, { compact: true })} open</span>}
                </span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

// ---------- Forms ----------

function useCrmOptions() {
  const { data: companies } = useApi<Company[]>('/crm/companies');
  const { data: contacts } = useApi<Contact[]>('/crm/contacts');
  return { companies: companies ?? [], contacts: contacts ?? [] };
}

function DealForm({ currency, deal, onDone }: { currency: string; deal?: Deal; onDone: (d?: Deal) => void }) {
  const { me } = useSession();
  const people = usePeople();
  const act = useAction();
  const { companies, contacts } = useCrmOptions();
  const [title, setTitle] = useState(deal?.title ?? '');
  const [value, setValue] = useState(centsToInput(deal?.value_cents, true));
  const [companyId, setCompanyId] = useState(deal?.company?.id ?? '');
  const [contactId, setContactId] = useState(deal?.contact?.id ?? '');
  const [ownerId, setOwnerId] = useState(deal?.owner?.id ?? me!.user.id);
  const [stage, setStage] = useState<Stage>(deal?.stage ?? 'lead');
  const [close, setClose] = useState(deal?.expected_close ?? '');
  const cents = value ? parseMoney(value) : 0;
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (cents === null) return;
    const body = { title, valueCents: cents, companyId: companyId || null, contactId: contactId || null, ownerId: ownerId || null, stage, expectedClose: close || null };
    const saved = await act(() => (deal ? api.patch<Deal>(`/crm/deals/${deal.id}`, body) : api.post<Deal>('/crm/deals', body)), deal ? 'Deal saved' : 'Deal added');
    if (saved) onDone(saved);
  };
  const companyContacts = companyId ? contacts.filter((c) => c.company_id === companyId) : contacts;
  return (
    <form onSubmit={submit} className="flex flex-col gap-4">
      <FormField label="What’s the deal?">
        <Input autoFocus required maxLength={200} value={title} onChange={(e) => setTitle(e.target.value)} placeholder="e.g. 200 staff laptops" />
      </FormField>
      <div className="grid grid-cols-[repeat(auto-fit,minmax(11rem,1fr))] gap-4">
        <FormField label={`Value (${currency})`} error={cents === null ? 'Enter an amount, like 1250.00' : undefined}>
          <Input inputMode="decimal" value={value} onChange={(e) => setValue(e.target.value)} placeholder="0.00" />
        </FormField>
        <FormField label="Stage">
          <Select value={stage} onValueChange={(v) => setStage(v as Stage)} options={STAGES.map((s) => ({ value: s.id, label: s.label }))} />
        </FormField>
        <FormField label="Company">
          <Select value={companyId} onValueChange={(v) => (setCompanyId(v), contactId && v && !contacts.find((c) => c.id === contactId && c.company_id === v) && setContactId(''))} placeholder="None" options={companies.map((c) => ({ value: c.id, label: c.name }))} />
        </FormField>
        <FormField label="Contact">
          <Select value={contactId} onValueChange={setContactId} placeholder="None" options={companyContacts.map((c) => ({ value: c.id, label: c.name }))} />
        </FormField>
        <FormField label="Owner">
          <Select value={ownerId} onValueChange={setOwnerId} placeholder="Nobody" options={people.filter((p) => p.role !== 'guest').map((p) => ({ value: p.id, label: p.id === me!.user.id ? `${p.name} (me)` : p.name }))} />
        </FormField>
        <FormField label="Expected to close">
          <DatePicker value={close} onChange={(v) => setClose(v ?? '')} placeholder="No date" />
        </FormField>
      </div>
      <FormActions>
        <Button type="button" variant="outline" onClick={() => onDone()}>
          Cancel
        </Button>
        <Button type="submit" disabled={!title.trim() || cents === null}>
          {deal ? 'Save deal' : 'Add deal'}
        </Button>
      </FormActions>
    </form>
  );
}

function ContactForm({ contact, defaultCompany, onDone }: { contact?: Contact; defaultCompany?: string; onDone: (c?: Contact) => void }) {
  const act = useAction();
  const { companies } = useCrmOptions();
  const [f, setF] = useState({
    name: contact?.name ?? '',
    title: contact?.title ?? '',
    email: contact?.email ?? '',
    phone: contact?.phone ?? '',
    companyId: contact?.company_id ?? defaultCompany ?? '',
    notes: contact?.notes ?? '',
  });
  const set = (k: keyof typeof f) => (v: string) => setF({ ...f, [k]: v });
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const body = { ...f, companyId: f.companyId || null };
    const saved = await act(() => (contact ? api.patch<Contact>(`/crm/contacts/${contact.id}`, body) : api.post<Contact>('/crm/contacts', body)), contact ? 'Contact saved' : 'Contact added');
    if (saved) onDone(saved);
  };
  return (
    <form onSubmit={submit} className="flex flex-col gap-4">
      <div className="grid grid-cols-[repeat(auto-fit,minmax(11rem,1fr))] gap-4">
        <FormField label="Name">
          <Input autoFocus required maxLength={200} value={f.name} onChange={(e) => set('name')(e.target.value)} />
        </FormField>
        <FormField label="Job title">
          <Input maxLength={120} value={f.title} onChange={(e) => set('title')(e.target.value)} />
        </FormField>
        <FormField label="Email">
          <Input type="email" maxLength={320} value={f.email} onChange={(e) => set('email')(e.target.value)} />
        </FormField>
        <FormField label="Phone">
          <Input type="tel" maxLength={60} value={f.phone} onChange={(e) => set('phone')(e.target.value)} />
        </FormField>
        <FormField label="Company">
          <Select value={f.companyId} onValueChange={set('companyId')} placeholder="None" options={companies.map((c) => ({ value: c.id, label: c.name }))} />
        </FormField>
      </div>
      <FormField label="Notes">
        <Textarea rows={3} value={f.notes} onChange={(e) => set('notes')(e.target.value)} />
      </FormField>
      <FormActions>
        <Button type="button" variant="outline" onClick={() => onDone()}>
          Cancel
        </Button>
        <Button type="submit" disabled={!f.name.trim()}>
          {contact ? 'Save contact' : 'Add contact'}
        </Button>
      </FormActions>
    </form>
  );
}

function CompanyForm({ company, onDone }: { company?: Company; onDone: (c?: Company) => void }) {
  const act = useAction();
  const [f, setF] = useState({
    name: company?.name ?? '',
    industry: company?.industry ?? '',
    website: company?.website ?? '',
    phone: company?.phone ?? '',
    address: company?.address ?? '',
    notes: company?.notes ?? '',
  });
  const set = (k: keyof typeof f) => (v: string) => setF({ ...f, [k]: v });
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const saved = await act(() => (company ? api.patch<Company>(`/crm/companies/${company.id}`, f) : api.post<Company>('/crm/companies', f)), company ? 'Company saved' : 'Company added');
    if (saved) onDone(saved);
  };
  return (
    <form onSubmit={submit} className="flex flex-col gap-4">
      <div className="grid grid-cols-[repeat(auto-fit,minmax(11rem,1fr))] gap-4">
        <FormField label="Name">
          <Input autoFocus required maxLength={200} value={f.name} onChange={(e) => set('name')(e.target.value)} />
        </FormField>
        <FormField label="Industry">
          <Input maxLength={100} value={f.industry} onChange={(e) => set('industry')(e.target.value)} />
        </FormField>
        <FormField label="Website">
          <Input type="url" maxLength={300} value={f.website} onChange={(e) => set('website')(e.target.value)} placeholder="https://" />
        </FormField>
        <FormField label="Phone">
          <Input type="tel" maxLength={60} value={f.phone} onChange={(e) => set('phone')(e.target.value)} />
        </FormField>
      </div>
      <FormField label="Address">
        <Textarea rows={2} maxLength={500} value={f.address} onChange={(e) => set('address')(e.target.value)} />
      </FormField>
      <FormField label="Notes">
        <Textarea rows={3} value={f.notes} onChange={(e) => set('notes')(e.target.value)} />
      </FormField>
      <FormActions>
        <Button type="button" variant="outline" onClick={() => onDone()}>
          Cancel
        </Button>
        <Button type="submit" disabled={!f.name.trim()}>
          {company ? 'Save company' : 'Add company'}
        </Button>
      </FormActions>
    </form>
  );
}

// ---------- Activity ----------

/** What happened with a deal, contact or company, newest first, and a box to log a call, email, meeting or note. */
function ActivityLog({ target, activities, onLogged }: { target: { dealId?: string; contactId?: string; companyId?: string }; activities: Activity[]; onLogged: () => void }) {
  const act = useAction();
  const [kind, setKind] = useState<'note' | 'call' | 'email' | 'meeting'>('call');
  const [body, setBody] = useState('');
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (await act(() => api.post('/crm/activities', { ...target, kind, body }), 'Logged')) {
      setBody('');
      onLogged();
    }
  };
  return (
    <section aria-labelledby="activity-h" className="flex flex-col gap-3">
      <h3 id="activity-h" className="text-sm font-semibold">
        Activity
      </h3>
      <form onSubmit={submit} className="flex flex-col gap-2 rounded-2xl border bg-muted/30 p-3">
        <Segmented aria-label="What happened" value={kind} onChange={setKind} options={KINDS.map((k) => ({ value: k.value, label: k.label }))} />
        <Textarea rows={2} value={body} onChange={(e) => setBody(e.target.value)} placeholder={kind === 'note' ? 'Write a note' : `What happened on the ${kind}?`} aria-label="What happened" />
        <Button type="submit" size="sm" className="self-end" disabled={!body.trim()}>
          Log {KINDS.find((k) => k.value === kind)!.label.toLowerCase()}
        </Button>
      </form>
      {!activities.length && <p className="text-sm text-muted-foreground">Nothing logged yet.</p>}
      <ol className="flex flex-col gap-3">
        {activities.map((a) => (
          <li key={a.id} className="flex gap-3">
            <span className={cn('mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-full', a.kind === 'stage' ? 'bg-muted text-muted-foreground' : 'bg-accent text-accent-foreground')} aria-hidden="true">
              <Icon name={KIND_ICON[a.kind]} size={13} />
            </span>
            <div className="flex min-w-0 flex-col">
              <span className="text-xs text-muted-foreground">
                <strong className="font-medium text-foreground">{a.user.name}</strong> · {a.kind === 'stage' ? 'stage' : a.kind} · {timeAgo(a.created_at)}
              </span>
              <p className="text-sm whitespace-pre-wrap break-words">{a.body}</p>
            </div>
          </li>
        ))}
      </ol>
    </section>
  );
}

const Field = ({ label, children }: { label: string; children: React.ReactNode }) => (
  <div className="flex flex-col gap-0.5">
    <dt className="text-xs text-muted-foreground">{label}</dt>
    <dd className="text-sm break-words">{children || <span className="text-muted-foreground">—</span>}</dd>
  </div>
);

// ---------- Detail panels ----------

type Opener = (key: 'deal' | 'contact' | 'company', id: string | null) => void;

function DealPanel({ id, currency, onClose, onOpen }: { id: string; currency: string; onClose: () => void; onOpen: Opener }) {
  const { can } = useSession();
  const act = useAction();
  const confirm = useConfirm();
  const { data, error, reload } = useApi<Deal & { activities: Activity[]; invoices: { id: string; number: string; status: string; total_cents: number; paid_cents: number }[] }>(`/crm/deals/${id}`);
  const [editing, setEditing] = useState(false);
  const [losing, setLosing] = useState(false);
  const [reason, setReason] = useState('');
  useRealtime((e) => e.type === 'crm.updated' && reload());
  const setStage = async (stage: Stage, lostReason?: string) => {
    if (await act(() => api.patch(`/crm/deals/${id}`, { stage, lostReason }), stage === 'won' ? 'Deal won 🎉' : `Moved to ${stageLabel(stage)}`)) reload();
  };
  const remove = async () => {
    if (!(await confirm({ title: `Delete “${data!.title}”?`, description: 'Its history goes with it. Invoices stay.', confirmLabel: 'Delete deal', destructive: true }))) return;
    if (await act(() => api.del(`/crm/deals/${id}`), 'Deal deleted')) onClose();
  };
  const open = data && data.stage !== 'won' && data.stage !== 'lost';
  return (
    <SidePanel open onClose={onClose} title={data?.title ?? 'Deal'} eyebrow="Deal" aria-label="Deal">
      {error && <ErrorState error={error} />}
      {!data && !error && <LoadingRows rows={4} />}
      {data && (
        <div className="flex flex-col gap-5">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-2xl font-semibold tabular-nums">{formatMoney(data.value_cents, currency)}</span>
            <span className="rounded-full border px-2 py-0.5 text-xs font-medium">{stageLabel(data.stage)}</span>
            <div className="ml-auto flex gap-1">
              <Button size="sm" variant="outline" onClick={() => setEditing(true)}>
                <Icon name="edit" data-icon="inline-start" /> Edit
              </Button>
              <Button size="sm" variant="ghost" onClick={remove} aria-label="Delete deal">
                <Icon name="trash" />
              </Button>
            </div>
          </div>
          <div className="flex flex-col gap-2">
            <span className="text-xs font-medium text-muted-foreground">Stage</span>
            <ol className="flex flex-wrap gap-1" aria-label="Move to stage">
              {STAGES.filter((s) => s.id !== 'lost').map((s) => (
                <li key={s.id}>
                  <Button size="xs" variant={data.stage === s.id ? 'default' : 'outline'} aria-pressed={data.stage === s.id} onClick={() => setStage(s.id)}>
                    {s.label}
                  </Button>
                </li>
              ))}
            </ol>
            {open && (
              <div className="flex flex-wrap gap-2 pt-1">
                <Button size="sm" onClick={() => setStage('won')}>
                  <Icon name="check" data-icon="inline-start" /> Mark won
                </Button>
                <Button size="sm" variant="outline" onClick={() => setLosing(true)}>
                  Mark lost
                </Button>
              </div>
            )}
            {data.stage === 'lost' && data.lost_reason && <p className="text-sm text-muted-foreground">Lost: {data.lost_reason}</p>}
          </div>
          <dl className="grid grid-cols-2 gap-3">
            <Field label="Company">{data.company && <button className="text-primary underline-offset-2 hover:underline" onClick={() => onOpen('company', data.company!.id)}>{data.company.name}</button>}</Field>
            <Field label="Contact">{data.contact && <button className="text-primary underline-offset-2 hover:underline" onClick={() => onOpen('contact', data.contact!.id)}>{data.contact.name}</button>}</Field>
            <Field label="Owner">{data.owner && <span className="inline-flex items-center gap-1.5"><Avatar user={data.owner} size="xs" /> {data.owner.name}</span>}</Field>
            <Field label="Expected to close">{data.expected_close && new Date(`${data.expected_close}T00:00:00`).toLocaleDateString(undefined, { dateStyle: 'medium' })}</Field>
          </dl>
          {can('admin') && (
            <section aria-labelledby="deal-invoices" className="flex flex-col gap-2">
              <div className="flex items-center gap-2">
                <h3 id="deal-invoices" className="text-sm font-semibold">
                  Invoices
                </h3>
                <Link to={`/accounting?new=invoice&deal=${data.id}${data.company ? `&company=${data.company.id}` : ''}${data.contact ? `&contact=${data.contact.id}` : ''}`} className="ml-auto text-sm font-medium text-primary underline-offset-4 hover:underline">
                  Create invoice
                </Link>
              </div>
              {!data.invoices.length && <p className="text-sm text-muted-foreground">No invoices for this deal.</p>}
              {data.invoices.map((i) => (
                <Link key={i.id} to={`/accounting?invoice=${i.id}`} className="flex items-center gap-2 rounded-lg px-1 py-1 text-sm hover:bg-muted">
                  <Icon name="billing" size={14} /> {i.number} <span className="text-xs text-muted-foreground">{i.status}</span>
                  <span className="ml-auto tabular-nums">{formatMoney(i.total_cents, currency)}</span>
                </Link>
              ))}
            </section>
          )}
          <ActivityLog target={{ dealId: data.id }} activities={data.activities} onLogged={reload} />
        </div>
      )}
      <Modal open={editing} onClose={() => setEditing(false)} title="Edit deal">
        {data && <DealForm currency={currency} deal={data} onDone={(d) => (setEditing(false), d && reload())} />}
      </Modal>
      <Modal open={losing} onClose={() => setLosing(false)} title="Mark as lost" description="Knowing why helps the next one.">
        <form
          className="flex flex-col gap-4"
          onSubmit={async (e) => {
            e.preventDefault();
            await setStage('lost', reason);
            setLosing(false);
            setReason('');
          }}
        >
          <FormField label="Why was it lost? (optional)">
            <Input autoFocus maxLength={500} value={reason} onChange={(e) => setReason(e.target.value)} placeholder="e.g. Went with a cheaper supplier" />
          </FormField>
          <FormActions>
            <Button type="button" variant="outline" onClick={() => setLosing(false)}>
              Cancel
            </Button>
            <Button type="submit">Mark lost</Button>
          </FormActions>
        </form>
      </Modal>
    </SidePanel>
  );
}

function DealRows({ deals, currency, onOpen }: { deals: Deal[]; currency: string; onOpen: Opener }) {
  if (!deals.length) return <p className="text-sm text-muted-foreground">No deals yet.</p>;
  return (
    <ul className="flex flex-col">
      {deals.map((d) => (
        <li key={d.id}>
          <button type="button" onClick={() => onOpen('deal', d.id)} className="flex w-full items-center gap-2 rounded-lg px-1 py-1.5 text-left text-sm hover:bg-muted">
            <span className="min-w-0 flex-1 truncate">{d.title}</span>
            <span className="text-xs text-muted-foreground">{stageLabel(d.stage)}</span>
            <span className="tabular-nums">{formatMoney(d.value_cents, currency, { compact: true })}</span>
          </button>
        </li>
      ))}
    </ul>
  );
}

function ContactPanel({ id, currency, onClose, onOpen }: { id: string; currency: string; onClose: () => void; onOpen: Opener }) {
  const act = useAction();
  const confirm = useConfirm();
  const { data, error, reload } = useApi<Contact & { deals: Deal[]; activities: Activity[] }>(`/crm/contacts/${id}`);
  const [editing, setEditing] = useState(false);
  useRealtime((e) => e.type === 'crm.updated' && reload());
  const remove = async () => {
    if (!(await confirm({ title: `Delete ${data!.name}?`, description: 'Their activity goes too. Deals stay, without a contact.', confirmLabel: 'Delete contact', destructive: true }))) return;
    if (await act(() => api.del(`/crm/contacts/${id}`), 'Contact deleted')) onClose();
  };
  return (
    <SidePanel open onClose={onClose} title={data?.name ?? 'Contact'} eyebrow="Contact" aria-label="Contact">
      {error && <ErrorState error={error} />}
      {!data && !error && <LoadingRows rows={4} />}
      {data && (
        <div className="flex flex-col gap-5">
          <div className="flex flex-wrap gap-2">
            {data.email && (
              <a href={`mailto:${data.email}`} className="inline-flex items-center gap-1.5 rounded-full border px-3 py-1 text-sm hover:bg-muted">
                <Icon name="send" size={14} /> Email
              </a>
            )}
            {data.phone && (
              <a href={`tel:${data.phone}`} className="inline-flex items-center gap-1.5 rounded-full border px-3 py-1 text-sm hover:bg-muted">
                <Icon name="chat" size={14} /> Call
              </a>
            )}
            <div className="ml-auto flex gap-1">
              <Button size="sm" variant="outline" onClick={() => setEditing(true)}>
                <Icon name="edit" data-icon="inline-start" /> Edit
              </Button>
              <Button size="sm" variant="ghost" onClick={remove} aria-label="Delete contact">
                <Icon name="trash" />
              </Button>
            </div>
          </div>
          <dl className="grid grid-cols-2 gap-3">
            <Field label="Job title">{data.title}</Field>
            <Field label="Company">{data.company && <button className="text-primary underline-offset-2 hover:underline" onClick={() => onOpen('company', data.company!.id)}>{data.company.name}</button>}</Field>
            <Field label="Email">{data.email}</Field>
            <Field label="Phone">{data.phone}</Field>
          </dl>
          {data.notes && <p className="rounded-xl bg-muted/40 p-3 text-sm whitespace-pre-wrap">{data.notes}</p>}
          <section className="flex flex-col gap-1" aria-label="Deals">
            <h3 className="text-sm font-semibold">Deals</h3>
            <DealRows deals={data.deals} currency={currency} onOpen={onOpen} />
          </section>
          <ActivityLog target={{ contactId: data.id }} activities={data.activities} onLogged={reload} />
        </div>
      )}
      <Modal open={editing} onClose={() => setEditing(false)} title="Edit contact">
        {data && <ContactForm contact={data} onDone={(c) => (setEditing(false), c && reload())} />}
      </Modal>
    </SidePanel>
  );
}

function CompanyPanel({ id, currency, onClose, onOpen }: { id: string; currency: string; onClose: () => void; onOpen: Opener }) {
  const act = useAction();
  const confirm = useConfirm();
  const { data, error, reload } = useApi<Company & { contacts: Contact[]; deals: Deal[]; activities: Activity[] }>(`/crm/companies/${id}`);
  const [editing, setEditing] = useState(false);
  const [adding, setAdding] = useState(false);
  useRealtime((e) => e.type === 'crm.updated' && reload());
  const remove = async () => {
    if (!(await confirm({ title: `Delete ${data!.name}?`, description: 'Its contacts and deals stay, without a company.', confirmLabel: 'Delete company', destructive: true }))) return;
    if (await act(() => api.del(`/crm/companies/${id}`), 'Company deleted')) onClose();
  };
  const website = useMemo(() => {
    try {
      const u = new URL(data?.website ?? '');
      return u.protocol === 'https:' || u.protocol === 'http:' ? u.href : null;
    } catch {
      return null;
    }
  }, [data?.website]);
  return (
    <SidePanel open onClose={onClose} title={data?.name ?? 'Company'} eyebrow="Company" aria-label="Company">
      {error && <ErrorState error={error} />}
      {!data && !error && <LoadingRows rows={4} />}
      {data && (
        <div className="flex flex-col gap-5">
          <div className="flex flex-wrap items-center gap-2">
            {website && (
              <a href={website} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1.5 rounded-full border px-3 py-1 text-sm hover:bg-muted">
                <Icon name="globe" size={14} /> Website
              </a>
            )}
            <div className="ml-auto flex gap-1">
              <Button size="sm" variant="outline" onClick={() => setEditing(true)}>
                <Icon name="edit" data-icon="inline-start" /> Edit
              </Button>
              <Button size="sm" variant="ghost" onClick={remove} aria-label="Delete company">
                <Icon name="trash" />
              </Button>
            </div>
          </div>
          <dl className="grid grid-cols-2 gap-3">
            <Field label="Industry">{data.industry}</Field>
            <Field label="Phone">{data.phone}</Field>
            <Field label="Address">{data.address}</Field>
            <Field label="Owner">{data.owner?.name}</Field>
          </dl>
          {data.notes && <p className="rounded-xl bg-muted/40 p-3 text-sm whitespace-pre-wrap">{data.notes}</p>}
          <section className="flex flex-col gap-1" aria-label="People">
            <div className="flex items-center">
              <h3 className="text-sm font-semibold">People</h3>
              <Button size="xs" variant="ghost" className="ml-auto" onClick={() => setAdding(true)}>
                <Icon name="plus" data-icon="inline-start" /> Add
              </Button>
            </div>
            {!data.contacts.length && <p className="text-sm text-muted-foreground">No contacts at this company yet.</p>}
            <ul className="flex flex-col">
              {data.contacts.map((c) => (
                <li key={c.id}>
                  <button type="button" onClick={() => onOpen('contact', c.id)} className="flex w-full items-center gap-2 rounded-lg px-1 py-1.5 text-left text-sm hover:bg-muted">
                    <Avatar user={{ name: c.name, color: 'sky' }} size="xs" /> {c.name}
                    <span className="truncate text-xs text-muted-foreground">{c.title}</span>
                  </button>
                </li>
              ))}
            </ul>
          </section>
          <section className="flex flex-col gap-1" aria-label="Deals">
            <h3 className="text-sm font-semibold">Deals</h3>
            <DealRows deals={data.deals} currency={currency} onOpen={onOpen} />
          </section>
          <ActivityLog target={{ companyId: data.id }} activities={data.activities} onLogged={reload} />
        </div>
      )}
      <Modal open={editing} onClose={() => setEditing(false)} title="Edit company">
        {data && <CompanyForm company={data} onDone={(c) => (setEditing(false), c && reload())} />}
      </Modal>
      <Modal open={adding} onClose={() => setAdding(false)} title={`New contact at ${data?.name ?? ''}`}>
        <ContactForm defaultCompany={id} onDone={(c) => (setAdding(false), c && reload())} />
      </Modal>
    </SidePanel>
  );
}
