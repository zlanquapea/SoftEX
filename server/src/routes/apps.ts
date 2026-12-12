import { Router } from 'express';
import { z } from 'zod';
import { isAdmin, isGuest, requireRole, type Auth } from '../access.js';
import { audit, authOf, type Ctx } from '../context.js';
import { badRequest, forbidden, parse, parseJson, today } from '../util.js';
import { overtimeWaitingCount } from './attendance.js';

/**
 * Küü's apps: the launcher everyone lands on, pinned apps per person, and which apps a workspace uses.
 * The catalogue itself lives in the web app (client/src/apps.ts); the server only stores ids.
 */

/** Apps every workspace keeps: you can't run Küü without them. */
export const CORE_APPS = ['home', 'activities', 'chats', 'my-work', 'settings', 'help', 'apps'];
const AppId = z.string().regex(/^[a-z][a-z-]{1,29}$/);
const AppList = z.array(AppId).max(40).transform((ids) => [...new Set(ids)]);

/** A workspace's turned-off apps, and a member's pinned apps (null: the default set). */
export const disabledApps = (workspace: { disabled_apps?: string | null }) => parseJson<string[]>(workspace.disabled_apps ?? null, []);
export const appPins = (membership: { app_pins?: string | null }) => (membership.app_pins ? parseJson<string[] | null>(membership.app_pins, null) : null);

/**
 * Business apps (CRM, accounting, social) are for members, and switched off for everyone when the workspace
 * turns them off: unlike the other apps, their data isn't reachable some other way.
 */
export async function requireApp(ctx: Ctx, auth: Auth, id: string, name: string) {
  if (isGuest(auth)) throw forbidden(`${name} isn’t available to guests`);
  const ws = await ctx.db.get('SELECT disabled_apps FROM workspaces WHERE id = ?', auth.workspaceId);
  if (ws && disabledApps(ws).includes(id)) throw forbidden(`${name} is turned off for this workspace. An admin can turn it on under Admin → Apps.`);
}

