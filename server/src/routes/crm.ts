import { Router } from 'express';
import { z } from 'zod';
import { isActiveMember, isAdmin, type Auth } from '../access.js';
import type { Row } from '../db.js';
import { audit, authOf, notify, type Ctx } from '../context.js';
import { badRequest, forbidden, likePattern, newId, notFound, now, parse, parsePatch } from '../util.js';
import { requireApp } from './apps.js';

/** Where a deal is, in order. Won and lost close it. */
export const STAGES = ['lead', 'qualified', 'proposal', 'negotiation', 'won', 'lost'] as const;
/** How likely a deal at each open stage is to close, for the weighted forecast. */
export const STAGE_PROBABILITY: Record<string, number> = { lead: 0.1, qualified: 0.25, proposal: 0.5, negotiation: 0.75, won: 1, lost: 0 };
const OPEN = ['lead', 'qualified', 'proposal', 'negotiation'];

const Text = (max: number) => z.string().trim().max(max);
const DateStr = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const Money = z.number().int().min(0).max(1e13);

const CompanyInput = z.object({
  name: Text(200).min(1),
  website: Text(300).default(''),
  industry: Text(100).default(''),
  phone: Text(60).default(''),
  address: Text(500).default(''),
  notes: Text(10_000).default(''),
  ownerId: z.string().nullish(),
});
const ContactInput = z.object({
  name: Text(200).min(1),
  email: z.union([z.literal(''), z.string().trim().email().max(320)]).default(''),
  phone: Text(60).default(''),
  title: Text(120).default(''),
  notes: Text(10_000).default(''),
  companyId: z.string().nullish(),
  ownerId: z.string().nullish(),
});
const DealInput = z.object({
  title: Text(200).min(1),
  companyId: z.string().nullish(),
  contactId: z.string().nullish(),
  ownerId: z.string().nullish(),
  stage: z.enum(STAGES).default('lead'),
  valueCents: Money.default(0),
  expectedClose: DateStr.nullish(),
});

