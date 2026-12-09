import { useMemo, useState, type FormEvent } from 'react';
import { useSearchParams } from 'react-router-dom';
import { api } from '../api';
import { Avatar } from '../components/Avatar';
import { Icon } from '../components/Icon';
import { timeAgo } from '../format';
import { useApi, useRealtime } from '../hooks';
import { usePeople, useSession } from '../session';
import {
  Callout,
  DateTimePicker,
  EmptyState,
  ErrorState,
  FormActions,
  FormField,
  LoadingRows,
  Modal,
  notify,
  Page,
  PageHeader,
  Select,
  SidePanel,
  TabBar,
  useAction,
  useConfirm,
} from '@/components/kit';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import { cn } from '@/lib/utils';

// ---------- Types and networks ----------

type Status = 'draft' | 'review' | 'approved' | 'published';
type Network = 'facebook' | 'instagram' | 'x' | 'linkedin' | 'tiktok' | 'youtube' | 'whatsapp';
interface Account {
  id: string;
  network: Network;
  handle: string;
}
interface Post {
  id: string;
  body: string;
  campaign: string;
  status: Status;
  scheduled_at: string | null;
  published_at: string | null;
  published_url: string;
  review_note: string;
  accounts: Account[];
  author: { id: string; name: string; color: string } | null;
  approver: { id: string; name: string; color: string } | null;
  created_at: string;
  updated_at: string;
}

export const NETWORKS: Record<Network, { name: string; limit: number; color: string }> = {
  facebook: { name: 'Facebook', limit: 63_206, color: 'blue' },
  instagram: { name: 'Instagram', limit: 2_200, color: 'coral' },
  x: { name: 'X', limit: 280, color: 'purple' },
  linkedin: { name: 'LinkedIn', limit: 3_000, color: 'sky' },
  tiktok: { name: 'TikTok', limit: 2_200, color: 'lilac' },
  youtube: { name: 'YouTube', limit: 5_000, color: 'coral' },
  whatsapp: { name: 'WhatsApp', limit: 700, color: 'green' },
};
const STATUS: { id: Status; label: string; hint: string }[] = [
  { id: 'draft', label: 'Drafts', hint: 'Being written' },
  { id: 'review', label: 'In review', hint: 'Waiting for a reviewer' },
  { id: 'approved', label: 'Approved', hint: 'Ready to go out' },
  { id: 'published', label: 'Published', hint: 'Out in the world' },
];
const statusLabel: Record<Status, string> = { draft: 'Draft', review: 'In review', approved: 'Approved', published: 'Published' };
/** Characters as people count them (an emoji is one). */
export const charCount = (text: string) => [...text].length;

const toLocal = (iso: string | null) => {
  if (!iso) return null;
  const d = new Date(iso);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
};
const when = (iso: string) => new Date(iso).toLocaleString(undefined, { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });

const NetworkDot = ({ network }: { network: Network }) => (
  <span className="inline-flex items-center gap-1 rounded-full border px-1.5 py-0.5 text-[11px] font-medium">
    <span className="size-1.5 rounded-full" style={{ background: `var(--c-${NETWORKS[network].color})` }} aria-hidden="true" />
    {NETWORKS[network].name}
  </span>
);

// ---------- Page ----------

type Tab = 'calendar' | 'board' | 'accounts';

