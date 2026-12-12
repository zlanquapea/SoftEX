import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import { api, type Me } from '../api';
import { appForPath, included, pinnedApps, searchApps, visibleApps, type AppDef } from '../apps';
import { useApi, useRealtime } from '../hooks';
import { useSession } from '../session';
import { Icon } from './Icon';
import { useAction } from '@/components/kit';
import { Button } from '@/components/ui/button';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { cn } from '@/lib/utils';

// ---------- What's waiting in each app ----------

export interface AppStatus {
  activities: number;
  chats: number;
  channels: number;
  overdue: number;
  due_today: number;
  approvals: number;
  meetings: number;
  reviews: number;
  timer: boolean;
  deals_closing?: number;
  posts_to_review?: number;
  invoices_overdue?: number;
  leave_to_decide?: number;
  overtime_to_decide?: number;
  clocked_in_since?: string | null;
  low_stock?: number;
}

/** Live counts for the app tiles, refreshed when something happens (at most every few seconds). */
export function useAppStatus() {
  const { data, reload } = useApi<AppStatus>('/apps/status');
  const pending = useRef<number | undefined>(undefined);
  useRealtime((e) => {
    if (!['notification', 'message.created', 'task.updated', 'channel.updated', 'meeting.updated', 'crm.updated', 'social.updated', 'accounting.updated', 'hr.updated', 'inventory.updated', 'reconnected'].includes(e.type)) return;
    window.clearTimeout(pending.current);
    pending.current = window.setTimeout(reload, 1500);
  });
  useEffect(() => () => window.clearTimeout(pending.current), []);
  return data;
}

/** The count on a tile, and the line under it ("3 unread", "2 overdue"). Tone says how much it matters. */
export function appStatus(app: AppDef, s: AppStatus | undefined): { count: number; line: string; short: string; tone: 'urgent' | 'normal' } | null {
  if (!s) return null;
  const n = (count: number, one: string, many: string, short: string, tone: 'urgent' | 'normal' = 'normal') =>
    count ? { count, line: `${count} ${count === 1 ? one : many}`, short: `${count} ${short}`, tone } : null;
  switch (app.id) {
    case 'chats':
      return n(s.chats, 'unread message', 'unread messages', 'unread');
    case 'activities':
      return n(s.activities, 'new update', 'new updates', 'new');
    case 'channels':
      return n(s.channels, 'mention', 'mentions', s.channels === 1 ? 'mention' : 'mentions', 'urgent');
    case 'my-work':
      if (s.overdue) return { count: s.overdue + s.due_today, line: `${s.overdue} overdue${s.due_today ? ` · ${s.due_today} due today` : ''}`, short: `${s.overdue} overdue`, tone: 'urgent' };
      return n(s.due_today, 'task due today', 'tasks due today', 'due today');
    case 'requests':
      return n(s.approvals, 'waiting for you', 'waiting for you', 'to approve', 'urgent');
    case 'meetings':
      return n(s.meetings, 'meeting in the next day', 'meetings in the next day', 'coming up');
    case 'knowledge':
      return n(s.reviews, 'page due for review', 'pages due for review', 'to review');
    case 'crm':
      return n(s.deals_closing ?? 0, 'deal closing this week', 'deals closing this week', 'closing soon');
    case 'social':
      return n(s.posts_to_review ?? 0, 'post to review', 'posts to review', 'to review', 'urgent');
    case 'accounting':
      return n(s.invoices_overdue ?? 0, 'overdue invoice', 'overdue invoices', 'overdue', 'urgent');
    case 'hr': {
      const leave = s.leave_to_decide ?? 0;
      const overtime = s.overtime_to_decide ?? 0;
      if (leave || overtime) {
        const parts = [
          leave && `${leave} leave ${leave === 1 ? 'request' : 'requests'}`,
          overtime && `${overtime} overtime ${overtime === 1 ? 'day' : 'days'}`,
        ].filter(Boolean);
        return { count: leave + overtime, line: `${parts.join(', ')} to decide`, short: `${leave + overtime} to decide`, tone: 'urgent' };
      }
      if (!s.clocked_in_since) return null;
      const since = new Date(s.clocked_in_since).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
      return { count: 0, line: `Clocked in since ${since}`, short: 'Clocked in', tone: 'normal' };
    }
    case 'inventory':
      return n(s.low_stock ?? 0, 'product running low', 'products running low', 'running low', 'urgent');
    case 'timesheet':
      return s.timer ? { count: 0, line: 'Timer running', short: 'Timer on', tone: 'normal' } : null;
    default:
      return null;
  }
}

