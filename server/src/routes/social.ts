import { Router } from 'express';
import { z } from 'zod';
import { atLeast, canViewFile, isActiveMember, isAdmin, type Auth } from '../access.js';
import type { Row } from '../db.js';
import { audit, authOf, notify, type Ctx } from '../context.js';
import { badRequest, forbidden, newId, notFound, now, parse, parsePatch, parseJson } from '../util.js';
import { disabledApps, requireApp } from './apps.js';

export const NETWORKS = ['facebook', 'instagram', 'x', 'linkedin', 'tiktok', 'youtube', 'whatsapp'] as const;
/** How long a post can be on each network (characters). */
export const LIMITS: Record<string, number> = { facebook: 63_206, instagram: 2_200, x: 280, linkedin: 3_000, tiktok: 2_200, youtube: 5_000, whatsapp: 700 };

const Iso = z.string().datetime({ offset: true });
const PostInput = z.object({
  body: z.string().max(63_206).default(''),
  accountIds: z.array(z.string()).max(20).default([]),
  campaign: z.string().trim().max(100).default(''),
  scheduledAt: Iso.nullish(),
  fileIds: z.array(z.string()).max(10).default([]),
});

/**
 * Social media planning: the workspace's accounts, posts from draft through review to published, and a reminder
 * when a post is due. Küü doesn't post to the networks itself: whoever publishes it pastes the link back.
 */