/** Plan social posts together: write, get them reviewed, schedule, and keep a record of what went out. */
export function Social() {
  const [params, setParams] = useSearchParams();
  const tab = (params.get('tab') as Tab | null) ?? 'calendar';
  const { data: posts, error, reload } = useApi<Post[]>('/social/posts');
  const { data: accounts, reload: reloadAccounts } = useApi<Account[]>('/social/accounts');
  const [composing, setComposing] = useState<{ at?: string } | null>(null);
  useRealtime((e) => e.type === 'social.updated' && (reload(), reloadAccounts()));
  const openPost = (id: string | null) => {
    const next = new URLSearchParams(params);
    if (id) next.set('post', id);
    else next.delete('post');
    setParams(next);
  };
  const counts = useMemo(() => Object.fromEntries(STATUS.map((s) => [s.id, (posts ?? []).filter((p) => p.status === s.id).length])), [posts]);

  return (
    <Page width="full" className="max-w-7xl">
      <PageHeader
        title="Social"
        description="Plan posts for every channel, get them reviewed, and keep a record of what went out."
        actions={
          <Button onClick={() => setComposing({})}>
            <Icon name="plus" data-icon="inline-start" /> New post
          </Button>
        }
      />
      <Callout tone="info">Küü doesn’t post to the networks for you. When an approved post’s time comes, whoever wrote it gets a reminder to publish it, and then pastes the link here.</Callout>
      <TabBar
        aria-label="Social"
        value={tab}
        onChange={(t) => setParams(t === 'calendar' ? {} : { tab: t })}
        tabs={[
          { id: 'calendar', label: 'Calendar' },
          { id: 'board', label: 'By status', count: counts.review || undefined },
          { id: 'accounts', label: 'Accounts', count: accounts?.length },
        ]}
      />
      {error && <ErrorState error={error} retry={reload} />}
      {!posts && !error && <LoadingRows rows={4} />}
      {posts && tab === 'calendar' && <Calendar posts={posts} onOpen={openPost} onNew={(at) => setComposing({ at })} />}
      {posts && tab === 'board' && <Board posts={posts} onOpen={openPost} />}
      {tab === 'accounts' && <Accounts accounts={accounts} onChange={reloadAccounts} />}

      <Modal open={!!composing} onClose={() => setComposing(null)} title="New post" wide>
        {composing && <PostForm accounts={accounts ?? []} defaultAt={composing.at} onDone={(p) => (setComposing(null), p && openPost(p.id))} />}
      </Modal>
      {params.get('post') && <PostPanel id={params.get('post')!} accounts={accounts ?? []} onClose={() => openPost(null)} />}
    </Page>
  );
}

// ---------- Calendar ----------

