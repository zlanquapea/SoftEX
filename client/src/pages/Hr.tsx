import { HrReviews } from './HrReviews';
import { HrRequests } from './HrRequests';
import { HrTools } from './HrTools';
import { useState, type FormEvent } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { api } from '../api';
import { Avatar } from '../components/Avatar';
import { Icon } from '../components/Icon';
import { useApi, useRealtime } from '../hooks';
import { centsToInput, formatMoney, parseMoney } from '../money';
import { usePeople, useSession } from '../session';
import { Attendance, TeamToday, ClockCard, duration, HrSettings, OrgChart, printPayslip, scheduleLabel } from './HrTime';
import { ordinal, policyAllowance, tierSummary, type HrSettingsData } from './leavePolicy';
import {
  Callout,
  CheckboxField,
  DatePicker,
  EmptyState,
  ErrorState,
  FormActions,
  FormField,
  LoadingRows,
  notify,
  Modal,
  Page,
  PageHeader,
  PasswordInput,
  Segmented,
  Select,
  SidePanel,
  TabBar,
  TimePicker,
  useAction,
  useConfirm,
} from '@/components/kit';
import { Button, buttonVariants } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { cn } from '@/lib/utils';

// ---------- Types ----------

interface Employee {
  id: string;
  name: string;
  user_id: string | null;
  email: string;
  phone: string;
  job_title: string;
  department: string;
  manager: { id: string; name: string } | null;
  employment_type: 'full_time' | 'part_time' | 'contract' | 'intern';
  start_date: string | null;
  end_date: string | null;
  active: boolean;
  annual_leave_days: number;
  /** Annual leave comes from the workspace's leave policy (by years of service). */
  leave_follows_policy: boolean;
  /** This year's annual leave, from the policy or their own number. */
  leave_allowance: number;
  service_year: number;
  salary_cents?: number;
  pay_type?: 'salary' | 'hourly';
  hourly_rate_cents?: number;
  payment_details?: string;
  emergency_contact?: string;
  notes?: string;
  schedule_start: string;
  schedule_end: string;
  work_days: number[];
  has_kiosk_pin?: boolean;
}
interface Balance {
  year: number;
  allowance: number;
  taken: number;
  pending: number;
  remaining: number;
  sick_taken: number;
  follows_policy?: boolean;
  service_year?: number;
}
interface Leave {
  id: string;
  employee_id: string;
  employee_name?: string;
  kind: 'annual' | 'sick' | 'unpaid' | 'parental' | 'other';
  start_date: string;
  end_date: string;
  days: number;
  reason: string;
  status: 'pending' | 'approved' | 'rejected' | 'cancelled';
  awaiting_admin?: boolean;
  decision_note: string;
}
interface Payslip {
  id: string;
  employee: { id: string; name: string; job_title: string; payment_details: string };
  base_cents: number;
  allowances_cents: number;
  deductions_cents: number;
  net_cents: number;
  note: string;
  hours: SlipHours | null;
  hours_changed?: boolean;
  missed_clock_outs?: number;
  pending_overtime_minutes?: number;
}
interface SlipHours {
  rate_cents: number;
  regular_minutes: number;
  overtime_minutes: number;
  leave_minutes?: number;
  holiday_minutes?: number;
  declined_overtime_minutes?: number;
  overtime_percent: number;
}
const hrs = (m: number) => (m < 60 ? `${m}m` : `${Math.floor(m / 60)}h${m % 60 ? ` ${String(m % 60).padStart(2, '0')}m` : ''}`);
/** "38h worked + 16h paid leave + 8h holiday + 4h overtime (×1.5) at $10.00/h". */
const hoursLine = (h: SlipHours, currency: string) => {
  const parts = [`${hrs(h.regular_minutes)}${h.leave_minutes || h.holiday_minutes ? ' worked' : ''}`];
  if (h.leave_minutes) parts.push(`${hrs(h.leave_minutes)} paid leave`);
  if (h.holiday_minutes) parts.push(`${hrs(h.holiday_minutes)} holiday`);
  if (h.overtime_minutes) parts.push(`${hrs(h.overtime_minutes)} overtime (×${h.overtime_percent / 100})`);
  const declined = h.declined_overtime_minutes ? ` · ${hrs(h.declined_overtime_minutes)} overtime turned down` : '';
  return `${parts.join(' + ')} at ${formatMoney(h.rate_cents, currency)}/h${declined}`;
};
const payLabel = (e: Employee, currency: string) => (e.pay_type === 'hourly' ? (e.hourly_rate_cents ? `${formatMoney(e.hourly_rate_cents, currency)}/h` : '') : e.salary_cents ? `${formatMoney(e.salary_cents, currency, { compact: true })}/mo` : '');
interface Run {
  id: string;
  period: string;
  status: 'draft' | 'approved' | 'paid';
  paid_on: string | null;
  expense_id: string | null;
  total_cents: number;
  gross_cents: number;
  people?: number;
  payslips?: Payslip[];
}
interface MeData {
  employee: Employee | null;
  balance: Balance | null;
  is_admin: boolean;
  manages: number;
  pending_for_me: number;
  /** Days of hourly staff's overtime waiting for this person to approve or turn down. */
  overtime_waiting?: number;
}

const KINDS = [
  { value: 'annual', label: 'Annual leave' },
  { value: 'sick', label: 'Sick leave' },
  { value: 'unpaid', label: 'Unpaid leave' },
  { value: 'parental', label: 'Parental leave' },
  { value: 'other', label: 'Other' },
] as const;
const kindLabel = (k: string) => KINDS.find((x) => x.value === k)?.label ?? k;
const TYPE_LABEL: Record<Employee['employment_type'], string> = { full_time: 'Full-time', part_time: 'Part-time', contract: 'Contractor', intern: 'Intern' };
const STATUS_TONE: Record<Leave['status'], string> = {
  pending: 'bg-warning-soft text-warning',
  approved: 'bg-success-soft text-success',
  rejected: 'bg-destructive/10 text-destructive',
  cancelled: 'bg-muted text-muted-foreground',
};
const d = (iso: string) => new Date(`${iso}T00:00:00`).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
const range = (a: string, b: string) => (a === b ? d(a) : `${new Date(`${a}T00:00:00`).toLocaleDateString(undefined, { day: 'numeric', month: 'short' })} – ${d(b)}`);
const monthLabel = (period: string) => new Date(`${period}-01T00:00:00`).toLocaleDateString(undefined, { month: 'long', year: 'numeric' });

type Tab = 'reviews' | 'requests' | 'tools' | 'me' | 'attendance' | 'team' | 'away' | 'people' | 'payroll' | 'settings';