// ---------- Pins and recent apps ----------

/** Pin or unpin an app for yourself (saved to your account, so it follows you to every device). */
export function usePins() {
  const { me, setMe } = useSession();
  const act = useAction();
  const save = async (ids: string[] | null, done?: string) => {
    const before = me!.app_pins ?? null;
    setMe({ ...me!, app_pins: ids });
    const ok = await act(() => api.put('/me/apps', { pins: ids }), done);
    if (!ok) setMe({ ...me!, app_pins: before });
  };
  const pinned = pinnedApps(me!);
  const ids = pinned.map((a) => a.id);
  return {
    pinned,
    isPinned: (id: string) => ids.includes(id),
    toggle: (app: AppDef) => save(ids.includes(app.id) ? ids.filter((x) => x !== app.id) : [...ids, app.id], ids.includes(app.id) ? `Unpinned ${app.name}` : `Pinned ${app.name}`),
    move: (app: AppDef, by: -1 | 1) => {
      const i = ids.indexOf(app.id);
      const j = i + by;
      if (i < 0 || j < 0 || j >= ids.length) return;
      const next = [...ids];
      [next[i], next[j]] = [next[j], next[i]];
      void save(next);
    },
    reset: () => save(null, 'Pinned apps reset'),
  };
}

const RECENT = 'kuu:recent-apps';
const readRecent = (): string[] => {
  try {
    return JSON.parse(localStorage.getItem(RECENT) ?? '[]');
  } catch {
    return [];
  }
};

/** Remembers which apps you open (on this device), for "Recent" in the switcher. */
export function useTrackRecentApp() {
  const { pathname } = useLocation();
  useEffect(() => {
    const app = appForPath(pathname);
    if (!app) return;
    try {
      localStorage.setItem(RECENT, JSON.stringify([app.id, ...readRecent().filter((id) => id !== app.id)].slice(0, 6)));
    } catch {
      /* private mode */
    }
  }, [pathname]);
}

export function recentApps(me: Me) {
  const visible = visibleApps(me);
  return readRecent()
    .map((id) => visible.find((a) => a.id === id))
    .filter((a): a is AppDef => !!a);
}

// ---------- Tiles ----------

/** An app's icon on its own colour: the same mark everywhere an app appears. */
export function AppIcon({ app, size = 'md', className }: { app: AppDef; size?: 'sm' | 'md' | 'lg'; className?: string }) {
  const box = size === 'sm' ? 'size-8 rounded-lg' : size === 'md' ? 'size-11 rounded-xl' : 'size-14 rounded-2xl';
  return (
    <span
      aria-hidden="true"
      className={cn('app-icon relative flex shrink-0 items-center justify-center text-white shadow-sm ring-1 ring-black/5', box, className)}
      style={{ background: `linear-gradient(140deg, var(--c-${app.color}), color-mix(in oklab, var(--c-${app.color}) 72%, #2b1a10))` }}
    >
      <Icon name={app.icon} size={size === 'sm' ? 16 : size === 'md' ? 20 : 26} />
    </span>
  );
}

function CountDot({ status }: { status: ReturnType<typeof appStatus> }) {
  if (!status?.count) return null;
  return (
    <span
      aria-hidden="true"
      className={cn(
        'absolute -top-1.5 -right-1.5 min-w-5 rounded-full px-1.5 text-center text-[11px] leading-5 font-semibold tabular-nums ring-2 ring-card',
        status.tone === 'urgent' ? 'bg-destructive text-white' : 'bg-primary text-primary-foreground',
      )}
    >
      {status.count > 99 ? '99+' : status.count}
    </span>
  );
}

/**
 * One app in the launcher: its icon, name and what's waiting there. `locked` apps aren't in the workspace's plan:
 * they open the plans instead.
 */
