import { useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { api } from '../api';
import { Avatar } from '../components/Avatar';
import { Icon } from '../components/Icon';
import { useApi, useRealtime } from '../hooks';
import { ErrorState, LoadingRows } from '@/components/kit';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { cn } from '@/lib/utils';
import { clockTime, duration } from './HrTime';

interface Person {
  id: string;
  name: string;
  job_title: string;
  department: string;
  has_pin: boolean;
  in: boolean;
  since: string | null;
}
interface Roster {
  workspace: string;
  timezone: string;
  exit_pin: boolean;
  people: Person[];
}
interface Punch {
  action: 'in' | 'out';
  at: string;
  name: string;
  today_minutes: number;
  late_minutes: number;
}

type Target = { kind: 'punch'; person: Person } | { kind: 'exit' };

/**
 * The kiosk: a shared tablet by the door. Staff tap their name and type their PIN to clock in or
 * out, with or without a Küü account. It's opened by a lead or admin, and leaving it takes their PIN.
 */
export function HrKiosk() {
  const navigate = useNavigate();
  const { data, error, reload } = useApi<Roster>('/hr/kiosk/roster');
  const [query, setQuery] = useState('');
  const [target, setTarget] = useState<Target | null>(null);
  const [done, setDone] = useState<Punch | null>(null);
  const [now, setNow] = useState(() => Date.now());
  useRealtime((e) => e.type === 'hr.updated' && reload());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, []);
  // The thank-you screen clears itself so the next person can go.
  useEffect(() => {
    if (!done) return;
    const t = setTimeout(() => setDone(null), 4500);
    return () => clearTimeout(t);
  }, [done]);
  // Back to the full list after a minute of nobody touching anything.
  useEffect(() => {
    if (!target && !query) return;
    const t = setTimeout(() => (setTarget(null), setQuery('')), 60_000);
    return () => clearTimeout(t);
  }, [target, query]);

  if (error) {
    return (
      <main className="grid min-h-dvh place-items-center bg-background p-6">
        <div className="flex max-w-md flex-col items-center gap-4 text-center">
          <ErrorState error={error} retry={reload} />
          <Button variant="outline" onClick={() => navigate('/hr')}>
            Back to HR
          </Button>
        </div>
      </main>
    );
  }
  const tz = data?.timezone ?? 'UTC';
  const q = query.trim().toLowerCase();
  const people = (data?.people ?? []).filter((p) => !q || p.name.toLowerCase().includes(q));
  const inCount = (data?.people ?? []).filter((p) => p.in).length;
  return (
    <main className="kiosk relative flex min-h-dvh flex-col bg-background">
      <header className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-4 gap-y-2 border-b bg-card/80 px-4 py-3 backdrop-blur sm:grid-cols-[minmax(0,1fr)_auto_auto] sm:px-8">
        <div className="flex min-w-0 flex-col">
          <span className="text-xs font-medium tracking-wide text-muted-foreground uppercase">Clock in &amp; out</span>
          <h1 className="truncate font-heading text-xl font-semibold">{data?.workspace ?? 'Kiosk'}</h1>
        </div>
        <div className="col-span-2 row-start-2 text-left sm:col-span-1 sm:row-start-auto sm:text-right">
          <p className="font-heading text-3xl font-semibold tabular-nums sm:text-4xl" aria-live="off">
            {new Date(now).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', timeZone: tz })}
          </p>
          <p className="text-xs text-muted-foreground">{new Date(now).toLocaleDateString(undefined, { weekday: 'long', day: 'numeric', month: 'long', timeZone: tz })}</p>
        </div>
        <Button variant="ghost" size="sm" className="col-start-2 row-start-1 sm:col-start-auto" onClick={() => (data?.exit_pin ? setTarget({ kind: 'exit' }) : navigate('/hr'))}>
          <Icon name="lock" data-icon="inline-start" /> Exit
        </Button>
      </header>
      <div className="mx-auto flex w-full max-w-5xl flex-1 flex-col gap-4 p-4 sm:p-8">
        {data && !data.exit_pin && (
          <p className="rounded-2xl border border-warning/40 bg-warning-soft p-3 text-sm text-warning" role="note">
            Set your own kiosk PIN in HR first. Until then anyone at this device can leave the kiosk into your account.
          </p>
        )}
        <div className="flex flex-wrap items-center gap-3">
          <p className="mr-auto text-lg font-medium">Tap your name</p>
          <span className="text-sm text-muted-foreground">{inCount} in now</span>
          <Input type="search" value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Find your name" aria-label="Find your name" className="h-11 w-full text-base sm:w-64" />
        </div>
        {!data && <LoadingRows rows={6} />}
        {data && !people.length && <p className="p-8 text-center text-muted-foreground">{q ? 'Nobody by that name.' : 'Nobody is set up yet. Add people in HR.'}</p>}
        <ul className="grid grid-cols-[repeat(auto-fill,minmax(8.5rem,1fr))] gap-3" aria-label="People">
          {people.map((p) => (
            <li key={p.id}>
              <button
                type="button"
                disabled={!p.has_pin}
                onClick={() => setTarget({ kind: 'punch', person: p })}
                className={cn(
                  'kiosk-person flex h-full w-full flex-col items-center gap-2 rounded-3xl border bg-card p-4 text-center shadow-xs transition hover:-translate-y-0.5 hover:shadow-md focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none active:translate-y-0 disabled:cursor-not-allowed disabled:opacity-55 disabled:hover:translate-y-0',
                  p.in && 'border-success/50 bg-success-soft/40',
                )}
              >
                <span className="relative">
                  <Avatar user={{ name: p.name, color: 'mint' }} size="lg" />
                  <span className={cn('absolute -right-0.5 -bottom-0.5 size-3.5 rounded-full ring-2 ring-card', p.in ? 'bg-success' : 'bg-muted-foreground/40')} aria-hidden />
                </span>
                <span className="w-full truncate font-medium">{p.name}</span>
                <span className="text-xs text-muted-foreground">{!p.has_pin ? 'No PIN yet' : p.in ? `In since ${clockTime(p.since, tz)}` : 'Out'}</span>
              </button>
            </li>
          ))}
        </ul>
        <p className="mt-auto pt-4 text-center text-xs text-muted-foreground">No PIN? Set one in HR from your own account, or ask an admin. Tip: lock this tablet to the browser (guided access or kiosk mode).</p>
      </div>

      {target && (
        <PinPad
          title={target.kind === 'exit' ? 'Leave kiosk mode' : target.person.name}
          subtitle={target.kind === 'exit' ? 'Type your own kiosk PIN' : target.person.in ? `Clocking out · in since ${clockTime(target.person.since, tz)}` : 'Clocking in'}
          onCancel={() => setTarget(null)}
          onSubmit={async (pin) => {
            if (target.kind === 'exit') {
              await api.post('/hr/kiosk/unlock', { pin });
              navigate('/hr?tab=attendance');
              return;
            }
            const res = await api.post<Punch>('/hr/kiosk/punch', { employeeId: target.person.id, pin });
            setTarget(null);
            setQuery('');
            setDone(res);
            reload();
          }}
        />
      )}
      {done && <Done punch={done} tz={tz} onClose={() => setDone(null)} />}
    </main>
  );
}

function PinPad({ title, subtitle, onSubmit, onCancel }: { title: string; subtitle: string; onSubmit: (pin: string) => Promise<void>; onCancel: () => void }) {
  const [pin, setPin] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const submit = async (value = pin) => {
    if (value.length < 4 || busy) return;
    setBusy(true);
    setError('');
    try {
      await onSubmit(value);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Something went wrong');
      setPin('');
    } finally {
      setBusy(false);
    }
  };
  const press = (k: string) => {
    setError('');
    if (k === 'del') setPin((p) => p.slice(0, -1));
    else if (pin.length < 8) setPin((p) => p + k);
  };
  // A physical keyboard works too.
  useEffect(() => {
    ref.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (/^\d$/.test(e.key)) press(e.key);
      else if (e.key === 'Backspace') press('del');
      else if (e.key === 'Enter') void submit();
      else if (e.key === 'Escape') onCancel();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  });
  return (
    <div className="fixed inset-0 z-50 grid place-items-center bg-black/50 p-4 backdrop-blur-sm" onClick={onCancel}>
      <div ref={ref} tabIndex={-1} role="dialog" aria-modal="true" aria-labelledby="pin-title" className="pin-pad flex w-full max-w-sm flex-col items-center gap-5 rounded-[2rem] border bg-card p-6 shadow-2xl outline-none" onClick={(e) => e.stopPropagation()}>
        <div className="flex flex-col items-center gap-1 text-center">
          <h2 id="pin-title" className="font-heading text-xl font-semibold">
            {title}
          </h2>
          <p className="text-sm text-muted-foreground">{subtitle}</p>
        </div>
        <div className="flex h-5 items-center gap-3" aria-label={`${pin.length} digits entered`} role="status">
          {Array.from({ length: Math.max(4, pin.length) }, (_, i) => (
            <span key={i} className={cn('size-3.5 rounded-full border-2 transition', i < pin.length ? 'border-foreground bg-foreground' : 'border-muted-foreground/40')} />
          ))}
        </div>
        <p className="min-h-5 text-center text-sm text-destructive" role="alert">
          {error}
        </p>
        <div className="grid w-full grid-cols-3 gap-3">
          {['1', '2', '3', '4', '5', '6', '7', '8', '9'].map((k) => (
            <PadKey key={k} label={k} onPress={() => press(k)} disabled={busy} />
          ))}
          <PadKey label="Cancel" small onPress={onCancel} disabled={busy} />
          <PadKey label="0" onPress={() => press('0')} disabled={busy} />
          <PadKey label="Delete" small icon="undo" onPress={() => press('del')} disabled={busy || !pin} />
        </div>
        <Button size="lg" className="h-14 w-full rounded-2xl text-base" disabled={pin.length < 4 || busy} onClick={() => submit()}>
          {busy ? 'Checking…' : 'OK'}
        </Button>
      </div>
    </div>
  );
}

function PadKey({ label, onPress, disabled, small, icon }: { label: string; onPress: () => void; disabled?: boolean; small?: boolean; icon?: 'undo' }) {
  return (
    <button
      type="button"
      disabled={disabled}
      onClick={onPress}
      aria-label={label}
      className={cn('grid h-16 place-items-center rounded-2xl bg-muted/70 font-heading font-semibold tabular-nums transition select-none hover:bg-muted active:scale-95 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none disabled:opacity-40', small ? 'text-sm' : 'text-2xl')}
    >
      {icon ? <Icon name={icon} /> : label}
    </button>
  );
}

function Done({ punch, tz, onClose }: { punch: Punch; tz: string; onClose: () => void }) {
  const first = punch.name.split(' ')[0];
  const hour = Number(new Date(punch.at).toLocaleTimeString('en-GB', { hour: '2-digit', hourCycle: 'h23', timeZone: tz }).slice(0, 2));
  const hello = hour < 12 ? 'Good morning' : hour < 17 ? 'Good afternoon' : 'Good evening';
  return (
    <div className="fixed inset-0 z-50 grid place-items-center bg-background/95 p-6 backdrop-blur" role="status" onClick={onClose}>
      <div className="kiosk-done flex max-w-md flex-col items-center gap-4 text-center">
        <span className={cn('grid size-24 place-items-center rounded-full text-white shadow-lg', punch.action === 'in' ? 'bg-success' : 'bg-info')}>
          <Icon name={punch.action === 'in' ? 'check' : 'logout'} size={44} />
        </span>
        <h2 className="font-heading text-3xl font-semibold">{punch.action === 'in' ? `${hello}, ${first}` : `See you soon, ${first}`}</h2>
        <p className="text-lg text-muted-foreground">
          {punch.action === 'in' ? `Clocked in at ${clockTime(punch.at, tz)}` : `Clocked out at ${clockTime(punch.at, tz)} · ${duration(punch.today_minutes)} today`}
        </p>
        {punch.late_minutes > 0 && <p className="text-sm text-warning">{duration(punch.late_minutes)} after your start time</p>}
        <Button variant="outline" onClick={onClose}>
          Done
        </Button>
      </div>
    </div>
  );
}
