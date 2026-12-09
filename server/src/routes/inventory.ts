import { Router } from 'express';
import { z } from 'zod';
import { atLeast, isAdmin, type Auth } from '../access.js';
import type { Row } from '../db.js';
import { audit, authOf, notify, type Ctx } from '../context.js';
import { badRequest, forbidden, likePattern, newId, notFound, now, parse, parsePatch, today } from '../util.js';
import { disabledApps, requireApp } from './apps.js';

const Cents = z.number().int().min(0).max(1e12);
const Qty = z.number().min(0).max(1e9);
const DateStr = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const ProductInput = z.object({
  name: z.string().trim().min(1).max(200),
  sku: z.string().trim().max(60).default(''),
  unit: z.string().trim().min(1).max(20).default('each'),
  category: z.string().trim().max(60).default(''),
  costCents: Cents.default(0),
  priceCents: Cents.default(0),
  reorderLevel: Qty.default(0),
});
const SupplierInput = z.object({
  name: z.string().trim().min(1).max(200),
  contactName: z.string().trim().max(120).default(''),
  email: z.union([z.literal(''), z.string().trim().email().max(320)]).default(''),
  phone: z.string().trim().max(60).default(''),
  notes: z.string().trim().max(2000).default(''),
});

/**
 * Inventory and purchasing: products and how many are in stock, every movement in and out, suppliers, and purchase
 * orders that add stock when they arrive. Everyone (not guests) can see stock and record what they take or count;
 * leads and admins manage products, suppliers and orders.
 */