/** HR: your leave and payslips, your team's leave, who's away, the people who work here, and payroll. */
export function Hr() {
  const { me: session } = useSession();
  const [params, setParams] = useSearchParams();
  const { data: me, error, reload } = useApi<MeData>('/hr/me');
  useRealtime((e) => e.type === 'hr.updated' && reload());
  const currency = session!.workspace.currency ?? 'USD';
  if (error) return <ErrorState error={error} retry={reload} />;
  const tabs: { id: Tab; label: string; count?: number }[] = [
    { id: 'me', label: 'Overview' },
    { id: 'tools', label: 'HR tools' },
    { id: 'requests', label: 'Requests' },
    ...(me && (me.is_admin || me.manages || me.employee) ? [{ id: 'attendance' as Tab, label: 'Attendance', count: me.overtime_waiting || undefined }] : []),
    ...(me && (me.is_admin || me.manages) ? [{ id: 'team' as Tab, label: 'Team leave', count: me.pending_for_me || undefined }] : []),
    { id: 'reviews', label: 'Reviews' },
    { id: 'away', label: 'Who’s away' },
    { id: 'people', label: 'Employees' },
    ...(me?.is_admin ? [{ id: 'payroll' as Tab, label: 'Payroll' }, { id: 'settings' as Tab, label: 'Settings' }] : []),
  ];
  // A leave notification links to ?tab=leave: the team's requests for managers, your own for everyone else.
  const asked = params.get('tab');
  const tab: Tab = tabs.some((t) => t.id === asked) ? (asked as Tab) : asked === 'leave' && me && (me.is_admin || me.manages) ? 'team' : 'me';
  return (
    <Page width="full" className="max-w-6xl">
      <PageHeader title="HR" description="Attendance, time off and pay" />
      <TabBar aria-label="HR" value={tab} onChange={(t) => setParams(t === 'me' ? {} : { tab: t })} tabs={tabs} />
      {!me && <LoadingRows rows={4} />}
      {me && tab === 'reviews' && <HrReviews admin={me.is_admin} />}
      {me && tab === 'requests' && <HrRequests admin={me.is_admin} currency={currency} />}
      {me && tab === 'tools' && <HrTools admin={me.is_admin} manager={me.manages > 0 || me.is_admin} employee={!!me.employee} currency={currency} />}
      {me && tab === 'me' && <MyHr me={me} currency={currency} />}
      {me && tab === 'attendance' && <Attendance isAdmin={me.is_admin} manages={me.manages} myEmployeeId={me.employee?.id ?? null} overtimeWaiting={me.overtime_waiting ?? 0} />}
      {me && tab === 'settings' && <HrSettings />}
      {me && tab === 'team' && <TeamLeave isAdmin={me.is_admin} />}
      {me && tab === 'away' && <WhosAway />}
      {me && tab === 'people' && <People isAdmin={me.is_admin} currency={currency} />}
      {me && tab === 'payroll' && <Payroll currency={currency} />}
    </Page>
  );
}

// ---------- Me ----------