export function AppTile({ app, status, layout = 'grid', className }: { app: AppDef; status?: AppStatus; layout?: 'grid' | 'row'; className?: string }) {
  const { me } = useSession();
  const s = appStatus(app, status);
  const locked = !included(app, me!);
  const label = `${app.name}${s ? `, ${s.line}` : ''}${locked ? ', not included in your plan' : ''}`;
  if (layout === 'row') {
    return (
      <Link to={locked ? '/pricing' : app.path} aria-label={label} className={cn('app-tile group flex items-center gap-3 rounded-xl p-2 outline-none transition-colors hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring', className)}>
        <span className="relative">
          <AppIcon app={app} size="sm" />
          <CountDot status={s} />
        </span>
        <span className="flex min-w-0 flex-col" aria-hidden="true">
          <span className="truncate text-sm font-medium">{app.name}</span>
          <span className={cn('truncate text-xs', s?.tone === 'urgent' ? 'text-destructive' : 'text-muted-foreground')}>{locked ? 'Upgrade to use' : s?.line ?? app.description}</span>
        </span>
      </Link>
    );
  }
  return (
    <Link
      to={locked ? '/pricing' : app.path}
      aria-label={label}
      className={cn(
        'app-tile group flex min-w-0 flex-col items-center gap-2 rounded-2xl px-1 py-3 text-center outline-none transition-[background-color,transform] hover:bg-muted/70 focus-visible:ring-2 focus-visible:ring-ring motion-safe:active:scale-[0.97]',
        className,
      )}
    >
      <span className="relative motion-safe:transition-transform motion-safe:group-hover:-translate-y-0.5">
        <AppIcon app={app} size="lg" className={cn(locked && 'opacity-60 grayscale')} />
        <CountDot status={s} />
        {locked && (
          <span className="absolute -right-1 -bottom-1 flex size-5 items-center justify-center rounded-full bg-card text-muted-foreground shadow ring-1 ring-border">
            <Icon name="lock" size={11} />
          </span>
        )}
      </span>
      <span className="flex w-full min-w-0 flex-col" aria-hidden="true">
        <span className="truncate text-sm font-medium">{app.name}</span>
        <span className={cn('truncate text-[11px] leading-4', s?.tone === 'urgent' ? 'font-medium text-destructive' : 'text-muted-foreground')}>
          {locked ? 'Upgrade' : s?.short ?? '\u00a0'}
        </span>
      </span>
    </Link>
  );
}

/** Your pinned apps as a grid of tiles, with a way to all of them. Used on Home, right after signing in. */
export function AppGrid({ status }: { status?: AppStatus }) {
  const { pinned } = usePins();
  return (
    <section aria-labelledby="your-apps" className="app-grid rounded-3xl border bg-card p-3 shadow-sm sm:p-4">
      <div className="mb-1 flex items-center justify-between gap-2 px-1">
        <h2 id="your-apps" className="font-heading text-sm font-semibold">
          Your apps
        </h2>
        <Link to="/apps" className="inline-flex items-center gap-1 rounded-md px-1 text-sm font-medium text-primary underline-offset-4 hover:underline">
          All apps <Icon name="arrow" size={14} />
        </Link>
      </div>
      <ul className="grid grid-cols-[repeat(auto-fill,minmax(4.75rem,1fr))] gap-1 sm:grid-cols-[repeat(auto-fill,minmax(6rem,1fr))]">
        {pinned.map((app) => (
          <li key={app.id} className="min-w-0">
            <AppTile app={app} status={status} />
          </li>
        ))}
        <li className="min-w-0">
          <Link
            to="/apps"
            className="group flex flex-col items-center gap-2 rounded-2xl px-1 py-3 text-center outline-none hover:bg-muted/70 focus-visible:ring-2 focus-visible:ring-ring"
          >
            <span className="flex size-14 items-center justify-center rounded-2xl border-2 border-dashed text-muted-foreground transition-colors group-hover:border-primary group-hover:text-primary">
              <Icon name="apps" size={24} />
            </span>
            <span className="text-sm font-medium">All apps</span>
            <span className="text-[11px] leading-4 text-muted-foreground">Pin more</span>
          </Link>
        </li>
      </ul>
    </section>
  );
}

// ---------- Switcher (in the top bar on every page) ----------

/**
 * The app switcher: every app one click (or a few keys) away from anywhere. Type to filter, arrows to move,
 * Enter to open.
 */