export function crmRouter(ctx: Ctx) {
  const r = Router();
  const { db } = ctx;
  const guard = (auth: Auth) => requireApp(ctx, auth, 'crm', 'CRM');
  const changed = (auth: Auth) => ctx.hub.publish(auth.workspaceId, { type: 'crm.updated' }, { kind: 'workspace' });

  const load = async (table: 'crm_companies' | 'crm_contacts' | 'crm_deals', auth: Auth, id: string | null | undefined, what: string) => {
    if (!id) return null;
    const row = await db.get(`SELECT * FROM ${table} WHERE id = ? AND workspace_id = ?`, id, auth.workspaceId);
    if (!row) throw notFound(what);
    return row;
  };
  const checkOwner = async (auth: Auth, ownerId: string | null | undefined) => {
    if (ownerId && !await isActiveMember(db, auth.workspaceId, ownerId)) throw badRequest('The owner must be an active member of this workspace');
  };
  /** Deleting is for whoever created it, its owner, or an admin. */
  const canDelete = (auth: Auth, row: Row) => row.created_by === auth.userId || row.owner_id === auth.userId || isAdmin(auth);
  const people = async (ids: (string | null)[]) => {
    const list = [...new Set(ids.filter(Boolean))] as string[];
    if (!list.length) return new Map<string, Row>();
    return new Map((await db.all(`SELECT id, name, color FROM users WHERE id IN (${list.map(() => '?').join(',')})`, ...list)).map((u) => [u.id, u]));
  };
  const activities = async (column: 'deal_id' | 'contact_id' | 'company_id', id: string) => {
    const rows = await db.all(
      `SELECT a.*, u.name AS user_name, u.color AS user_color FROM crm_activities a JOIN users u ON u.id = a.user_id
        WHERE a.${column} = ? ORDER BY a.created_at DESC LIMIT 200`,
      id,
    );
    return rows.map((a) => ({ id: a.id, kind: a.kind, body: a.body, created_at: a.created_at, deal_id: a.deal_id, user: { id: a.user_id, name: a.user_name, color: a.user_color } }));
  };
  const log = (auth: Auth, target: { deal_id?: string | null; contact_id?: string | null; company_id?: string | null }, kind: string, body: string) =>
    db.insert('crm_activities', { id: newId(), workspace_id: auth.workspaceId, deal_id: target.deal_id ?? null, contact_id: target.contact_id ?? null, company_id: target.company_id ?? null, kind, body, user_id: auth.userId, created_at: now() });

  const serializeDeals = async (rows: Row[]) => {
    const owners = await people(rows.map((d) => d.owner_id));
    const companyIds = [...new Set(rows.map((d) => d.company_id).filter(Boolean))];
    const contactIds = [...new Set(rows.map((d) => d.contact_id).filter(Boolean))];
    const companies = new Map(companyIds.length ? (await db.all(`SELECT id, name FROM crm_companies WHERE id IN (${companyIds.map(() => '?').join(',')})`, ...companyIds)).map((c) => [c.id, c]) : []);
    const contacts = new Map(contactIds.length ? (await db.all(`SELECT id, name, email FROM crm_contacts WHERE id IN (${contactIds.map(() => '?').join(',')})`, ...contactIds)).map((c) => [c.id, c]) : []);
    return rows.map((d) => ({
      id: d.id,
      title: d.title,
      stage: d.stage,
      value_cents: Number(d.value_cents),
      expected_close: d.expected_close,
      lost_reason: d.lost_reason,
      closed_at: d.closed_at,
      position: Number(d.position),
      company: d.company_id ? companies.get(d.company_id) ?? null : null,
      contact: d.contact_id ? contacts.get(d.contact_id) ?? null : null,
      owner: d.owner_id ? owners.get(d.owner_id) ?? null : null,
      created_by: d.created_by,
      created_at: d.created_at,
      updated_at: d.updated_at,
    }));
  };

  // ----- Pipeline summary -----

  /** Open pipeline by stage, the weighted forecast, and what was won and lost this month. */
  r.get('/crm/summary', async (req, res) => {
    const auth = authOf(req);
    await guard(auth);
    const byStage = await db.all('SELECT stage, COUNT(*) AS n, COALESCE(SUM(value_cents), 0) AS v FROM crm_deals WHERE workspace_id = ? GROUP BY stage', auth.workspaceId);
    const month = new Date().toISOString().slice(0, 7);
    const closed = await db.all(
      `SELECT stage, COUNT(*) AS n, COALESCE(SUM(value_cents), 0) AS v FROM crm_deals WHERE workspace_id = ? AND stage IN ('won','lost') AND closed_at >= ? GROUP BY stage`,
      auth.workspaceId,
      `${month}-01`,
    );
    const stages = STAGES.map((s) => {
      const row = byStage.find((b) => b.stage === s);
      return { stage: s, count: Number(row?.n ?? 0), value_cents: Number(row?.v ?? 0) };
    });
    const open = stages.filter((s) => OPEN.includes(s.stage));
    const won = closed.find((c) => c.stage === 'won');
    const lost = closed.find((c) => c.stage === 'lost');
    res.json({
      stages,
      open_count: open.reduce((n, s) => n + s.count, 0),
      open_value_cents: open.reduce((n, s) => n + s.value_cents, 0),
      forecast_cents: Math.round(open.reduce((n, s) => n + s.value_cents * STAGE_PROBABILITY[s.stage], 0)),
      won_this_month: { count: Number(won?.n ?? 0), value_cents: Number(won?.v ?? 0) },
      lost_this_month: { count: Number(lost?.n ?? 0), value_cents: Number(lost?.v ?? 0) },
      contacts: Number((await db.get('SELECT COUNT(*) AS n FROM crm_contacts WHERE workspace_id = ?', auth.workspaceId))!.n),
      companies: Number((await db.get('SELECT COUNT(*) AS n FROM crm_companies WHERE workspace_id = ?', auth.workspaceId))!.n),
    });
  });

  // ----- Deals -----

  r.get('/crm/deals', async (req, res) => {
    const auth = authOf(req);
    await guard(auth);
    const q = parse(z.object({ q: z.string().trim().max(100).optional(), stage: z.enum(STAGES).optional(), ownerId: z.string().optional(), companyId: z.string().optional() }), req.query);
    const where = ['workspace_id = ?'];
    const params: unknown[] = [auth.workspaceId];
    if (q.q) (where.push(`title LIKE ? ESCAPE '\\'`), params.push(likePattern(q.q)));
    if (q.stage) (where.push('stage = ?'), params.push(q.stage));
    if (q.ownerId) (where.push('owner_id = ?'), params.push(q.ownerId === 'me' ? auth.userId : q.ownerId));
    if (q.companyId) (where.push('company_id = ?'), params.push(q.companyId));
    res.json(await serializeDeals(await db.all(`SELECT * FROM crm_deals WHERE ${where.join(' AND ')} ORDER BY position, created_at LIMIT 1000`, ...(params as never[]))));
  });

  r.post('/crm/deals', async (req, res) => {
    const auth = authOf(req);
    await guard(auth);
    const body = parse(DealInput, req.body);
    const company = await load('crm_companies', auth, body.companyId, 'Company');
    const contact = await load('crm_contacts', auth, body.contactId, 'Contact');
    const ownerId = body.ownerId === undefined ? auth.userId : body.ownerId;
    await checkOwner(auth, ownerId);
    const id = newId();
    const last = await db.get('SELECT MAX(position) AS p FROM crm_deals WHERE workspace_id = ? AND stage = ?', auth.workspaceId, body.stage);
    await db.insert('crm_deals', {
      id,
      workspace_id: auth.workspaceId,
      title: body.title,
      company_id: company?.id ?? contact?.company_id ?? null,
      contact_id: contact?.id ?? null,
      owner_id: ownerId ?? null,
      stage: body.stage,
      value_cents: body.valueCents,
      expected_close: body.expectedClose ?? null,
      closed_at: body.stage === 'won' || body.stage === 'lost' ? now() : null,
      position: Number(last?.p ?? 0) + 1,
      created_by: auth.userId,
      created_at: now(),
      updated_at: now(),
    });
    await log(auth, { deal_id: id, contact_id: contact?.id, company_id: company?.id ?? contact?.company_id }, 'stage', `Created at ${body.stage}`);
    if (ownerId && ownerId !== auth.userId) {
      await notify(ctx, auth.workspaceId, { userId: ownerId, kind: 'crm', title: `You own a new deal: “${body.title}”`, link: `/crm?deal=${id}`, actorId: auth.userId });
    }
    await changed(auth);
    res.status(201).json((await serializeDeals([(await db.get('SELECT * FROM crm_deals WHERE id = ?', id))!]))[0]);
  });

  r.get('/crm/deals/:id', async (req, res) => {
    const auth = authOf(req);
    await guard(auth);
    const deal = (await load('crm_deals', auth, req.params.id, 'Deal'))!;
    const invoices = await db.all('SELECT id, number, status, total_cents, paid_cents FROM invoices WHERE deal_id = ? ORDER BY created_at DESC', deal.id);
    res.json({ ...(await serializeDeals([deal]))[0], activities: await activities('deal_id', deal.id), invoices: isAdmin(auth) ? invoices : [] });
  });

  r.patch('/crm/deals/:id', async (req, res) => {
    const auth = authOf(req);
    await guard(auth);
    const deal = (await load('crm_deals', auth, req.params.id, 'Deal'))!;
    const body = parsePatch(DealInput.partial().extend({ lostReason: Text(500).optional(), position: z.number().optional() }), req.body);
    if (body.companyId !== undefined) await load('crm_companies', auth, body.companyId, 'Company');
    if (body.contactId !== undefined) await load('crm_contacts', auth, body.contactId, 'Contact');
    if (body.ownerId !== undefined) await checkOwner(auth, body.ownerId);
    const stageChanged = body.stage && body.stage !== deal.stage;
    const closes = stageChanged && (body.stage === 'won' || body.stage === 'lost');
    await db.update('crm_deals', deal.id, {
      title: body.title,
      company_id: body.companyId,
      contact_id: body.contactId,
      owner_id: body.ownerId,
      stage: body.stage,
      value_cents: body.valueCents,
      expected_close: body.expectedClose,
      lost_reason: body.lostReason ?? (stageChanged && body.stage !== 'lost' ? '' : undefined),
      closed_at: stageChanged ? (closes ? now() : null) : undefined,
      position: body.position,
      updated_at: now(),
    });
    if (stageChanged) {
      const label = body.stage === 'won' ? 'Won' : body.stage === 'lost' ? `Lost${body.lostReason ? `: ${body.lostReason}` : ''}` : `Moved to ${body.stage}`;
      await log(auth, { deal_id: deal.id }, 'stage', label);
      if (deal.owner_id && body.stage === 'won') await notify(ctx, auth.workspaceId, { userId: deal.owner_id, kind: 'crm', title: `“${deal.title}” was won 🎉`, link: `/crm?deal=${deal.id}`, actorId: auth.userId });
    }
    if (body.ownerId && body.ownerId !== deal.owner_id) {
      await notify(ctx, auth.workspaceId, { userId: body.ownerId, kind: 'crm', title: `You now own “${deal.title}”`, link: `/crm?deal=${deal.id}`, actorId: auth.userId });
    }
    await changed(auth);
    res.json((await serializeDeals([(await db.get('SELECT * FROM crm_deals WHERE id = ?', deal.id))!]))[0]);
  });

  r.delete('/crm/deals/:id', async (req, res) => {
    const auth = authOf(req);
    await guard(auth);
    const deal = (await load('crm_deals', auth, req.params.id, 'Deal'))!;
    if (!canDelete(auth, deal)) throw forbidden('Only the deal’s owner, whoever added it, or an admin can delete it');
    await db.run('DELETE FROM crm_deals WHERE id = ?', deal.id);
    await audit(ctx, auth.workspaceId, auth.userId, 'crm.deal_deleted', 'crm_deal', deal.id, { title: deal.title });
    await changed(auth);
    res.json({ ok: true });
  });

  // ----- Companies -----

  r.get('/crm/companies', async (req, res) => {
    const auth = authOf(req);
    await guard(auth);
    const q = parse(z.object({ q: z.string().trim().max(100).optional() }), req.query);
    const rows = await db.all(
      `SELECT c.*,
         (SELECT COUNT(*) FROM crm_contacts x WHERE x.company_id = c.id) AS contact_count,
         (SELECT COALESCE(SUM(d.value_cents), 0) FROM crm_deals d WHERE d.company_id = c.id AND d.stage IN ('lead','qualified','proposal','negotiation')) AS open_value
         FROM crm_companies c WHERE c.workspace_id = ? ${q.q ? `AND (c.name LIKE ? ESCAPE '\\' OR c.industry LIKE ? ESCAPE '\\')` : ''}
        ORDER BY c.name LIMIT 1000`,
      ...(q.q ? [auth.workspaceId, likePattern(q.q), likePattern(q.q)] : [auth.workspaceId]),
    );
    const owners = await people(rows.map((c) => c.owner_id));
    res.json(rows.map((c) => ({ ...pickCompany(c), owner: c.owner_id ? owners.get(c.owner_id) ?? null : null, contact_count: Number(c.contact_count), open_value_cents: Number(c.open_value) })));
  });

  r.post('/crm/companies', async (req, res) => {
    const auth = authOf(req);
    await guard(auth);
    const body = parse(CompanyInput, req.body);
    const ownerId = body.ownerId === undefined ? auth.userId : body.ownerId;
    await checkOwner(auth, ownerId);
    const id = newId();
    await db.insert('crm_companies', {
      id,
      workspace_id: auth.workspaceId,
      name: body.name,
      website: body.website,
      industry: body.industry,
      phone: body.phone,
      address: body.address,
      notes: body.notes,
      owner_id: ownerId ?? null,
      created_by: auth.userId,
      created_at: now(),
      updated_at: now(),
    });
    await changed(auth);
    res.status(201).json(pickCompany((await db.get('SELECT * FROM crm_companies WHERE id = ?', id))!));
  });

  r.get('/crm/companies/:id', async (req, res) => {
    const auth = authOf(req);
    await guard(auth);
    const c = (await load('crm_companies', auth, req.params.id, 'Company'))!;
    const owners = await people([c.owner_id]);
    res.json({
      ...pickCompany(c),
      owner: c.owner_id ? owners.get(c.owner_id) ?? null : null,
      contacts: (await db.all('SELECT * FROM crm_contacts WHERE company_id = ? ORDER BY name', c.id)).map(pickContact),
      deals: await serializeDeals(await db.all('SELECT * FROM crm_deals WHERE company_id = ? ORDER BY created_at DESC', c.id)),
      activities: await activities('company_id', c.id),
    });
  });

  r.patch('/crm/companies/:id', async (req, res) => {
    const auth = authOf(req);
    await guard(auth);
    const c = (await load('crm_companies', auth, req.params.id, 'Company'))!;
    const body = parsePatch(CompanyInput.partial(), req.body);
    if (body.ownerId !== undefined) await checkOwner(auth, body.ownerId);
    await db.update('crm_companies', c.id, {
      name: body.name,
      website: body.website,
      industry: body.industry,
      phone: body.phone,
      address: body.address,
      notes: body.notes,
      owner_id: body.ownerId,
      updated_at: now(),
    });
    await changed(auth);
    res.json(pickCompany((await db.get('SELECT * FROM crm_companies WHERE id = ?', c.id))!));
  });

  r.delete('/crm/companies/:id', async (req, res) => {
    const auth = authOf(req);
    await guard(auth);
    const c = (await load('crm_companies', auth, req.params.id, 'Company'))!;
    if (!canDelete(auth, c)) throw forbidden('Only the company’s owner, whoever added it, or an admin can delete it');
    await db.run('DELETE FROM crm_companies WHERE id = ?', c.id);
    await audit(ctx, auth.workspaceId, auth.userId, 'crm.company_deleted', 'crm_company', c.id, { name: c.name });
    await changed(auth);
    res.json({ ok: true });
  });

  // ----- Contacts -----

  r.get('/crm/contacts', async (req, res) => {
    const auth = authOf(req);
    await guard(auth);
    const q = parse(z.object({ q: z.string().trim().max(100).optional(), companyId: z.string().optional() }), req.query);
    const where = ['p.workspace_id = ?'];
    const params: unknown[] = [auth.workspaceId];
    if (q.q) (where.push(`(p.name LIKE ? ESCAPE '\\' OR p.email LIKE ? ESCAPE '\\' OR p.phone LIKE ? ESCAPE '\\')`), params.push(likePattern(q.q), likePattern(q.q), likePattern(q.q)));
    if (q.companyId) (where.push('p.company_id = ?'), params.push(q.companyId));
    const rows = await db.all(`SELECT p.*, c.name AS company_name FROM crm_contacts p LEFT JOIN crm_companies c ON c.id = p.company_id WHERE ${where.join(' AND ')} ORDER BY p.name LIMIT 1000`, ...(params as never[]));
    const owners = await people(rows.map((c) => c.owner_id));
    res.json(rows.map((c) => ({ ...pickContact(c), company: c.company_id ? { id: c.company_id, name: c.company_name } : null, owner: c.owner_id ? owners.get(c.owner_id) ?? null : null })));
  });

  r.post('/crm/contacts', async (req, res) => {
    const auth = authOf(req);
    await guard(auth);
    const body = parse(ContactInput, req.body);
    await load('crm_companies', auth, body.companyId, 'Company');
    const ownerId = body.ownerId === undefined ? auth.userId : body.ownerId;
    await checkOwner(auth, ownerId);
    const id = newId();
    await db.insert('crm_contacts', {
      id,
      workspace_id: auth.workspaceId,
      company_id: body.companyId ?? null,
      name: body.name,
      email: body.email,
      phone: body.phone,
      title: body.title,
      notes: body.notes,
      owner_id: ownerId ?? null,
      created_by: auth.userId,
      created_at: now(),
      updated_at: now(),
    });
    await changed(auth);
    res.status(201).json(pickContact((await db.get('SELECT * FROM crm_contacts WHERE id = ?', id))!));
  });

  r.get('/crm/contacts/:id', async (req, res) => {
    const auth = authOf(req);
    await guard(auth);
    const c = (await load('crm_contacts', auth, req.params.id, 'Contact'))!;
    const company = c.company_id ? await db.get('SELECT id, name FROM crm_companies WHERE id = ?', c.company_id) : null;
    const owners = await people([c.owner_id]);
    res.json({
      ...pickContact(c),
      company: company ?? null,
      owner: c.owner_id ? owners.get(c.owner_id) ?? null : null,
      deals: await serializeDeals(await db.all('SELECT * FROM crm_deals WHERE contact_id = ? ORDER BY created_at DESC', c.id)),
      activities: await activities('contact_id', c.id),
    });
  });

  r.patch('/crm/contacts/:id', async (req, res) => {
    const auth = authOf(req);
    await guard(auth);
    const c = (await load('crm_contacts', auth, req.params.id, 'Contact'))!;
    const body = parsePatch(ContactInput.partial(), req.body);
    if (body.companyId) await load('crm_companies', auth, body.companyId, 'Company');
    if (body.ownerId !== undefined) await checkOwner(auth, body.ownerId);
    await db.update('crm_contacts', c.id, {
      name: body.name,
      email: body.email,
      phone: body.phone,
      title: body.title,
      notes: body.notes,
      company_id: body.companyId,
      owner_id: body.ownerId,
      updated_at: now(),
    });
    await changed(auth);
    res.json(pickContact((await db.get('SELECT * FROM crm_contacts WHERE id = ?', c.id))!));
  });

  r.delete('/crm/contacts/:id', async (req, res) => {
    const auth = authOf(req);
    await guard(auth);
    const c = (await load('crm_contacts', auth, req.params.id, 'Contact'))!;
    if (!canDelete(auth, c)) throw forbidden('Only the contact’s owner, whoever added it, or an admin can delete it');
    await db.run('DELETE FROM crm_contacts WHERE id = ?', c.id);
    await audit(ctx, auth.workspaceId, auth.userId, 'crm.contact_deleted', 'crm_contact', c.id, { name: c.name });
    await changed(auth);
    res.json({ ok: true });
  });

  // ----- Activities: calls, emails, meetings and notes -----

  r.post('/crm/activities', async (req, res) => {
    const auth = authOf(req);
    await guard(auth);
    const body = parse(
      z.object({ kind: z.enum(['note', 'call', 'email', 'meeting']), body: Text(10_000).min(1), dealId: z.string().nullish(), contactId: z.string().nullish(), companyId: z.string().nullish() }),
      req.body,
    );
    const deal = await load('crm_deals', auth, body.dealId, 'Deal');
    const contact = await load('crm_contacts', auth, body.contactId, 'Contact');
    const company = await load('crm_companies', auth, body.companyId, 'Company');
    if (!deal && !contact && !company) throw badRequest('Log the activity on a deal, contact or company');
    // A deal's activity also shows on its contact and company.
    await log(auth, { deal_id: deal?.id, contact_id: contact?.id ?? deal?.contact_id, company_id: company?.id ?? deal?.company_id ?? contact?.company_id }, body.kind, body.body);
    if (deal) await db.update('crm_deals', deal.id, { updated_at: now() });
    await changed(auth);
    res.status(201).json({ ok: true });
  });

  r.delete('/crm/activities/:id', async (req, res) => {
    const auth = authOf(req);
    await guard(auth);
    const a = await db.get('SELECT * FROM crm_activities WHERE id = ? AND workspace_id = ?', req.params.id, auth.workspaceId);
    if (!a) throw notFound('Activity');
    if (a.kind === 'stage') throw badRequest('Stage changes stay in the history');
    if (a.user_id !== auth.userId && !isAdmin(auth)) throw forbidden('Only whoever logged it, or an admin, can delete this');
    await db.run('DELETE FROM crm_activities WHERE id = ?', a.id);
    await changed(auth);
    res.json({ ok: true });
  });

  return r;
}

const pickCompany = (c: Row) => ({
  id: c.id,
  name: c.name,
  website: c.website,
  industry: c.industry,
  phone: c.phone,
  address: c.address,
  notes: c.notes,
  owner_id: c.owner_id,
  created_by: c.created_by,
  created_at: c.created_at,
  updated_at: c.updated_at,
});
const pickContact = (c: Row) => ({
  id: c.id,
  name: c.name,
  email: c.email,
  phone: c.phone,
  title: c.title,
  notes: c.notes,
  company_id: c.company_id,
  owner_id: c.owner_id,
  created_by: c.created_by,
  created_at: c.created_at,
  updated_at: c.updated_at,
});