function MyHr({ me, currency }: { me: MeData; currency: string }) {
  const [params] = useSearchParams();
  const act = useAction();
  const confirm = useConfirm();
  const [asking, setAsking] = useState(params.get('action') === 'leave');
  const { data: leave, reload } = useApi<Leave[]>('/hr/leave?scope=mine');
  const { me: session } = useSession();
  const { data: detail } = useApi<{ payslips: { id: string; period: string; net_cents: number; allowances_cents: number; deductions_cents: number; base_cents: number; status: string; note: string; hours: SlipHours | null }[] }>(me.employee ? `/hr/employees/${me.employee.id}` : null);
  useRealtime((e) => e.type === 'hr.updated' && reload());
  const team = (me.is_admin || me.manages > 0) && (
    <TeamToday leave={me.pending_for_me} overtime={me.overtime_waiting ?? 0} />
  );
  if (!me.employee) {
    return (
      <>
        {team}
        <EmptyState icon="users" title="You’re not set up in HR yet">
          An admin can add you under Employees by selecting your directory account. Then you can ask for leave and see your payslips here.
        </EmptyState>
      </>
    );
  }
  const e = me.employee;
  const b = me.balance!;
  return (
    <div className="flex flex-col gap-5">
      <section aria-label="About you" className="flex flex-wrap items-center gap-4 rounded-3xl border bg-card p-4">
        <Avatar user={{ name: e.name, color: 'mint' }} size="lg" />
        <div className="flex min-w-0 flex-1 flex-col">
          <strong className="font-heading text-lg">{e.name}</strong>
          <span className="text-sm text-muted-foreground">{[e.job_title, e.department, TYPE_LABEL[e.employment_type]].filter(Boolean).join(' · ')}</span>
          {e.manager && <span className="text-sm text-muted-foreground">Reports to {e.manager.name}</span>}
        </div>
        <Button onClick={() => setAsking(true)}>
          <Icon name="calendar" data-icon="inline-start" /> Ask for leave
        </Button>
      </section>
      <div className={cn('grid gap-4', team && 'xl:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]')}>
        <ClockCard field={params.get('action') === 'field'} />
        {team}
      </div>
      <section aria-label="Leave balance" className="grid gap-5 rounded-3xl border bg-card p-5 md:grid-cols-2 md:items-center">
        <div>
          <h2 className="text-sm font-medium">Annual leave left in {b.year}</h2>
          <div className="my-2 flex flex-wrap items-baseline gap-2">
            <strong className="font-heading text-3xl tabular-nums">{b.remaining} days</strong>
            <span className="text-sm text-muted-foreground">of {b.allowance}{b.follows_policy && b.service_year ? ` · your ${ordinal(b.service_year)} year` : ''}</span>
          </div>
          <div aria-hidden className="flex h-2 overflow-hidden rounded-full bg-muted">
            <div className="bg-teal-500" style={{ width: `${100 * Math.max(0, b.remaining) / Math.max(1, b.allowance)}%` }} />
            <div className="bg-amber-400" style={{ width: `${100 * b.pending / Math.max(1, b.allowance)}%` }} />
          </div>
        </div>
        <dl className="grid grid-cols-3 divide-x">
          {([['Taken', b.taken], ['Pending', b.pending], ['Sick days', b.sick_taken]] as const).map(([label, days]) => (
            <div key={label} className="text-center">
              <dt className="text-xs text-muted-foreground">{label}</dt>
              <dd className="mt-1 text-2xl font-semibold tabular-nums">{days}</dd>
            </div>
          ))}
        </dl>
      </section>
      <section aria-labelledby="my-leave" className="flex flex-col gap-2">
        <h2 id="my-leave" className="font-heading text-base font-semibold">
          Your leave
        </h2>
        {!leave && <LoadingRows rows={2} />}
        {leave && !leave.length && <p className="text-sm text-muted-foreground">No leave booked yet.</p>}
        {!!leave?.length && (
          <ul className="flex flex-col divide-y rounded-2xl border bg-card">
            {leave.map((l) => (
              <li key={l.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 p-3">
                <span className="min-w-0 flex-1">
                  <span className="block text-sm font-medium">{kindLabel(l.kind)} · {l.days} day{l.days === 1 ? '' : 's'}</span>
                  <span className="text-xs text-muted-foreground">{range(l.start_date, l.end_date)}{l.decision_note ? ` · “${l.decision_note}”` : ''}</span>
                </span>
                <span className={cn('rounded-full px-2 py-0.5 text-xs font-medium capitalize', STATUS_TONE[l.status])}>{l.status}</span>
                {(l.status === 'pending' || (l.status === 'approved' && l.start_date > new Date().toISOString().slice(0, 10))) && (
                  <Button
                    size="sm"
                    variant="ghost"
                    onClick={async () => {
                      if (!(await confirm({ title: 'Cancel this leave?', confirmLabel: 'Cancel leave', cancelLabel: 'Keep it', destructive: true }))) return;
                      if (await act(() => api.post(`/hr/leave/${l.id}/decision`, { decision: 'cancelled' }), 'Leave cancelled')) reload();
                    }}
                  >
                    Cancel
                  </Button>
                )}
              </li>
            ))}
          </ul>
        )}
      </section>
      {detail && (!!detail.payslips.length || params.get("action") === "pay") && (
        <section aria-labelledby="my-pay" className={cn("flex flex-col gap-2", params.get("action") === "pay" && "order-first")}>
          <h2 id="my-pay" className="font-heading text-base font-semibold">
            Payslips
          </h2>
          <ul className="flex flex-col divide-y rounded-2xl border bg-card">
            {!detail.payslips.length && <li className="p-3 text-sm">No payslips yet.</li>}
            {detail.payslips.map((p) => (
              <li key={p.id} className="flex flex-wrap items-center gap-3 p-3 text-sm">
                <span className="min-w-0 flex-1 font-medium">{monthLabel(p.period)}</span>
                <span className="text-xs text-muted-foreground">
                  {p.hours ? `${hoursLine(p.hours, currency)} · ` : ''}
                  {formatMoney(p.base_cents, currency)} + {formatMoney(p.allowances_cents, currency)} − {formatMoney(p.deductions_cents, currency)}
                </span>
                <span className="font-semibold tabular-nums">{formatMoney(p.net_cents, currency)}</span>
                <Button
                  size="icon-xs"
                  variant="ghost"
                  aria-label={`Print payslip for ${monthLabel(p.period)}`}
                  onClick={() => printPayslip({ workspace: session!.workspace.name, period: p.period, name: e.name, jobTitle: e.job_title, paymentDetails: e.payment_details, base: p.base_cents, allowances: p.allowances_cents, deductions: p.deductions_cents, net: p.net_cents, note: p.note, status: p.status, currency, hours: p.hours ? hoursLine(p.hours, currency) : undefined })}
                >
                  <Icon name="download" />
                </Button>
              </li>
            ))}
          </ul>
        </section>
      )}
      <Modal open={asking} onClose={() => setAsking(false)} title="Ask for leave" description={`${b.remaining} days of annual leave left this year.`}>
        <LeaveForm onDone={(ok) => (setAsking(false), ok && reload())} />
      </Modal>
    </div>
  );
}

function LeaveForm({ employeeId, onDone }: { employeeId?: string; onDone: (ok: boolean) => void }) {
  const act = useAction();
  const [kind, setKind] = useState<Leave['kind']>('annual');
  const [start, setStart] = useState('');
  const [end, setEnd] = useState('');
  const [reason, setReason] = useState('');
  const { data: preview } = useApi<{ days: number; holidays?: { date: string; name: string }[] }>(start && end && end >= start ? `/hr/leave/days?start=${start}&end=${end}${employeeId ? `&employeeId=${employeeId}` : ''}` : null, [start, end]);
  const days = start && end && end >= start ? (preview?.days ?? 0) : 0;
  return (
    <form
      className="flex flex-col gap-4"
      onSubmit={async (e: FormEvent) => {
        e.preventDefault();
        onDone(!!(await act(() => api.post('/hr/leave', { employeeId, kind, startDate: start, endDate: end, reason }), employeeId ? 'Leave booked' : 'Leave requested — your manager has been told')));
      }}
    >
      <FormField label="Kind of leave">
        <Select value={kind} onValueChange={(v) => setKind(v as Leave['kind'])} options={KINDS.map((k) => ({ value: k.value, label: k.label }))} />
      </FormField>
      <div className="grid grid-cols-[repeat(auto-fit,minmax(10rem,1fr))] gap-4">
        <FormField label="First day">
          <DatePicker value={start} onChange={(v) => (setStart(v ?? ''), v && (!end || end < v) && setEnd(v))} placeholder="Pick a day" />
        </FormField>
        <FormField label="Last day">
          <DatePicker value={end} onChange={(v) => setEnd(v ?? '')} min={start || undefined} placeholder="Pick a day" />
        </FormField>
      </div>
      {!!start && !!end && preview && (
        <p className="-mt-2 text-sm text-muted-foreground">
          {days ? `${days} working day${days === 1 ? '' : 's'}` : 'No working days in these dates'} (days off{preview.holidays?.length ? ` and ${preview.holidays.map((h) => h.name).join(', ')}` : ' and public holidays'} aren’t counted)
        </p>
      )}
      <FormField label="Note (optional)">
        <Textarea rows={2} maxLength={1000} value={reason} onChange={(e) => setReason(e.target.value)} />
      </FormField>
      <FormActions>
        <Button type="button" variant="outline" onClick={() => onDone(false)}>
          Cancel
        </Button>
        <Button type="submit" disabled={!days}>
          {employeeId ? 'Book leave' : 'Send request'}
        </Button>
      </FormActions>
    </form>
  );
}

// ---------- Team leave ----------

function TeamLeave({ isAdmin }: { isAdmin: boolean }) {
  const act = useAction();
  const { data: pending, reload } = useApi<Leave[]>('/hr/leave?scope=team&status=pending');
  const { data: approved, reload: reloadApproved } = useApi<Leave[]>('/hr/leave?scope=team&status=approved');
  const [declining, setDeclining] = useState<Leave | null>(null);
  const [note, setNote] = useState('');
  useRealtime((e) => e.type === 'hr.updated' && (reload(), reloadApproved()));
  const decide = async (l: Leave, decision: 'approved' | 'rejected', n = '') => {
    const result = await act(() => api.post<Leave>(`/hr/leave/${l.id}/decision`, { decision, note: n }));
    if (result) {
      notify(result.awaiting_admin ? 'Sent for final admin approval' : decision === 'approved' ? `Approved ${l.employee_name}’s leave` : 'Turned down','success');
      reload();
      reloadApproved();
    }
  };
  const upcoming = (approved ?? []).filter((l) => l.end_date >= new Date().toISOString().slice(0, 10));
  return (
    <div className="flex flex-col gap-5">
      <section aria-labelledby="to-decide" className="flex flex-col gap-2">
        <h2 id="to-decide" className="font-heading text-base font-semibold">
          Waiting for you
        </h2>
        <p className="text-sm text-muted-foreground">{isAdmin ? 'Leave requests across the workspace.' : 'Leave requests from the people who report to you.'}</p>
        {!pending && <LoadingRows rows={2} />}
        {pending && !pending.length && (
          <p className="flex items-center gap-2 text-sm text-muted-foreground">
            <Icon name="check" size={16} className="text-success" /> Nothing to decide.
          </p>
        )}
        {!!pending?.length && (
          <ul className="flex flex-col divide-y rounded-2xl border bg-card">
            {pending.map((l) => (
              <li key={l.id} className="flex flex-wrap items-center gap-3 p-3">
                <Avatar user={{ name: l.employee_name ?? '?', color: 'mint' }} size="md" />
                <span className="min-w-0 flex-1">
                  <span className="block text-sm font-medium">{l.employee_name}</span>
                  <span className="text-xs text-muted-foreground">
                    {kindLabel(l.kind)} · {l.days} day{l.days === 1 ? '' : 's'} · {range(l.start_date, l.end_date)}
                    {l.awaiting_admin && ' · Awaiting final admin approval'}{l.reason && ` · “${l.reason}”`}
                  </span>
                </span>
                <Button size="sm" disabled={l.awaiting_admin && !isAdmin} onClick={() => decide(l, 'approved')}>
                  Approve
                </Button>
                <Button size="sm" variant="outline" onClick={() => (setDeclining(l), setNote(''))}>
                  Decline
                </Button>
              </li>
            ))}
          </ul>
        )}
      </section>
      <section aria-labelledby="upcoming" className="flex flex-col gap-2">
        <h2 id="upcoming" className="font-heading text-base font-semibold">
          Coming up
        </h2>
        {!upcoming.length && <p className="text-sm text-muted-foreground">No approved leave coming up.</p>}
        <ul className="flex flex-col gap-1">
          {upcoming.map((l) => (
            <li key={l.id} className="flex flex-wrap items-center gap-2 text-sm">
              <strong className="font-medium">{l.employee_name}</strong>
              <span className="text-muted-foreground">
                {kindLabel(l.kind)} · {range(l.start_date, l.end_date)}
              </span>
            </li>
          ))}
        </ul>
      </section>
      <Modal open={!!declining} onClose={() => setDeclining(null)} title={`Decline ${declining?.employee_name ?? ''}’s leave?`}>
        <form
          className="flex flex-col gap-4"
          onSubmit={async (e) => {
            e.preventDefault();
            await decide(declining!, 'rejected', note);
            setDeclining(null);
          }}
        >
          <FormField label="Why? (they’ll see this)">
            <Textarea autoFocus rows={2} maxLength={1000} value={note} onChange={(e) => setNote(e.target.value)} placeholder="e.g. We’re short-staffed that week — could you move it?" />
          </FormField>
          <FormActions>
            <Button type="button" variant="outline" onClick={() => setDeclining(null)}>
              Cancel
            </Button>
            <Button type="submit">Decline</Button>
          </FormActions>
        </form>
      </Modal>
    </div>
  );
}

// ---------- Who's away ----------

function WhosAway() {
  const { data, error, reload } = useApi<{ employee: { id: string; name: string }; start_date: string; end_date: string }[]>('/hr/away');
  useRealtime((e) => e.type === 'hr.updated' && reload());
  if (error) return <ErrorState error={error} retry={reload} />;
  if (!data) return <LoadingRows rows={3} />;
  const todayIso = new Date().toISOString().slice(0, 10);
  const now = data.filter((x) => x.start_date <= todayIso);
  const later = data.filter((x) => x.start_date > todayIso);
  const row = (x: (typeof data)[number], i: number) => (
    <li key={`${x.employee.id}-${i}`} className="flex flex-wrap items-center gap-3 p-3">
      <Avatar user={{ name: x.employee.name, color: 'mint' }} size="sm" />
      <span className="min-w-0 flex-1 text-sm font-medium">{x.employee.name}</span>
      <span className="text-sm text-muted-foreground">{range(x.start_date, x.end_date)}</span>
    </li>
  );
  return (
    <div className="flex flex-col gap-5">
      <p className="text-sm text-muted-foreground">Approved leave for the next two months. Only the dates are shown.</p>
      <section aria-labelledby="away-now" className="flex flex-col gap-2">
        <h2 id="away-now" className="font-heading text-base font-semibold">
          Away now
        </h2>
        {now.length ? <ul className="flex flex-col divide-y rounded-2xl border bg-card">{now.map(row)}</ul> : <p className="text-sm text-muted-foreground">Everyone’s in.</p>}
      </section>
      <section aria-labelledby="away-later" className="flex flex-col gap-2">
        <h2 id="away-later" className="font-heading text-base font-semibold">
          Coming up
        </h2>
        {later.length ? <ul className="flex flex-col divide-y rounded-2xl border bg-card">{later.map(row)}</ul> : <p className="text-sm text-muted-foreground">No leave booked.</p>}
      </section>
    </div>
  );
}

// ---------- People ----------

function People({ isAdmin, currency }: { isAdmin: boolean; currency: string }) {
  const { data, error, reload } = useApi<Employee[]>('/hr/employees');
  const [params, setParams] = useSearchParams();
  const directory = usePeople();
  const account = isAdmin && directory.find(p => p.id === params.get('account') && p.role !== 'guest');
  const existing = account && data?.find(e => e.user_id === account.id);
  const [adding, setAdding] = useState(false);
  const close = () => {
    setAdding(false);
    setOpen(null);
    if (params.has('account')) setParams({ tab:'people' }, { replace:true });
  };
  const [open, setOpen] = useState<Employee | null>(null);
  const [view, setView] = useState<'cards' | 'chart'>('cards');
  useRealtime((e) => e.type === 'hr.updated' && reload());
  if (error) return <ErrorState error={error} retry={reload} />;
  const selected = existing || open;
  const active = (data ?? []).filter((e) => e.active);
  const left = (data ?? []).filter((e) => !e.active);
  const payroll = active.reduce((n, e) => n + (e.pay_type === 'hourly' ? 0 : (e.salary_cents ?? 0)), 0);
  const hourlyCount = active.filter((e) => e.pay_type === 'hourly').length;
  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center gap-2">
        <Segmented
          aria-label="View"
          value={view}
          onChange={setView}
          options={[
            { value: 'cards', label: 'Cards' },
            { value: 'chart', label: 'Org chart' },
          ]}
        />
        <p className="mr-auto text-sm text-muted-foreground">
          {active.length} {active.length === 1 ? 'person' : 'people'}
          {isAdmin && payroll > 0 && ` · ${formatMoney(payroll, currency)} a month in salaries`}
          {isAdmin && hourlyCount > 0 && ` · ${hourlyCount} paid by the hour`}
        </p>
        {isAdmin && (
          <Button disabled={!data} onClick={() => setAdding(true)}>
            <Icon name="plus" data-icon="inline-start" /> Add employee
          </Button>
        )}
      </div>
      <p className="text-sm text-muted-foreground">
        <Link to="/directory" className="font-medium underline">People</Link> lists workspace accounts. Use Employees for employment, hours and pay, including staff without an account.
      </p>
      {!data && <LoadingRows rows={4} />}
      {data && !data.length && (
        <EmptyState icon="users" title="Nobody added yet">
          {isAdmin ? 'Add the people who work here — staff with or without a Küü account — to track leave and run payroll.' : 'An admin adds people here.'}
        </EmptyState>
      )}
      {data && view === 'chart' && <OrgChart employees={data} onOpen={(id) => setOpen(data.find((e) => e.id === id) ?? null)} />}
      {view === 'cards' && [{ list: active, title: 'Current' }, { list: left, title: 'Former' }].map(
        (g) =>
          g.list.length > 0 && (
            <section key={g.title} aria-label={g.title} className="flex flex-col gap-2">
              {left.length > 0 && <h2 className="text-sm font-semibold">{g.title}</h2>}
              <ul className="grid grid-cols-[minmax(0,1fr)] gap-3 sm:grid-cols-2 lg:grid-cols-3">
                {g.list.map((e) => (
                  <li key={e.id}>
                    <button type="button" onClick={() => setOpen(e)} className="employee-card flex w-full items-center gap-3 rounded-2xl border bg-card p-3 text-left shadow-xs hover:shadow-md focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none">
                      <Avatar user={{ name: e.name, color: 'mint' }} size="md" />
                      <span className="flex min-w-0 flex-1 flex-col">
                        <span className="truncate text-sm font-medium">{e.name}</span>
                        <span className="truncate text-xs text-muted-foreground">{[e.job_title, e.department].filter(Boolean).join(' · ') || TYPE_LABEL[e.employment_type]}</span>
                      </span>
                      {isAdmin && payLabel(e, currency) && <span className="shrink-0 text-xs tabular-nums text-muted-foreground">{payLabel(e, currency)}</span>}
                    </button>
                  </li>
                ))}
              </ul>
            </section>
          ),
      )}
      <Modal open={!!data && (adding || (!!account && !existing))} onClose={close} title="Add employee" wide>
        <EmployeeForm key={account ? account.id : 'manual'} initialAccount={account ? account.id : undefined} employees={data ?? []} currency={currency}
          onExisting={e => {close(); setOpen(e);}} onDone={(ok) => {close(); if (ok) reload();}} />
      </Modal>
      {selected && <EmployeePanel id={selected.id} employees={data ?? []} isAdmin={isAdmin} currency={currency} onClose={close} />}
    </div>
  );
}