export function socialRouter(ctx: Ctx) {
  const r = Router();
  const { db } = ctx;
  const guard = (auth: Auth) => requireApp(ctx, auth, 'social', 'Social');
  const changed = (auth: Auth) => ctx.hub.publish(auth.workspaceId, { type: 'social.updated' }, { kind: 'workspace' });
  const loadPost = async (auth: Auth, id: string) => {
    const post = await db.get('SELECT * FROM social_posts WHERE id = ? AND workspace_id = ?', id, auth.workspaceId);
    if (!post) throw notFound('Post');
    return post;
  };
  const checkLinks = async (auth: Auth, body: { accountIds?: string[]; fileIds?: string[] }) => {
    for (const id of body.accountIds ?? []) {
      if (!await db.get('SELECT 1 FROM social_accounts WHERE id = ? AND workspace_id = ?', id, auth.workspaceId)) throw notFound('Account');
    }
    for (const id of body.fileIds ?? []) {
      const file = await db.get('SELECT * FROM files WHERE id = ?', id);
      if (!file || !await canViewFile(db, auth, file)) throw notFound('File');
    }
  };
  /** Too long for a network it's going to? */
  const tooLong = async (auth: Auth, body: string, accountIds: string[]) => {
    if (!accountIds.length) return;
    const accounts = await db.all(`SELECT * FROM social_accounts WHERE workspace_id = ? AND id IN (${accountIds.map(() => '?').join(',')})`, auth.workspaceId, ...accountIds);
    const over = accounts.find((a) => [...body].length > (LIMITS[a.network] ?? Infinity));
    if (over) throw badRequest(`This post is longer than ${over.network === 'x' ? 'X' : over.network} allows (${LIMITS[over.network]} characters)`);
  };
  const serialize = async (rows: Row[]) => {
    if (!rows.length) return [];
    const accounts = new Map((await db.all('SELECT * FROM social_accounts WHERE workspace_id IN (' + [...new Set(rows.map((p) => p.workspace_id))].map(() => '?').join(',') + ')', ...new Set(rows.map((p) => p.workspace_id)))).map((a) => [a.id, a]));
    const userIds = [...new Set(rows.flatMap((p) => [p.created_by, p.approver_id]).filter(Boolean))];
    const users = new Map(userIds.length ? (await db.all(`SELECT id, name, color FROM users WHERE id IN (${userIds.map(() => '?').join(',')})`, ...userIds)).map((u) => [u.id, u]) : []);
    const fileIds = [...new Set(rows.flatMap((p) => parseJson<string[]>(p.file_ids, [])))];
    const files = new Map(fileIds.length ? (await db.all(`SELECT f.id, f.name, v.mime FROM files f JOIN file_versions v ON v.file_id = f.id AND v.version = f.current_version WHERE f.id IN (${fileIds.map(() => '?').join(',')})`, ...fileIds)).map((f) => [f.id, f]) : []);
    return rows.map((p) => ({
      id: p.id,
      body: p.body,
      campaign: p.campaign,
      status: p.status,
      scheduled_at: p.scheduled_at,
      published_at: p.published_at,
      published_url: p.published_url,
      review_note: p.review_note,
      accounts: parseJson<string[]>(p.account_ids, []).map((id) => accounts.get(id)).filter(Boolean).map((a) => ({ id: a!.id, network: a!.network, handle: a!.handle })),
      files: parseJson<string[]>(p.file_ids, []).map((id) => files.get(id)).filter(Boolean),
      author: users.get(p.created_by) ?? null,
      approver: p.approver_id ? users.get(p.approver_id) ?? null : null,
      created_at: p.created_at,
      updated_at: p.updated_at,
    }));
  };
  const one = async (id: string) => (await serialize([(await db.get('SELECT * FROM social_posts WHERE id = ?', id))!]))[0];

  // ----- Accounts -----

  r.get('/social/accounts', async (req, res) => {
    const auth = authOf(req);
    await guard(auth);
    res.json(await db.all('SELECT id, network, handle, created_at FROM social_accounts WHERE workspace_id = ? ORDER BY network, handle', auth.workspaceId));
  });

  r.post('/social/accounts', async (req, res) => {
    const auth = authOf(req);
    await guard(auth);
    if (!atLeast(auth, 'lead')) throw forbidden('Leads and admins add social accounts');
    const body = parse(z.object({ network: z.enum(NETWORKS), handle: z.string().trim().min(1).max(100) }), req.body);
    const id = newId();
    await db.insert('social_accounts', { id, workspace_id: auth.workspaceId, network: body.network, handle: body.handle, created_at: now() });
    await changed(auth);
    res.status(201).json({ id, network: body.network, handle: body.handle });
  });

  r.delete('/social/accounts/:id', async (req, res) => {
    const auth = authOf(req);
    await guard(auth);
    if (!atLeast(auth, 'lead')) throw forbidden('Leads and admins remove social accounts');
    const account = await db.get('SELECT * FROM social_accounts WHERE id = ? AND workspace_id = ?', req.params.id, auth.workspaceId);
    if (!account) throw notFound('Account');
    await db.run('DELETE FROM social_accounts WHERE id = ?', account.id);
    await changed(auth);
    res.json({ ok: true });
  });

  // ----- Posts -----

  r.get('/social/posts', async (req, res) => {
    const auth = authOf(req);
    await guard(auth);
    const q = parse(z.object({ from: Iso.optional(), to: Iso.optional(), status: z.enum(['draft', 'review', 'approved', 'published']).optional() }), req.query);
    const where = ['workspace_id = ?'];
    const params: unknown[] = [auth.workspaceId];
    if (q.status) (where.push('status = ?'), params.push(q.status));
    // A date range shows scheduled posts in it; unscheduled ones are always listed (they're still being worked on).
    if (q.from) (where.push('(scheduled_at IS NULL OR scheduled_at >= ?)'), params.push(q.from));
    if (q.to) (where.push('(scheduled_at IS NULL OR scheduled_at <= ?)'), params.push(q.to));
    res.json(await serialize(await db.all(`SELECT * FROM social_posts WHERE ${where.join(' AND ')} ORDER BY scheduled_at IS NULL, scheduled_at, created_at DESC LIMIT 1000`, ...(params as never[]))));
  });

  r.post('/social/posts', async (req, res) => {
    const auth = authOf(req);
    await guard(auth);
    const body = parse(PostInput, req.body);
    await checkLinks(auth, body);
    await tooLong(auth, body.body, body.accountIds);
    const id = newId();
    await db.insert('social_posts', {
      id,
      workspace_id: auth.workspaceId,
      body: body.body,
      account_ids: JSON.stringify([...new Set(body.accountIds)]),
      campaign: body.campaign,
      status: 'draft',
      scheduled_at: body.scheduledAt ? new Date(body.scheduledAt).toISOString() : null,
      file_ids: JSON.stringify([...new Set(body.fileIds)]),
      created_by: auth.userId,
      created_at: now(),
      updated_at: now(),
    });
    await changed(auth);
    res.status(201).json(await one(id));
  });

  r.patch('/social/posts/:id', async (req, res) => {
    const auth = authOf(req);
    await guard(auth);
    const post = await loadPost(auth, req.params.id);
    if (post.status === 'published') throw badRequest('This post is published. Duplicate it to post again.');
    const body = parsePatch(PostInput.partial(), req.body);
    await checkLinks(auth, body);
    await tooLong(auth, body.body ?? post.body, body.accountIds ?? parseJson<string[]>(post.account_ids, []));
    // Changing an approved post's words or where it goes sends it back for another look.
    const content = (body.body !== undefined && body.body !== post.body) || body.accountIds !== undefined || body.fileIds !== undefined;
    await db.update('social_posts', post.id, {
      body: body.body,
      account_ids: body.accountIds ? JSON.stringify([...new Set(body.accountIds)]) : undefined,
      campaign: body.campaign,
      scheduled_at: body.scheduledAt === undefined ? undefined : body.scheduledAt ? new Date(body.scheduledAt).toISOString() : null,
      reminded_at: body.scheduledAt !== undefined ? null : undefined,
      file_ids: body.fileIds ? JSON.stringify([...new Set(body.fileIds)]) : undefined,
      status: content && post.status === 'approved' ? 'draft' : undefined,
      updated_at: now(),
    });
    await changed(auth);
    res.json(await one(post.id));
  });

  r.delete('/social/posts/:id', async (req, res) => {
    const auth = authOf(req);
    await guard(auth);
    const post = await loadPost(auth, req.params.id);
    if (post.created_by !== auth.userId && !isAdmin(auth)) throw forbidden('Only whoever wrote the post, or an admin, can delete it');
    await db.run('DELETE FROM social_posts WHERE id = ?', post.id);
    await changed(auth);
    res.json({ ok: true });
  });

  /** Ask someone to review a post before it goes out. */
  r.post('/social/posts/:id/submit', async (req, res) => {
    const auth = authOf(req);
    await guard(auth);
    const post = await loadPost(auth, req.params.id);
    if (post.status !== 'draft') throw badRequest('Only drafts can be sent for review');
    const { approverId } = parse(z.object({ approverId: z.string() }), req.body);
    if (approverId === auth.userId) throw badRequest('Ask someone else to review it');
    if (!await isActiveMember(db, auth.workspaceId, approverId)) throw badRequest('The reviewer must be an active member of this workspace');
    if (!post.body.trim()) throw badRequest('Write the post before sending it for review');
    await db.update('social_posts', post.id, { status: 'review', approver_id: approverId, review_note: '', updated_at: now() });
    const author = (await db.get('SELECT name FROM users WHERE id = ?', auth.userId))!;
    await notify(ctx, auth.workspaceId, { userId: approverId, kind: 'social', title: `${author.name} asked you to review a post`, body: post.body.slice(0, 140), link: `/social?post=${post.id}`, actorId: auth.userId });
    await changed(auth);
    res.json(await one(post.id));
  });

  /** The reviewer approves it, or sends it back with what to change. */
  r.post('/social/posts/:id/review', async (req, res) => {
    const auth = authOf(req);
    await guard(auth);
    const post = await loadPost(auth, req.params.id);
    if (post.status !== 'review') throw badRequest('This post isn’t waiting for review');
    if (post.approver_id !== auth.userId && !isAdmin(auth)) throw forbidden('Only the reviewer asked, or an admin, can review this post');
    if (post.created_by === auth.userId && !isAdmin(auth)) throw forbidden('You can’t approve your own post');
    const body = parse(z.object({ approve: z.boolean(), note: z.string().trim().max(2000).default('') }), req.body);
    if (!body.approve && !body.note) throw badRequest('Say what should change');
    await db.update('social_posts', post.id, { status: body.approve ? 'approved' : 'draft', review_note: body.note, approver_id: auth.userId, updated_at: now() });
    const reviewer = (await db.get('SELECT name FROM users WHERE id = ?', auth.userId))!;
    await notify(ctx, auth.workspaceId, {
      userId: post.created_by,
      kind: 'social',
      title: body.approve ? `${reviewer.name} approved your post` : `${reviewer.name} asked for changes to your post`,
      body: body.note || post.body.slice(0, 140),
      link: `/social?post=${post.id}`,
      actorId: auth.userId,
    });
    await changed(auth);
    res.json(await one(post.id));
  });

  /** It's out: keep the link so everyone can find it. */
  r.post('/social/posts/:id/published', async (req, res) => {
    const auth = authOf(req);
    await guard(auth);
    const post = await loadPost(auth, req.params.id);
    if (post.status !== 'approved') throw badRequest('Only approved posts can be marked as published');
    const { url } = parse(z.object({ url: z.union([z.literal(''), z.string().trim().url().max(1000).refine((u) => /^https?:\/\//i.test(u), 'Use a web link')]).default('') }), req.body);
    await db.update('social_posts', post.id, { status: 'published', published_at: now(), published_url: url, updated_at: now() });
    await audit(ctx, auth.workspaceId, auth.userId, 'social.published', 'social_post', post.id, { url });
    await changed(auth);
    res.json(await one(post.id));
  });

  /** Start a new draft from a post (to reuse it, or post again). */
  r.post('/social/posts/:id/duplicate', async (req, res) => {
    const auth = authOf(req);
    await guard(auth);
    const post = await loadPost(auth, req.params.id);
    const id = newId();
    await db.insert('social_posts', {
      id,
      workspace_id: auth.workspaceId,
      body: post.body,
      account_ids: post.account_ids,
      campaign: post.campaign,
      status: 'draft',
      file_ids: post.file_ids,
      created_by: auth.userId,
      created_at: now(),
      updated_at: now(),
    });
    await changed(auth);
    res.status(201).json(await one(id));
  });

  return r;
}

/** When an approved post's time comes, remind whoever wrote it (and the reviewer) to publish it. */
export async function processSocialReminders(ctx: Ctx) {
  const due = await ctx.db.all("SELECT * FROM social_posts WHERE status = 'approved' AND scheduled_at IS NOT NULL AND scheduled_at <= ? AND reminded_at IS NULL LIMIT 100", now());
  for (const post of due) {
    await ctx.db.update('social_posts', post.id, { reminded_at: now() });
    const ws = await ctx.db.get('SELECT disabled_apps FROM workspaces WHERE id = ?', post.workspace_id);
    if (!ws || disabledApps(ws).includes('social')) continue;
    const accounts = await ctx.db.all(`SELECT network, handle FROM social_accounts WHERE id IN (${parseJson<string[]>(post.account_ids, []).map(() => '?').join(',') || "''"})`, ...parseJson<string[]>(post.account_ids, []));
    const where = accounts.length ? accounts.map((a) => `${a.network === 'x' ? 'X' : a.network[0].toUpperCase() + a.network.slice(1)} (${a.handle})`).join(', ') : 'your channels';
    for (const userId of new Set([post.created_by, post.approver_id].filter(Boolean))) {
      await notify(ctx, post.workspace_id, { userId, kind: 'social', title: `Time to publish on ${where}`, body: post.body.slice(0, 140), link: `/social?post=${post.id}`, urgent: false });
    }
  }
}
