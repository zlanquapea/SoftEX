import { useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { api } from '../api';
import { Icon } from '../components/Icon';
import { timeAgo } from '../format';
import { useApi, useRealtime } from '../hooks';
import { centsToInput, formatMoney, parseMoney } from '../money';
import { useSession } from '../session';
import {
  CheckboxField,
  DatePicker,
  EmptyState,
  ErrorState,
  FormActions,
  FormField,
  LoadingRows,
  Modal,
  Page,
  PageHeader,
  SearchField,
  Segmented,
  Select,
  SidePanel,
  StatCard,
  StatGrid,
  TabBar,
  useAction,
  useConfirm,
} from '@/components/kit';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { cn } from '@/lib/utils';

// ---------- Types ----------

interface Product {
  id: string;
  sku: string;
  name: string;
  unit: string;
  category: string;
  cost_cents: number;
  price_cents: number;
  quantity: number;
  reorder_level: number;
  low: boolean;
  value_cents: number;
  archived: boolean;
}
interface Movement {
  id: string;
  change: number;
  kind: string;
  note: string;
  balance_after: number;
  user_name: string;
  created_at: string;
}
interface Supplier {
  id: string;
  name: string;
  contact_name: string;
  email: string;
  phone: string;
  notes: string;
}
interface Order {
  id: string;
  number: string;
  status: 'draft' | 'ordered' | 'received' | 'cancelled';
  supplier: { id: string; name: string; email: string; phone: string } | null;
  expected_on: string | null;
  notes: string;
  total_cents: number;
  received_at: string | null;
  expense_id: string | null;
  lines: { id: string; product: { id: string; name: string; unit: string; sku: string }; quantity: number; unit_cost_cents: number; amount_cents: number }[];
}
interface Summary {
  products: number;
  low: number;
  out: number;
  stock_value_cents: number;
  open_orders: number;
}

const KIND_LABEL: Record<string, string> = { received: 'Received', sold: 'Sold', used: 'Used', returned: 'Returned', adjusted: 'Adjusted' };
const ORDER_TONE: Record<Order['status'], string> = {
  draft: 'bg-muted text-muted-foreground',
  ordered: 'bg-info-soft text-info',
  received: 'bg-success-soft text-success',
  cancelled: 'bg-muted text-muted-foreground line-through',
};
const qty = (n: number) => (Number.isInteger(n) ? String(n) : n.toFixed(2).replace(/\.?0+$/, ''));

type Tab = 'stock' | 'orders' | 'suppliers';

/** Inventory and purchasing: what's in stock, what's running low, and the orders that refill it. */
export function Inventory() {
  const { me, can } = useSession();
  const [params, setParams] = useSearchParams();
  const tab = (params.get('tab') as Tab | null) ?? 'stock';
  const currency = me!.workspace.currency ?? 'USD';
  const { data: summary, reload } = useApi<Summary>('/inventory/summary');
  const [adding, setAdding] = useState<'product' | 'order' | null>(null);
  useRealtime((e) => e.type === 'inventory.updated' && reload());
  const manage = can('lead');
  const openProduct = (id: string | null) => setParams(id ? { ...(tab === 'stock' ? {} : { tab }), product: id } : tab === 'stock' ? {} : { tab });
  return (
    <Page width="full" className="max-w-7xl">
      <PageHeader
        title="Inventory"
        description="What’s in stock, what’s running low, and the orders that refill it."
        actions={
          manage && (
            <>
              <Button variant="outline" onClick={() => setAdding('product')}>
                <Icon name="plus" data-icon="inline-start" /> Product
              </Button>
              <Button onClick={() => setAdding('order')}>
                <Icon name="plus" data-icon="inline-start" /> Purchase order
              </Button>
            </>
          )
        }
      />
      {summary && (
        <StatGrid>
          <StatCard label="Products" value={summary.products} />
          <StatCard label="Running low" value={summary.low} tone={summary.low ? 'warning' : 'default'} hint={summary.out ? `${summary.out} out of stock` : 'At or below their reorder level'} />
          <StatCard label="Stock value" value={formatMoney(summary.stock_value_cents, currency, { compact: true })} hint="At cost" />
          <StatCard label="Orders on the way" value={summary.open_orders} />
        </StatGrid>
      )}
      <TabBar
        aria-label="Inventory"
        value={tab}
        onChange={(t) => setParams(t === 'stock' ? {} : { tab: t })}
        tabs={[
          { id: 'stock', label: 'Stock' },
          { id: 'orders', label: 'Purchase orders', count: summary?.open_orders || undefined },
          { id: 'suppliers', label: 'Suppliers' },
        ]}
      />
      {tab === 'stock' && <Stock currency={currency} onOpen={openProduct} canManage={manage} onNew={() => setAdding('product')} />}
      {tab === 'orders' && <Orders currency={currency} canManage={manage} onNew={() => setAdding('order')} />}
      {tab === 'suppliers' && <Suppliers canManage={manage} />}

      <Modal open={adding === 'product'} onClose={() => setAdding(null)} title="New product">
        <ProductForm currency={currency} onDone={(p) => (setAdding(null), p && openProduct(p.id))} />
      </Modal>
      <Modal open={adding === 'order'} onClose={() => setAdding(null)} title="New purchase order" wide>
        <OrderForm currency={currency} onDone={(ok) => (setAdding(null), ok && setParams({ tab: 'orders' }))} />
      </Modal>
      {params.get('product') && <ProductPanel id={params.get('product')!} currency={currency} canManage={manage} onClose={() => openProduct(null)} />}
    </Page>
  );
}

// ---------- Stock ----------

function Stock({ currency, onOpen, canManage, onNew }: { currency: string; onOpen: (id: string) => void; canManage: boolean; onNew: () => void }) {
  const [q, setQ] = useState('');
  const [show, setShow] = useState<'all' | 'low'>('all');
  const { data, error, reload } = useApi<Product[]>(`/inventory/products?${new URLSearchParams({ ...(q ? { q } : {}), ...(show === 'low' ? { low: 'true' } : {}) })}`);
  useRealtime((e) => e.type === 'inventory.updated' && reload());
  if (error) return <ErrorState error={error} retry={reload} />;
  return (
    <section aria-label="Stock" className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center gap-2">
        <SearchField value={q} onChange={setQ} placeholder="Search by name, SKU or category" />
        <Segmented aria-label="Show" value={show} onChange={setShow} options={[{ value: 'all', label: 'All' }, { value: 'low', label: 'Low or out' }]} />
      </div>
      {!data && <LoadingRows rows={4} />}
      {data && !data.length && (
        <EmptyState icon="board" title={q || show === 'low' ? 'Nothing matches' : 'No products yet'} action={!q && show === 'all' && canManage && <Button onClick={onNew}>Add a product</Button>}>
          {q || show === 'low' ? 'Try another search.' : 'Add what you keep in stock to track how many you have and when to reorder.'}
        </EmptyState>
      )}
      {!!data?.length && (
        <ul className="flex flex-col divide-y rounded-2xl border bg-card">
          {data.map((p) => (
            <li key={p.id}>
              <button type="button" onClick={() => onOpen(p.id)} className="product-row flex w-full flex-wrap items-center gap-x-3 gap-y-1 p-3 text-left hover:bg-muted/50 focus-visible:bg-muted/50 focus-visible:outline-none">
                <span className="flex min-w-0 flex-1 flex-col">
                  <span className="truncate text-sm font-medium">{p.name}</span>
                  <span className="truncate text-xs text-muted-foreground">{[p.sku, p.category].filter(Boolean).join(' · ') || '—'}</span>
                </span>
                {(p.low || p.quantity <= 0) && (
                  <span className={cn('rounded-full px-2 py-0.5 text-xs font-medium', p.quantity <= 0 ? 'bg-destructive/10 text-destructive' : 'bg-warning-soft text-warning')}>{p.quantity <= 0 ? 'Out of stock' : 'Low'}</span>
                )}
                <span className="w-24 text-right text-sm font-semibold tabular-nums">
                  {qty(p.quantity)} <span className="font-normal text-muted-foreground">{p.unit}</span>
                </span>
                <span className="w-24 text-right text-xs tabular-nums text-muted-foreground max-sm:hidden">{formatMoney(p.value_cents, currency, { compact: true })}</span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

function ProductForm({ currency, product, onDone }: { currency: string; product?: Product; onDone: (p?: Product) => void }) {
  const act = useAction();
  const [f, setF] = useState({
    name: product?.name ?? '',
    sku: product?.sku ?? '',
    unit: product?.unit ?? 'each',
    category: product?.category ?? '',
    cost: centsToInput(product?.cost_cents, true),
    price: centsToInput(product?.price_cents, true),
    reorder: product ? qty(product.reorder_level) : '',
    quantity: '',
  });
  const set = (k: keyof typeof f) => (v: string) => setF({ ...f, [k]: v });
  const cost = f.cost ? parseMoney(f.cost) : 0;
  const price = f.price ? parseMoney(f.price) : 0;
  const reorder = f.reorder ? Number(f.reorder) : 0;
  const opening = f.quantity ? Number(f.quantity) : 0;
  const valid = f.name.trim() && f.unit.trim() && cost !== null && price !== null && Number.isFinite(reorder) && reorder >= 0 && Number.isFinite(opening) && opening >= 0;
  return (
    <form
      className="flex flex-col gap-4"
      onSubmit={async (e) => {
        e.preventDefault();
        if (!valid) return;
        const body = { name: f.name, sku: f.sku, unit: f.unit, category: f.category, costCents: cost, priceCents: price, reorderLevel: reorder, ...(product ? {} : { quantity: opening }) };
        const saved = await act(() => (product ? api.patch<Product>(`/inventory/products/${product.id}`, body) : api.post<Product>('/inventory/products', body)), product ? 'Product saved' : 'Product added');
        if (saved) onDone(saved);
      }}
    >
      <div className="grid grid-cols-[repeat(auto-fit,minmax(10rem,1fr))] gap-4">
        <FormField label="Name" className="col-span-full">
          <Input autoFocus required maxLength={200} value={f.name} onChange={(e) => set('name')(e.target.value)} />
        </FormField>
        <FormField label="SKU / code">
          <Input maxLength={60} value={f.sku} onChange={(e) => set('sku')(e.target.value)} />
        </FormField>
        <FormField label="Counted in">
          <Input maxLength={20} value={f.unit} onChange={(e) => set('unit')(e.target.value)} placeholder="each, box, kg, litre…" />
        </FormField>
        <FormField label="Category">
          <Input maxLength={60} value={f.category} onChange={(e) => set('category')(e.target.value)} />
        </FormField>
        <FormField label={`Cost (${currency})`} error={cost === null ? 'Enter an amount' : undefined}>
          <Input inputMode="decimal" value={f.cost} onChange={(e) => set('cost')(e.target.value)} placeholder="0.00" />
        </FormField>
        <FormField label={`Selling price (${currency})`} error={price === null ? 'Enter an amount' : undefined}>
          <Input inputMode="decimal" value={f.price} onChange={(e) => set('price')(e.target.value)} placeholder="0.00" />
        </FormField>
        <FormField label="Reorder at" hint="Warn when stock gets this low">
          <Input inputMode="decimal" value={f.reorder} onChange={(e) => set('reorder')(e.target.value)} placeholder="0" />
        </FormField>
        {!product && (
          <FormField label="In stock now">
            <Input inputMode="decimal" value={f.quantity} onChange={(e) => set('quantity')(e.target.value)} placeholder="0" />
          </FormField>
        )}
      </div>
      <FormActions>
        <Button type="button" variant="outline" onClick={() => onDone()}>
          Cancel
        </Button>
        <Button type="submit" disabled={!valid}>
          {product ? 'Save' : 'Add product'}
        </Button>
      </FormActions>
    </form>
  );
}

function ProductPanel({ id, currency, canManage, onClose }: { id: string; currency: string; canManage: boolean; onClose: () => void }) {
  const act = useAction();
  const { data, error, reload } = useApi<Product & { movements: Movement[] }>(`/inventory/products/${id}`);
  const [editing, setEditing] = useState(false);
  const [kind, setKind] = useState<'used' | 'sold' | 'received' | 'returned' | 'counted'>('used');
  const [amount, setAmount] = useState('');
  const [note, setNote] = useState('');
  useRealtime((e) => e.type === 'inventory.updated' && reload());
  const n = Number(amount);
  const kinds = [
    { value: 'used', label: 'Used' },
    { value: 'sold', label: 'Sold' },
    ...(canManage
      ? [
          { value: 'received', label: 'Received' },
          { value: 'returned', label: 'Returned' },
          { value: 'counted', label: 'Count' },
        ]
      : []),
  ] as { value: typeof kind; label: string }[];
  return (
    <SidePanel open onClose={onClose} title={data?.name ?? 'Product'} eyebrow="Inventory" aria-label="Product">
      {error && <ErrorState error={error} />}
      {!data && !error && <LoadingRows rows={4} />}
      {data && (
        <div className="flex flex-col gap-5">
          <div className="flex flex-wrap items-baseline gap-2">
            <span className="text-3xl font-semibold tabular-nums">{qty(data.quantity)}</span>
            <span className="text-muted-foreground">{data.unit} in stock</span>
            {(data.low || data.quantity <= 0) && <span className={cn('rounded-full px-2 py-0.5 text-xs font-medium', data.quantity <= 0 ? 'bg-destructive/10 text-destructive' : 'bg-warning-soft text-warning')}>{data.quantity <= 0 ? 'Out of stock' : `At or below ${qty(data.reorder_level)}`}</span>}
            {canManage && (
              <Button size="sm" variant="outline" className="ml-auto" onClick={() => setEditing(true)}>
                <Icon name="edit" data-icon="inline-start" /> Edit
              </Button>
            )}
          </div>
          <dl className="grid grid-cols-2 gap-3 text-sm">
            <div>
              <dt className="text-xs text-muted-foreground">Cost</dt>
              <dd>{formatMoney(data.cost_cents, currency)}</dd>
            </div>
            <div>
              <dt className="text-xs text-muted-foreground">Selling price</dt>
              <dd>{formatMoney(data.price_cents, currency)}</dd>
            </div>
            <div>
              <dt className="text-xs text-muted-foreground">Stock value</dt>
              <dd>{formatMoney(data.value_cents, currency)}</dd>
            </div>
            <div>
              <dt className="text-xs text-muted-foreground">SKU</dt>
              <dd>{data.sku || '—'}</dd>
            </div>
          </dl>
          <form
            className="flex flex-col gap-3 rounded-2xl border bg-muted/30 p-3"
            onSubmit={async (e) => {
              e.preventDefault();
              if (await act(() => api.post(`/inventory/products/${id}/movements`, { kind, quantity: n, note }), kind === 'counted' ? 'Count saved' : 'Stock updated')) {
                setAmount('');
                setNote('');
                reload();
              }
            }}
          >
            <span className="text-sm font-medium">Record stock</span>
            <Segmented aria-label="What happened" value={kind} onChange={setKind} options={kinds} />
            <div className="flex flex-wrap gap-2">
              <Input aria-label={kind === 'counted' ? 'How many there are now' : 'How many'} className="w-28" inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} placeholder={kind === 'counted' ? 'Counted' : 'How many'} />
              <Input aria-label="Note" className="min-w-40 flex-1" maxLength={500} value={note} onChange={(e) => setNote(e.target.value)} placeholder="Note (optional)" />
              <Button type="submit" disabled={!amount || !Number.isFinite(n) || n < 0 || (kind !== 'counted' && n === 0)}>
                Save
              </Button>
            </div>
            {kind === 'counted' && <span className="text-xs text-muted-foreground">Enter how many you counted; the difference is logged as an adjustment.</span>}
          </form>
          <section aria-label="History" className="flex flex-col gap-1">
            <h3 className="text-sm font-semibold">History</h3>
            {!data.movements.length && <p className="text-sm text-muted-foreground">No movements yet.</p>}
            <ul className="flex flex-col">
              {data.movements.map((m) => (
                <li key={m.id} className="flex flex-wrap items-center gap-x-2 py-1.5 text-sm">
                  <span className={cn('w-14 font-medium tabular-nums', m.change > 0 ? 'text-success' : 'text-destructive')}>
                    {m.change > 0 ? '+' : '−'}
                    {qty(Math.abs(m.change))}
                  </span>
                  <span className="min-w-0 flex-1 truncate">
                    {KIND_LABEL[m.kind] ?? m.kind}
                    {m.note && <span className="text-muted-foreground"> · {m.note}</span>}
                  </span>
                  <span className="text-xs text-muted-foreground">
                    {m.user_name} · {timeAgo(m.created_at)} · {qty(m.balance_after)} left
                  </span>
                </li>
              ))}
            </ul>
          </section>
        </div>
      )}
      <Modal open={editing} onClose={() => setEditing(false)} title="Edit product">
        {data && <ProductForm currency={currency} product={data} onDone={(p) => (setEditing(false), p && reload())} />}
      </Modal>
    </SidePanel>
  );
}

// ---------- Purchase orders ----------

function Orders({ currency, canManage, onNew }: { currency: string; canManage: boolean; onNew: () => void }) {
  const { data, error, reload } = useApi<Order[]>('/inventory/orders');
  const [open, setOpen] = useState<string | null>(null);
  useRealtime((e) => e.type === 'inventory.updated' && reload());
  if (error) return <ErrorState error={error} retry={reload} />;
  return (
    <section aria-label="Purchase orders" className="flex flex-col gap-3">
      {!data && <LoadingRows rows={3} />}
      {data && !data.length && (
        <EmptyState icon="inboxCheck" title="No purchase orders" action={canManage && <Button onClick={onNew}>New purchase order</Button>}>
          Order from a supplier; when it arrives, receive it and the stock goes up by itself.
        </EmptyState>
      )}
      {!!data?.length && (
        <ul className="flex flex-col divide-y rounded-2xl border bg-card">
          {data.map((o) => (
            <li key={o.id}>
              <button type="button" onClick={() => setOpen(o.id)} className="order-row flex w-full flex-wrap items-center gap-x-3 gap-y-1 p-3 text-left hover:bg-muted/50 focus-visible:bg-muted/50 focus-visible:outline-none">
                <span className="w-20 text-sm font-medium tabular-nums">{o.number}</span>
                <span className="min-w-0 flex-1 truncate text-sm">{o.supplier?.name ?? 'No supplier'}</span>
                <span className="text-xs text-muted-foreground">
                  {o.lines.length} item{o.lines.length === 1 ? '' : 's'}
                </span>
                <span className={cn('rounded-full px-2 py-0.5 text-xs font-medium capitalize', ORDER_TONE[o.status])}>{o.status}</span>
                <span className="w-24 text-right text-sm font-medium tabular-nums">{formatMoney(o.total_cents, currency)}</span>
              </button>
            </li>
          ))}
        </ul>
      )}
      {open && <OrderPanel id={open} currency={currency} canManage={canManage} onClose={() => setOpen(null)} />}
    </section>
  );
}

interface LineDraft {
  key: string;
  productId: string;
  quantity: string;
  cost: string;
}

function OrderForm({ currency, order, onDone }: { currency: string; order?: Order; onDone: (ok: boolean) => void }) {
  const act = useAction();
  const { data: products } = useApi<Product[]>('/inventory/products');
  const { data: suppliers } = useApi<Supplier[]>('/inventory/suppliers');
  const [supplierId, setSupplierId] = useState(order?.supplier?.id ?? '');
  const [expected, setExpected] = useState(order?.expected_on ?? '');
  const [notes, setNotes] = useState(order?.notes ?? '');
  const blank = (): LineDraft => ({ key: Math.random().toString(36).slice(2), productId: '', quantity: '1', cost: '' });
  const [lines, setLines] = useState<LineDraft[]>(order?.lines.map((l) => ({ key: l.id, productId: l.product.id, quantity: qty(l.quantity), cost: centsToInput(l.unit_cost_cents) })) ?? [blank()]);
  const parsed = lines.map((l) => ({ productId: l.productId, quantity: Number(l.quantity), unitCostCents: parseMoney(l.cost) }));
  const ok = (p: (typeof parsed)[number]) => p.productId && Number.isFinite(p.quantity) && p.quantity > 0 && p.unitCostCents !== null;
  const total = parsed.reduce((n, p) => n + (ok(p) ? Math.round(p.quantity * p.unitCostCents!) : 0), 0);
  const valid = parsed.length > 0 && parsed.every(ok);
  const set = (key: string, patch: Partial<LineDraft>) => setLines((ls) => ls.map((l) => (l.key === key ? { ...l, ...patch } : l)));
  return (
    <form
      className="flex flex-col gap-4"
      onSubmit={async (e) => {
        e.preventDefault();
        if (!valid) return;
        const body = { supplierId: supplierId || null, expectedOn: expected || null, notes, lines: parsed.map((p) => ({ productId: p.productId, quantity: p.quantity, unitCostCents: p.unitCostCents! })) };
        onDone(!!(await act(() => (order ? api.patch(`/inventory/orders/${order.id}`, body) : api.post('/inventory/orders', body)), order ? 'Order saved' : 'Purchase order created as a draft')));
      }}
    >
      <div className="grid grid-cols-[repeat(auto-fit,minmax(12rem,1fr))] gap-4">
        <FormField label="Supplier">
          <Select value={supplierId} onValueChange={setSupplierId} placeholder="None" options={(suppliers ?? []).map((s) => ({ value: s.id, label: s.name }))} />
        </FormField>
        <FormField label="Expected">
          <DatePicker value={expected} onChange={(v) => setExpected(v ?? '')} placeholder="No date" />
        </FormField>
      </div>
      <fieldset className="flex flex-col gap-2">
        <legend className="mb-1 text-sm font-medium">Items</legend>
        {!products?.length && <p className="text-sm text-muted-foreground">Add products first, under Stock.</p>}
        {lines.map((l, i) => (
          <div key={l.key} className="grid grid-cols-[minmax(0,1fr)_5rem] gap-2 rounded-xl border p-2 sm:grid-cols-[minmax(0,1fr)_5rem_8rem_7rem_2rem] sm:rounded-none sm:border-0 sm:p-0">
            <Select
              aria-label={`Item ${i + 1}`}
              className="col-span-2 sm:col-span-1"
              value={l.productId}
              onValueChange={(v) => {
                const p = products?.find((x) => x.id === v);
                set(l.key, { productId: v, cost: l.cost || (p ? centsToInput(p.cost_cents) : '') });
              }}
              placeholder="Choose a product"
              options={(products ?? []).map((p) => ({ value: p.id, label: `${p.name}${p.sku ? ` (${p.sku})` : ''}` }))}
            />
            <Input aria-label={`Item ${i + 1} quantity`} inputMode="decimal" value={l.quantity} onChange={(e) => set(l.key, { quantity: e.target.value })} />
            <Input aria-label={`Item ${i + 1} unit cost`} inputMode="decimal" value={l.cost} onChange={(e) => set(l.key, { cost: e.target.value })} placeholder={`Cost (${currency})`} />
            <span className="flex items-center justify-end text-sm tabular-nums">{ok(parsed[i]) ? formatMoney(Math.round(parsed[i].quantity * parsed[i].unitCostCents!), currency) : '—'}</span>
            <Button type="button" size="icon-sm" variant="ghost" aria-label={`Remove item ${i + 1}`} disabled={lines.length === 1} onClick={() => setLines((ls) => ls.filter((x) => x.key !== l.key))}>
              <Icon name="x" />
            </Button>
          </div>
        ))}
        <Button type="button" variant="outline" size="sm" className="self-start" onClick={() => setLines((ls) => [...ls, blank()])}>
          <Icon name="plus" data-icon="inline-start" /> Add an item
        </Button>
      </fieldset>
      <p className="self-end text-sm font-semibold tabular-nums">Total {formatMoney(total, currency)}</p>
      <FormField label="Notes (optional)">
        <Textarea rows={2} maxLength={2000} value={notes} onChange={(e) => setNotes(e.target.value)} />
      </FormField>
      <FormActions>
        <Button type="button" variant="outline" onClick={() => onDone(false)}>
          Cancel
        </Button>
        <Button type="submit" disabled={!valid}>
          {order ? 'Save' : 'Save as draft'}
        </Button>
      </FormActions>
    </form>
  );
}

function OrderPanel({ id, currency, canManage, onClose }: { id: string; currency: string; canManage: boolean; onClose: () => void }) {
  const { can } = useSession();
  const act = useAction();
  const confirm = useConfirm();
  const { data, error, reload } = useApi<Order>(`/inventory/orders/${id}`);
  const [editing, setEditing] = useState(false);
  const [receiving, setReceiving] = useState(false);
  const [book, setBook] = useState(true);
  const status = async (s: Order['status'], done: string, extra: Record<string, unknown> = {}) => {
    if (await act(() => api.post(`/inventory/orders/${id}/status`, { status: s, ...extra }), done)) reload();
  };
  return (
    <SidePanel open onClose={onClose} title={data ? `Purchase order ${data.number}` : 'Purchase order'} eyebrow="Inventory" aria-label="Purchase order">
      {error && <ErrorState error={error} />}
      {!data && !error && <LoadingRows rows={4} />}
      {data && (
        <div className="flex flex-col gap-5">
          <div className="flex flex-wrap items-center gap-2">
            <span className={cn('rounded-full px-2 py-0.5 text-xs font-medium capitalize', ORDER_TONE[data.status])}>{data.status}</span>
            <span className="text-2xl font-semibold tabular-nums">{formatMoney(data.total_cents, currency)}</span>
            {canManage && (
              <span className="ml-auto flex flex-wrap gap-1">
                {data.status === 'draft' && (
                  <>
                    <Button size="sm" variant="outline" onClick={() => setEditing(true)}>
                      <Icon name="edit" data-icon="inline-start" /> Edit
                    </Button>
                    <Button size="sm" onClick={() => status('ordered', 'Marked as ordered')}>
                      Mark as ordered
                    </Button>
                  </>
                )}
                {data.status === 'ordered' && (
                  <Button size="sm" onClick={() => setReceiving(true)}>
                    <Icon name="check" data-icon="inline-start" /> Receive
                  </Button>
                )}
              </span>
            )}
          </div>
          <dl className="grid grid-cols-2 gap-3 text-sm">
            <div>
              <dt className="text-xs text-muted-foreground">Supplier</dt>
              <dd>{data.supplier?.name ?? '—'}</dd>
              {data.supplier?.email && <dd className="text-xs text-muted-foreground">{data.supplier.email}</dd>}
            </div>
            <div>
              <dt className="text-xs text-muted-foreground">{data.received_at ? 'Received' : 'Expected'}</dt>
              <dd>{data.received_at ? timeAgo(data.received_at) : data.expected_on ? new Date(`${data.expected_on}T00:00:00`).toLocaleDateString(undefined, { dateStyle: 'medium' }) : '—'}</dd>
            </div>
          </dl>
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b text-left text-xs text-muted-foreground">
                <th className="py-2 font-medium">Item</th>
                <th className="py-2 text-right font-medium">Qty</th>
                <th className="py-2 text-right font-medium">Cost</th>
                <th className="py-2 text-right font-medium">Amount</th>
              </tr>
            </thead>
            <tbody>
              {data.lines.map((l) => (
                <tr key={l.id} className="border-b border-dashed">
                  <td className="py-2 pr-2">{l.product.name}</td>
                  <td className="py-2 text-right tabular-nums">
                    {qty(l.quantity)} {l.product.unit}
                  </td>
                  <td className="py-2 text-right tabular-nums">{formatMoney(l.unit_cost_cents, currency)}</td>
                  <td className="py-2 text-right tabular-nums">{formatMoney(l.amount_cents, currency)}</td>
                </tr>
              ))}
            </tbody>
          </table>
          {data.notes && <p className="text-sm whitespace-pre-wrap">{data.notes}</p>}
          {data.expense_id && <p className="text-sm text-muted-foreground">Booked as an Inventory expense in Accounting.</p>}
          {canManage && (data.status === 'draft' || data.status === 'ordered') && (
            <div className="flex flex-wrap gap-2 border-t pt-3">
              {data.status === 'draft' && (
                <Button
                  size="sm"
                  variant="ghost"
                  className="text-destructive"
                  onClick={async () => {
                    if (!(await confirm({ title: `Delete ${data.number}?`, confirmLabel: 'Delete', destructive: true }))) return;
                    if (await act(() => api.del(`/inventory/orders/${id}`), 'Order deleted')) onClose();
                  }}
                >
                  Delete draft
                </Button>
              )}
              <Button
                size="sm"
                variant="ghost"
                onClick={async () => {
                  if (await confirm({ title: `Cancel ${data.number}?`, description: 'It stays on record as cancelled.', confirmLabel: 'Cancel order', cancelLabel: 'Keep it', destructive: true })) await status('cancelled', 'Order cancelled');
                }}
              >
                Cancel order
              </Button>
            </div>
          )}
        </div>
      )}
      <Modal open={editing} onClose={() => setEditing(false)} title={`Edit ${data?.number ?? ''}`} wide>
        {data && <OrderForm currency={currency} order={data} onDone={(ok) => (setEditing(false), ok && reload())} />}
      </Modal>
      <Modal open={receiving} onClose={() => setReceiving(false)} title={`Receive ${data?.number ?? ''}`} description="Every item on the order is added to stock.">
        <form
          className="flex flex-col gap-4"
          onSubmit={async (e) => {
            e.preventDefault();
            await status('received', 'Received — stock updated', { recordExpense: can('admin') && book });
            setReceiving(false);
          }}
        >
          {can('admin') && <CheckboxField label={`Book ${data ? formatMoney(data.total_cents, currency) : ''} as an Inventory expense in Accounting`} checked={book} onCheckedChange={setBook} />}
          <FormActions>
            <Button type="button" variant="outline" onClick={() => setReceiving(false)}>
              Not yet
            </Button>
            <Button type="submit">Receive</Button>
          </FormActions>
        </form>
      </Modal>
    </SidePanel>
  );
}

// ---------- Suppliers ----------

function Suppliers({ canManage }: { canManage: boolean }) {
  const act = useAction();
  const confirm = useConfirm();
  const { data, error, reload } = useApi<Supplier[]>('/inventory/suppliers');
  const [adding, setAdding] = useState(false);
  const [f, setF] = useState({ name: '', contactName: '', email: '', phone: '' });
  if (error) return <ErrorState error={error} retry={reload} />;
  return (
    <section aria-label="Suppliers" className="flex flex-col gap-3">
      {canManage && (
        <Button className="self-start" variant="outline" onClick={() => setAdding(true)}>
          <Icon name="plus" data-icon="inline-start" /> Add supplier
        </Button>
      )}
      {!data && <LoadingRows rows={3} />}
      {data && !data.length && <EmptyState icon="folder" title="No suppliers yet">The businesses you buy stock from.</EmptyState>}
      {!!data?.length && (
        <ul className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
          {data.map((s) => (
            <li key={s.id} className="flex flex-col gap-1 rounded-2xl border bg-card p-4">
              <div className="flex items-start gap-2">
                <strong className="min-w-0 flex-1 font-medium">{s.name}</strong>
                {canManage && (
                  <Button
                    size="icon-xs"
                    variant="ghost"
                    aria-label={`Remove ${s.name}`}
                    onClick={async () => {
                      if (!(await confirm({ title: `Remove ${s.name}?`, description: 'Their past orders stay, without a supplier.', confirmLabel: 'Remove', destructive: true }))) return;
                      if (await act(() => api.del(`/inventory/suppliers/${s.id}`), 'Supplier removed')) reload();
                    }}
                  >
                    <Icon name="trash" />
                  </Button>
                )}
              </div>
              {s.contact_name && <span className="text-sm">{s.contact_name}</span>}
              {s.email && (
                <a href={`mailto:${s.email}`} className="text-sm text-primary underline-offset-2 hover:underline">
                  {s.email}
                </a>
              )}
              {s.phone && <span className="text-sm text-muted-foreground">{s.phone}</span>}
            </li>
          ))}
        </ul>
      )}
      <Modal open={adding} onClose={() => setAdding(false)} title="Add a supplier">
        <form
          className="flex flex-col gap-4"
          onSubmit={async (e) => {
            e.preventDefault();
            if (await act(() => api.post('/inventory/suppliers', f), 'Supplier added')) {
              setAdding(false);
              setF({ name: '', contactName: '', email: '', phone: '' });
              reload();
            }
          }}
        >
          <FormField label="Business name">
            <Input autoFocus required maxLength={200} value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} />
          </FormField>
          <div className="grid grid-cols-[repeat(auto-fit,minmax(10rem,1fr))] gap-4">
            <FormField label="Contact person">
              <Input maxLength={120} value={f.contactName} onChange={(e) => setF({ ...f, contactName: e.target.value })} />
            </FormField>
            <FormField label="Email">
              <Input type="email" maxLength={320} value={f.email} onChange={(e) => setF({ ...f, email: e.target.value })} />
            </FormField>
            <FormField label="Phone">
              <Input type="tel" maxLength={60} value={f.phone} onChange={(e) => setF({ ...f, phone: e.target.value })} />
            </FormField>
          </div>
          <FormActions>
            <Button type="button" variant="outline" onClick={() => setAdding(false)}>
              Cancel
            </Button>
            <Button type="submit" disabled={!f.name.trim()}>
              Add supplier
            </Button>
          </FormActions>
        </form>
      </Modal>
    </section>
  );
}