function Calendar({ posts, onOpen, onNew }: { posts: Post[]; onOpen: (id: string) => void; onNew: (at: string) => void }) {
  const [month, setMonth] = useState(() => {
    const d = new Date();
    return new Date(d.getFullYear(), d.getMonth(), 1);
  });
  const start = new Date(month);
  start.setDate(1 - ((month.getDay() + 6) % 7)); // weeks start on Monday
  const days = Array.from({ length: 42 }, (_, i) => new Date(start.getFullYear(), start.getMonth(), start.getDate() + i));
  const key = (d: Date) => `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
  const byDay = new Map<string, Post[]>();
  for (const p of posts.filter((x) => x.scheduled_at)) {
    const k = key(new Date(p.scheduled_at!));
    byDay.set(k, [...(byDay.get(k) ?? []), p]);
  }
  const unscheduled = posts.filter((p) => !p.scheduled_at && p.status !== 'published');
  const today = key(new Date());
  const label = month.toLocaleDateString(undefined, { month: 'long', year: 'numeric' });
  return (
    <div className="grid grid-cols-[minmax(0,1fr)] gap-4 xl:grid-cols-[minmax(0,1fr)_18rem]">
      <section aria-label={`Calendar, ${label}`} className="flex min-w-0 flex-col gap-2">
        <div className="flex items-center gap-1">
          <h2 className="mr-auto font-heading text-base font-semibold">{label}</h2>
          <Button size="sm" variant="outline" onClick={() => setMonth(new Date(new Date().getFullYear(), new Date().getMonth(), 1))}>
            Today
          </Button>
          <Button size="icon-sm" variant="ghost" aria-label="Previous month" onClick={() => setMonth(new Date(month.getFullYear(), month.getMonth() - 1, 1))}>
            <Icon name="chevronLeft" />
          </Button>
          <Button size="icon-sm" variant="ghost" aria-label="Next month" onClick={() => setMonth(new Date(month.getFullYear(), month.getMonth() + 1, 1))}>
            <Icon name="chevronRight" />
          </Button>
        </div>
        <div className="-mx-4 overflow-x-auto px-4 md:mx-0 md:px-0" tabIndex={0} aria-label="Month">
          <div className="grid min-w-[42rem] grid-cols-7 overflow-hidden rounded-2xl border bg-border gap-px">
            {['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].map((d) => (
              <div key={d} className="bg-muted/60 px-2 py-1 text-xs font-medium text-muted-foreground">
                {d}
              </div>
            ))}
            {days.map((d) => {
              const items = byDay.get(key(d)) ?? [];
              const inMonth = d.getMonth() === month.getMonth();
              const at = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}T09:00`;
              return (
                <div key={key(d)} className={cn('group flex min-h-24 flex-col gap-1 bg-card p-1.5', !inMonth && 'bg-muted/30')}>
                  <div className="flex items-center">
                    <span className={cn('flex size-6 items-center justify-center rounded-full text-xs', key(d) === today ? 'bg-primary font-semibold text-primary-foreground' : inMonth ? '' : 'text-muted-foreground')}>{d.getDate()}</span>
                    <Button size="icon-xs" variant="ghost" className="ml-auto opacity-0 group-hover:opacity-100 focus-visible:opacity-100" aria-label={`New post on ${d.toLocaleDateString(undefined, { month: 'long', day: 'numeric' })}`} onClick={() => onNew(at)}>
                      <Icon name="plus" />
                    </Button>
                  </div>
                  {items.map((p) => (
                    <button
                      key={p.id}
                      type="button"
                      onClick={() => onOpen(p.id)}
                      className={cn(
                        'truncate rounded-md border-l-2 px-1.5 py-0.5 text-left text-[11px] hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none',
                        p.status === 'published' ? 'border-success bg-success-soft/50' : p.status === 'approved' ? 'border-primary bg-accent/60' : p.status === 'review' ? 'border-warning bg-warning-soft/50' : 'border-muted-foreground/40 bg-muted/40',
                      )}
                      title={p.body}
                    >
                      <span className="font-medium">{new Date(p.scheduled_at!).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })}</span> {p.body || 'Untitled'}
                    </button>
                  ))}
                </div>
              );
            })}
          </div>
        </div>
      </section>
      <section aria-labelledby="unscheduled" className="flex flex-col gap-2">
        <h2 id="unscheduled" className="font-heading text-sm font-semibold">
          Not scheduled <span className="font-normal text-muted-foreground">· {unscheduled.length}</span>
        </h2>
        {!unscheduled.length && <p className="text-sm text-muted-foreground">Every post has a time.</p>}
        {unscheduled.map((p) => (
          <PostCard key={p.id} post={p} onOpen={() => onOpen(p.id)} />
        ))}
      </section>
    </div>
  );
}