export function inventoryRouter(ctx: Ctx) {
  const r = Router();
  const { db } = ctx;
  const guard = (auth: Auth) => requireApp(ctx, auth, 'inventory', 'Inventory');
  const manager = (auth: Auth) => {
    if (!atLeast(auth, 'lead')) throw forbidden('Leads and admins manage products, suppliers and orders');
  };
  const changed = (auth: Auth) => ctx.hub.publish(auth.workspaceId, { type: 'inventory.updated' }, { kind: 'workspace' });
  const loadProduct = async (auth: Auth, id: string) => {
    const p = await db.get('SELECT * FROM products WHERE id = ? AND workspace_id = ?', id, auth.workspaceId);
    if (!p) throw notFound('Product');
    return p;
  };
  const serializeProduct = (p: Row) => ({
    id: p.id,
    sku: p.sku,
    name: p.name,
    unit: p.unit,
    category: p.category,
    cost_cents: Number(p.cost_cents),
    price_cents: Number(p.price_cents),
    quantity: Number(p.quantity),
    reorder_level: Number(p.reorder_level),
    low: Number(p.reorder_level) > 0 && Number(p.quantity) <= Number(p.reorder_level),
    value_cents: Math.round(Number(p.quantity) * Number(p.cost_cents)),
    archived: !!p.archived_at,
  });

  /**
   * Change stock by `change` (+ in, − out) and log it, all at once. Stock can't go below zero: taking more than is
   * there is refused, so the count stays trustworthy.
   */
  const move = async (auth: Auth, productId: string, change: number, kind: string, note: string, purchaseOrderId: string | null = null) => {
    const p = (await db.get('SELECT * FROM products WHERE id = ?', productId))!;
    const after = Math.round((Number(p.quantity) + change) * 1000) / 1000;
    if (after < 0) throw badRequest(`Only ${Number(p.quantity)} ${p.unit} of ${p.name} in stock`);
    await db.update('products', p.id, { quantity: after, updated_at: now() });
    await db.insert('stock_movements', { id: newId(), workspace_id: auth.workspaceId, product_id: p.id, change, kind, note, purchase_order_id: purchaseOrderId, user_id: auth.userId, balance_after: after, created_at: now() });
    // Crossing the reorder level tells the people who restock.
    const level = Number(p.reorder_level);
    if (level > 0 && Number(p.quantity) > level && after <= level) {
      for (const m of await db.all("SELECT user_id FROM memberships WHERE workspace_id = ? AND role IN ('lead','admin','owner') AND deactivated_at IS NULL", auth.workspaceId)) {
        await notify(ctx, auth.workspaceId, { userId: m.user_id, kind: 'inventory', title: `${p.name} is running low (${after} ${p.unit} left)`, link: `/inventory?product=${p.id}`, actorId: auth.userId });
      }
    }
    return after;
  };

  // ----- Overview -----

  r.get('/inventory/summary', async (req, res) => {
    const auth = authOf(req);
    await guard(auth);
    const products = (await db.all('SELECT * FROM products WHERE workspace_id = ? AND archived_at IS NULL', auth.workspaceId)).map(serializeProduct);
    res.json({
      products: products.length,
      low: products.filter((p) => p.low).length,
      out: products.filter((p) => p.quantity <= 0).length,
      stock_value_cents: products.reduce((n, p) => n + p.value_cents, 0),
      open_orders: Number((await db.get("SELECT COUNT(*) AS n FROM purchase_orders WHERE workspace_id = ? AND status = 'ordered'", auth.workspaceId))!.n),
    });
  });

  // ----- Products -----

  r.get('/inventory/products', async (req, res) => {
    const auth = authOf(req);
    await guard(auth);
    const q = parse(z.object({ q: z.string().trim().max(100).optional(), low: z.enum(['true']).optional(), archived: z.enum(['true']).optional() }), req.query);
    const rows = await db.all(
      `SELECT * FROM products WHERE workspace_id = ? AND archived_at IS ${q.archived ? 'NOT NULL' : 'NULL'}
         ${q.q ? `AND (name LIKE ? ESCAPE '\\' OR sku LIKE ? ESCAPE '\\' OR category LIKE ? ESCAPE '\\')` : ''} ORDER BY name LIMIT 2000`,
      ...(q.q ? [auth.workspaceId, likePattern(q.q), likePattern(q.q), likePattern(q.q)] : [auth.workspaceId]),
    );
    const list = rows.map(serializeProduct);
    res.json(q.low ? list.filter((p) => p.low || p.quantity <= 0) : list);
  });

  r.post('/inventory/products', async (req, res) => {
    const auth = authOf(req);
    await guard(auth);
    manager(auth);
    const b = parse(ProductInput.extend({ quantity: Qty.default(0) }), req.body);
    if (b.sku && await db.get('SELECT 1 FROM products WHERE workspace_id = ? AND sku = ? AND archived_at IS NULL', auth.workspaceId, b.sku)) throw badRequest('Another product already has that SKU');
    const id = newId();
    await db.transaction(async () => {
      await db.insert('products', { id, workspace_id: auth.workspaceId, sku: b.sku, name: b.name, unit: b.unit, category: b.category, cost_cents: b.costCents, price_cents: b.priceCents, quantity: 0, reorder_level: b.reorderLevel, created_at: now(), updated_at: now() });
      if (b.quantity > 0) await move(auth, id, b.quantity, 'adjusted', 'Opening stock');
    });
    await changed(auth);
    res.status(201).json(serializeProduct((await db.get('SELECT * FROM products WHERE id = ?', id))!));
  });

  r.get('/inventory/products/:id', async (req, res) => {
    const auth = authOf(req);
    await guard(auth);
    const p = await loadProduct(auth, req.params.id);
    const moves = await db.all('SELECT m.*, u.name AS user_name FROM stock_movements m JOIN users u ON u.id = m.user_id WHERE m.product_id = ? ORDER BY m.created_at DESC LIMIT 200', p.id);
    res.json({
      ...serializeProduct(p),
      movements: moves.map((m) => ({ id: m.id, change: Number(m.change), kind: m.kind, note: m.note, balance_after: Number(m.balance_after), purchase_order_id: m.purchase_order_id, user_name: m.user_name, created_at: m.created_at })),
    });
  });

  r.patch('/inventory/products/:id', async (req, res) => {
    const auth = authOf(req);
    await guard(auth);
    manager(auth);
    const p = await loadProduct(auth, req.params.id);
    const b = parsePatch(ProductInput.partial().extend({ archived: z.boolean().optional() }), req.body);
    if (b.sku && b.sku !== p.sku && await db.get('SELECT 1 FROM products WHERE workspace_id = ? AND sku = ? AND archived_at IS NULL AND id != ?', auth.workspaceId, b.sku, p.id)) throw badRequest('Another product already has that SKU');
    await db.update('products', p.id, {
      name: b.name,
      sku: b.sku,
      unit: b.unit,
      category: b.category,
      cost_cents: b.costCents,
      price_cents: b.priceCents,
      reorder_level: b.reorderLevel,
      archived_at: b.archived === undefined ? undefined : b.archived ? now() : null,
      updated_at: now(),
    });
    await changed(auth);
    res.json(serializeProduct((await db.get('SELECT * FROM products WHERE id = ?', p.id))!));
  });

  /** Stock in or out by hand: received, sold, used, a recount (set to a number), or returned. */
  r.post('/inventory/products/:id/movements', async (req, res) => {
    const auth = authOf(req);
    await guard(auth);
    const p = await loadProduct(auth, req.params.id);
    if (p.archived_at) throw badRequest('This product is archived');
    const b = parse(z.object({ kind: z.enum(['received', 'sold', 'used', 'returned', 'counted']), quantity: Qty, note: z.string().trim().max(500).default('') }), req.body);
    // Adding stock by hand, or recounting, is for leads and admins; anyone can record what they took.
    if ((b.kind === 'received' || b.kind === 'counted' || b.kind === 'returned') && !atLeast(auth, 'lead')) throw forbidden('Leads and admins record stock coming in and recounts');
    if (b.kind !== 'counted' && b.quantity <= 0) throw badRequest('Enter how many');
    const change = b.kind === 'counted' ? b.quantity - Number(p.quantity) : b.kind === 'sold' || b.kind === 'used' ? -b.quantity : b.quantity;
    if (b.kind === 'counted' && change === 0) throw badRequest('That’s already the count');
    let after = 0;
    await db.transaction(async () => {
      after = await move(auth, p.id, change, b.kind === 'counted' ? 'adjusted' : b.kind, b.note || (b.kind === 'counted' ? 'Stock count' : ''));
    });
    await changed(auth);
    res.status(201).json({ quantity: after });
  });

  // ----- Suppliers -----

  r.get('/inventory/suppliers', async (req, res) => {
    const auth = authOf(req);
    await guard(auth);
    res.json(await db.all('SELECT id, name, contact_name, email, phone, notes FROM suppliers WHERE workspace_id = ? ORDER BY name', auth.workspaceId));
  });

  r.post('/inventory/suppliers', async (req, res) => {
    const auth = authOf(req);
    await guard(auth);
    manager(auth);
    const b = parse(SupplierInput, req.body);
    const id = newId();
    await db.insert('suppliers', { id, workspace_id: auth.workspaceId, name: b.name, contact_name: b.contactName, email: b.email, phone: b.phone, notes: b.notes, created_at: now() });
    await changed(auth);
    res.status(201).json({ id, name: b.name, contact_name: b.contactName, email: b.email, phone: b.phone, notes: b.notes });
  });

  r.patch('/inventory/suppliers/:id', async (req, res) => {
    const auth = authOf(req);
    await guard(auth);
    manager(auth);
    const s = await db.get('SELECT * FROM suppliers WHERE id = ? AND workspace_id = ?', req.params.id, auth.workspaceId);
    if (!s) throw notFound('Supplier');
    const b = parsePatch(SupplierInput.partial(), req.body);
    await db.update('suppliers', s.id, { name: b.name, contact_name: b.contactName, email: b.email, phone: b.phone, notes: b.notes });
    await changed(auth);
    res.json({ ok: true });
  });

  r.delete('/inventory/suppliers/:id', async (req, res) => {
    const auth = authOf(req);
    await guard(auth);
    manager(auth);
    const s = await db.get('SELECT * FROM suppliers WHERE id = ? AND workspace_id = ?', req.params.id, auth.workspaceId);
    if (!s) throw notFound('Supplier');
    await db.run('DELETE FROM suppliers WHERE id = ?', s.id);
    await changed(auth);
    res.json({ ok: true });
  });

  // ----- Purchase orders -----

  const Line = z.object({ productId: z.string(), quantity: Qty.refine((q) => q > 0, 'Enter how many'), unitCostCents: Cents });
  const serializePo = async (po: Row) => {
    const lines = await db.all('SELECT l.*, p.name, p.unit, p.sku FROM purchase_order_lines l JOIN products p ON p.id = l.product_id WHERE l.purchase_order_id = ? ORDER BY l.position', po.id);
    const supplier = po.supplier_id ? await db.get('SELECT id, name, email, phone FROM suppliers WHERE id = ?', po.supplier_id) : null;
    return {
      id: po.id,
      number: po.number,
      status: po.status,
      supplier: supplier ?? null,
      expected_on: po.expected_on,
      notes: po.notes,
      total_cents: Number(po.total_cents),
      received_at: po.received_at,
      expense_id: po.expense_id,
      created_at: po.created_at,
      lines: lines.map((l) => ({ id: l.id, product: { id: l.product_id, name: l.name, unit: l.unit, sku: l.sku }, quantity: Number(l.quantity), unit_cost_cents: Number(l.unit_cost_cents), amount_cents: Math.round(Number(l.quantity) * Number(l.unit_cost_cents)) })),
    };
  };
  const loadPo = async (auth: Auth, id: string) => {
    const po = await db.get('SELECT * FROM purchase_orders WHERE id = ? AND workspace_id = ?', id, auth.workspaceId);
    if (!po) throw notFound('Purchase order');
    return po;
  };
  const writeLines = async (auth: Auth, poId: string, lines: z.infer<typeof Line>[]) => {
    for (const l of lines) await loadProduct(auth, l.productId);
    await db.run('DELETE FROM purchase_order_lines WHERE purchase_order_id = ?', poId);
    for (const [i, l] of lines.entries()) await db.insert('purchase_order_lines', { id: newId(), purchase_order_id: poId, product_id: l.productId, quantity: l.quantity, unit_cost_cents: l.unitCostCents, position: i });
    return lines.reduce((n, l) => n + Math.round(l.quantity * l.unitCostCents), 0);
  };

  r.get('/inventory/orders', async (req, res) => {
    const auth = authOf(req);
    await guard(auth);
    const rows = await db.all('SELECT * FROM purchase_orders WHERE workspace_id = ? ORDER BY created_at DESC LIMIT 500', auth.workspaceId);
    res.json(await Promise.all(rows.map(serializePo)));
  });

  r.post('/inventory/orders', async (req, res) => {
    const auth = authOf(req);
    await guard(auth);
    manager(auth);
    const b = parse(z.object({ supplierId: z.string().nullish(), expectedOn: DateStr.nullish(), notes: z.string().trim().max(2000).default(''), lines: z.array(Line).min(1).max(200) }), req.body);
    if (b.supplierId && !await db.get('SELECT 1 FROM suppliers WHERE id = ? AND workspace_id = ?', b.supplierId, auth.workspaceId)) throw notFound('Supplier');
    const id = newId();
    for (let attempt = 0; ; attempt++) {
      try {
        await db.transaction(async () => {
          const rows = await db.all("SELECT number FROM purchase_orders WHERE workspace_id = ? AND number LIKE 'PO-%'", auth.workspaceId);
          const next = rows.reduce((m, r) => Math.max(m, Number(String(r.number).slice(3)) || 0), 0) + 1;
          await db.insert('purchase_orders', { id, workspace_id: auth.workspaceId, number: `PO-${String(next).padStart(4, '0')}`, supplier_id: b.supplierId ?? null, status: 'draft', expected_on: b.expectedOn ?? null, notes: b.notes, total_cents: 0, created_by: auth.userId, created_at: now(), updated_at: now() });
          const total = await writeLines(auth, id, b.lines);
          await db.update('purchase_orders', id, { total_cents: total });
        });
        break;
      } catch (error) {
        if (attempt >= 3 || (error as { status?: number }).status) throw error;
      }
    }
    await changed(auth);
    res.status(201).json(await serializePo((await db.get('SELECT * FROM purchase_orders WHERE id = ?', id))!));
  });

  r.get('/inventory/orders/:id', async (req, res) => {
    const auth = authOf(req);
    await guard(auth);
    res.json(await serializePo(await loadPo(auth, req.params.id)));
  });

  r.patch('/inventory/orders/:id', async (req, res) => {
    const auth = authOf(req);
    await guard(auth);
    manager(auth);
    const po = await loadPo(auth, req.params.id);
    if (po.status !== 'draft') throw badRequest('Only a draft order can be changed');
    const b = parsePatch(z.object({ supplierId: z.string().nullable(), expectedOn: DateStr.nullable(), notes: z.string().trim().max(2000), lines: z.array(Line).min(1).max(200) }).partial(), req.body);
    if (b.supplierId && !await db.get('SELECT 1 FROM suppliers WHERE id = ? AND workspace_id = ?', b.supplierId, auth.workspaceId)) throw notFound('Supplier');
    await db.transaction(async () => {
      const total = b.lines ? await writeLines(auth, po.id, b.lines) : undefined;
      await db.update('purchase_orders', po.id, { supplier_id: b.supplierId, expected_on: b.expectedOn, notes: b.notes, total_cents: total, updated_at: now() });
    });
    await changed(auth);
    res.json(await serializePo((await db.get('SELECT * FROM purchase_orders WHERE id = ?', po.id))!));
  });

  /**
   * Move an order along: draft → ordered → received (stock goes up by every line) or cancelled. Admins can book a
   * received order as an Inventory expense in Accounting at the same time.
   */
  r.post('/inventory/orders/:id/status', async (req, res) => {
    const auth = authOf(req);
    await guard(auth);
    manager(auth);
    const po = await loadPo(auth, req.params.id);
    const b = parse(z.object({ status: z.enum(['ordered', 'received', 'cancelled', 'draft']), recordExpense: z.boolean().default(false) }), req.body);
    const allowed: Record<string, string[]> = { draft: ['ordered', 'cancelled'], ordered: ['received', 'cancelled', 'draft'], received: [], cancelled: [] };
    if (!allowed[po.status].includes(b.status)) throw badRequest(`A ${po.status} order can’t become ${b.status}`);
    let expenseId: string | null = null;
    await db.transaction(async () => {
      if (b.status === 'received') {
        for (const l of await db.all('SELECT * FROM purchase_order_lines WHERE purchase_order_id = ?', po.id)) {
          await move(auth, l.product_id, Number(l.quantity), 'received', `From ${po.number}`, po.id);
          // The latest price paid becomes the product's cost.
          await db.update('products', l.product_id, { cost_cents: Number(l.unit_cost_cents) });
        }
        const ws = (await db.get('SELECT disabled_apps FROM workspaces WHERE id = ?', auth.workspaceId))!;
        if (b.recordExpense) {
          if (!isAdmin(auth)) throw forbidden('Only admins record expenses');
          if (disabledApps(ws).includes('accounting')) throw badRequest('Accounting is turned off for this workspace');
          const supplier = po.supplier_id ? await db.get('SELECT name FROM suppliers WHERE id = ?', po.supplier_id) : null;
          expenseId = newId();
          await db.insert('expenses', { id: expenseId, workspace_id: auth.workspaceId, spent_on: today(), vendor: supplier?.name ?? po.number, category: 'Inventory', description: `Purchase order ${po.number}`, amount_cents: Number(po.total_cents), created_by: auth.userId, created_at: now(), updated_at: now() });
        }
      }
      await db.update('purchase_orders', po.id, { status: b.status, received_at: b.status === 'received' ? now() : undefined, expense_id: expenseId ?? undefined, updated_at: now() });
    });
    await audit(ctx, auth.workspaceId, auth.userId, `inventory.order_${b.status}`, 'purchase_order', po.id, { number: po.number });
    if (expenseId) await ctx.hub.publish(auth.workspaceId, { type: 'accounting.updated' }, { kind: 'workspace' });
    await changed(auth);
    res.json(await serializePo((await db.get('SELECT * FROM purchase_orders WHERE id = ?', po.id))!));
  });

  r.delete('/inventory/orders/:id', async (req, res) => {
    const auth = authOf(req);
    await guard(auth);
    manager(auth);
    const po = await loadPo(auth, req.params.id);
    if (po.status !== 'draft') throw badRequest('Only a draft order can be deleted. Cancel it instead.');
    await db.run('DELETE FROM purchase_orders WHERE id = ?', po.id);
    await changed(auth);
    res.json({ ok: true });
  });

  return r;
}