function EmployeeForm({ employee, employees, currency, onDone, initialAccount, onExisting }: { initialAccount?: string; onExisting?: (e: Employee) => void; employee?: Employee; employees: Employee[]; currency: string; onDone: (ok: boolean) => void }) {
  const act = useAction();
  const people = usePeople();
  const confirmLink = useConfirm();
  const initial = people.find(p => p.id === initialAccount);
  const linked = new Set(employees.filter((e) => e.id !== employee?.id && e.user_id).map((e) => e.user_id));
  const [f, setF] = useState({
    name: employee?.name ?? initial?.name ?? '',
    userId: employee?.user_id ?? initial?.id ?? '',
    email: employee?.email ?? initial?.email ?? '',
    phone: employee?.phone ?? '',
    jobTitle: employee?.job_title ?? initial?.title ?? '',
    department: employee?.department ?? '',
    managerId: employee?.manager?.id ?? '',
    employmentType: employee?.employment_type ?? 'full_time',
    startDate: employee?.start_date ?? '',
    endDate: employee?.end_date ?? '',
    salary: centsToInput(employee?.salary_cents, true),
    payType: employee?.pay_type ?? 'salary',
    rate: centsToInput(employee?.hourly_rate_cents, true),
    annualLeaveDays: String(employee?.annual_leave_days ?? 21),
    leave: (employee ? (employee.leave_follows_policy ? 'policy' : 'own') : '') as '' | 'policy' | 'own',
    paymentDetails: employee?.payment_details ?? '',
    emergencyContact: employee?.emergency_contact ?? '',
    notes: employee?.notes ?? '',
    scheduleStart: employee?.schedule_start ?? '09:00',
    scheduleEnd: employee?.schedule_end ?? '17:00',
    kioskPin: '',
  });
  const [workDays, setWorkDays] = useState<number[]>(employee?.work_days ?? [1, 2, 3, 4, 5]);
  const [removePin, setRemovePin] = useState(false);
  const profile = people.find(p => p.id === f.userId);
  const normalized = (value: string) => value.trim().toLowerCase();
  const matches = employee ? [] : employees.filter(e =>
    (f.email.trim() && normalized(f.email) === normalized(e.email)) ||
    (f.name.trim() && normalized(f.name) === normalized(e.name)));
  const pinOk = !f.kioskPin || /^\d{4,8}$/.test(f.kioskPin);
  const set = (k: keyof typeof f) => (v: string) => setF({ ...f, [k]: v });
  const salary = f.salary ? parseMoney(f.salary) : 0;
  const rate = f.rate ? parseMoney(f.rate) : 0;
  const { data: settings } = useApi<HrSettingsData>('/hr/settings');
  const policy = settings?.leave_policy;
  // A new person follows the policy when there is one; someone already here keeps what they have.
  const leaveMode = f.leave || (policy?.tiers ? 'policy' : 'own');
  const followsPolicy = !!policy?.tiers && leaveMode === 'policy';
  const thisYear = new Date().getFullYear();
  const fromPolicy = policy ? policyAllowance(policy, f.startDate || null, thisYear) : null;
  const leaveDays = Number(f.annualLeaveDays);
  const valid = f.name.trim() && salary !== null && rate !== null && Number.isFinite(leaveDays) && leaveDays >= 0 && (!f.endDate || !f.startDate || f.endDate >= f.startDate) && workDays.length > 0 && f.scheduleStart && f.scheduleEnd && f.scheduleStart !== f.scheduleEnd && pinOk;
  return (
    <form
      className="flex flex-col gap-4"
      onSubmit={async (e) => {
        e.preventDefault();
        if (!valid) return;
        if (
          profile &&
          employee &&
          employee.user_id !== profile.id &&
          !(await confirmLink({
            title: 'Link this account to ' + employee.name + '?',
            description: [profile.name, profile.email].filter(Boolean).join(' · ') + ' will have access to this employee’s payslips and leave history.',
            confirmLabel: 'Link account',
          }))
        )
          return;
        if (
          matches.length &&
          !(await confirmLink({
            title: 'Create a separate employee?',
            description: 'A record already matches this name or email. Only continue if this is a different person.',
            confirmLabel: 'Create separate record',
          }))
        )
          return;
        const body = {
          name: f.name,
          userId: f.userId || null,
          email: f.email,
          phone: f.phone,
          jobTitle: f.jobTitle,
          department: f.department,
          managerId: f.managerId || null,
          employmentType: f.employmentType,
          startDate: f.startDate || null,
          endDate: f.endDate || null,
          salaryCents: salary ?? 0,
          payType: f.payType,
          hourlyRateCents: rate ?? 0,
          annualLeaveDays: leaveDays,
          ...(policy?.tiers || employee?.leave_follows_policy ? { leaveFollowsPolicy: followsPolicy } : {}),
          paymentDetails: f.paymentDetails,
          emergencyContact: f.emergencyContact,
          notes: f.notes,
          scheduleStart: f.scheduleStart,
          scheduleEnd: f.scheduleEnd,
          workDays,
          ...(removePin ? { kioskPin: null } : f.kioskPin ? { kioskPin: f.kioskPin } : {}),
        };
        onDone(
          !!(await act(
            () => (employee ? api.patch(`/hr/employees/${employee.id}`, body) : api.post('/hr/employees', body)),
            employee ? 'Saved' : `${f.name} added`,
          )),
        );
      }}
    >
      <div className="grid grid-cols-[repeat(auto-fit,minmax(12rem,1fr))] gap-4">
        <div className="col-span-full grid gap-2">
          <FormField label="People directory" hint="Select a workspace account to reuse its details. Leave blank for staff without an account.">
            <Select
              value={f.userId}
              onValueChange={(v) => {
                const p = people.find((x) => x.id === v);
                const copy = (value: string, previous = '', next = '') => (!value || (!employee && value === previous) ? next : value);
                setF({
                  ...f,
                  userId: v,
                  name: copy(f.name, profile?.name, p?.name),
                  email: copy(f.email, profile?.email, p?.email),
                  jobTitle: copy(f.jobTitle, profile?.title, p?.title),
                });
              }}
              placeholder="No account"
              options={people
                .filter((p) => p.role !== 'guest' && !linked.has(p.id))
                .map((p) => ({ value: p.id, label: [p.name, p.email].filter(Boolean).join(' · ') }))}
            />
          </FormField>
          {profile && (
            <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
              This account can access personal payslips and leave. HR edits stay in HR.
              {(profile.name !== f.name || profile.email !== f.email || (profile.title && profile.title !== f.jobTitle)) && (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  onClick={() => setF({ ...f, name: profile.name, email: profile.email || f.email, jobTitle: profile.title || f.jobTitle })}
                >
                  Use directory details
                </Button>
              )}
            </div>
          )}
          {matches.map((e) => (
            <Callout key={e.id} tone="warning" title="Possible duplicate">
              {e.name} · {e.department || e.job_title || e.email || 'Employee'}
              {!e.active && ' · Former employee'}
              <Button type="button" variant="outline" size="sm" className="ml-2" onClick={() => onExisting?.(e)}>
                Open existing record
              </Button>
            </Callout>
          ))}
        </div>
        <FormField label="Name">
          <Input required maxLength={200} value={f.name} onChange={(e) => set('name')(e.target.value)} />
        </FormField>
        <FormField label="Job title">
          <Input maxLength={120} value={f.jobTitle} onChange={(e) => set('jobTitle')(e.target.value)} />
        </FormField>
        <FormField label="Department">
          <Input maxLength={120} value={f.department} onChange={(e) => set('department')(e.target.value)} />
        </FormField>
        <FormField label="Manager">
          <Select
            value={f.managerId}
            onValueChange={set('managerId')}
            placeholder="None"
            options={employees.filter((e) => e.id !== employee?.id && e.active).map((e) => ({ value: e.id, label: e.name }))}
          />
        </FormField>
        <FormField label="Type">
          <Select
            value={f.employmentType}
            onValueChange={(v) => setF({ ...f, employmentType: v as Employee['employment_type'] })}
            options={Object.entries(TYPE_LABEL).map(([value, label]) => ({ value, label }))}
          />
        </FormField>
        <FormField label="Email">
          <Input type="email" maxLength={320} value={f.email} onChange={(e) => set('email')(e.target.value)} />
        </FormField>
        <FormField label="Phone">
          <Input type="tel" maxLength={60} value={f.phone} onChange={(e) => set('phone')(e.target.value)} />
        </FormField>
        <FormField label="Started">
          <DatePicker value={f.startDate} onChange={(v) => set('startDate')(v ?? '')} placeholder="Not set" />
        </FormField>
        <FormField label="Left" error={f.endDate && f.startDate && f.endDate < f.startDate ? 'Before the start date' : undefined}>
          <DatePicker value={f.endDate} onChange={(v) => set('endDate')(v ?? '')} placeholder="Still here" />
        </FormField>
        <FormField label="Paid">
          <Segmented
            aria-label="Paid"
            value={f.payType}
            onChange={(v) => setF({ ...f, payType: v })}
            options={[
              { value: 'salary', label: 'Monthly salary' },
              { value: 'hourly', label: 'By the hour' },
            ]}
          />
        </FormField>
        {f.payType === 'hourly' ? (
          <FormField
            label={`Hourly rate (${currency})`}
            hint="Payroll pays the hours they clock, with overtime at the rate set in HR settings"
            error={rate === null ? 'Enter an amount' : undefined}
          >
            <Input inputMode="decimal" value={f.rate} onChange={(e) => set('rate')(e.target.value)} placeholder="0.00" />
          </FormField>
        ) : (
          <FormField label={`Monthly salary (${currency})`} error={salary === null ? 'Enter an amount' : undefined}>
            <Input inputMode="decimal" value={f.salary} onChange={(e) => set('salary')(e.target.value)} placeholder="0.00" />
          </FormField>
        )}
        {!policy?.tiers && (
          <FormField label="Annual leave (days a year)">
            <Input inputMode="decimal" value={f.annualLeaveDays} onChange={(e) => set('annualLeaveDays')(e.target.value)} />
          </FormField>
        )}
      </div>
      {policy?.tiers && (
        <fieldset className="flex flex-col gap-3 rounded-2xl border p-3">
          <legend className="px-1 text-sm font-medium">Annual leave</legend>
          <Segmented
            aria-label="Annual leave"
            value={leaveMode}
            onChange={(v) => setF({ ...f, leave: v as 'policy' | 'own' })}
            options={[
              { value: 'policy', label: 'Leave policy' },
              { value: 'own', label: 'Their own number' },
            ]}
          />
          {followsPolicy ? (
            <p className="text-sm text-muted-foreground" aria-live="polite">
              {fromPolicy && (
                <>
                  <strong className="font-semibold text-foreground">{fromPolicy.days} days</strong> in {thisYear}, their {ordinal(fromPolicy.service_year)} year
                  {f.startDate ? '' : ' (add a start date to count their years)'}.{' '}
                </>
              )}
              {tierSummary(policy.tiers)}.
            </p>
          ) : (
            <FormField label="Days a year" className="max-w-40">
              <Input inputMode="decimal" value={f.annualLeaveDays} onChange={(e) => set('annualLeaveDays')(e.target.value)} />
            </FormField>
          )}
        </fieldset>
      )}
      <fieldset className="flex flex-col gap-3 rounded-2xl border p-3">
        <legend className="px-1 text-sm font-medium">Working hours</legend>
        <div className="grid max-w-sm grid-cols-2 gap-4">
          <FormField label="Starts">
            <TimePicker value={f.scheduleStart} onChange={set('scheduleStart')} aria-label="Starts" className="w-full" />
          </FormField>
          <FormField label="Ends" error={f.scheduleStart === f.scheduleEnd ? 'Same as the start' : undefined}>
            <TimePicker value={f.scheduleEnd} onChange={set('scheduleEnd')} aria-label="Ends" className="w-full" />
          </FormField>
        </div>
        <div className="flex flex-col gap-1.5">
          <span className="text-sm" id="work-days-label">
            Work days
          </span>
          <div className="flex flex-wrap gap-1.5" role="group" aria-labelledby="work-days-label">
            {[1, 2, 3, 4, 5, 6, 0].map((day) => {
              const on = workDays.includes(day);
              return (
                <button
                  key={day}
                  type="button"
                  aria-pressed={on}
                  onClick={() => setWorkDays(on ? workDays.filter((x) => x !== day) : [...workDays, day])}
                  className={cn(
                    'h-9 min-w-11 rounded-full border px-3 text-sm font-medium transition focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none',
                    on ? 'border-primary bg-primary text-primary-foreground' : 'bg-background text-muted-foreground hover:bg-muted',
                  )}
                >
                  {new Date(Date.UTC(2026, 0, 4 + day)).toLocaleDateString(undefined, { weekday: 'short', timeZone: 'UTC' })}
                </button>
              );
            })}
          </div>
          {!workDays.length && <span className="text-xs text-destructive">Pick at least one day</span>}
        </div>
        <span className="text-xs text-muted-foreground">Used for lateness, overtime and counting leave days.</span>
      </fieldset>
      <div className="grid grid-cols-[repeat(auto-fit,minmax(12rem,1fr))] gap-4">
        <FormField
          label={employee?.has_kiosk_pin ? 'New kiosk PIN' : 'Kiosk PIN'}
          hint={employee?.has_kiosk_pin ? 'Leave empty to keep the current one' : 'For clocking in at the shared device. 4–8 digits.'}
          error={!pinOk ? '4 to 8 digits' : undefined}
        >
          <PasswordInput
            inputMode="numeric"
            autoComplete="new-password"
            maxLength={8}
            value={f.kioskPin}
            disabled={removePin}
            onChange={(e) => set('kioskPin')(e.target.value.replace(/\D/g, ''))}
          />
        </FormField>
        {employee?.has_kiosk_pin && (
          <CheckboxField className="self-center" label="Remove their kiosk PIN" checked={removePin} onCheckedChange={(v) => setRemovePin(!!v)} />
        )}
      </div>
      <FormField label="How they’re paid" hint="Bank account or mobile money number, for payroll. Only admins see this.">
        <Input maxLength={1000} value={f.paymentDetails} onChange={(e) => set('paymentDetails')(e.target.value)} />
      </FormField>
      <FormField label="Emergency contact">
        <Input maxLength={500} value={f.emergencyContact} onChange={(e) => set('emergencyContact')(e.target.value)} />
      </FormField>
      <FormField label="Notes (admins only)">
        <Textarea rows={2} maxLength={5000} value={f.notes} onChange={(e) => set('notes')(e.target.value)} />
      </FormField>
      <FormActions>
        <Button type="button" variant="outline" onClick={() => onDone(false)}>
          Cancel
        </Button>
        <Button type="submit" disabled={!valid}>
          {employee ? 'Save' : 'Add employee'}
        </Button>
      </FormActions>
    </form>
  );
}