export function AppSwitcher() {
  const { me } = useSession();
  const navigate = useNavigate();
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState('');
  const [active, setActive] = useState(0);
  const status = useAppStatus();
  const visible = useMemo(() => visibleApps(me!), [me]);
  const recent = open ? recentApps(me!).slice(0, 4) : [];
  const results = searchApps(visible, q);
  const waiting = visible.reduce((sum, a) => sum + (appStatus(a, status)?.tone === 'urgent' ? appStatus(a, status)!.count : 0), 0);
  useEffect(() => {
    if (!open) setQ('');
    setActive(0);
  }, [open, q]);
  // Alt+A (Option+A) opens it from anywhere.
  useEffect(() => {
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.altKey && !e.ctrlKey && !e.metaKey && e.code === 'KeyA') {
        e.preventDefault();
        setOpen((o) => !o);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  const go = (app: AppDef) => {
    setOpen(false);
    navigate(included(app, me!) ? app.path : '/pricing');
  };
  const onKey = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowRight') (e.preventDefault(), setActive((a) => Math.min(results.length - 1, a + 1)));
    if (e.key === 'ArrowUp' || e.key === 'ArrowLeft') (e.preventDefault(), setActive((a) => Math.max(0, a - 1)));
    if (e.key === 'Enter' && results[active]) (e.preventDefault(), go(results[active]));
  };

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        render={
          <Button variant="ghost" size="icon" className="relative" aria-label={`Apps${waiting ? `, ${waiting} waiting for you` : ''}`} title="Apps (Alt+A)" />
        }
      >
        <Icon name="apps" />
        {waiting > 0 && <span className="absolute top-1.5 right-1.5 size-2 rounded-full bg-destructive ring-2 ring-background" aria-hidden="true" />}
      </PopoverTrigger>
      <PopoverContent align="end" className="w-[min(26rem,calc(100vw-1.5rem))] gap-3 p-3" aria-label="Apps">
        <input
          autoFocus
          value={q}
          onChange={(e) => setQ(e.target.value)}
          onKeyDown={onKey}
          placeholder="Find an app"
          aria-label="Find an app"
          role="combobox"
          aria-expanded="true"
          aria-controls="app-switcher-list"
          aria-activedescendant={results[active] ? `switch-${results[active].id}` : undefined}
          className="h-9 w-full rounded-xl border bg-background px-3 text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring"
        />
        {!q && recent.length > 0 && (
          <div className="flex flex-col gap-1">
            <span className="px-1 text-[11px] font-semibold tracking-wide text-muted-foreground uppercase">Recent</span>
            <div className="flex flex-wrap gap-1" role="group" aria-label="Recently used apps">
              {recent.map((a) => (
                <button
                  key={a.id}
                  type="button"
                  onClick={() => go(a)}
                  className="inline-flex items-center gap-1.5 rounded-full border bg-background py-0.5 pr-2.5 pl-0.5 text-xs hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
                >
                  <AppIcon app={a} size="sm" className="size-6 rounded-full [&_svg]:size-3.5" /> {a.name}
                </button>
              ))}
            </div>
          </div>
        )}
        <ul id="app-switcher-list" role="listbox" aria-label="Apps" className="grid max-h-[min(60vh,26rem)] grid-cols-3 gap-0.5 overflow-y-auto sm:grid-cols-4">
          {results.map((a, i) => {
            const s = appStatus(a, status);
            return (
              // Options are picked with the arrows and Enter from the box above, or by clicking.
              <li
                key={a.id}
                id={`switch-${a.id}`}
                role="option"
                aria-selected={i === active}
                aria-label={`${a.name}${s ? `, ${s.line}` : ''}`}
                onClick={() => go(a)}
                onMouseEnter={() => setActive(i)}
                className={cn('flex min-w-0 cursor-pointer flex-col items-center gap-1.5 rounded-xl px-1 py-2 text-center', i === active ? 'bg-muted' : 'hover:bg-muted/60')}
              >
                <span className="relative">
                  <AppIcon app={a} size="md" className={cn(!included(a, me!) && 'opacity-60 grayscale')} />
                  <CountDot status={s} />
                </span>
                <span className="w-full truncate text-xs font-medium">{a.name}</span>
              </li>
            );
          })}
          {!results.length && <li className="col-span-full p-4 text-center text-sm text-muted-foreground">No app matches “{q}”.</li>}
        </ul>
        <div className="flex items-center justify-between gap-2 border-t pt-2 text-xs text-muted-foreground">
          <span className="max-sm:hidden">
            <kbd className="rounded border bg-background px-1 font-mono text-foreground">Alt</kbd>+<kbd className="rounded border bg-background px-1 font-mono text-foreground">A</kbd> opens this anywhere
          </span>
          <Link to="/apps" onClick={() => setOpen(false)} className="ml-auto font-medium text-primary underline-offset-4 hover:underline">
            Manage apps
          </Link>
        </div>
      </PopoverContent>
    </Popover>
  );
}

