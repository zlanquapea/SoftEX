import { useState } from 'react';
import { api } from '../api';
import { APPS, CATEGORIES, included, type AppDef } from '../apps';
import { AppIcon } from './AppLauncher';
import { useSession } from '../session';
import { Callout, SwitchField, useAction } from '@/components/kit';

const WHO: Record<string, string> = { lead: 'Leads and admins', admin: 'Admins' };

/**
 * Admin: which apps this workspace uses, like modules in an ERP. Turning one off takes it out of the launcher,
 * sidebar and search for everyone; nothing in it is deleted, and turning it back on brings everything back.
 */
export function WorkspaceApps() {
  const { me, setMe } = useSession();
  const act = useAction();
  const [busy, setBusy] = useState<string | null>(null);
  const off = new Set(me!.workspace.disabled_apps ?? []);

  const set = async (app: AppDef, on: boolean) => {
    const next = on ? [...off].filter((id) => id !== app.id) : [...off, app.id];
    setBusy(app.id);
    const res = await act(() => api.patch<{ disabled: string[] }>('/admin/apps', { disabled: next }), `${app.name} turned ${on ? 'on' : 'off'} for everyone`);
    setBusy(null);
    if (res) setMe({ ...me!, workspace: { ...me!.workspace, disabled_apps: res.disabled } });
  };

  const note = (app: AppDef) =>
    [
      app.core ? 'Always on' : null,
      app.role ? `${WHO[app.role]} only` : app.members ? 'Not for guests' : null,
      app.saas ? 'Hosted workspaces' : null,
      !included(app, me!) ? 'Not in your plan yet' : null,
    ]
      .filter(Boolean)
      .join(' · ');

  return (
    <div className="flex flex-col gap-5">
      <Callout tone="info">
        Choose the apps your workspace uses. A turned-off app disappears from everyone’s launcher, sidebar and search. Nothing in it is deleted,
        and links to it still open for people who already have access.
      </Callout>
      {CATEGORIES.map((c) => {
        const apps = APPS.filter((a) => a.category === c.id);
        return (
          <section key={c.id} aria-labelledby={`apps-${c.id}`} className="flex flex-col gap-1">
            <h3 id={`apps-${c.id}`} className="px-1 text-xs font-semibold tracking-wide text-muted-foreground uppercase">
              {c.label}
            </h3>
            <ul className="flex flex-col divide-y rounded-2xl border bg-card">
              {apps.map((a) => (
                <li key={a.id} className="flex items-center gap-3 p-3">
                  <AppIcon app={a} size="sm" className={off.has(a.id) ? 'opacity-50 grayscale' : undefined} />
                  <SwitchField
                    className="min-w-0 flex-1"
                    label={a.name}
                    description={[a.description, note(a)].filter(Boolean).join(' — ')}
                    checked={a.core || !off.has(a.id)}
                    disabled={a.core || busy === a.id}
                    onCheckedChange={(on) => set(a, on)}
                  />
                </li>
              ))}
            </ul>
          </section>
        );
      })}
    </div>
  );
}
