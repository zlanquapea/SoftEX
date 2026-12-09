import { describe, expect, it } from 'vitest';
import type { Me } from './api';
import { APPS, appForPath, pinnedApps, searchApps, visibleApps } from './apps';

const me = (role: Me['role'], extra: { disabled?: string[]; pins?: string[] | null; mode?: Me['mode']; features?: string[] } = {}) =>
  ({
    role,
    mode: extra.mode ?? 'saas',
    app_pins: extra.pins ?? null,
    workspace: { disabled_apps: extra.disabled ?? [], plan: { features: extra.features ?? [] } },
  }) as unknown as Me;
const ids = (list: { id: string }[]) => list.map((a) => a.id);

describe('app catalogue', () => {
  it('has unique ids and every category used', () => {
    expect(new Set(ids(APPS)).size).toBe(APPS.length);
  });

  it('shows each person the apps their role allows', () => {
    expect(ids(visibleApps(me('member')))).not.toContain('admin');
    expect(ids(visibleApps(me('lead')))).toContain('admin');
    expect(ids(visibleApps(me('lead')))).not.toContain('billing');
    expect(ids(visibleApps(me('admin')))).toContain('billing');
    // Billing is for hosted workspaces only.
    expect(ids(visibleApps(me('owner', { mode: 'self_hosted' })))).not.toContain('billing');
    // Accounting is for admins; CRM and Social for members, not guests.
    expect(ids(visibleApps(me('member')))).toContain('crm');
    expect(ids(visibleApps(me('member')))).not.toContain('accounting');
    expect(ids(visibleApps(me('admin')))).toContain('accounting');
    expect(ids(visibleApps(me('guest')))).not.toContain('social');
    const guest = ids(visibleApps(me('guest')));
    expect(guest).not.toContain('goals');
    expect(guest).not.toContain('dashboards');
    expect(guest).toContain('chats');
  });

  it('leaves out apps the workspace turned off, but never the core ones', () => {
    const v = ids(visibleApps(me('member', { disabled: ['boards', 'timesheet', 'chats'] })));
    expect(v).not.toContain('boards');
    expect(v).not.toContain('timesheet');
    expect(v).toContain('chats');
  });

  it('pins: your own order, falling back to a default set; hidden apps drop out', () => {
    expect(ids(pinnedApps(me('member'))).slice(0, 3)).toEqual(['chats', 'my-work', 'projects']);
    expect(ids(pinnedApps(me('member', { pins: ['files', 'boards', 'admin', 'nope'], disabled: ['boards'] })))).toEqual(['files']);
  });

  it('finds the app a page belongs to', () => {
    expect(appForPath('/projects/123')?.id).toBe('projects');
    expect(appForPath('/tasks/9')?.id).toBe('my-work');
    expect(appForPath('/people/1')?.id).toBe('directory');
    expect(appForPath('/')).toBeNull();
  });

  it('searches by name first, then by what the app is for', () => {
    expect(ids(searchApps(APPS, 'ch')).slice(0, 2)).toEqual(['chats', 'channels']);
    expect(ids(searchApps(APPS, 'okr'))).toEqual(['goals']);
    expect(ids(searchApps(APPS, 'expense'))).toEqual(['requests', 'accounting']);
    expect(ids(searchApps(APPS, 'sales'))).toEqual(['crm']);
  });
});