function EmployeePanel({ id, employees, isAdmin, currency, onClose }: { id: string; employees: Employee[]; isAdmin: boolean; currency: string; onClose: () => void }) {
  const act = useAction();
  const confirm = useConfirm();
  const { data, error, reload } = useApi<Employee & { balance: Balance | null; leave: Leave[] }>(`/hr/employees/${id}`);
  const [editing, setEditing] = useState(false);
  const [booking, setBooking] = useState(false);
  const field = (label: string, value: React.ReactNode) => (
    <div className="flex flex-col gap-0.5">
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd className="text-sm break-words">{value || <span className="text-muted-foreground">—</span>}</dd>
    </div>
  );
  return (
    <SidePanel open onClose={onClose} title={data?.name ?? 'Person'} eyebrow="HR" aria-label="Person">
      {error && <ErrorState error={error} />}
      {!data && !error && <LoadingRows rows={4} />}
      {data && (
        <div className="flex flex-col gap-5">
          {data.user_id && <Link className="text-sm underline" to={`/people/${data.user_id}`}>View in People</Link>}
          {isAdmin && (
            <div className="flex flex-wrap gap-2">
              <Button size="sm" variant="outline" onClick={() => setEditing(true)}>
                <Icon name="edit" data-icon="inline-start" /> Edit
              </Button>
              <Button size="sm" variant="outline" onClick={() => setBooking(true)}>
                <Icon name="calendar" data-icon="inline-start" /> Book leave
              </Button>
              <Button
                size="sm"
                variant="ghost"
                className="ml-auto text-destructive"
                onClick={async () => {
                  if (!(await confirm({ title: `Remove ${data.name}?`, description: 'Their leave goes too. If they’ve had payslips, set an end date instead.', confirmLabel: 'Remove', destructive: true }))) return;
                  if (await act(() => api.del(`/hr/employees/${id}`), 'Removed')) onClose();
                }}
              >
                Remove
              </Button>
            </div>
          )}
          <dl className="grid grid-cols-2 gap-3">
            {field('Job title', data.job_title)}
            {field('Department', data.department)}
            {field('Manager', data.manager?.name)}
            {field('Type', TYPE_LABEL[data.employment_type])}
            {field('Email', data.email)}
            {field('Phone', data.phone)}
            {field('Started', data.start_date && d(data.start_date))}
            {field('Left', data.end_date && d(data.end_date))}
            {field('Hours', scheduleLabel({ start: data.schedule_start, end: data.schedule_end, days: data.work_days }))}
            {data.has_kiosk_pin !== undefined && field('Kiosk PIN', data.has_kiosk_pin ? 'Set' : 'Not set')}
            {data.salary_cents !== undefined && (data.pay_type === 'hourly' ? field('Hourly rate', data.hourly_rate_cents ? `${formatMoney(data.hourly_rate_cents, currency)} an hour` : 'Not set') : field('Monthly salary', formatMoney(data.salary_cents, currency)))}
            {data.payment_details !== undefined && field('Paid to', data.payment_details)}
            {data.emergency_contact !== undefined && field('Emergency contact', data.emergency_contact)}
          </dl>
          {data.notes && <p className="rounded-xl bg-muted/40 p-3 text-sm whitespace-pre-wrap">{data.notes}</p>}
          {data.balance && (
            <Callout tone="neutral">
              {data.balance.remaining} of {data.balance.allowance} days of annual leave left in {data.balance.year} ({data.balance.taken} taken, {data.balance.pending} waiting).
              {data.balance.follows_policy && data.balance.service_year ? ` From the leave policy: their ${ordinal(data.balance.service_year)} year.` : ''}
            </Callout>
          )}
          {data.leave.length > 0 && (
            <section aria-label="Leave" className="flex flex-col gap-1">
              <h3 className="text-sm font-semibold">Leave</h3>
              <ul className="flex flex-col">
                {data.leave.map((l) => (
                  <li key={l.id} className="flex items-center gap-2 py-1 text-sm">
                    <span className="min-w-0 flex-1">
                      {kindLabel(l.kind)} · {range(l.start_date, l.end_date)}
                    </span>
                    <span className={cn('rounded-full px-2 py-0.5 text-xs font-medium capitalize', STATUS_TONE[l.status])}>{l.status}</span>
                  </li>
                ))}
              </ul>
            </section>
          )}
        </div>
      )}
      <Modal open={editing} onClose={() => setEditing(false)} title={`Edit ${data?.name ?? ''}`} wide>
        {data && <EmployeeForm employee={data} employees={employees} currency={currency} onDone={(ok) => (setEditing(false), ok && reload())} />}
      </Modal>
      <Modal open={booking} onClose={() => setBooking(false)} title={`Book leave for ${data?.name ?? ''}`} description="Booked by an admin, so it’s approved straight away.">
        <LeaveForm employeeId={id} onDone={(ok) => (setBooking(false), ok && reload())} />
      </Modal>
    </SidePanel>
  );
}