export function appsRouter(ctx: Ctx) {
  const r = Router();
  const { db } = ctx;

  /** The small numbers on each app's tile: what's waiting for you there. Only your own things are counted. */
  r.get('/apps/status', async (req, res) => {
    const auth = authOf(req);
    const t0 = today();
    const n = async (sql: string, ...params: unknown[]) => Number((await db.get(sql, ...(params as never[])))?.n ?? 0);
    const soon = new Date(Date.now() + 24 * 3_600_000).toISOString();
    res.json({
      activities: await n(
        `SELECT COUNT(DISTINCT CASE WHEN group_key = '' THEN id ELSE group_key END) AS n FROM notifications
          WHERE user_id = ? AND workspace_id = ? AND read_at IS NULL`,
        auth.userId,
        auth.workspaceId,
      ),
      chats: await n(
        `SELECT COUNT(*) AS n FROM messages m JOIN channels c ON c.id = m.channel_id
           JOIN channel_members cm ON cm.channel_id = c.id AND cm.user_id = ?
          WHERE c.workspace_id = ? AND c.kind = 'dm' AND c.personal = 0 AND c.archived_at IS NULL AND m.user_id != ? AND m.deleted_at IS NULL
            AND m.created_at > COALESCE(cm.last_read_at, cm.joined_at)`,
        auth.userId,
        auth.workspaceId,
        auth.userId,
      ),
      channels: await n(
        `SELECT COUNT(*) AS n FROM messages m JOIN channels c ON c.id = m.channel_id
           JOIN channel_members cm ON cm.channel_id = c.id AND cm.user_id = ?
          WHERE c.workspace_id = ? AND c.kind != 'dm' AND c.archived_at IS NULL AND m.deleted_at IS NULL
            AND m.created_at > COALESCE(cm.last_read_at, cm.joined_at) AND instr(m.body, ?) > 0`,
        auth.userId,
        auth.workspaceId,
        `(${auth.userId})`,
      ),
      overdue: await n(`SELECT COUNT(*) AS n FROM tasks WHERE workspace_id = ? AND owner_id = ? AND status != 'done' AND due_date < ?`, auth.workspaceId, auth.userId, t0),
      due_today: await n(`SELECT COUNT(*) AS n FROM tasks WHERE workspace_id = ? AND owner_id = ? AND status != 'done' AND due_date = ?`, auth.workspaceId, auth.userId, t0),
      approvals: await n(`SELECT COUNT(*) AS n FROM requests WHERE approver_id = ? AND workspace_id = ? AND status = 'pending'`, auth.userId, auth.workspaceId),
      meetings: await n(
        `SELECT COUNT(*) AS n FROM meetings m JOIN meeting_participants p ON p.meeting_id = m.id AND p.user_id = ?
          WHERE m.workspace_id = ? AND m.starts_at >= ? AND m.starts_at <= ? AND p.response != 'declined'`,
        auth.userId,
        auth.workspaceId,
        new Date().toISOString(),
        soon,
      ),
      reviews: await n(
        `SELECT COUNT(*) AS n FROM pages WHERE owner_id = ? AND workspace_id = ? AND archived_at IS NULL AND review_date IS NOT NULL AND review_date <= ?`,
        auth.userId,
        auth.workspaceId,
        t0,
      ),
      timer: (await n(`SELECT COUNT(*) AS n FROM time_entries WHERE user_id = ? AND workspace_id = ? AND ended_at IS NULL`, auth.userId, auth.workspaceId)) > 0,
      // Your open deals expected to close within a week (or already past their date).
      deals_closing: await n(
        `SELECT COUNT(*) AS n FROM crm_deals WHERE workspace_id = ? AND owner_id = ? AND stage IN ('lead','qualified','proposal','negotiation')
            AND expected_close IS NOT NULL AND expected_close <= ?`,
        auth.workspaceId,
        auth.userId,
        new Date(Date.now() + 7 * 86_400_000).toISOString().slice(0, 10),
      ),
      posts_to_review: await n(`SELECT COUNT(*) AS n FROM social_posts WHERE workspace_id = ? AND approver_id = ? AND status = 'review'`, auth.workspaceId, auth.userId),
      // Finances are only counted for the people who can see them.
      // Leave waiting for you: everyone's for admins, your team's for managers.
      leave_to_decide: isAdmin(auth)
        ? await n("SELECT COUNT(*) AS n FROM leave_requests WHERE workspace_id = ? AND status = 'pending'", auth.workspaceId)
        : await n(
            `SELECT COUNT(*) AS n FROM leave_requests l JOIN employees e ON e.id = l.employee_id JOIN employees m ON m.id = e.manager_id
              WHERE l.workspace_id = ? AND l.status = 'pending' AND m.user_id = ?`,
            auth.workspaceId,
            auth.userId,
          ),
      // Days of hourly staff's overtime waiting for you to approve or turn down.
      overtime_to_decide: await overtimeWaitingCount(ctx.db, auth),
      low_stock: await n('SELECT COUNT(*) AS n FROM products WHERE workspace_id = ? AND archived_at IS NULL AND reorder_level > 0 AND quantity <= reorder_level', auth.workspaceId),
      // When you clocked in (if you're at work right now), for the HR tile.
      clocked_in_since:
        ((await ctx.db.get(
          `SELECT a.clock_in FROM attendance a JOIN employees e ON e.id = a.employee_id
            WHERE e.workspace_id = ? AND e.user_id = ? AND a.clock_out IS NULL AND a.clock_in > ? ORDER BY a.clock_in DESC`,
          auth.workspaceId,
          auth.userId,
          new Date(Date.now() - 16 * 60 * 60_000).toISOString(),
        ))?.clock_in as string | undefined) ?? null,
      invoices_overdue: isAdmin(auth)
        ? await n(`SELECT COUNT(*) AS n FROM invoices WHERE workspace_id = ? AND status = 'sent' AND paid_cents < total_cents AND due_date < ?`, auth.workspaceId, t0)
        : 0,
    });
  });

  /** Your pinned apps, in your order (they follow you to every device). An empty list or null resets to the default set. */
  r.put('/me/apps', async (req, res) => {
    const auth = authOf(req);
    const { pins } = parse(z.object({ pins: AppList.nullable() }), req.body);
    await db.run('UPDATE memberships SET app_pins = ? WHERE workspace_id = ? AND user_id = ?', pins ? JSON.stringify(pins) : null, auth.workspaceId, auth.userId);
    res.json({ pins });
  });

  /**
   * Which apps this workspace uses (admins). A turned-off app leaves the launcher, sidebar and search for everyone;
   * nothing in it is deleted, and turning it back on brings it all back.
   */
  r.patch('/admin/apps', async (req, res) => {
    const auth = authOf(req);
    requireRole(auth, 'admin');
    const { disabled } = parse(z.object({ disabled: AppList }), req.body);
    const core = disabled.filter((id) => CORE_APPS.includes(id));
    if (core.length) throw badRequest(`These apps can’t be turned off: ${core.join(', ')}`);
    const before = disabledApps((await db.get('SELECT disabled_apps FROM workspaces WHERE id = ?', auth.workspaceId))!);
    await db.run('UPDATE workspaces SET disabled_apps = ? WHERE id = ?', JSON.stringify(disabled), auth.workspaceId);
    await audit(ctx, auth.workspaceId, auth.userId, 'workspace.apps_changed', 'workspace', auth.workspaceId, {
      turned_off: disabled.filter((id) => !before.includes(id)),
      turned_on: before.filter((id) => !disabled.includes(id)),
    });
    await ctx.hub.publish(auth.workspaceId, { type: 'workspace.updated' }, { kind: 'workspace' });
    res.json({ disabled });
  });

  return r;
}
