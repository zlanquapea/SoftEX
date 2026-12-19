import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { Link, useLocation, useSearchParams } from 'react-router-dom';
import { api } from '../api';
import { Avatar } from '../components/Avatar';
import { Icon } from '../components/Icon';
import { useApi, useRealtime } from '../hooks';
import { formatMoney } from '../money';
import { useSession } from '../session';
import { PAYABLE_KINDS, tierSummary, type HrSettingsData } from './leavePolicy';
import {
  Callout,
  CheckboxField,
  DatePicker,
  EmptyState,
  ErrorState,
  FormActions,
  FormField,
  LoadingRows,
  Modal,
  notify,
  PasswordInput,
  Pill,
  Segmented,
  SidePanel,
  StatCard,
  StatGrid,
  TimePicker,
  useAction,
  useConfirm,
} from '@/components/kit';
import { Button, buttonVariants } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { cn } from '@/lib/utils';

// ---------- Types ----------

export type DayStatus = 'in' | 'done' | 'absent' | 'expected' | 'leave' | 'holiday' | 'off' | 'not_employed' | 'future';
export interface DayFacts {
  date: string;
  status: DayStatus;
  minutes: number;
  first_in: string | null;
  last_out: string | null;
  late_minutes: number;
  early_minutes: number;
  overtime_minutes: number;
  missing_out: boolean;
  holiday: string | null;
}
export interface Session {
  id: string;
  employee_id: string;
  work_date: string;
  clock_in: string;
  clock_out: string | null;
  source: 'self' | 'kiosk' | 'admin';
  note: string;
  edited: boolean;
}
interface Schedule {
  start: string;
  end: string;
  days: number[];
}
interface ClockData {
  employee: { id: string; name: string; has_kiosk_pin: boolean } | null;
  pay?: { hourly_rate_cents: number; overtime_percent: number; week_cents: number; leave_minutes?: number; holiday_minutes?: number; pending_overtime_minutes?: number } | null;
  timezone: string;
  grace_minutes?: number;
  today: string;
  schedule?: Schedule;
  open?: Session | null;
  forgotten?: boolean;
  today_facts?: DayFacts;
  week?: DayFacts[];
  week_minutes?: number;
  recent?: Session[];
}
interface PersonRef {
  id: string;
  name: string;
  user_id: string | null;
  job_title: string;
  department: string;
}
interface Totals {
  scheduled_days: number;
  present_days: number;
  late_days: number;
  late_minutes: number;
  early_days: number;
  absent_days: number;
  leave_days: number;
  worked_minutes: number;
  overtime_minutes: number;
  missing_outs: number;
}
interface ReportRow {
  employee: PersonRef;
  schedule: Schedule;
  days: DayFacts[];
  totals: Totals;
}
interface Register {
  date: string;
  timezone: string;
  holiday: string | null;
  summary: Record<'in' | 'done' | 'late' | 'absent' | 'expected' | 'leave' | 'off' | 'scheduled', number>;
  people: (Omit<ReportRow, 'days'> & { day: DayFacts; sessions: Session[] })[];
  forgotten: (Session & { employee_name: string })[];
}

// ---------- Formatting ----------