// ---------- Payroll ----------

function Payroll({ currency }: { currency: string }) {
  const act = useAction();
  const { data, error, reload } = useApi<Run[]>('/hr/payroll');
  const [open, setOpen] = useState<string | null>(null);
  useRealtime((e) => e.type === 'hr.updated' && reload());
  const thisMonth = new Date().toISOString().slice(0, 7);
  const [period, setPeriod] = useState(thisMonth);
  if (error) return <ErrorState error={error} retry={reload} />;
  const start = async () => {
    const run = await act(() => api.post<Run>('/hr/payroll', { period }), `Payroll for ${monthLabel(period)} started`);
    if (run) {
      reload();
      setOpen(run.id);
    }
  };
  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-end gap-2">
        <FormField label="Month" className="w-44">
          <Input type="month" value={period} onChange={(e) => setPeriod(e.target.value)} />
        </FormField>
        <Button onClick={start} disabled={!/^\d{4}-\d{2}$/.test(period)}>
          <Icon name="plus" data-icon="inline-start" /> Run payroll
        </Button>
        <p className="basis-full text-xs text-muted-foreground">Makes a payslip for everyone with a salary that month, and pays hourly staff for the hours they clocked. Adjust allowances and deductions, approve it, then mark it paid — that books the total as a Salaries expense in Accounting.</p>
      </div>
      {!data && <LoadingRows rows={3} />}
      {data && !data.length && <EmptyState icon="billing" title="No payroll yet">Run payroll for a month to make everyone’s payslips.</EmptyState>}
      {!!data?.length && (
        <ul className="flex flex-col divide-y rounded-2xl border bg-card">
          {data.map((r) => (
            <li key={r.id}>
              <button type="button" onClick={() => setOpen(r.id)} className="payroll-row flex w-full flex-wrap items-center gap-3 p-3 text-left hover:bg-muted/50 focus-visible:bg-muted/50 focus-visible:outline-none">
                <span className="min-w-0 flex-1 text-sm font-medium">{monthLabel(r.period)}</span>
                <span className="text-xs text-muted-foreground">{r.people} people</span>
                <span className={cn('rounded-full px-2 py-0.5 text-xs font-medium capitalize', r.status === 'paid' ? 'bg-success-soft text-success' : r.status === 'approved' ? 'bg-info-soft text-info' : 'bg-muted text-muted-foreground')}>{r.status}</span>
                <span className="w-28 text-right text-sm font-semibold tabular-nums">{formatMoney(r.total_cents, currency)}</span>
              </button>
            </li>
          ))}
        </ul>
      )}
      {open && <RunPanel id={open} currency={currency} onClose={() => setOpen(null)} />}
    </div>
  );
}