function PostCard({ post, onOpen }: { post: Post; onOpen: () => void }) {
  return (
    <button type="button" onClick={onOpen} className="social-post flex w-full flex-col gap-1.5 rounded-xl border bg-card p-3 text-left shadow-xs hover:shadow-md focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none">
      <span className="line-clamp-3 text-sm">{post.body || <span className="text-muted-foreground italic">No text yet</span>}</span>
      <span className="flex flex-wrap items-center gap-1">
        {post.accounts.map((a) => (
          <NetworkDot key={a.id} network={a.network} />
        ))}
        {post.campaign && <span className="text-[11px] text-muted-foreground">#{post.campaign}</span>}
      </span>
      <span className="flex items-center gap-1.5 text-xs text-muted-foreground">
        {post.author && <Avatar user={post.author} size="xs" />}
        {post.scheduled_at ? when(post.scheduled_at) : 'No time set'}
      </span>
    </button>
  );
}

function Board({ posts, onOpen }: { posts: Post[]; onOpen: (id: string) => void }) {
  return (
    <div className="-mx-4 overflow-x-auto px-4 pb-2 md:-mx-8 md:px-8" tabIndex={0} aria-label="Posts by status">
      <ol className="grid auto-cols-[minmax(16rem,1fr)] grid-flow-col gap-3">
        {STATUS.map((s) => {
          const list = posts.filter((p) => p.status === s.id);
          return (
            <li key={s.id} className="flex flex-col gap-2 rounded-2xl border bg-muted/30 p-2" aria-label={`${s.label}: ${list.length}`}>
              <header className="flex items-baseline gap-2 px-1 pt-1">
                <h3 className="text-sm font-semibold">{s.label}</h3>
                <span className="text-xs text-muted-foreground">{list.length}</span>
                <span className="ml-auto text-[11px] text-muted-foreground">{s.hint}</span>
              </header>
              {list.map((p) => (
                <PostCard key={p.id} post={p} onOpen={() => onOpen(p.id)} />
              ))}
              {!list.length && <p className="px-1 py-4 text-center text-xs text-muted-foreground">Nothing here</p>}
            </li>
          );
        })}
      </ol>
    </div>
  );
}

// ---------- Accounts ----------

function Accounts({ accounts, onChange }: { accounts: Account[] | undefined; onChange: () => void }) {
  const { can } = useSession();
  const act = useAction();
  const confirm = useConfirm();
  const [network, setNetwork] = useState<Network>('facebook');
  const [handle, setHandle] = useState('');
  return (
    <section aria-label="Accounts" className="flex max-w-2xl flex-col gap-4">
      <p className="text-sm text-muted-foreground">The pages and profiles your team posts to. Posts say which ones they’re for, and each network’s length limit is checked as you write.</p>
      {!accounts && <LoadingRows rows={2} />}
      {accounts && !accounts.length && <EmptyState icon="globe" title="No accounts yet">{can('lead') ? 'Add the profiles your team posts to.' : 'A lead or admin can add the profiles your team posts to.'}</EmptyState>}
      {!!accounts?.length && (
        <ul className="flex flex-col divide-y rounded-2xl border bg-card">
          {accounts.map((a) => (
            <li key={a.id} className="flex items-center gap-3 p-3">
              <NetworkDot network={a.network} />
              <span className="min-w-0 flex-1 truncate text-sm font-medium">{a.handle}</span>
              {can('lead') && (
                <Button
                  size="icon-xs"
                  variant="ghost"
                  aria-label={`Remove ${NETWORKS[a.network].name} ${a.handle}`}
                  onClick={async () => {
                    if (!(await confirm({ title: `Remove ${a.handle}?`, description: 'Posts already planned for it keep their text.', confirmLabel: 'Remove', destructive: true }))) return;
                    if (await act(() => api.del(`/social/accounts/${a.id}`), 'Account removed')) onChange();
                  }}
                >
                  <Icon name="trash" />
                </Button>
              )}
            </li>
          ))}
        </ul>
      )}
      {can('lead') && (
        <form
          className="flex flex-wrap items-end gap-2"
          onSubmit={async (e) => {
            e.preventDefault();
            if (await act(() => api.post('/social/accounts', { network, handle }), 'Account added')) {
              setHandle('');
              onChange();
            }
          }}
        >
          <FormField label="Network" className="w-40">
            <Select value={network} onValueChange={(v) => setNetwork(v as Network)} options={Object.entries(NETWORKS).map(([id, n]) => ({ value: id, label: n.name }))} />
          </FormField>
          <FormField label="Handle or page name" className="min-w-48 flex-1">
            <Input value={handle} maxLength={100} onChange={(e) => setHandle(e.target.value)} placeholder="@yourbrand" />
          </FormField>
          <Button type="submit" disabled={!handle.trim()}>
            Add account
          </Button>
        </form>
      )}
    </section>
  );
}

// ---------- Composer ----------

function PostForm({ accounts, post, defaultAt, onDone }: { accounts: Account[]; post?: Post; defaultAt?: string; onDone: (p?: Post) => void }) {
  const act = useAction();
  const [body, setBody] = useState(post?.body ?? '');
  const [selected, setSelected] = useState<string[]>(post?.accounts.map((a) => a.id) ?? []);
  const [campaign, setCampaign] = useState(post?.campaign ?? '');
  const [at, setAt] = useState<string | null>(toLocal(post?.scheduled_at ?? null) ?? defaultAt ?? null);
  const chosen = accounts.filter((a) => selected.includes(a.id));
  const count = charCount(body);
  const over = chosen.filter((a) => count > NETWORKS[a.network].limit);
  const tightest = chosen.reduce<Account | null>((m, a) => (!m || NETWORKS[a.network].limit < NETWORKS[m.network].limit ? a : m), null);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (over.length) return;
    const payload = { body, accountIds: selected, campaign, scheduledAt: at ? new Date(at).toISOString() : null };
    const saved = await act(() => (post ? api.patch<Post>(`/social/posts/${post.id}`, payload) : api.post<Post>('/social/posts', payload)), post ? 'Post saved' : 'Draft saved');
    if (saved) onDone(saved);
  };
  return (
    <form onSubmit={submit} className="flex flex-col gap-4">
      <FormField label="Post">
        <Textarea autoFocus rows={6} value={body} onChange={(e) => setBody(e.target.value)} placeholder="What do you want to say?" aria-describedby="post-count" />
      </FormField>
      <p id="post-count" className={cn('-mt-2 text-xs', over.length ? 'font-medium text-destructive' : 'text-muted-foreground')} aria-live="polite">
        {count} character{count === 1 ? '' : 's'}
        {tightest && ` · ${NETWORKS[tightest.network].name} allows ${NETWORKS[tightest.network].limit.toLocaleString()}`}
        {over.length > 0 && ` — too long for ${over.map((a) => NETWORKS[a.network].name).join(', ')}`}
      </p>
      <fieldset className="flex flex-col gap-2">
        <legend className="mb-1 text-sm font-medium">Post to</legend>
        {!accounts.length && <p className="text-sm text-muted-foreground">No accounts yet — add them under Accounts. You can still write the post.</p>}
        <div className="flex flex-wrap gap-2">
          {accounts.map((a) => (
            <Label key={a.id} className={cn('flex cursor-pointer items-center gap-2 rounded-full border px-3 py-1.5 text-sm font-normal', selected.includes(a.id) && 'border-primary bg-accent')}>
              <Checkbox checked={selected.includes(a.id)} onCheckedChange={(v) => setSelected(v ? [...selected, a.id] : selected.filter((x) => x !== a.id))} />
              {NETWORKS[a.network].name} <span className="text-muted-foreground">{a.handle}</span>
            </Label>
          ))}
        </div>
      </fieldset>
      <div className="grid grid-cols-[repeat(auto-fit,minmax(13rem,1fr))] gap-4">
        <FormField label="Goes out (optional)">
          <DateTimePicker value={at} onChange={setAt} aria-label="Goes out" />
        </FormField>
        <FormField label="Campaign (optional)">
          <Input value={campaign} maxLength={100} onChange={(e) => setCampaign(e.target.value)} placeholder="e.g. Product launch" />
        </FormField>
      </div>
      <FormActions>
        {at && (
          <Button type="button" variant="ghost" className="mr-auto" onClick={() => setAt(null)}>
            Clear time
          </Button>
        )}
        <Button type="button" variant="outline" onClick={() => onDone()}>
          Cancel
        </Button>
        <Button type="submit" disabled={over.length > 0}>
          {post ? 'Save' : 'Save draft'}
        </Button>
      </FormActions>
    </form>
  );
}