/** "09:05" on the office clock. */
export const clockTime = (iso: string | null | undefined, tz: string) => (iso ? new Date(iso).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', timeZone: tz }) : '—');
/** "7h 05m", "45m". */
export const duration = (minutes: number) => {
  const m = Math.max(0, Math.round(minutes));
  if (m < 60) return `${m}m`;
  return `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, '0')}m`;
};
const hoursShort = (minutes: number) => (minutes ? `${(minutes / 60).toFixed(minutes % 60 ? 1 : 0)}h` : '');
const dayName = (iso: string, long = false) => new Date(`${iso}T00:00:00Z`).toLocaleDateString(undefined, { weekday: long ? 'long' : 'short', timeZone: 'UTC' });
const dateLabel = (iso: string) => new Date(`${iso}T00:00:00Z`).toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' });
const monthLabel = (period: string) => new Date(`${period}-01T00:00:00Z`).toLocaleDateString(undefined, { month: 'long', year: 'numeric', timeZone: 'UTC' });
const shiftDay = (iso: string, n: number) => new Date(Date.parse(`${iso}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
const shiftMonth = (period: string, n: number) => {
  const [y, m] = period.split('-').map(Number);
  const d = new Date(Date.UTC(y, m - 1 + n, 1));
  return d.toISOString().slice(0, 7);
};
const WEEKDAYS = [1, 2, 3, 4, 5, 6, 0];
export const scheduleLabel = (s: Schedule) => {
  const days = WEEKDAYS.filter((d) => s.days.includes(d));
  const name = (d: number) => new Date(Date.UTC(2026, 0, 4 + d)).toLocaleDateString(undefined, { weekday: 'short', timeZone: 'UTC' });
  const contiguous = days.length > 2 && days.every((d, i) => i === 0 || WEEKDAYS.indexOf(d) === WEEKDAYS.indexOf(days[i - 1]) + 1);
  return `${contiguous ? `${name(days[0])}–${name(days[days.length - 1])}` : days.map(name).join(', ')}, ${s.start}–${s.end}`;
};

/** How each kind of day looks: a pill tone, a soft calendar cell (with text) and a solid dot (no text). */
export const STATUS: Record<DayStatus, { label: string; tone: 'success' | 'info' | 'warning' | 'danger' | 'neutral' | 'brand'; cell: string; dot: string }> = {
  in: { label: 'In', tone: 'success', cell: 'bg-success-soft text-success', dot: 'bg-success' },
  done: { label: 'Worked', tone: 'info', cell: 'bg-info-soft text-info', dot: 'bg-info' },
  absent: { label: 'Absent', tone: 'danger', cell: 'bg-destructive/10 text-destructive', dot: 'bg-destructive' },
  expected: { label: 'Not in yet', tone: 'neutral', cell: 'bg-muted text-muted-foreground', dot: 'bg-muted-foreground/40' },
  leave: { label: 'On leave', tone: 'brand', cell: 'bg-[color-mix(in_oklab,var(--c-purple)_16%,transparent)] text-foreground', dot: 'bg-[var(--c-purple)]' },
  holiday: { label: 'Holiday', tone: 'warning', cell: 'bg-[color-mix(in_oklab,var(--c-gold)_22%,transparent)] text-foreground', dot: 'bg-[var(--c-gold)]' },
  off: { label: 'Day off', tone: 'neutral', cell: 'bg-muted/50 text-muted-foreground', dot: 'bg-muted' },
  not_employed: { label: '—', tone: 'neutral', cell: 'text-muted-foreground', dot: 'bg-transparent border' },
  future: { label: 'Ahead', tone: 'neutral', cell: 'border border-dashed text-muted-foreground', dot: 'border border-dashed' },
};
const LATE = { cell: 'bg-warning-soft text-warning', dot: 'bg-warning' };

/** Re-render on a timer, for live clocks. */
function useNow(ms = 1000) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), ms);
    return () => clearInterval(t);
  }, [ms]);
  return now;
}

const elapsed = (fromIso: string, now: number) => {
  const s = Math.max(0, Math.floor((now - Date.parse(fromIso)) / 1000));
  return `${Math.floor(s / 3600)}:${String(Math.floor((s % 3600) / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
};

// ---------- Your clock ----------

/** Clock in and out, with a live timer, today's and this week's hours, and lateness against your schedule. */
export function ClockCard({ field = false }: { field?: boolean }) {
  const act = useAction();
  const currency = useSession().me!.workspace.currency ?? 'USD';
  const { data, error, reload } = useApi<ClockData>('/hr/clock');
  const [note, setNote] = useState('');
  const { hash } = useLocation();
  const siteCode = new URLSearchParams(hash.slice(1)).get('site') || undefined;
  const [location,setLocation] = useState<{lat:number;lng:number}>();
  const [locating,setLocating] = useState(false);
  const [noting, setNoting] = useState(field);
  const [pinOpen, setPinOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const now = useNow(1000);
  useRealtime((e) => e.type === 'hr.updated' && reload());
  if (error) return <ErrorState error={error} retry={reload} />;
  if (!data) return <LoadingRows rows={2} />;
  if (!data.employee) return null;
  const tz = data.timezone;
  const open = data.open && !data.forgotten ? data.open : null;
  const facts = data.today_facts!;
  // Today's total, live while clocked in.
  const todayMinutes = open ? sumClosed(data.recent ?? [], data.today) + (now - Date.parse(open.clock_in)) / 60_000 : facts.minutes;
  const weekMinutes = (data.week_minutes ?? 0) - facts.minutes + todayMinutes;
  const punch = async (action: 'in' | 'out') => {
    setBusy(true);
    const res = await act(() => api.post<{ action: string; at: string; late_minutes: number; today_minutes: number; closed_forgotten: string | null }>('/hr/clock', { action, note, location, siteCode }));
    setBusy(false);
    if (!res) return;
    setNote('');
    setNoting(false);
    setLocation(undefined);
    if (res.closed_forgotten) notify(`Your last clock-in was left open, so it was closed at ${clockTime(res.closed_forgotten, tz)} that day. Ask your manager if that’s wrong.`, 'info');
    if (action === 'in') notify(res.late_minutes ? `Clocked in at ${clockTime(res.at, tz)} — ${duration(res.late_minutes)} after your start time` : `Clocked in at ${clockTime(res.at, tz)}. Have a good day!`, res.late_minutes ? 'info' : 'success');
    else notify(`Clocked out · ${duration(res.today_minutes)} today`, 'success');
    reload();
  };
  const s = data.schedule!;
  return (
    <section aria-labelledby="clock-title" className="clock-card relative overflow-hidden rounded-3xl border bg-card">
      <div className={cn('pointer-events-none absolute inset-0 opacity-60', open ? 'bg-[radial-gradient(ellipse_at_top_right,var(--color-success-soft),transparent_60%)]' : 'bg-[radial-gradient(ellipse_at_top_right,var(--color-muted),transparent_60%)]')} />
      <div className="relative flex flex-col gap-4 p-4 sm:p-5">
        <div className="flex flex-wrap items-start gap-4">
          <div className="flex min-w-0 flex-1 flex-col gap-1">
            <h2 id="clock-title" className="flex items-center gap-2 text-sm font-medium text-muted-foreground">
              <span className={cn('inline-block size-2.5 rounded-full', open ? 'animate-pulse bg-success' : 'bg-muted-foreground/40')} aria-hidden />
              {open ? `Clocked in since ${clockTime(open.clock_in, tz)}` : 'Clocked out'}
              {open?.source === 'kiosk' && <Pill tone="neutral">Kiosk</Pill>}
            </h2>
            <p className="font-heading text-4xl font-semibold tabular-nums sm:text-5xl" aria-live="off">
              {open ? elapsed(open.clock_in, now) : duration(facts.minutes)}
            </p>
            <p className="text-sm text-muted-foreground">
              {open ? 'This stretch' : 'Today so far'} · Your hours: {scheduleLabel(s)}
            </p>
          </div>
          <div className="flex w-full flex-col gap-2 sm:w-auto sm:min-w-56">
            {open ? (
              <Button size="lg" variant="outline" className="clock-out h-14 text-base" disabled={busy || locating} onClick={() => punch('out')}>
                <Icon name="logout" data-icon="inline-start" /> Clock out
              </Button>
            ) : (
              <Button size="lg" className="clock-in h-14 text-base" disabled={busy || locating} onClick={() => punch('in')}>
                <Icon name="clock" data-icon="inline-start" /> Clock in
              </Button>
            )}
            {siteCode && <p className="text-xs">Site QR will be checked when you clock {open ? 'out' : 'in'}.</p>}
            {noting && <>
              <p className="max-w-60 text-xs text-muted-foreground">Optional GPS coordinates will be saved with this clock entry and visible to attendance reviewers.</p>
              <Button size="sm" variant="outline" disabled={busy || locating} onClick={()=>{
                if(location) return setLocation(undefined);
                if(!navigator.geolocation) return notify('Location unavailable. Use a secure connection.', 'warning');
                setLocating(true);
                navigator.geolocation.getCurrentPosition(({coords})=>{
                  setLocation({lat:coords.latitude,lng:coords.longitude});
                  setLocating(false);
                },()=>{setLocating(false);notify('Location unavailable. Check device permissions.', 'warning');},{timeout:10000});
              }}>{locating ? 'Locating…' : location ? 'Remove GPS · '+location.lat.toFixed(4)+', '+location.lng.toFixed(4) : 'Attach GPS location'}</Button>
            </>}
            {noting ? (
              <Input autoFocus maxLength={300} value={note} onChange={(e) => setNote(e.target.value)} placeholder={open ? 'e.g. Leaving early for the clinic' : 'e.g. Working from the warehouse'} aria-label="Note for your manager" />
            ) : (
              <Button size="sm" variant="ghost" className="self-center sm:self-end" onClick={() => setNoting(true)}>
                Add a note
              </Button>
            )}
          </div>
        </div>
        {data.forgotten && data.open && (
          <Callout tone="warning">
            You didn’t clock out on {dateLabel(data.open.work_date)}. When you clock in, that day closes at your scheduled end ({s.end}). Tell your manager if you left at another time.
          </Callout>
        )}
        <div className="flex flex-wrap gap-2 text-sm">
          {facts.late_minutes > 0 && <Pill tone="warning">In {duration(facts.late_minutes)} late today</Pill>}
          {facts.holiday && <Pill tone="warning">{facts.holiday}</Pill>}
          {facts.first_in && !open && <Pill tone="neutral">First in at {clockTime(facts.first_in, tz)}</Pill>}
        </div>
        <WeekStrip week={data.week ?? []} today={data.today} todayMinutes={todayMinutes} />
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-sm">
          <span>
            <strong className="tabular-nums">{duration(todayMinutes)}</strong> <span className="text-muted-foreground">today</span>
          </span>
          <span>
            <strong className="tabular-nums">{duration(weekMinutes)}</strong> <span className="text-muted-foreground">this week</span>
          </span>
          {data.pay && (
            <span title={`At ${formatMoney(data.pay.hourly_rate_cents, currency)} an hour, overtime ×${data.pay.overtime_percent / 100}, before allowances and deductions`}>
              <strong className="tabular-nums">{formatMoney(data.pay.week_cents, currency)}</strong> <span className="text-muted-foreground">earned this week{data.pay.leave_minutes || data.pay.holiday_minutes ? `, with ${[data.pay.leave_minutes ? `${duration(data.pay.leave_minutes)} paid leave` : '', data.pay.holiday_minutes ? `${duration(data.pay.holiday_minutes)} holiday` : ''].filter(Boolean).join(' and ')}` : ''}</span>
              {!!data.pay.pending_overtime_minutes && <span className="text-muted-foreground"> · {duration(data.pay.pending_overtime_minutes)} overtime waiting for approval</span>}
            </span>
          )}
          <Button size="sm" variant="link" className="ml-auto h-auto px-0" onClick={() => setPinOpen(true)}>
            <Icon name="lock" size={14} data-icon="inline-start" /> {data.employee.has_kiosk_pin ? 'Change kiosk PIN' : 'Set a kiosk PIN'}
          </Button>
        </div>
      </div>
      <Modal open={pinOpen} onClose={() => setPinOpen(false)} title={data.employee.has_kiosk_pin ? 'Change your kiosk PIN' : 'Set a kiosk PIN'} description="Use it to clock in and out on the shared device at the office. Only a scrambled copy is kept.">
        <PinForm onDone={(ok) => (setPinOpen(false), ok && reload())} />
      </Modal>
    </section>
  );
}

const sumClosed = (sessions: Session[], today: string) => sessions.filter((x) => x.work_date === today && x.clock_out).reduce((n, x) => n + (Date.parse(x.clock_out!) - Date.parse(x.clock_in)) / 60_000, 0);

function WeekStrip({ week, today, todayMinutes }: { week: DayFacts[]; today: string; todayMinutes: number }) {
  const max = Math.max(8 * 60, ...week.map((d) => (d.date === today ? todayMinutes : d.minutes)));
  return (
    <ol aria-label="This week" className="grid grid-cols-7 gap-1.5">
      {week.map((d) => {
        const minutes = d.date === today ? todayMinutes : d.minutes;
        const st = STATUS[d.status];
        return (
          <li key={d.date} className={cn('flex flex-col items-center gap-1 rounded-xl p-1.5 text-center', d.date === today && 'bg-muted/60 ring-1 ring-border')} title={`${dateLabel(d.date)}: ${st.label}${minutes ? ` · ${duration(minutes)}` : ''}${d.late_minutes ? ` · ${duration(d.late_minutes)} late` : ''}`}>
            <span className="text-[11px] font-medium text-muted-foreground">{dayName(d.date)}</span>
            <span className="relative flex h-12 w-full max-w-8 items-end overflow-hidden rounded-md bg-muted/70" aria-hidden>
              <span className={cn('w-full rounded-md transition-[height]', d.late_minutes ? 'bg-warning' : d.status === 'in' ? 'bg-success' : d.status === 'leave' ? 'bg-[var(--c-purple)]' : 'bg-info')} style={{ height: `${Math.min(100, (minutes / max) * 100)}%` }} />
            </span>
            <span className="text-[11px] tabular-nums">{minutes ? hoursShort(minutes) : d.status === 'leave' ? 'Leave' : d.status === 'holiday' ? 'Hol.' : d.status === 'absent' ? '0h' : '–'}</span>
            <span className="sr-only">{st.label}</span>
          </li>
        );
      })}
    </ol>
  );
}

function PinForm({ onDone }: { onDone: (ok: boolean) => void }) {
  const act = useAction();
  const [pin, setPin] = useState('');
  const [again, setAgain] = useState('');
  const shape = /^\d{4,8}$/.test(pin);
  const matches = pin === again;
  return (
    <form
      className="flex flex-col gap-4"
      onSubmit={async (e) => {
        e.preventDefault();
        if (!shape || !matches) return;
        onDone(!!(await act(() => api.put('/hr/me/pin', { pin }), 'Kiosk PIN saved')));
      }}
    >
      <FormField label="New PIN" hint="4 to 8 digits. Not 1234 or 0000." error={pin && !shape ? 'Digits only, 4 to 8 of them' : undefined}>
        <PasswordInput autoFocus inputMode="numeric" autoComplete="off" maxLength={8} value={pin} onChange={(e) => setPin(e.target.value.replace(/\D/g, ''))} />
      </FormField>
      <FormField label="Type it again" error={again && !matches ? 'The PINs don’t match' : undefined}>
        <PasswordInput inputMode="numeric" autoComplete="off" maxLength={8} value={again} onChange={(e) => setAgain(e.target.value.replace(/\D/g, ''))} />
      </FormField>
      <FormActions>
        <Button type="button" variant="outline" onClick={() => onDone(false)}>
          Cancel
        </Button>
        <Button type="submit" disabled={!shape || !matches}>
          Save PIN
        </Button>
      </FormActions>
    </form>
  );
}

// ---------- Attendance (register and monthly report) ----------

/** The attendance tab: a daily register and monthly report for managers, your own month for everyone else. */
export function Attendance({ isAdmin, manages, myEmployeeId, overtimeWaiting = 0 }: { isAdmin: boolean; manages: number; myEmployeeId: string | null; overtimeWaiting?: number }) {
  const { me } = useSession();
  const canRegister = isAdmin || manages > 0;
  const [params, setParams] = useSearchParams();
  const asked = params.get('view');
  const view: 'day' | 'month' | 'overtime' = canRegister && (asked === 'month' || asked === 'overtime') ? asked : canRegister ? 'day' : 'month';
  const setView = (v: 'day' | 'month' | 'overtime') => setParams(v === 'day' ? { tab: 'attendance' } : { tab: 'attendance', view: v }, { replace: true });
  const canKiosk = ['lead', 'admin', 'owner'].includes(me!.role);
  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center gap-2">
        {canRegister && (
          <Segmented
            aria-label="Attendance view"
            value={view}
            onChange={setView}
            options={[
              { value: 'day', label: 'Daily register' },
              { value: 'month', label: 'Monthly report' },
              {
                value: 'overtime',
                label: (
                  <span className="inline-flex items-center gap-1.5">
                    Overtime
                    {overtimeWaiting > 0 && (
                      <span className="rounded-full bg-warning-soft px-1.5 text-xs font-semibold text-warning tabular-nums" aria-label={`${overtimeWaiting} waiting`}>
                        {overtimeWaiting}
                      </span>
                    )}
                  </span>
                ),
              },
            ]}
          />
        )}
        {canKiosk && (
          <Link to="/hr/kiosk" className={cn(buttonVariants({ variant: 'outline', size: 'sm' }), 'ml-auto')}>
            <Icon name="monitor" data-icon="inline-start" /> Open kiosk
          </Link>
        )}
      </div>
      {view === 'overtime' ? <OvertimeQueue /> : canRegister && view === 'day' ? <DailyRegister isAdmin={isAdmin} /> : <MonthReport team={canRegister} employeeId={canRegister ? null : myEmployeeId} />}
    </div>
  );
}

// ---------- Overtime approval ----------

interface OvertimeRow {
  employee: { id: string; name: string; job_title: string; user_id: string | null };
  schedule: Schedule;
  date: string;
  worked_minutes: number;
  overtime_minutes: number;
  approved_minutes: number;
  declined_minutes: number;
  pending_minutes: number;
  first_in: string | null;
  last_out: string | null;
  holiday: string | null;
  decision: { note: string; decided_by_name: string; decided_at: string } | null;
  settled: boolean;
}
type Decide = { mode: 'part' | 'decline'; row: OvertimeRow } | null;

/** Hourly staff's overtime, day by day: approve it (all or part) to pay it at the overtime rate, or turn it down. */
function OvertimeQueue() {
  const act = useAction();
  const confirm = useConfirm();
  const [status, setStatus] = useState<'waiting' | 'decided'>('waiting');
  const [deciding, setDeciding] = useState<Decide>(null);
  const { data, error, reload } = useApi<{ approval: boolean; timezone: string; from: string; to: string; rows: OvertimeRow[] }>(`/hr/overtime?status=${status}`, [status]);
  useRealtime((e) => e.type === 'hr.updated' && reload());
  if (error) return <ErrorState error={error} retry={reload} />;
  if (!data) return <LoadingRows rows={4} />;
  if (!data.approval) {
    return (
      <Callout tone="neutral" action={<Link to="/hr?tab=settings" className={buttonVariants({ variant: 'outline', size: 'sm' })}>HR settings</Link>}>
        Overtime approval is off: hourly staff are paid for overtime as soon as they work it. Turn it on in HR settings to approve overtime before payroll.
      </Callout>
    );
  }
  const decide = (decision: 'approve' | 'decline' | 'reopen', rows: OvertimeRow[], extra: { minutes?: number; note?: string } = {}) =>
    act(
      () => api.post('/hr/overtime/decisions', { decision, note: extra.note ?? '', items: rows.map((r) => ({ employeeId: r.employee.id, date: r.date, ...(extra.minutes !== undefined ? { minutes: extra.minutes } : {}) })) }),
      decision === 'approve' ? (rows.length === 1 ? `Approved ${rows[0].employee.name}’s overtime` : `Approved ${rows.length} days of overtime`) : decision === 'decline' ? `Turned down ${rows[0].employee.name}’s overtime` : 'Reopened',
    ).then((ok) => (ok && reload(), ok));
  const total = data.rows.reduce((n, r) => n + r.pending_minutes, 0);
  return (
    <section aria-label="Overtime" className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center gap-2">
        <Segmented
          aria-label="Show overtime"
          value={status}
          onChange={setStatus}
          options={[
            { value: 'waiting', label: 'Waiting' },
            { value: 'decided', label: 'Decided' },
          ]}
        />
        <p className="text-sm text-muted-foreground">
          Since {dateLabel(data.from)}. {status === 'waiting' ? 'Overtime is paid at the overtime rate once approved, and payroll waits until it’s decided.' : 'Reopen a day to decide again, until its payroll is approved.'}
        </p>
        {status === 'waiting' && data.rows.length > 1 && (
          <Button
            size="sm"
            className="ml-auto"
            onClick={async () => {
              if (await confirm({ title: `Approve all ${duration(total)} of overtime?`, description: `${data.rows.length} days, for ${new Set(data.rows.map((r) => r.employee.id)).size} people. Each is paid at the overtime rate.`, confirmLabel: 'Approve all' })) await decide('approve', data.rows);
            }}
          >
            <Icon name="check" data-icon="inline-start" /> Approve all
          </Button>
        )}
      </div>
      {!data.rows.length && (
        <EmptyState icon="clock" title={status === 'waiting' ? 'No overtime waiting' : 'Nothing decided yet'}>
          {status === 'waiting' ? 'When hourly staff work past their scheduled hours, or on a day off or holiday, the extra time shows up here for you to approve.' : 'Overtime you approve or turn down shows up here.'}
        </EmptyState>
      )}
      {!!data.rows.length && (
        <ul className="flex flex-col divide-y rounded-2xl border bg-card">
          {data.rows.map((r) => {
            const partly = r.approved_minutes > 0 && r.declined_minutes > 0;
            return (
              <li key={`${r.employee.id}|${r.date}`} className="overtime-row flex flex-wrap items-center gap-x-4 gap-y-2 p-3">
                <Avatar user={{ name: r.employee.name, color: 'mint' }} size="sm" />
                <div className="flex min-w-0 flex-1 basis-40 flex-col">
                  <span className="truncate font-medium">{r.employee.name}</span>
                  <span className="text-sm text-muted-foreground">
                    {dateLabel(r.date)}
                    {r.holiday ? ` · ${r.holiday}` : !r.schedule.days.includes(new Date(`${r.date}T00:00:00Z`).getUTCDay()) ? ' · day off' : ''} · {clockTime(r.first_in, data.timezone)}–{clockTime(r.last_out, data.timezone)} · {duration(r.worked_minutes)} worked
                  </span>
                  {r.decision && (
                    <span className="text-xs text-muted-foreground">
                      {r.decision.decided_by_name ? `${r.decision.decided_by_name}` : 'Decided'}
                      {r.decision.note ? `: “${r.decision.note}”` : ''}
                    </span>
                  )}
                </div>
                <div className="flex flex-col items-start sm:items-end">
                  {r.pending_minutes > 0 ? (
                    <strong className="tabular-nums">
                      {duration(r.pending_minutes)} overtime{r.pending_minutes < r.overtime_minutes ? ' more' : ''}
                    </strong>
                  ) : (
                    <span className="tabular-nums">{duration(r.overtime_minutes)} overtime</span>
                  )}
                  {r.decision && (
                    <Pill tone={partly ? 'warning' : r.approved_minutes ? 'success' : 'danger'}>
                      {partly ? `${duration(r.approved_minutes)} approved` : r.approved_minutes ? 'Approved' : 'Turned down'}
                    </Pill>
                  )}
                </div>
                <div className="flex flex-wrap items-center gap-1.5">
                  {status === 'waiting' ? (
                    <>
                      <Button size="sm" onClick={() => decide('approve', [r])} aria-label={`Approve ${r.employee.name}’s overtime on ${dateLabel(r.date)}`}>
                        Approve
                      </Button>
                      <Button size="sm" variant="outline" onClick={() => setDeciding({ mode: 'part', row: r })} aria-label={`Approve part of ${r.employee.name}’s overtime on ${dateLabel(r.date)}`}>
                        Part
                      </Button>
                      <Button size="sm" variant="ghost" onClick={() => setDeciding({ mode: 'decline', row: r })} aria-label={`Turn down ${r.employee.name}’s overtime on ${dateLabel(r.date)}`}>
                        Turn down
                      </Button>
                    </>
                  ) : r.settled ? (
                    <span className="text-xs text-muted-foreground">Payroll approved</span>
                  ) : (
                    <Button size="sm" variant="outline" onClick={() => decide('reopen', [r])} aria-label={`Reopen ${r.employee.name}’s overtime on ${dateLabel(r.date)}`}>
                      Reopen
                    </Button>
                  )}
                </div>
              </li>
            );
          })}
        </ul>
      )}
      <Modal open={!!deciding} onClose={() => setDeciding(null)} title={deciding?.mode === 'part' ? 'Approve part of the overtime' : 'Turn down overtime'}>
        {deciding && <DecideForm key={`${deciding.mode}${deciding.row.employee.id}${deciding.row.date}`} deciding={deciding} onDone={async (minutes, note) => (await decide(deciding.mode === 'part' ? 'approve' : 'decline', [deciding.row], { minutes, note })) && setDeciding(null)} onCancel={() => setDeciding(null)} />}
      </Modal>
    </section>
  );
}

function DecideForm({ deciding, onDone, onCancel }: { deciding: NonNullable<Decide>; onDone: (minutes: number | undefined, note: string) => void; onCancel: () => void }) {
  const r = deciding.row;
  const [hours, setHours] = useState(String(Math.floor(r.overtime_minutes / 60)));
  const [mins, setMins] = useState(String(r.overtime_minutes % 60));
  const [note, setNote] = useState('');
  const minutes = Number(hours || 0) * 60 + Number(mins || 0);
  const tooMuch = minutes > r.overtime_minutes;
  return (
    <form
      className="flex flex-col gap-4"
      onSubmit={(e) => {
        e.preventDefault();
        if (deciding.mode === 'part' && tooMuch) return;
        onDone(deciding.mode === 'part' ? minutes : undefined, note);
      }}
    >
      <p className="text-sm text-muted-foreground">
        {r.employee.name}, {dateLabel(r.date)}: {duration(r.overtime_minutes)} of overtime.{' '}
        {deciding.mode === 'part' ? 'The rest is turned down.' : 'It won’t be paid at the overtime rate.'}
      </p>
      {deciding.mode === 'part' && (
        <FormField label="Overtime to approve" error={tooMuch ? `At most ${duration(r.overtime_minutes)}` : undefined}>
          <div className="flex items-center gap-2">
            <Input inputMode="numeric" aria-label="Hours" className="w-16" value={hours} onChange={(e) => setHours(e.target.value.replace(/\D/g, '').slice(0, 2))} />
            <span className="text-sm text-muted-foreground">h</span>
            <Input inputMode="numeric" aria-label="Minutes" className="w-16" value={mins} onChange={(e) => setMins(e.target.value.replace(/\D/g, '').slice(0, 2))} />
            <span className="text-sm text-muted-foreground">min</span>
          </div>
        </FormField>
      )}
      <FormField label="Note (optional)" hint={r.employee.user_id ? 'They’re told what you decided, with this note.' : undefined}>
        <Input maxLength={500} value={note} onChange={(e) => setNote(e.target.value)} placeholder={deciding.mode === 'part' ? 'e.g. Only the stock count was agreed' : 'e.g. Not agreed in advance'} />
      </FormField>
      <FormActions>
        <Button type="button" variant="ghost" onClick={onCancel}>
          Cancel
        </Button>
        <Button type="submit" variant={deciding.mode === 'decline' ? 'destructive' : 'default'} disabled={deciding.mode === 'part' && (tooMuch || Number(mins) > 59)}>
          {deciding.mode === 'part' ? `Approve ${duration(Math.min(minutes, r.overtime_minutes))}` : 'Turn down'}
        </Button>
      </FormActions>
    </form>
  );
}

type RegisterFilter = 'all' | 'in' | 'late' | 'absent' | 'away';
export function TeamToday({ leave, overtime }: { leave: number; overtime: number }) {
  const { data, error, reload } = useApi<Register>('/hr/attendance');
  useRealtime((e) => e.type === 'hr.updated' && reload());
  useEffect(() => {
    const timer = window.setInterval(reload, 60_000);
    return () => window.clearInterval(timer);
  }, [reload]);
  if (error) return <ErrorState error={error} retry={reload} />;
  if (!data) return <LoadingRows rows={4} />;
  const s = data.summary;
  const groups = [
    ['In now', s.in, 'bg-teal-500'],
    ['Finished', s.done, 'bg-indigo-400'],
    ['Expected', s.expected, 'bg-sky-400'],
    ['Absent', s.absent, 'bg-rose-400'],
    ['On leave', s.leave, 'bg-amber-400'],
    ['Off duty', s.off, 'bg-slate-400'],
  ] as const;
  const total = groups.reduce((sum, [, count]) => sum + count, 0);
  let offset = 0;
  const stops = groups.map(([, count, color]) => {
    const start = offset;
    offset += 100 * count / (total || 1);
    return `var(--color-${color.slice(3)}) ${start}% ${offset}%`;
  });
  return (
    <section aria-label="Team today" className="flex flex-col justify-between gap-4 rounded-3xl border bg-card p-4 sm:p-5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="font-heading text-lg font-semibold">Team today</h2>
        <span className="text-xs text-muted-foreground">{dateLabel(data.date)} · {data.timezone}</span>
      </div>
      <div className="flex flex-wrap items-center justify-around gap-4">
        <div className="grid size-28 place-items-center rounded-full bg-muted" style={{ backgroundImage: total ? `conic-gradient(${stops.join(',')})` : undefined }}>
          <div className="grid size-[84px] content-center rounded-full bg-card text-center">
            <strong className="text-2xl tabular-nums">{total}</strong>
            <span className="text-xs text-muted-foreground">People</span>
          </div>
        </div>
        <dl className="min-w-32 flex-1 space-y-1 text-sm">
          {groups.map(([label, count, color]) => (
            <div key={label} className="flex items-center justify-between gap-2">
              <dt className="flex items-center gap-2"><span className={cn('size-2 rounded-full', color)} />{label}</dt>
              <dd className="font-semibold tabular-nums">{count}</dd>
            </div>
          ))}
        </dl>
      </div>
      <div className="divide-y border-t text-sm">
        {([
          ['Daily register', 'attendance', s.late + ' late'],
          ['Leave requests', 'team', leave + ' pending'],
          ['Overtime', 'attendance&view=overtime', overtime + ' pending'],
        ] as const).map(([label, tab, hint]) => (
          <Link key={tab} to={`?tab=${tab}`} className="flex items-center gap-2 py-2 font-medium hover:underline">
            {label}<span className="ml-auto text-xs text-muted-foreground">{hint}</span><Icon name="arrow" className="size-4" />
          </Link>
        ))}
      </div>
    </section>
  );
}


function DailyRegister({ isAdmin }: { isAdmin: boolean }) {
  const [date, setDate] = useState<string | null>(null);
  const [filter, setFilter] = useState<RegisterFilter>('all');
  const [query, setQuery] = useState('');
  const [open, setOpen] = useState<{ employee: PersonRef; date: string } | null>(null);
  const { data, error, reload } = useApi<Register>(`/hr/attendance${date ? `?date=${date}` : ''}`, [date]);
  useRealtime((e) => e.type === 'hr.updated' && reload());
  useNow(60_000);
  if (error) return <ErrorState error={error} retry={reload} />;
  if (!data) return <LoadingRows rows={5} />;
  const tz = data.timezone;
  const day = data.date;
  const isToday = !date;
  const q = query.trim().toLowerCase();
  const people = data.people.filter((p) => {
    if (q && !`${p.employee.name} ${p.employee.department} ${p.employee.job_title}`.toLowerCase().includes(q)) return false;
    if (filter === 'in') return p.day.status === 'in';
    if (filter === 'late') return p.day.late_minutes > 0;
    if (filter === 'absent') return p.day.status === 'absent';
    if (filter === 'away') return ['leave', 'holiday', 'off'].includes(p.day.status);
    return true;
  });
  const s = data.summary;
  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center gap-2">
        <Button size="icon-sm" variant="outline" aria-label="Previous day" onClick={() => setDate((d) => shiftDay(d ?? day, -1))}>
          <Icon name="arrow" className="rotate-180" />
        </Button>
        <DatePicker value={day} clearable={false} onChange={(v) => v && setDate(v)} className="w-48" aria-label="Day" />
        <Button size="icon-sm" variant="outline" aria-label="Next day" disabled={isToday} onClick={() => setDate((d) => shiftDay(d ?? day, 1))}>
          <Icon name="arrow" />
        </Button>
        {!isToday && (
          <Button size="sm" variant="ghost" onClick={() => setDate(null)}>
            Today
          </Button>
        )}
        <span className="ml-auto text-xs text-muted-foreground">Times on the office clock ({tz})</span>
      </div>
      {data.holiday && <Callout tone="info">{data.holiday} — a public holiday.</Callout>}
      <StatGrid>
        <StatCard label={isToday ? 'In now' : 'Worked'} value={isToday ? s.in : s.in + s.done} hint={`of ${s.scheduled} expected`} tone="success" />
        <StatCard label="Late" value={s.late} tone={s.late ? 'warning' : 'default'} hint={s.late ? 'After their start time and grace period' : 'Everyone on time'} />
        <StatCard label={isToday ? 'Absent or not in yet' : 'Absent'} value={s.absent + (isToday ? s.expected : 0)} tone={s.absent ? 'danger' : 'default'} hint={isToday && s.expected ? `${s.expected} not due in yet` : undefined} />
        <StatCard label="On leave or off" value={s.leave + s.off} />
      </StatGrid>
      {data.forgotten.length > 0 && (
        <Callout tone="warning" title={`${data.forgotten.length} missed clock-out${data.forgotten.length === 1 ? '' : 's'}`}>
          <ul className="mt-1 flex flex-col gap-1">
            {data.forgotten.map((f) => (
              <li key={f.id} className="flex flex-wrap items-center gap-2">
                <span className="min-w-0 flex-1">
                  {f.employee_name} · in at {clockTime(f.clock_in, tz)} on {dateLabel(f.work_date)}, never clocked out
                </span>
                <Button size="xs" variant="outline" onClick={() => setOpen({ employee: { id: f.employee_id, name: f.employee_name, user_id: null, job_title: '', department: '' }, date: f.work_date })}>
                  Fix
                </Button>
              </li>
            ))}
          </ul>
        </Callout>
      )}
      <div className="flex flex-wrap items-center gap-2">
        <Segmented
          aria-label="Show"
          value={filter}
          onChange={setFilter}
          options={[
            { value: 'all', label: `Everyone (${data.people.length})` },
            { value: 'in', label: 'In' },
            { value: 'late', label: 'Late' },
            { value: 'absent', label: 'Absent' },
            { value: 'away', label: 'Away' },
          ]}
        />
        <Input type="search" value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Find a person" aria-label="Find a person" className="h-8 w-full sm:ml-auto sm:w-56" />
      </div>
      {!people.length && <p className="rounded-2xl border border-dashed p-6 text-center text-sm text-muted-foreground">Nobody matches.</p>}
      {!!people.length && (
        <div className="overflow-hidden rounded-2xl border bg-card">
        <div className="hidden grid-cols-[auto_minmax(0,1fr)_7rem_7rem_5rem_auto] gap-x-3 border-b px-3 py-2 text-xs text-muted-foreground sm:grid" aria-hidden>
          <span className="w-8" />
          <span>Person</span>
          <span>First in</span>
          <span>Last out</span>
          <span className="text-right">Hours</span>
          <span className="w-16 text-right">Status</span>
        </div>
        <ul className="flex flex-col divide-y" aria-label="Register">
          {people.map((p) => {
            const st = STATUS[p.day.status];
            return (
              <li key={p.employee.id}>
                <button type="button" onClick={() => setOpen({ employee: p.employee, date: day })} className="attendance-row grid w-full grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-x-3 gap-y-1 p-3 text-left hover:bg-muted/50 focus-visible:bg-muted/50 focus-visible:outline-none sm:grid-cols-[auto_minmax(0,1fr)_7rem_7rem_5rem_auto]">
                  <Avatar user={{ name: p.employee.name, color: 'mint' }} size="md" />
                  <span className="min-w-0">
                    <span className="block truncate text-sm font-medium">{p.employee.name}</span>
                    <span className="block truncate text-xs text-muted-foreground">{[p.employee.job_title, p.employee.department].filter(Boolean).join(' · ') || scheduleLabel(p.schedule)}</span>
                  </span>
                  <span className="col-start-2 row-start-2 flex flex-wrap gap-x-3 text-xs text-muted-foreground sm:contents">
                    <span className="tabular-nums sm:text-sm sm:text-foreground">
                      <span className="sm:sr-only">In </span>
                      {clockTime(p.day.first_in, tz)}
                      {p.day.late_minutes > 0 && <span className="ml-1 text-xs text-warning">+{duration(p.day.late_minutes)}</span>}
                    </span>
                    <span className="tabular-nums sm:text-sm sm:text-foreground">
                      <span className="sm:sr-only">Out </span>
                      {p.day.status === 'in' ? '…' : clockTime(p.day.last_out, tz)}
                      {p.day.early_minutes > 0 && <span className="ml-1 text-xs text-warning">−{duration(p.day.early_minutes)}</span>}
                    </span>
                    <span className="tabular-nums sm:text-right sm:text-sm sm:text-foreground">{p.day.minutes ? duration(p.day.minutes) : ''}</span>
                  </span>
                  <span className="col-start-3 row-span-2 row-start-1 flex justify-end sm:col-start-auto sm:row-span-1 sm:min-w-16">
                    <Pill tone={p.day.missing_out ? 'warning' : st.tone}>{p.day.missing_out ? 'No clock-out' : st.label}</Pill>
                  </span>
                </button>
              </li>
            );
          })}
        </ul>
        </div>
      )}
      {open && <DayPanel employee={open.employee} date={open.date} tz={tz} isAdmin={isAdmin} onClose={() => setOpen(null)} />}
    </div>
  );
}

/** One person's day: each clock-in and clock-out, with audited corrections for admins and managers. */
function DayPanel({ employee, date, tz, isAdmin, onClose }: { employee: PersonRef; date: string; tz: string; isAdmin: boolean; onClose: () => void }) {
  const { me } = useSession();
  const act = useAction();
  const { data, error, reload } = useApi<Session[]>(`/hr/attendance/sessions?employeeId=${employee.id}&date=${date}`);
  const [editing, setEditing] = useState<Session | 'new' | null>(null);
  const [removing, setRemoving] = useState<Session | null>(null);
  const [reason, setReason] = useState('');
  useRealtime((e) => e.type === 'hr.updated' && reload());
  const canFix = isAdmin || employee.user_id !== me!.user.id;
  const total = (data ?? []).reduce((n, x) => n + ((x.clock_out ? Date.parse(x.clock_out) : Date.now()) - Date.parse(x.clock_in)) / 60_000, 0);
  return (
    <SidePanel open onClose={onClose} title={employee.name} eyebrow={dateLabel(date)} aria-label="Attendance for the day">
      {error && <ErrorState error={error} />}
      {!data && !error && <LoadingRows rows={3} />}
      {data && (
        <div className="flex flex-col gap-4">
          <p className="text-sm text-muted-foreground">
            {data.length ? `${duration(total)} on ${data.length} ${data.length === 1 ? 'stretch' : 'stretches'}.` : 'No time recorded on this day.'} Times are on the office clock ({tz}).
          </p>
          {!!data.length && (
            <ol className="flex flex-col gap-2">
              {data.map((x) => (
                <li key={x.id} className="session-row flex flex-wrap items-center gap-2 rounded-2xl border p-3">
                  <span className="flex min-w-0 flex-1 flex-col">
                    <span className="text-sm font-medium tabular-nums">
                      {clockTime(x.clock_in, tz)} – {x.clock_out ? clockTime(x.clock_out, tz) : 'still in'}
                      {x.clock_out && x.clock_out.slice(0, 10) !== x.clock_in.slice(0, 10) && <span className="ml-1 text-xs text-muted-foreground">(next day)</span>}
                    </span>
                    <span className="text-xs text-muted-foreground">
                      {x.source === 'kiosk' ? 'At the kiosk' : x.source === 'admin' ? 'Added by a manager' : 'From their account'}
                      {x.edited && x.source !== 'admin' ? ' · corrected' : ''}
                      {x.note ? ` · “${x.note}”` : ''}
                    </span>
                  </span>
                  {canFix && (
                    <span className="flex gap-1">
                      <Button size="icon-xs" variant="ghost" aria-label="Correct these times" onClick={() => setEditing(x)}>
                        <Icon name="edit" />
                      </Button>
                      <Button size="icon-xs" variant="ghost" aria-label="Remove these times" onClick={() => (setRemoving(x), setReason(''))}>
                        <Icon name="trash" />
                      </Button>
                    </span>
                  )}
                </li>
              ))}
            </ol>
          )}
          {canFix ? (
            <Button variant="outline" className="self-start" onClick={() => setEditing('new')}>
              <Icon name="plus" data-icon="inline-start" /> Add time
            </Button>
          ) : (
            <Callout tone="neutral">Your own time is corrected by your manager or an admin.</Callout>
          )}
          <p className="text-xs text-muted-foreground">Every correction needs a reason, is kept in the audit log, and the person is told.</p>
        </div>
      )}
      <Modal open={!!editing} onClose={() => setEditing(null)} title={editing === 'new' ? `Add time for ${employee.name}` : 'Correct these times'}>
        {editing && <CorrectionForm employeeId={employee.id} date={date} session={editing === 'new' ? null : editing} tz={tz} onDone={(ok) => (setEditing(null), ok && reload())} />}
      </Modal>
      <Modal open={!!removing} onClose={() => setRemoving(null)} title="Remove these times?" description={removing ? `${clockTime(removing.clock_in, tz)} – ${removing.clock_out ? clockTime(removing.clock_out, tz) : 'still in'}` : undefined}>
        <form
          className="flex flex-col gap-4"
          onSubmit={async (e) => {
            e.preventDefault();
            if (await act(() => api.del(`/hr/attendance/${removing!.id}`, { note: reason }), 'Removed')) {
              setRemoving(null);
              reload();
            }
          }}
        >
          <FormField label="Why?" hint="Kept in the audit log">
            <Input autoFocus required maxLength={300} value={reason} onChange={(e) => setReason(e.target.value)} placeholder="e.g. Entered twice" />
          </FormField>
          <FormActions>
            <Button type="button" variant="outline" onClick={() => setRemoving(null)}>
              Cancel
            </Button>
            <Button type="submit" variant="destructive" disabled={!reason.trim()}>
              Remove
            </Button>
          </FormActions>
        </form>
      </Modal>
    </SidePanel>
  );
}

const officeHHMM = (iso: string, tz: string) => new Date(iso).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZone: tz });

function CorrectionForm({ employeeId, date, session, tz, onDone }: { employeeId: string; date: string; session: Session | null; tz: string; onDone: (ok: boolean) => void }) {
  const act = useAction();
  const [day, setDay] = useState(session?.work_date ?? date);
  const [start, setStart] = useState(session ? officeHHMM(session.clock_in, tz) : '09:00');
  const [end, setEnd] = useState(session?.clock_out ? officeHHMM(session.clock_out, tz) : session ? '' : '17:00');
  const [stillIn, setStillIn] = useState(!!session && !session.clock_out);
  const [note, setNote] = useState('');
  const overnight = !stillIn && end && end < start;
  const valid = !!day && /^\d\d:\d\d$/.test(start) && (stillIn || /^\d\d:\d\d$/.test(end)) && end !== start && note.trim();
  return (
    <form
      className="flex flex-col gap-4"
      onSubmit={async (e) => {
        e.preventDefault();
        if (!valid) return;
        const body = { date: day, start, end: stillIn ? null : end, note };
        onDone(!!(await act(() => (session ? api.patch(`/hr/attendance/${session.id}`, body) : api.post('/hr/attendance', { ...body, employeeId })), session ? 'Times corrected' : 'Time added')));
      }}
    >
      <FormField label="Day">
        <DatePicker value={day} clearable={false} onChange={(v) => v && setDay(v)} />
      </FormField>
      <div className="grid max-w-sm grid-cols-2 gap-4">
        <FormField label="In at">
          <TimePicker value={start} onChange={setStart} aria-label="In at" className="w-full" />
        </FormField>
        <FormField label="Out at" hint={overnight ? 'The next day' : undefined}>
          <TimePicker value={end} onChange={setEnd} disabled={stillIn} aria-label="Out at" className="w-full" />
        </FormField>
      </div>
      <CheckboxField label="Still at work (no clock-out yet)" checked={stillIn} onCheckedChange={(v) => setStillIn(!!v)} />
      <FormField label="Reason" hint="They’ll be told, and it’s kept in the audit log">
        <Input required maxLength={300} value={note} onChange={(e) => setNote(e.target.value)} placeholder="e.g. Forgot to clock out — left at 17:30" />
      </FormField>
      <p className="text-xs text-muted-foreground">Times are on the office clock ({tz}).</p>
      <FormActions>
        <Button type="button" variant="outline" onClick={() => onDone(false)}>
          Cancel
        </Button>
        <Button type="submit" disabled={!valid}>
          {session ? 'Save' : 'Add time'}
        </Button>
      </FormActions>
    </form>
  );
}

/** A month per person: days present, late, absent and on leave, hours and overtime, with a strip of every day. */
function MonthReport({ team, employeeId }: { team: boolean; employeeId: string | null }) {
  const [month, setMonth] = useState<string | null>(null);
  const [open, setOpen] = useState<ReportRow | null>(null);
  const params = new URLSearchParams();
  if (month) params.set('month', month);
  if (employeeId) params.set('employeeId', employeeId);
  const { data, error, reload } = useApi<{ month: string; timezone: string; people: ReportRow[] }>(`/hr/attendance/report?${params}`, [month, employeeId]);
  useRealtime((e) => e.type === 'hr.updated' && reload());
  if (error) return <ErrorState error={error} retry={reload} />;
  if (!data) return <LoadingRows rows={5} />;
  const current = new Date().toISOString().slice(0, 7);
  const sum = (k: keyof Totals) => data.people.reduce((n, p) => n + p.totals[k], 0);
  const nav = (
    <div className="flex flex-wrap items-center gap-2">
      <Button size="icon-sm" variant="outline" aria-label="Previous month" onClick={() => setMonth((m) => shiftMonth(m ?? data.month, -1))}>
        <Icon name="arrow" className="rotate-180" />
      </Button>
      <strong className="min-w-36 text-center font-heading text-base">{monthLabel(data.month)}</strong>
      <Button size="icon-sm" variant="outline" aria-label="Next month" disabled={data.month >= current} onClick={() => setMonth((m) => shiftMonth(m ?? data.month, 1))}>
        <Icon name="arrow" />
      </Button>
      {team && (
        <a href={`/api/hr/attendance/report?month=${data.month}&format=csv`} download className={cn(buttonVariants({ variant: 'outline', size: 'sm' }), 'ml-auto')}>
          <Icon name="download" data-icon="inline-start" /> Download CSV
        </a>
      )}
    </div>
  );
  if (!team) {
    const row = data.people[0];
    if (!row) return <EmptyState icon="clock" title="No attendance yet">Once you’re set up in HR, your month shows here.</EmptyState>;
    return (
      <div className="flex flex-col gap-4">
        {nav}
        <TotalsCards totals={row.totals} />
        <MonthCalendar row={row} tz={data.timezone} />
      </div>
    );
  }
  return (
    <div className="flex flex-col gap-4">
      {nav}
      <StatGrid>
        <StatCard label="Hours worked" value={duration(sum('worked_minutes'))} hint={`${duration(sum('overtime_minutes'))} overtime`} />
        <StatCard label="Late arrivals" value={sum('late_days')} tone={sum('late_days') ? 'warning' : 'default'} hint={`${duration(sum('late_minutes'))} in all`} />
        <StatCard label="Days absent" value={sum('absent_days')} tone={sum('absent_days') ? 'danger' : 'default'} hint="Work days with no time and no leave" />
        <StatCard label="Missed clock-outs" value={sum('missing_outs')} tone={sum('missing_outs') ? 'warning' : 'default'} />
      </StatGrid>
      {!data.people.length && <EmptyState icon="users" title="Nobody to report on">Add people in HR to track their attendance.</EmptyState>}
      {!!data.people.length && (
        <div className="overflow-x-auto rounded-2xl border bg-card" tabIndex={0} aria-label="Attendance by person">
          <table className="w-full min-w-[46rem] text-sm">
            <thead>
              <tr className="border-b text-left text-xs text-muted-foreground">
                <th className="p-3 font-medium">Person</th>
                <th className="p-3 text-right font-medium">Present</th>
                <th className="p-3 text-right font-medium">Late</th>
                <th className="p-3 text-right font-medium">Absent</th>
                <th className="p-3 text-right font-medium">Leave</th>
                <th className="p-3 text-right font-medium">Hours</th>
                <th className="p-3 text-right font-medium">Overtime</th>
                <th className="p-3 font-medium">Every day</th>
              </tr>
            </thead>
            <tbody>
              {data.people.map((r) => (
                <tr key={r.employee.id} className="report-row border-b border-dashed last:border-0 hover:bg-muted/40">
                  <td className="p-3">
                    <button type="button" className="text-left font-medium underline-offset-2 hover:underline focus-visible:underline focus-visible:outline-none" onClick={() => setOpen(r)}>
                      {r.employee.name}
                    </button>
                    <span className="block text-xs text-muted-foreground">{r.employee.department || r.employee.job_title}</span>
                  </td>
                  <td className="p-3 text-right tabular-nums">
                    {r.totals.present_days}
                    <span className="text-muted-foreground">/{r.totals.scheduled_days}</span>
                  </td>
                  <td className={cn('p-3 text-right tabular-nums', r.totals.late_days > 0 && 'text-warning')}>{r.totals.late_days || '–'}</td>
                  <td className={cn('p-3 text-right tabular-nums', r.totals.absent_days > 0 && 'text-destructive')}>{r.totals.absent_days || '–'}</td>
                  <td className="p-3 text-right tabular-nums">{r.totals.leave_days || '–'}</td>
                  <td className="p-3 text-right tabular-nums">{duration(r.totals.worked_minutes)}</td>
                  <td className="p-3 text-right tabular-nums">{r.totals.overtime_minutes ? duration(r.totals.overtime_minutes) : '–'}</td>
                  <td className="p-3">
                    <DayDots days={r.days} />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <Legend />
      {open && (
        <SidePanel open onClose={() => setOpen(null)} title={open.employee.name} eyebrow={monthLabel(data.month)} aria-label="Month for one person" className="data-[side=right]:sm:max-w-xl">
          <div className="flex flex-col gap-4">
            <p className="text-sm text-muted-foreground">{scheduleLabel(open.schedule)}</p>
            <TotalsCards totals={open.totals} />
            <MonthCalendar row={open} tz={data.timezone} />
          </div>
        </SidePanel>
      )}
    </div>
  );
}

function TotalsCards({ totals }: { totals: Totals }) {
  return (
    <StatGrid>
      <StatCard label="Days present" value={totals.present_days} hint={`of ${totals.scheduled_days} work days`} />
      <StatCard label="Hours worked" value={duration(totals.worked_minutes)} hint={totals.overtime_minutes ? `${duration(totals.overtime_minutes)} overtime` : 'No overtime'} />
      <StatCard label="Late" value={totals.late_days} tone={totals.late_days ? 'warning' : 'default'} hint={totals.late_minutes ? `${duration(totals.late_minutes)} in all` : 'Always on time'} />
      <StatCard label="Absent" value={totals.absent_days} tone={totals.absent_days ? 'danger' : 'default'} hint={`${totals.leave_days} on leave`} />
    </StatGrid>
  );
}

function DayDots({ days }: { days: DayFacts[] }) {
  return (
    <span className="flex flex-wrap gap-0.5" role="img" aria-label={summarizeDays(days)}>
      {days.map((d) => (
        <span key={d.date} title={`${dateLabel(d.date)}: ${d.missing_out ? 'No clock-out' : STATUS[d.status].label}${d.minutes ? ` · ${duration(d.minutes)}` : ''}${d.late_minutes ? ` · ${duration(d.late_minutes)} late` : ''}`} className={cn('size-2.5 rounded-[3px]', d.late_minutes > 0 ? LATE.dot : STATUS[d.status].dot, d.missing_out && 'ring-1 ring-warning')} />
      ))}
    </span>
  );
}

const summarizeDays = (days: DayFacts[]) => {
  const n = (s: DayStatus) => days.filter((d) => d.status === s).length;
  return `${n('done') + n('in')} worked, ${days.filter((d) => d.late_minutes > 0).length} late, ${n('absent')} absent, ${n('leave')} on leave`;
};

function Legend() {
  const items: [string, string][] = [
    [STATUS.done.dot, 'Worked'],
    [LATE.dot, 'Late'],
    [STATUS.absent.dot, 'Absent'],
    [STATUS.leave.dot, 'On leave'],
    [STATUS.holiday.dot, 'Holiday'],
    [STATUS.off.dot, 'Day off'],
  ];
  return (
    <ul className="flex flex-wrap gap-3 text-xs text-muted-foreground" aria-label="Key">
      {items.map(([cls, label]) => (
        <li key={label} className="flex items-center gap-1.5">
          <span className={cn('size-2.5 rounded-[3px]', cls)} aria-hidden />
          {label}
        </li>
      ))}
    </ul>
  );
}

/** A month as a calendar: each day's status and hours. */
function MonthCalendar({ row, tz }: { row: ReportRow; tz: string }) {
  const first = row.days[0]?.date;
  if (!first) return null;
  const lead = (new Date(`${first}T00:00:00Z`).getUTCDay() + 6) % 7;
  return (
    <div className="flex flex-col gap-2">
      <ol className="grid grid-cols-7 gap-1 text-center text-[11px] text-muted-foreground" aria-hidden>
        {WEEKDAYS.map((d) => (
          <li key={d}>{new Date(Date.UTC(2026, 0, 4 + d)).toLocaleDateString(undefined, { weekday: 'narrow', timeZone: 'UTC' })}</li>
        ))}
      </ol>
      <ol className="grid grid-cols-7 gap-1" aria-label="Days of the month">
        {Array.from({ length: lead }, (_, i) => (
          <li key={`pad-${i}`} aria-hidden />
        ))}
        {row.days.map((d) => {
          const st = STATUS[d.status];
          return (
            <li key={d.date} className={cn('flex aspect-square min-h-10 flex-col items-center justify-center rounded-lg p-0.5 text-center', d.late_minutes > 0 ? LATE.cell : st.cell, d.missing_out && 'ring-2 ring-warning')} title={`${dateLabel(d.date)}: ${st.label}${d.first_in ? ` · in ${clockTime(d.first_in, tz)}` : ''}${d.last_out ? `, out ${clockTime(d.last_out, tz)}` : ''}${d.late_minutes ? ` · ${duration(d.late_minutes)} late` : ''}${d.holiday ? ` · ${d.holiday}` : ''}`}>
              <span className="text-xs font-semibold">{Number(d.date.slice(8))}</span>
              <span className="text-[10px] leading-none font-medium tabular-nums">{d.minutes ? hoursShort(d.minutes) : ''}</span>
              <span className="sr-only">
                {st.label}
                {d.late_minutes ? `, ${duration(d.late_minutes)} late` : ''}
              </span>
            </li>
          );
        })}
      </ol>
      <Legend />
    </div>
  );
}

// ---------- Org chart ----------

interface OrgPerson {
  id: string;
  name: string;
  job_title: string;
  department: string;
  manager: { id: string; name: string } | null;
  active: boolean;
}

/** Who reports to whom, as a tree that works at any width. */
export function OrgChart({ employees, onOpen }: { employees: OrgPerson[]; onOpen: (id: string) => void }) {
  const active = employees.filter((e) => e.active);
  const ids = new Set(active.map((e) => e.id));
  const children = new Map<string, OrgPerson[]>();
  for (const e of active) {
    const key = e.manager && ids.has(e.manager.id) ? e.manager.id : '';
    children.set(key, [...(children.get(key) ?? []), e]);
  }
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  const count = (id: string): number => (children.get(id) ?? []).reduce((n, c) => n + 1 + count(c.id), 0);
  const node = (e: OrgPerson, depth: number, seen: Set<string>): ReactNode => {
    if (seen.has(e.id)) return null;
    const next = new Set(seen).add(e.id);
    const kids = children.get(e.id) ?? [];
    const shut = collapsed.has(e.id);
    return (
      <li key={e.id} className="relative flex flex-col gap-2">
        <div className="org-node flex items-center gap-2">
          {kids.length > 0 ? (
            <Button size="icon-xs" variant="ghost" aria-expanded={!shut} aria-label={`${shut ? 'Show' : 'Hide'} ${e.name}’s team`} onClick={() => setCollapsed((c) => (c.has(e.id) ? new Set([...c].filter((x) => x !== e.id)) : new Set(c).add(e.id)))}>
              <Icon name="arrow" className={cn('transition-transform', !shut && 'rotate-90')} />
            </Button>
          ) : (
            <span className="size-6 shrink-0" aria-hidden />
          )}
          <button type="button" onClick={() => onOpen(e.id)} className="flex min-w-0 flex-1 items-center gap-3 rounded-2xl border bg-card p-2.5 pr-3 text-left shadow-xs hover:shadow-md focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none sm:flex-none sm:min-w-72">
            <Avatar user={{ name: e.name, color: 'mint' }} size="md" />
            <span className="flex min-w-0 flex-1 flex-col">
              <span className="truncate text-sm font-medium">{e.name}</span>
              <span className="truncate text-xs text-muted-foreground">{[e.job_title, e.department].filter(Boolean).join(' · ') || '—'}</span>
            </span>
            {kids.length > 0 && <Pill tone="neutral">{count(e.id)}</Pill>}
          </button>
        </div>
        {kids.length > 0 && !shut && <ul className="ml-3 flex flex-col gap-2 border-l border-dashed pl-4 sm:ml-6 sm:pl-6">{kids.map((k) => node(k, depth + 1, next))}</ul>}
      </li>
    );
  };
  const roots = children.get('') ?? [];
  if (!active.length) return <EmptyState icon="users" title="Nobody added yet">Add people and their managers to see the chart.</EmptyState>;
  return (
    <div className="flex flex-col gap-3">
      <p className="text-sm text-muted-foreground">Set someone’s manager on their record to place them. The number is everyone under that person.</p>
      <ul className="flex flex-col gap-3" aria-label="Org chart">
        {roots.map((r) => node(r, 0, new Set()))}
      </ul>
    </div>
  );
}

// ---------- HR settings (admins) ----------

/** The office clock, grace period for lateness, and public holidays. */
export function HrSettings() {
  const act = useAction();
  const confirm = useConfirm();
  const { data, reload } = useApi<HrSettingsData>('/hr/settings');
  const year = new Date().getFullYear();
  const [y, setY] = useState(year);
  const { data: holidays, reload: reloadHolidays } = useApi<{ id: string; date: string; name: string }[]>(`/hr/holidays?year=${y}`, [y]);
  const [tz, setTz] = useState<string | null>(null);
  const [grace, setGrace] = useState<string | null>(null);
  const [overtime, setOvertime] = useState<string | null>(null);
  const [approval, setApproval] = useState<boolean | null>(null);
  const [declined, setDeclined] = useState<'regular' | 'unpaid' | null>(null);
  const [hDate, setHDate] = useState('');
  const [hName, setHName] = useState('');
  useRealtime((e) => e.type === 'hr.updated' && (reload(), reloadHolidays()));
  const zones = useMemo(() => {
    try {
      return (Intl as unknown as { supportedValuesOf: (k: string) => string[] }).supportedValuesOf('timeZone');
    } catch {
      return [];
    }
  }, []);
  if (!data) return <LoadingRows rows={3} />;
  const tzValue = tz ?? data.timezone;
  const graceValue = grace ?? String(data.grace_minutes);
  const overtimeValue = overtime ?? String(data.overtime_percent);
  const overtimeOk = Number(overtimeValue) >= 100 && Number(overtimeValue) <= 300;
  const approvalValue = approval ?? data.overtime_approval;
  const declinedValue = declined ?? data.declined_overtime;
  const dirty = tzValue !== data.timezone || Number(graceValue) !== data.grace_minutes || Number(overtimeValue) !== data.overtime_percent || approvalValue !== data.overtime_approval || declinedValue !== data.declined_overtime;
  const browserTz = Intl.DateTimeFormat().resolvedOptions().timeZone;
  return (
    <div className="grid grid-cols-[minmax(0,1fr)] gap-6 lg:grid-cols-2">
      <section aria-labelledby="hr-clock" className="flex flex-col gap-4 rounded-3xl border bg-card p-4 sm:p-5">
        <div>
          <h2 id="hr-clock" className="font-heading text-base font-semibold">
            Office clock
          </h2>
          <p className="text-sm text-muted-foreground">Lateness, “today” and the register all follow this time zone, wherever people are when they clock in.</p>
        </div>
        <form
          className="flex flex-col gap-4"
          onSubmit={async (e) => {
            e.preventDefault();
            if (await act(() => api.patch('/hr/settings', { timezone: tzValue, graceMinutes: Number(graceValue), overtimePercent: Number(overtimeValue), overtimeApproval: approvalValue, declinedOvertime: declinedValue }), 'HR settings saved')) {
              setApproval(null);
              setDeclined(null);
              setTz(null);
              setGrace(null);
              setOvertime(null);
              reload();
            }
          }}
        >
          <FormField label="Time zone" hint={browserTz !== tzValue ? `This device is on ${browserTz}.` : undefined}>
            <Input list="hr-zones" value={tzValue} onChange={(e) => setTz(e.target.value)} placeholder="Africa/Monrovia" />
            <datalist id="hr-zones">
              {zones.map((z) => (
                <option key={z} value={z} />
              ))}
            </datalist>
          </FormField>
          <FormField label="Grace period (minutes)" hint="Clocking in within this many minutes of the start time isn’t counted as late.">
            <Input inputMode="numeric" className="w-28" value={graceValue} onChange={(e) => setGrace(e.target.value.replace(/\D/g, '').slice(0, 3))} />
          </FormField>
          <FormField label="Overtime pay (% of the hourly rate)" hint="For hourly staff: time beyond their working day, and any time on a day off or a holiday. 150 is time and a half." error={overtimeOk ? undefined : 'Between 100 and 300'}>
            <Input inputMode="numeric" className="w-28" value={overtimeValue} onChange={(e) => setOvertime(e.target.value.replace(/\D/g, '').slice(0, 3))} />
          </FormField>
          <CheckboxField
            label="Overtime needs approval before payroll"
            description="A manager or admin approves hourly staff’s overtime day by day, in Attendance → Overtime. Until then it isn’t paid, and payroll can’t be approved."
            checked={approvalValue}
            onCheckedChange={setApproval}
          />
          {approvalValue && (
            <FormField label="Overtime that’s turned down">
              <Segmented
                aria-label="Overtime that’s turned down"
                value={declinedValue}
                onChange={setDeclined}
                options={[
                  { value: 'regular', label: 'Paid at the normal rate' },
                  { value: 'unpaid', label: 'Not paid' },
                ]}
              />
            </FormField>
          )}
          <FormActions>
            <Button type="submit" disabled={!dirty || !tzValue || Number(graceValue) > 120 || !overtimeOk}>
              Save
            </Button>
          </FormActions>
        </form>
      </section>
      <section aria-labelledby="hr-holidays" className="flex flex-col gap-4 rounded-3xl border bg-card p-4 sm:p-5">
        <div className="flex flex-wrap items-center gap-2">
          <div className="mr-auto">
            <h2 id="hr-holidays" className="font-heading text-base font-semibold">
              Public holidays
            </h2>
            <p className="text-sm text-muted-foreground">Not counted as leave, and nobody is marked absent.</p>
          </div>
          <Segmented
            aria-label="Year"
            value={String(y)}
            onChange={(v) => setY(Number(v))}
            options={[year, year + 1].map((v) => ({ value: String(v), label: String(v) }))}
          />
        </div>
        <form
          className="flex flex-wrap items-end gap-2"
          onSubmit={async (e) => {
            e.preventDefault();
            if (await act(() => api.post('/hr/holidays', { date: hDate, name: hName }), `${hName} added`)) {
              setHDate('');
              setHName('');
              reloadHolidays();
            }
          }}
        >
          <FormField label="Day" className="w-44">
            <DatePicker value={hDate} onChange={(v) => setHDate(v ?? '')} placeholder="Pick a day" />
          </FormField>
          <FormField label="Name" className="min-w-40 flex-1">
            <Input maxLength={120} value={hName} onChange={(e) => setHName(e.target.value)} placeholder="e.g. Independence Day" />
          </FormField>
          <Button type="submit" disabled={!hDate || !hName.trim()}>
            Add
          </Button>
        </form>
        {!holidays && <LoadingRows rows={3} />}
        {holidays && !holidays.length && <p className="text-sm text-muted-foreground">No holidays for {y} yet.</p>}
        {!!holidays?.length && (
          <ul className="flex flex-col divide-y rounded-2xl border">
            {holidays.map((h) => (
              <li key={h.id} className="holiday-row flex items-center gap-3 p-2.5 pl-3 text-sm">
                <span className="w-28 shrink-0 tabular-nums text-muted-foreground">{dateLabel(h.date)}</span>
                <span className="min-w-0 flex-1 truncate font-medium">{h.name}</span>
                <Button
                  size="icon-xs"
                  variant="ghost"
                  aria-label={`Remove ${h.name}`}
                  onClick={async () => {
                    if (!(await confirm({ title: `Remove ${h.name}?`, confirmLabel: 'Remove', destructive: true }))) return;
                    if (await act(() => api.del(`/hr/holidays/${h.id}`), 'Removed')) reloadHolidays();
                  }}
                >
                  <Icon name="trash" />
                </Button>
              </li>
            ))}
          </ul>
        )}
      </section>
      <LeavePolicySettings data={data} reload={reload} />
      <TimeOffPaySettings data={data} reload={reload} />
    </div>
  );
}

type TierRow = { fromYear: string; days: string };
const SUGGESTED_TIERS: TierRow[] = [
  { fromYear: '1', days: '7' },
  { fromYear: '2', days: '14' },
  { fromYear: '5', days: '21' },
];

/** Annual leave by years of service: "Year 1: 7 days, Year 2: 14 days, Year 5 onward: 21 days". */
function LeavePolicySettings({ data, reload }: { data: HrSettingsData; reload: () => void }) {
  const act = useAction();
  const confirm = useConfirm();
  const saved = data.leave_policy;
  const [rows, setRows] = useState<TierRow[] | null>(null);
  const [on, setOn] = useState<boolean | null>(null);
  const [prorate, setProrate] = useState<boolean | null>(null);
  const [everyone, setEveryone] = useState(false);
  const enabled = on ?? !!saved.tiers;
  const value = rows ?? (saved.tiers ? saved.tiers.map((t) => ({ fromYear: String(t.from_year), days: String(t.days) })) : SUGGESTED_TIERS);
  const prorateValue = prorate ?? saved.prorate_first_year;
  const tiers = value.map((r) => ({ from_year: Number(r.fromYear), days: Number(r.days) }));
  const rowError = (r: TierRow, i: number) => {
    const y = Number(r.fromYear);
    const d = Number(r.days);
    if (!r.fromYear || !Number.isInteger(y) || y < 1 || y > 60) return 'Year 1 to 60';
    if (value.findIndex((x) => Number(x.fromYear) === y) !== i) return 'Already listed';
    if (r.days === '' || !Number.isFinite(d) || d < 0 || d > 366 || !Number.isInteger(d * 2)) return 'Whole or half days';
    return null;
  };
  const errors = value.map(rowError);
  const startsAtOne = tiers.some((t) => t.from_year === 1);
  const valid = !enabled || (errors.every((e) => !e) && startsAtOne);
  const sorted = [...tiers].sort((a, b) => a.from_year - b.from_year);
  const dirty = enabled !== !!saved.tiers || (enabled && (JSON.stringify(sorted) !== JSON.stringify(saved.tiers) || prorateValue !== saved.prorate_first_year || everyone));
  const setRow = (i: number, k: keyof TierRow, v: string) => setRows(value.map((r, j) => (j === i ? { ...r, [k]: v } : r)));
  const reset = () => (setRows(null), setOn(null), setProrate(null), setEveryone(false));
  return (
    <section aria-labelledby="hr-leave-policy" className="flex flex-col gap-4 rounded-3xl border bg-card p-4 sm:p-5">
      <div>
        <h2 id="hr-leave-policy" className="font-heading text-base font-semibold">
          Leave policy
        </h2>
        <p className="text-sm text-muted-foreground">How many days of annual leave people get. With a policy, each person’s days grow with their years of service, counted from their start date.</p>
      </div>
      <form
        className="flex flex-col gap-4"
        onSubmit={async (e) => {
          e.preventDefault();
          if (!valid || !dirty) return;
          if (!enabled && !(await confirm({ title: 'Turn off the leave policy?', description: 'Everyone goes back to their own number of days a year.', confirmLabel: 'Turn off' }))) return;
          if (enabled && everyone && !(await confirm({ title: `Move ${saved.custom} ${saved.custom === 1 ? 'person' : 'people'} onto the policy?`, description: 'Their own number of days is replaced by the policy’s. You can give someone their own number again from their record.', confirmLabel: 'Move everyone' }))) return;
          const body = enabled ? { leaveTiers: sorted.map((t) => ({ fromYear: t.from_year, days: t.days })), prorateFirstYear: prorateValue, ...(everyone ? { applyPolicyToEveryone: true } : {}) } : { leaveTiers: null };
          if (await act(() => api.patch('/hr/settings', body), enabled ? 'Leave policy saved' : 'Leave policy turned off')) {
            reset();
            reload();
          }
        }}
      >
        <Segmented
          aria-label="How annual leave is set"
          value={enabled ? 'policy' : 'own'}
          onChange={(v) => setOn(v === 'policy')}
          options={[
            { value: 'policy', label: 'By years of service' },
            { value: 'own', label: 'Each person’s own number' },
          ]}
        />
        {enabled ? (
          <>
            <div className="flex flex-col gap-2">
              <div className="grid grid-cols-[4.5rem_5.5rem_minmax(0,1fr)] gap-x-2 text-xs font-medium text-muted-foreground" aria-hidden>
                <span>From year</span>
                <span>Days a year</span>
              </div>
              <ul className="flex flex-col gap-2">
                {value.map((r, i) => (
                  <li key={i} className="leave-tier grid grid-cols-[4.5rem_5.5rem_minmax(0,1fr)] items-start gap-x-2">
                    <Input inputMode="numeric" aria-label={`Step ${i + 1}: from year`} aria-invalid={!!errors[i] || undefined} value={r.fromYear} onChange={(e) => setRow(i, 'fromYear', e.target.value.replace(/\D/g, '').slice(0, 2))} />
                    <Input inputMode="decimal" aria-label={`Step ${i + 1}: days a year`} aria-invalid={!!errors[i] || undefined} value={r.days} onChange={(e) => setRow(i, 'days', e.target.value.replace(/[^\d.]/g, '').slice(0, 5))} />
                    <div className="flex min-h-8 min-w-0 items-center gap-2">
                      <Button type="button" size="icon-xs" variant="ghost" aria-label={`Remove step ${i + 1}`} disabled={value.length === 1} onClick={() => setRows(value.filter((_, j) => j !== i))}>
                        <Icon name="trash" />
                      </Button>
                      {errors[i] && <span className="min-w-0 text-xs leading-tight text-destructive">{errors[i]}</span>}
                    </div>
                  </li>
                ))}
              </ul>
              <div>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={value.length >= 20}
                  onClick={() => {
                    const last = [...value].sort((a, b) => Number(a.fromYear) - Number(b.fromYear)).at(-1);
                    setRows([...value, { fromYear: String(Math.min(60, Number(last?.fromYear || 0) + 1)), days: last?.days ?? '' }]);
                  }}
                >
                  <Icon name="plus" data-icon="inline-start" /> Add a step
                </Button>
              </div>
            </div>
            {!startsAtOne && <Callout tone="warning">Start at year 1, so people in their first year get leave too.</Callout>}
            {valid && (
              <p className="rounded-xl bg-muted/40 p-3 text-sm" aria-live="polite">
                {tierSummary(sorted)}. The last step carries on for every year after it.
              </p>
            )}
            <CheckboxField label="Prorate the first year" description="Someone who starts in July gets about half of year 1’s days, to the nearest half day." checked={prorateValue} onCheckedChange={setProrate} />
            {!!saved.tiers && (
              <p className="text-sm text-muted-foreground">
                {saved.following} {saved.following === 1 ? 'person follows' : 'people follow'} the policy{saved.custom ? `, ${saved.custom} ${saved.custom === 1 ? 'has their' : 'have their'} own number` : ''}.
              </p>
            )}
            {saved.custom > 0 && (
              <CheckboxField
                label={saved.tiers ? 'Move everyone onto the policy' : `Put everyone on the policy (${saved.custom} ${saved.custom === 1 ? 'person' : 'people'})`}
                description={saved.tiers ? 'Replaces the own numbers people have now.' : 'Otherwise people already here keep their own number, and only people you add from now on follow the policy.'}
                checked={everyone}
                onCheckedChange={setEveryone}
              />
            )}
          </>
        ) : (
          <p className="text-sm text-muted-foreground">Each person has their own number of days a year, set on their record.</p>
        )}
        <FormActions>
          {dirty && (
            <Button type="button" variant="ghost" onClick={reset}>
              Undo changes
            </Button>
          )}
          <Button type="submit" disabled={!dirty || !valid}>
            Save
          </Button>
        </FormActions>
      </form>
    </section>
  );
}

/** Which time off hourly staff are paid for, at their scheduled hours. */
function TimeOffPaySettings({ data, reload }: { data: HrSettingsData; reload: () => void }) {
  const act = useAction();
  const [kinds, setKinds] = useState<string[] | null>(null);
  const [holidays, setHolidays] = useState<boolean | null>(null);
  const kindsValue = kinds ?? data.paid_leave_kinds;
  const holidaysValue = holidays ?? data.pay_holidays;
  const dirty = [...kindsValue].sort().join() !== [...data.paid_leave_kinds].sort().join() || holidaysValue !== data.pay_holidays;
  return (
    <section aria-labelledby="hr-time-off-pay" className="flex flex-col gap-4 rounded-3xl border bg-card p-4 sm:p-5">
      <div>
        <h2 id="hr-time-off-pay" className="font-heading text-base font-semibold">
          Paid time off for hourly staff
        </h2>
        <p className="text-sm text-muted-foreground">Payroll pays hourly staff their scheduled hours for these days, at their normal rate. Salaried staff are paid as usual. Unpaid leave is never paid.</p>
      </div>
      <form
        className="flex flex-col gap-4"
        onSubmit={async (e) => {
          e.preventDefault();
          if (await act(() => api.patch('/hr/settings', { paidLeaveKinds: kindsValue, payHolidays: holidaysValue }), 'Saved. Recalculate hours on a draft payroll to use it.')) {
            setKinds(null);
            setHolidays(null);
            reload();
          }
        }}
      >
        <fieldset className="flex flex-col gap-3">
          <legend className="mb-2 text-sm font-medium">Approved leave that is paid</legend>
          {PAYABLE_KINDS.map((k) => (
            <CheckboxField key={k.value} label={k.label} checked={kindsValue.includes(k.value)} onCheckedChange={(v) => setKinds(v ? [...kindsValue, k.value] : kindsValue.filter((x) => x !== k.value))} />
          ))}
        </fieldset>
        <CheckboxField label="Pay public holidays" description="When a holiday falls on one of their work days. Anyone who works on a holiday is paid for that time as overtime too." checked={holidaysValue} onCheckedChange={setHolidays} />
        <FormActions>
          <Button type="submit" disabled={!dirty}>
            Save
          </Button>
        </FormActions>
      </form>
    </section>
  );
}

// ---------- Printable payslip ----------

const esc = (s: unknown) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

/** Open a clean, printable payslip in a new window (print or save as PDF from there). */
export function printPayslip(p: { workspace: string; period: string; name: string; jobTitle?: string; paymentDetails?: string; hours?: string; base: number; allowances: number; deductions: number; net: number; note?: string; status?: string; currency: string }) {
  const w = window.open('', '_blank', 'noopener=no,width=720,height=900');
  if (!w) {
    notify('Allow pop-ups for this site to print payslips', 'info');
    return;
  }
  const m = (c: number) => esc(formatMoney(c, p.currency));
  w.document.write(`<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Payslip · ${esc(p.name)} · ${esc(monthLabel(p.period))}</title>
<style>
  *{box-sizing:border-box} body{font:14px/1.5 system-ui,-apple-system,Segoe UI,Roboto,sans-serif;color:#111;margin:0;padding:40px;background:#fff}
  .slip{max-width:640px;margin:0 auto;border:1px solid #ddd;border-radius:16px;padding:32px}
  header{display:flex;justify-content:space-between;gap:16px;align-items:flex-start;border-bottom:2px solid #111;padding-bottom:16px;margin-bottom:20px}
  h1{font-size:20px;margin:0} .muted{color:#555} .tag{font-size:12px;text-transform:uppercase;letter-spacing:.08em;color:#555}
  dl{display:grid;grid-template-columns:auto 1fr;gap:4px 16px;margin:0 0 20px} dt{color:#555} dd{margin:0}
  table{width:100%;border-collapse:collapse} td{padding:10px 0;border-bottom:1px dashed #ccc} td:last-child{text-align:right;font-variant-numeric:tabular-nums}
  tr.net td{border-bottom:none;border-top:2px solid #111;font-weight:700;font-size:18px;padding-top:14px}
  .note{margin-top:16px;padding:12px;border-radius:10px;background:#f5f5f5} footer{margin-top:28px;font-size:12px;color:#777;text-align:center}
  @media print{body{padding:0}.slip{border:none}.no-print{display:none}}
</style></head><body><div class="slip">
<header><div><div class="tag">Payslip</div><h1>${esc(p.workspace)}</h1></div><div style="text-align:right"><strong>${esc(monthLabel(p.period))}</strong><div class="muted">${esc(p.status ? p.status[0].toUpperCase() + p.status.slice(1) : '')}</div></div></header>
<dl><dt>Name</dt><dd><strong>${esc(p.name)}</strong></dd>${p.jobTitle ? `<dt>Role</dt><dd>${esc(p.jobTitle)}</dd>` : ''}${p.paymentDetails ? `<dt>Paid to</dt><dd>${esc(p.paymentDetails)}</dd>` : ''}</dl>
<table><tbody>
<tr><td>${p.hours ? `Hours worked<br><span class="muted" style="font-size:12px">${esc(p.hours)}</span>` : 'Salary'}</td><td>${m(p.base)}</td></tr>
<tr><td>Allowances</td><td>+ ${m(p.allowances)}</td></tr>
<tr><td>Deductions</td><td>− ${m(p.deductions)}</td></tr>
<tr class="net"><td>Net pay</td><td>${m(p.net)}</td></tr>
</tbody></table>
${p.note ? `<div class="note">${esc(p.note)}</div>` : ''}
<footer>Issued from Küü HR · ${esc(new Date().toLocaleDateString())}</footer>
<p class="no-print" style="text-align:center;margin-top:20px"><button onclick="print()" style="font:inherit;padding:8px 16px;border-radius:999px;border:1px solid #111;background:#111;color:#fff;cursor:pointer">Print or save as PDF</button></p>
</div></body></html>`);
  w.document.close();
  w.focus();
}