function RunPanel({ id, currency, onClose }: { id: string; currency: string; onClose: () => void }) {
  const act = useAction();
  const confirm = useConfirm();
  const { data, error, reload } = useApi<Run>(`/hr/payroll/${id}`);
  const workspaceName = useSession().me!.workspace.name;
  const [editing, setEditing] = useState<Payslip | null>(null);
  const status = async (s: 'draft' | 'approved' | 'paid', done: string) => {
    if (await act(() => api.post(`/hr/payroll/${id}/status`, { status: s }), done)) reload();
  };
  const recalc = async () => {
    if (await act(() => api.post(`/hr/payroll/${id}/hours`), 'Hours recalculated from attendance')) reload();
  };
  const hourly = data?.payslips?.filter((p) => p.hours) ?? [];
  const stale = hourly.filter((p) => p.hours_changed);
  const missed = hourly.filter((p) => p.missed_clock_outs);
  const waiting = hourly.filter((p) => p.pending_overtime_minutes);
  return (
    <SidePanel open onClose={onClose} title={data ? `Payroll · ${monthLabel(data.period)}` : 'Payroll'} eyebrow="HR" aria-label="Payroll" className="data-[side=right]:sm:max-w-2xl">
      {error && <ErrorState error={error} />}
      {!data && !error && <LoadingRows rows={4} />}
      {data && (
        <div className="flex flex-col gap-4">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-2xl font-semibold tabular-nums">{formatMoney(data.total_cents, currency)}</span>
            <span className="text-sm text-muted-foreground">net pay · {data.payslips!.length} people</span>
            <span className="ml-auto flex flex-wrap gap-1">
              {data.status === 'draft' && (
                <>
                  {hourly.length > 0 && (
                    <Button size="sm" variant="outline" onClick={recalc}>
                      <Icon name="refresh" data-icon="inline-start" /> Recalculate hours
                    </Button>
                  )}
                  <Button size="sm" onClick={() => status('approved', 'Payroll approved')}>
                    Approve
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    className="text-destructive"
                    onClick={async () => {
                      if (!(await confirm({ title: 'Delete this draft payroll?', confirmLabel: 'Delete', destructive: true }))) return;
                      if (await act(() => api.del(`/hr/payroll/${id}`), 'Draft deleted')) onClose();
                    }}
                  >
                    Delete
                  </Button>
                </>
              )}
              {data.status === 'approved' && (
                <>
                  <Button size="sm" variant="outline" onClick={() => status('draft', 'Back to draft')}>
                    Back to draft
                  </Button>
                  <Button
                    size="sm"
                    onClick={async () => {
                      if (await confirm({ title: `Mark ${monthLabel(data.period)} as paid?`, description: `Books ${formatMoney(data.total_cents, currency)} as a Salaries expense in Accounting and tells everyone with an account their payslip is ready.`, confirmLabel: 'Mark as paid' })) await status('paid', 'Payroll paid');
                    }}
                  >
                    Mark as paid
                  </Button>
                </>
              )}
            </span>
          </div>
          {data.status === 'draft' && missed.length > 0 && (
            <Callout tone="warning" title="Missed clock-outs">
              {missed.map((p) => p.employee.name).join(', ')} {missed.length === 1 ? 'has' : 'have'} clock-ins with no clock-out this month, so those hours aren’t paid. Fix them in{' '}
              <a className="underline" href="/hr?tab=attendance">
                Attendance
              </a>
              , then recalculate hours.
            </Callout>
          )}
          {data.status === 'draft' && waiting.length > 0 && (
            <Callout tone="warning" title="Overtime waiting for approval" action={<Link to="/hr?tab=attendance&view=overtime" className={buttonVariants({ variant: 'outline', size: 'sm' })}>Review overtime</Link>}>
              {waiting.map((p) => `${p.employee.name} (${duration(p.pending_overtime_minutes!)})`).join(', ')}. Overtime isn’t paid until it’s approved, and this payroll can’t be approved until it’s decided. Then recalculate hours.
            </Callout>
          )}
          {data.status === 'draft' && stale.length > 0 && !missed.length && (
            <Callout tone="info" action={<Button size="sm" variant="outline" onClick={recalc}>Recalculate</Button>}>
              Attendance changed for {stale.map((p) => p.employee.name).join(', ')} since these hours were taken.
            </Callout>
          )}
          {data.status === 'paid' && <Callout tone="success">Paid{data.paid_on ? ` on ${d(data.paid_on)}` : ''}.{data.expense_id ? ' The total is in Accounting as a Salaries expense.' : ''}</Callout>}
          <div className="overflow-x-auto" tabIndex={0} aria-label="Payslips">
            <table className="w-full min-w-[34rem] text-sm">
              <thead>
                <tr className="border-b text-left text-xs text-muted-foreground">
                  <th className="py-2 font-medium">Person</th>
                  <th className="py-2 pl-3 text-right font-medium">Pay</th>
                  <th className="py-2 pl-3 text-right font-medium">+ Allowances</th>
                  <th className="py-2 pl-3 text-right font-medium">− Deductions</th>
                  <th className="py-2 pl-3 text-right font-medium">Net</th>
                  <th className="py-2">
                    <span className="sr-only">Actions</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {data.payslips!.map((p) => (
                  <tr key={p.id} className="border-b border-dashed align-top">
                    <td className="py-2 pr-2">
                      <span className="block font-medium">{p.employee.name}</span>
                      {p.hours && <span className="block text-xs text-muted-foreground tabular-nums">{hoursLine(p.hours, currency)}</span>}
                      <span className="block text-xs text-muted-foreground">{p.employee.payment_details || 'No payment details'}{p.note ? ` · ${p.note}` : ''}</span>
                    </td>
                    <td className="py-2 pl-3 text-right tabular-nums">{formatMoney(p.base_cents, currency)}</td>
                    <td className="py-2 pl-3 text-right tabular-nums">{formatMoney(p.allowances_cents, currency)}</td>
                    <td className="py-2 pl-3 text-right tabular-nums">{formatMoney(p.deductions_cents, currency)}</td>
                    <td className="py-2 pl-3 text-right font-semibold tabular-nums">{formatMoney(p.net_cents, currency)}</td>
                    {data.status !== 'draft' && (
                      <td className="py-1 pl-1 text-right">
                        <Button
                          size="icon-xs"
                          variant="ghost"
                          aria-label={`Print ${p.employee.name}’s payslip`}
                          onClick={() => printPayslip({ workspace: workspaceName, period: data.period, name: p.employee.name, jobTitle: p.employee.job_title, paymentDetails: p.employee.payment_details, base: p.base_cents, allowances: p.allowances_cents, deductions: p.deductions_cents, net: p.net_cents, note: p.note, status: data.status, currency, hours: p.hours ? hoursLine(p.hours, currency) : undefined })}
                        >
                          <Icon name="download" />
                        </Button>
                      </td>
                    )}
                    {data.status === 'draft' && (
                      <td className="py-1 pl-1 text-right">
                        <Button size="icon-xs" variant="ghost" aria-label={`Adjust ${p.employee.name}’s pay`} onClick={() => setEditing(p)}>
                          <Icon name="edit" />
                        </Button>
                      </td>
                    )}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}
      <Modal open={!!editing} onClose={() => setEditing(null)} title={`Adjust ${editing?.employee.name ?? ''}’s pay`}>
        {editing && <PayslipForm runId={id} slip={editing} currency={currency} onDone={(ok) => (setEditing(null), ok && reload())} />}
      </Modal>
    </SidePanel>
  );
}

function PayslipForm({ runId, slip, currency, onDone }: { runId: string; slip: Payslip; currency: string; onDone: (ok: boolean) => void }) {
  const act = useAction();
  const [base, setBase] = useState(centsToInput(slip.base_cents));
  const [allow, setAllow] = useState(centsToInput(slip.allowances_cents, true));
  const [deduct, setDeduct] = useState(centsToInput(slip.deductions_cents, true));
  const [note, setNote] = useState(slip.note);
  const b = parseMoney(base);
  const a = allow ? parseMoney(allow) : 0;
  const x = deduct ? parseMoney(deduct) : 0;
  const net = b !== null && a !== null && x !== null ? b + a - x : null;
  return (
    <form
      className="flex flex-col gap-4"
      onSubmit={async (e) => {
        e.preventDefault();
        if (net === null || net < 0) return;
        onDone(!!(await act(() => api.patch(`/hr/payroll/${runId}/payslips/${slip.id}`, { baseCents: b, allowancesCents: a, deductionsCents: x, note }), 'Payslip updated')));
      }}
    >
      <div className="grid grid-cols-[repeat(auto-fit,minmax(9rem,1fr))] gap-4">
        <FormField label={slip.hours ? `Pay for hours (${currency})` : `Salary (${currency})`} hint={slip.hours ? hoursLine(slip.hours, currency) : undefined}>
          <Input inputMode="decimal" value={base} onChange={(e) => setBase(e.target.value)} />
        </FormField>
        <FormField label="Allowances">
          <Input inputMode="decimal" value={allow} onChange={(e) => setAllow(e.target.value)} placeholder="0.00" />
        </FormField>
        <FormField label="Deductions" hint="Tax, advances…">
          <Input inputMode="decimal" value={deduct} onChange={(e) => setDeduct(e.target.value)} placeholder="0.00" />
        </FormField>
      </div>
      <p className={cn('text-sm', net !== null && net < 0 ? 'text-destructive' : 'text-muted-foreground')}>Net pay: {net === null ? '—' : formatMoney(Math.max(0, net), currency)}{net !== null && net < 0 ? ' — deductions are more than the pay' : ''}</p>
      <FormField label="Note (shown on the payslip)">
        <Input maxLength={500} value={note} onChange={(e) => setNote(e.target.value)} placeholder="e.g. Transport allowance; income tax" />
      </FormField>
      <FormActions>
        <Button type="button" variant="outline" onClick={() => onDone(false)}>
          Cancel
        </Button>
        <Button type="submit" disabled={net === null || net < 0}>
          Save
        </Button>
      </FormActions>
    </form>
  );
}