// ---------- One post ----------

function PostPanel({ id, accounts, onClose }: { id: string; accounts: Account[]; onClose: () => void }) {
  const { me, can } = useSession();
  const people = usePeople();
  const act = useAction();
  const confirm = useConfirm();
  const { data: posts, reload } = useApi<Post[]>('/social/posts');
  const post = posts?.find((p) => p.id === id);
  const [editing, setEditing] = useState(false);
  const [asking, setAsking] = useState(false);
  const [reviewer, setReviewer] = useState('');
  const [changes, setChanges] = useState(false);
  const [note, setNote] = useState('');
  const [publishing, setPublishing] = useState(false);
  const [url, setUrl] = useState('');
  useRealtime((e) => e.type === 'social.updated' && reload());
  const run = async (fn: () => Promise<unknown>, done: string) => {
    if (await act(fn, done)) reload();
  };
  const mine = post?.author?.id === me!.user.id;
  const canReview = post?.status === 'review' && (post.approver?.id === me!.user.id || can('admin')) && (!mine || can('admin'));

  return (
    <SidePanel open onClose={onClose} title="Post" eyebrow={post ? statusLabel[post.status] : undefined} aria-label="Post">
      {!posts && <LoadingRows rows={4} />}
      {posts && !post && <ErrorState error={new Error('This post was deleted.')} />}
      {post && (
        <div className="flex flex-col gap-5">
          {post.review_note && post.status === 'draft' && <Callout tone="warning">Changes asked by {post.approver?.name ?? 'the reviewer'}: {post.review_note}</Callout>}
          {post.status === 'review' && <Callout tone="info">Waiting for {post.approver?.name ?? 'a reviewer'} to review.</Callout>}
          {post.status === 'approved' && <Callout tone="success">Approved{post.approver ? ` by ${post.approver.name}` : ''}. {post.scheduled_at ? `Goes out ${when(post.scheduled_at)}.` : 'Ready whenever you are.'}</Callout>}

          <div className="flex flex-col gap-3">
            {(post.accounts.length ? post.accounts : [null]).map((a, i) => (
              <article key={a?.id ?? i} className="flex flex-col gap-2 rounded-2xl border bg-card p-3" aria-label={a ? `Preview on ${NETWORKS[a.network].name}` : 'Preview'}>
                <div className="flex items-center gap-2 text-xs text-muted-foreground">
                  {a ? <NetworkDot network={a.network} /> : <span>No account chosen</span>}
                  {a && <span>{a.handle}</span>}
                  {a && (
                    <span className={cn('ml-auto tabular-nums', charCount(post.body) > NETWORKS[a.network].limit && 'text-destructive')}>
                      {charCount(post.body)}/{NETWORKS[a.network].limit.toLocaleString()}
                    </span>
                  )}
                </div>
                <p className="text-sm whitespace-pre-wrap break-words">{post.body || <span className="text-muted-foreground italic">No text yet</span>}</p>
              </article>
            ))}
          </div>

          <dl className="grid grid-cols-2 gap-3 text-sm">
            <div>
              <dt className="text-xs text-muted-foreground">Goes out</dt>
              <dd>{post.scheduled_at ? when(post.scheduled_at) : 'No time set'}</dd>
            </div>
            <div>
              <dt className="text-xs text-muted-foreground">Written by</dt>
              <dd>{post.author?.name}</dd>
            </div>
            {post.campaign && (
              <div>
                <dt className="text-xs text-muted-foreground">Campaign</dt>
                <dd>{post.campaign}</dd>
              </div>
            )}
            {post.status === 'published' && (
              <div>
                <dt className="text-xs text-muted-foreground">Published</dt>
                <dd>
                  {post.published_at && timeAgo(post.published_at)}
                  {post.published_url && (
                    <>
                      {' · '}
                      <a href={post.published_url} target="_blank" rel="noopener noreferrer" className="text-primary underline underline-offset-2">
                        View post
                      </a>
                    </>
                  )}
                </dd>
              </div>
            )}
          </dl>

          <div className="flex flex-wrap gap-2">
            {post.status === 'draft' && (
              <>
                <Button size="sm" variant="outline" onClick={() => setEditing(true)}>
                  <Icon name="edit" data-icon="inline-start" /> Edit
                </Button>
                <Button size="sm" onClick={() => setAsking(true)} disabled={!post.body.trim()}>
                  <Icon name="send" data-icon="inline-start" /> Send for review
                </Button>
              </>
            )}
            {post.status === 'approved' && (
              <>
                <Button size="sm" onClick={() => setPublishing(true)}>
                  <Icon name="check" data-icon="inline-start" /> Mark as published
                </Button>
                <Button size="sm" variant="outline" onClick={() => setEditing(true)}>
                  <Icon name="edit" data-icon="inline-start" /> Edit
                </Button>
              </>
            )}
            {canReview && (
              <>
                <Button size="sm" onClick={() => run(() => api.post(`/social/posts/${post.id}/review`, { approve: true }), 'Approved')}>
                  <Icon name="check" data-icon="inline-start" /> Approve
                </Button>
                <Button size="sm" variant="outline" onClick={() => setChanges(true)}>
                  Ask for changes
                </Button>
              </>
            )}
            <Button size="sm" variant="ghost" onClick={() => run(() => api.post(`/social/posts/${post.id}/duplicate`), 'Copied to a new draft')}>
              Duplicate
            </Button>
            {(mine || can('admin')) && (
              <Button
                size="sm"
                variant="ghost"
                className="text-destructive"
                onClick={async () => {
                  if (!(await confirm({ title: 'Delete this post?', confirmLabel: 'Delete', destructive: true }))) return;
                  if (await act(() => api.del(`/social/posts/${post.id}`), 'Post deleted')) onClose();
                }}
              >
                Delete
              </Button>
            )}
          </div>
          {post.status === 'approved' && post.body && (
            <Button
              size="sm"
              variant="outline"
              className="self-start"
              onClick={() => {
                navigator.clipboard?.writeText(post.body);
                notify('Text copied — paste it into the network', 'success');
              }}
            >
              <Icon name="files" data-icon="inline-start" /> Copy text
            </Button>
          )}
        </div>
      )}

      <Modal open={editing} onClose={() => setEditing(false)} title="Edit post" description={post?.status === 'approved' ? 'Changing the text or accounts sends it back to draft for another review.' : undefined} wide>
        {post && <PostForm accounts={accounts} post={post} onDone={(p) => (setEditing(false), p && reload())} />}
      </Modal>
      <Modal open={asking} onClose={() => setAsking(false)} title="Send for review">
        <form
          className="flex flex-col gap-4"
          onSubmit={async (e) => {
            e.preventDefault();
            await run(() => api.post(`/social/posts/${id}/submit`, { approverId: reviewer }), 'Sent for review');
            setAsking(false);
          }}
        >
          <FormField label="Who should review it?">
            <Select value={reviewer} onValueChange={setReviewer} placeholder="Choose someone" options={people.filter((p) => p.id !== me!.user.id && p.role !== 'guest').map((p) => ({ value: p.id, label: p.name }))} />
          </FormField>
          <FormActions>
            <Button type="button" variant="outline" onClick={() => setAsking(false)}>
              Cancel
            </Button>
            <Button type="submit" disabled={!reviewer}>
              Send
            </Button>
          </FormActions>
        </form>
      </Modal>
      <Modal open={changes} onClose={() => setChanges(false)} title="Ask for changes">
        <form
          className="flex flex-col gap-4"
          onSubmit={async (e) => {
            e.preventDefault();
            await run(() => api.post(`/social/posts/${id}/review`, { approve: false, note }), 'Sent back with your notes');
            setChanges(false);
            setNote('');
          }}
        >
          <FormField label="What should change?">
            <Textarea autoFocus rows={3} value={note} onChange={(e) => setNote(e.target.value)} />
          </FormField>
          <FormActions>
            <Button type="button" variant="outline" onClick={() => setChanges(false)}>
              Cancel
            </Button>
            <Button type="submit" disabled={!note.trim()}>
              Send back
            </Button>
          </FormActions>
        </form>
      </Modal>
      <Modal open={publishing} onClose={() => setPublishing(false)} title="Mark as published">
        <form
          className="flex flex-col gap-4"
          onSubmit={async (e) => {
            e.preventDefault();
            await run(() => api.post(`/social/posts/${id}/published`, { url }), 'Marked as published');
            setPublishing(false);
          }}
        >
          <FormField label="Link to the post (optional)" hint="So everyone can find it later.">
            <Input autoFocus type="url" value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://" />
          </FormField>
          <FormActions>
            <Button type="button" variant="outline" onClick={() => setPublishing(false)}>
              Cancel
            </Button>
            <Button type="submit">Mark as published</Button>
          </FormActions>
        </form>
      </Modal>
    </SidePanel>
  );
}
