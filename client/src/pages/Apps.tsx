import { useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { CATEGORIES, included, searchApps, visibleApps, type AppDef } from '../apps';
import { AppIcon, appStatus, usePins, useAppStatus, type AppStatus } from '../components/AppLauncher';
import { Icon } from '../components/Icon';
import { useSession } from '../session';
import { EmptyState, IconButton, Page, PageHeader, SearchField } from '@/components/kit';
import { Button, buttonVariants } from '@/components/ui/button';
import { cn } from '@/lib/utils';

/** One app in the catalogue: open it, pin it, and (while arranging) move it. */
function CatalogCard({
  app,
  status,
  pinned,
  onPin,
  arrange,
}: {
  app: AppDef;
  status?: AppStatus;
  pinned: boolean;
  onPin: () => void;
  arrange?: { onEarlier?: () => void; onLater?: () => void };
}) {
  const { me } = useSession();
  const s = appStatus(app, status);
  const locked = !included(app, me!);
  return (
    <div className="app-card group relative flex items-start gap-3 rounded-2xl border bg-card p-3 shadow-xs transition-shadow hover:shadow-md focus-within:ring-2 focus-within:ring-ring">
      <span className="relative">
        <AppIcon app={app} className={cn(locked && 'opacity-60 grayscale')} />
        {!!s?.count && (
          <span
            aria-hidden="true"
            className={cn('absolute -top-1.5 -right-1.5 min-w-5 rounded-full px-1.5 text-center text-[11px] leading-5 font-semibold ring-2 ring-card', s.tone === 'urgent' ? 'bg-destructive text-white' : 'bg-primary text-primary-foreground')}
          >
            {s.count > 99 ? '99+' : s.count}
          </span>
        )}
      </span>
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        {/* The whole card opens the app; the buttons sit above that link. */}
        <Link to={locked ? '/pricing' : app.path} className="font-medium outline-none after:absolute after:inset-0 after:rounded-2xl">
          {app.name}
          <span className="sr-only">{s ? `, ${s.line}` : ''}{locked ? ', not included in your plan' : ''}</span>
        </Link>
        <span className="line-clamp-2 text-xs text-muted-foreground">{app.description}</span>
        {(s || locked) && (
          <span className={cn('text-xs font-medium', locked ? 'text-muted-foreground' : s?.tone === 'urgent' ? 'text-destructive' : 'text-primary')} aria-hidden="true">
            {locked ? (
              <span className="inline-flex items-center gap-1">
                <Icon name="lock" size={12} /> Upgrade to use
              </span>
            ) : (
              s?.line
            )}
          </span>
        )}
      </div>
      <div className="relative z-10 flex shrink-0 items-center gap-0.5">
        {arrange && (
          <>
            <IconButton label={`Move ${app.name} earlier`} size="icon-xs" disabled={!arrange.onEarlier} onClick={arrange.onEarlier}>
              <Icon name="chevronLeft" />
            </IconButton>
            <IconButton label={`Move ${app.name} later`} size="icon-xs" disabled={!arrange.onLater} onClick={arrange.onLater}>
              <Icon name="chevronRight" />
            </IconButton>
          </>
        )}
        <IconButton label={pinned ? `Unpin ${app.name}` : `Pin ${app.name} to Home`} size="icon-xs" variant={pinned ? 'secondary' : 'ghost'} aria-pressed={pinned} onClick={onPin}>
          <Icon name="star" className={cn(pinned && 'fill-current text-primary')} />
        </IconButton>
      </div>
    </div>
  );
}

/** Every app in the workspace, by area: search, pin the ones you use to Home, and arrange them. */
export function Apps() {
  const { me, can } = useSession();
  const status = useAppStatus();
  const { pinned, isPinned, toggle, move, reset } = usePins();
  const [q, setQ] = useState('');
  const [arranging, setArranging] = useState(false);
  const visible = useMemo(() => visibleApps(me!), [me]);
  const found = searchApps(visible, q);
  const off = me!.workspace.disabled_apps?.length ?? 0;

  return (
    <Page width="full" className="max-w-6xl">
      <PageHeader
        eyebrow={me!.workspace.name}
        title="Apps"
        description="Everything your workspace runs on, in one place. Star the apps you use most to keep them on Home."
        actions={
          can('admin') ? (
            <Link to="/admin?tab=apps" className={buttonVariants({ variant: 'outline' })}>
              <Icon name="settings" data-icon="inline-start" /> Choose workspace apps
            </Link>
          ) : undefined
        }
      />
      <SearchField value={q} onChange={setQ} placeholder="Search apps" className="max-w-md" autoFocus />

      {q ? (
        found.length ? (
          <section aria-label="Matching apps" className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
            {found.map((a) => (
              <CatalogCard key={a.id} app={a} status={status} pinned={isPinned(a.id)} onPin={() => toggle(a)} />
            ))}
          </section>
        ) : (
          <EmptyState icon="search" title="No app matches">
            Try another word, like “tasks”, “wiki” or “approvals”.
          </EmptyState>
        )
      ) : (
        <>
          <section aria-labelledby="pinned-apps" className="flex flex-col gap-3">
            <div className="flex flex-wrap items-center gap-2">
              <h2 id="pinned-apps" className="font-heading text-base font-semibold">
                Pinned to Home <span className="font-normal text-muted-foreground">· {pinned.length}</span>
              </h2>
              <div className="ml-auto flex items-center gap-1">
                {me!.app_pins && (
                  <Button variant="ghost" size="sm" onClick={reset}>
                    Reset to default
                  </Button>
                )}
                <Button variant={arranging ? 'default' : 'outline'} size="sm" onClick={() => setArranging(!arranging)} aria-pressed={arranging}>
                  {arranging ? 'Done' : 'Arrange'}
                </Button>
              </div>
            </div>
            {pinned.length ? (
              <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
                {pinned.map((a, i) => (
                  <CatalogCard
                    key={a.id}
                    app={a}
                    status={status}
                    pinned
                    onPin={() => toggle(a)}
                    arrange={arranging ? { onEarlier: i > 0 ? () => move(a, -1) : undefined, onLater: i < pinned.length - 1 ? () => move(a, 1) : undefined } : undefined}
                  />
                ))}
              </div>
            ) : (
              <p className="rounded-2xl border border-dashed p-4 text-sm text-muted-foreground">Nothing pinned. Star an app below to keep it on Home.</p>
            )}
          </section>

          {CATEGORIES.map((c) => {
            const apps = visible.filter((a) => a.category === c.id);
            if (!apps.length) return null;
            return (
              <section key={c.id} aria-labelledby={`cat-${c.id}`} className="flex flex-col gap-3">
                <h2 id={`cat-${c.id}`} className="font-heading text-base font-semibold">
                  {c.label}
                </h2>
                <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
                  {apps.map((a) => (
                    <CatalogCard key={a.id} app={a} status={status} pinned={isPinned(a.id)} onPin={() => toggle(a)} />
                  ))}
                </div>
              </section>
            );
          })}
          {off > 0 && (
            <p className="text-sm text-muted-foreground">
              {off} app{off === 1 ? ' is' : 's are'} turned off for this workspace{can('admin') ? '' : ' by an admin'}.
              {can('admin') && (
                <>
                  {' '}
                  <Link to="/admin?tab=apps" className="font-medium text-primary underline underline-offset-4">
                    Turn apps on or off
                  </Link>
                </>
              )}
            </p>
          )}
        </>
      )}
    </Page>
  );
}
