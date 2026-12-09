/** Typed client for the Küü REST API. All requests use the session cookie. */

export class ApiError extends Error {
  constructor(public status: number, message: string, public details?: any) {
    super(message);
  }
}

// ---------- Saves in flight (drives the thin progress bar at the top of the app) ----------

/** Writes that happen in the background, or that show their own progress (a message's "Sending…"). */
const QUIET_WRITE = /\/(read|read-group|presence|update|sync|typing)$|^\/channels\/[^/]+\/messages$|^\/collab\//;
let saving = 0;
const savingListeners = new Set<() => void>();
const setSaving = (delta: number) => {
  saving += delta;
  savingListeners.forEach((l) => l());
};
export const savingNow = {
  get: () => saving,
  subscribe: (fn: () => void) => {
    savingListeners.add(fn);
    return () => void savingListeners.delete(fn);
  },
};

async function request<T>(method: string, path: string, body?: unknown): Promise<T> {
  const tracked = method !== 'GET' && !QUIET_WRITE.test(path.split('?')[0]);
  if (tracked) setSaving(1);
  try {
    return await send<T>(method, path, body);
  } finally {
    if (tracked) setSaving(-1);
  }
}

async function send<T>(method: string, path: string, body?: unknown): Promise<T> {
  const init: RequestInit = { method, credentials: 'same-origin', headers: {} };
  if (body instanceof FormData) {
    init.body = body;
  } else if (body !== undefined) {
    (init.headers as Record<string, string>)['Content-Type'] = 'application/json';
    init.body = JSON.stringify(body);
  }
  const res = await fetch(`/api${path}`, init);
  const text = await res.text();
  const data = text ? JSON.parse(text) : null;
  if (!res.ok) {
    const err = new ApiError(res.status, data?.error ?? res.statusText, data?.details);
    if (res.status === 401 && !path.startsWith('/auth') && !path.startsWith('/invitations')) {
      window.dispatchEvent(new CustomEvent('softex:unauthorized'));
    }
    if (res.status === 403 && data?.details?.code === 'mfa_setup_required') {
      window.dispatchEvent(new CustomEvent('softex:mfa-required'));
    }
    throw err;
  }
  // Completing a repeating task brought in the next one: say when it's due (wherever it was completed from).
  if (method === 'PATCH' && /^\/tasks\/[^/]+$/.test(path) && data?.next_occurrence) {
    window.dispatchEvent(new CustomEvent('kuu:next-occurrence', { detail: { title: data.title, due: data.next_occurrence.due_date, id: data.next_occurrence.id } }));
  }
  return data as T;
}

export const api = {
  get: <T = any>(path: string) => request<T>('GET', path),
  post: <T = any>(path: string, body?: unknown) => request<T>('POST', path, body ?? {}),
  patch: <T = any>(path: string, body: unknown) => request<T>('PATCH', path, body),
  put: <T = any>(path: string, body: unknown) => request<T>('PUT', path, body),
  del: <T = any>(path: string, body?: unknown) => request<T>('DELETE', path, body),
  upload: <T = any>(path: string, form: FormData) => request<T>('POST', path, form),
};

export const qs = (params: Record<string, string | number | boolean | undefined | null>) => {
  const s = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null && v !== '') s.set(k, String(v));
  const str = s.toString();
  return str ? `?${str}` : '';
};

// ---------- Shared types ----------

export type Role = 'owner' | 'admin' | 'lead' | 'member' | 'guest';

export interface UserRef {
  id: string;
  name: string;
  color: string;
  title?: string;
  status?: string;
}

export interface Me {
  user: {
    id: string;
    name: string;
    email: string;
    title: string;
    timezone: string;
    working_hours: string;
    expertise: string[];
    status: string;
    status_text: string;
    focus_until: string | null;
    quiet_start: string | null;
    quiet_end: string | null;
    color: string;
    mfa_enabled: boolean;
    email_digest: boolean;
    email_urgent: boolean;
    email_verified: boolean;
    ooo_from: string | null;
    ooo_until: string | null;
    ooo_message: string;
  };
  workspace: {
    id: string;
    name: string;
    message_edit_policy: 'author' | 'admins' | 'none';
    guest_default_days: number;
    require_mfa: boolean;
    member_count: number;
    sso_enabled: boolean;
    sso_required: boolean;
    ai_enabled: boolean;
    ai_available: boolean;
    retention_days: number | null;
    legal_hold: boolean;
    /** Apps this workspace turned off (hidden from navigation for everyone). */
    disabled_apps?: string[];
    /** The workspace's currency for money in CRM and accounting (ISO code). */
    currency?: string;
    plan: PlanInfo;
  };
  mode: 'self_hosted' | 'saas';
  operator: boolean;
  role: Role;
  /** Your pinned apps in the launcher, in order; null for the default set. */
  app_pins?: string[] | null;
  guest_expires_at: string | null;
  mfa_setup_required: boolean;
  workspaces: { id: string; name: string; role: Role }[];
}

export type Feature = 'ai' | 'automations' | 'planning' | 'insights' | 'guests' | 'api' | 'sso' | 'scim' | 'retention' | 'fields' | 'goals' | 'recordings';

export type PlanId = 'free' | 'starter' | 'team' | 'organization' | 'enterprise';

export interface PlanInfo {
  id: PlanId | 'unlimited';
  name: string;
  status: 'self_hosted' | 'trial' | 'active' | 'grace' | 'free';
  trial_ends_at: string | null;
  paid_through: string | null;
  features: Feature[];
  member_limit: number | null;
  storage_limit?: number | null;
  project_limit?: number | null;
  priority_support: boolean;
}

export interface PublicPlan {
  id: PlanId;
  name: string;
  /** Per workspace per month in USD; null means priced by quote. */
  price: number | null;
  /** Full members included, the owner too; guests don't count. null means unlimited. */
  member_limit: number | null;
  /** Shared storage for the whole workspace, in bytes (binary units: 1 GB = 1024 MB). */
  storage_bytes: number;
  /** Older field, kept for the phone app; use storage_bytes. */
  storage_gb: number;
  /** Projects that aren't archived; null means unlimited. */
  project_limit: number | null;
  ai_per_month: number;
  recording_hours: number | null;
  priority_support: boolean;
  /** Can an admin pay for it from the billing screen? */
  self_serve: boolean;
  features: Feature[];
  tagline: string;
}

/** Shared allowances anyone in the workspace can see (GET /plan/usage). Limits of null mean unlimited. */
export interface PlanUsage {
  plan: { id: PlanId | 'unlimited'; name: string; status: PlanInfo['status']; trial_ends_at: string | null };
  members: number;
  member_limit: number | null;
  storage_bytes: number;
  storage_limit: number | null;
  projects: number;
  project_limit: number | null;
  can_manage_billing: boolean;
}

export interface Channel {
  id: string;
  name: string;
  topic: string;
  kind: 'public' | 'private' | 'announcement' | 'dm';
  project_id: string | null;
  project_name: string | null;
  joined: boolean;
  notify: 'all' | 'mentions' | 'none';
  unread: number;
  mentions: number;
  members?: (UserRef & { status: string })[];
  last_message_at: string | null;
  last_message?: { text: string; mine: boolean; author?: string; forwarded?: boolean };
  /** Your private Saved conversation. */
  personal?: boolean;
  team_id?: string | null;
}

export interface Message {
  id: string;
  channel_id: string;
  parent_id: string | null;
  user: UserRef | null;
  body: string;
  urgent: boolean;
  created_at: string;
  edited_at: string | null;
  deleted: boolean;
  pinned: boolean;
  saved: boolean;
  reactions: { emoji: string; count: number; mine: boolean }[];
  reply_count: number;
  last_reply_at: string | null;
  ack_count: number;
  acked: boolean;
  files: { id: string; name: string; mime: string; size: number }[];
  tasks: { id: string; title: string; status: TaskStatus }[];
  decisions: { id: string; title: string }[];
  poll?: MessagePoll | null;
  forwarded?: ForwardedMessage | null;
  /** Sent on the author's behalf while they are out of office. */
  auto_reply?: boolean;
  /** The sender's own id for this message (only on your own messages). */
  client_id?: string | null;
}

export interface MessagePoll {
  id: string;
  question: string;
  multiple: boolean;
  anonymous: boolean;
  closed: boolean;
  voters: number;
  options: { label: string; votes: number; voters: string[] }[];
  my_votes: number[];
}

export interface ForwardedMessage {
  id?: string;
  deleted: boolean;
  /** A copy made when it was forwarded (older forwards showed the live original). */
  copy?: boolean;
  body?: string;
  created_at?: string;
  channel_id?: string;
  channel_name?: string | null;
  user?: { name: string; color: string };
  /** Where it came from: only when you can open that conversation. */
  source?: { message_id: string; channel_id: string; channel_name: string | null; kind: string; personal: boolean } | null;
  original_edited?: boolean;
  original_deleted?: boolean;
}

export type TaskStatus = 'todo' | 'in_progress' | 'blocked' | 'review' | 'done';
export type Priority = 'low' | 'medium' | 'high' | 'urgent';

export interface Task {
  id: string;
  title: string;
  description: string;
  status: TaskStatus;
  priority: Priority;
  due_date: string | null;
  start_date: string | null;
  estimate_hours: number | null;
  overdue: boolean;
  blocked_reason: string;
  recurrence: string | null;
  /** Last day a repeat may fall on; null repeats until stopped. */
  recurrence_until?: string | null;
  /** After completing a repeating task: the next one it brought in. */
  next_occurrence?: { id: string; due_date: string } | null;
  position: number;
  project: { id: string; name: string; color: string } | null;
  milestone_id: string | null;
  parent_id: string | null;
  owner: UserRef | null;
  /** A team the task was given to; anyone on it can pick it up. */
  team?: { id: string; name: string } | null;
  reviewer: UserRef | null;
  source_message_id: string | null;
  meeting_id: string | null;
  created_by: string;
  created_at: string;
  updated_at: string;
  completed_at: string | null;
  checklist: { total: number; done: number };
  subtasks: { total: number; done: number };
  comment_count: number;
  waiting_on: number;
  labels?: Label[];
  fields?: Record<string, unknown>;
  time_minutes?: number;
}

export type LabelColor = 'purple' | 'blue' | 'green' | 'coral' | 'gold' | 'sky' | 'mint' | 'lilac' | 'orange';
export const LABEL_COLORS: LabelColor[] = ['purple', 'blue', 'green', 'coral', 'gold', 'sky', 'mint', 'lilac', 'orange'];

export interface Label {
  id: string;
  name: string;
  color: LabelColor;
  task_count?: number;
}

export type FieldType = 'text' | 'number' | 'date' | 'select' | 'person' | 'checkbox' | 'url';

export interface CustomField {
  id: string;
  project_id: string;
  name: string;
  type: FieldType;
  options: { label: string; color: LabelColor }[];
  position: number;
}

export interface TimeEntry {
  id: string;
  task_id: string;
  user: UserRef | null;
  started_at: string;
  ended_at: string | null;
  minutes: number;
  running: boolean;
  note: string;
  task_title?: string;
}

export type Health = 'on_track' | 'at_risk' | 'off_track';

export interface Project {
  id: string;
  name: string;
  description: string;
  color: string;
  visibility: 'workspace' | 'private';
  health: Health;
  due_date: string | null;
  archived_at: string | null;
  owner: UserRef | null;
  team: { id: string; name: string } | null;
  members: UserRef[];
  member_count: number;
  is_member: boolean;
  next_milestone: { id: string; name: string; due_date: string | null } | null;
  stats: { total: number; done: number; blocked: number; overdue: number; progress: number };
  updated_at: string;
}

export interface Person extends UserRef {
  email: string;
  timezone: string;
  working_hours: string;
  expertise: string[];
  status: string;
  status_text: string;
  focus_until: string | null;
  ooo_from?: string | null;
  ooo_until?: string | null;
  ooo_message?: string;
  role: Role;
  guest_expires_at: string | null;
  sponsor_name: string | null;
  online: boolean;
  teams: { id: string; name: string }[];
}

export interface Notification {
  id: string;
  kind: string;
  title: string;
  body: string;
  link: string;
  actor_id: string | null;
  actor_name?: string;
  actor_color?: string;
  urgent: number;
  read_at: string | null;
  created_at: string;
  /** What it is about ("/channels/<id>", "/tasks/<id>"); unread updates about one thing come as a single row. */
  group_key?: string;
  /** How many unread updates this row stands for (1 when it isn't grouped). */
  group_count?: number;
}

export interface Meeting {
  id: string;
  title: string;
  starts_at: string;
  ends_at: string;
  duration_min: number;
  location: string;
  video_url: string;
  project: { id: string; name: string; color: string } | null;
  channel_id: string | null;
  organizer: UserRef | null;
  started_at: string | null;
  ended_at: string | null;
  participants: (UserRef & { response: string; timezone: string })[];
}

export interface Decision {
  id: string;
  title: string;
  rationale: string;
  project_id: string | null;
  project_name?: string | null;
  channel_id: string | null;
  channel_name?: string | null;
  message_id: string | null;
  meeting_id: string | null;
  meeting_title?: string | null;
  decided_by: string;
  decided_by_name: string;
  created_at: string;
}

export interface Activity {
  id: string;
  actor_id: string;
  actor_name: string;
  actor_color: string;
  verb: string;
  object_type: string;
  summary: string;
  link: string;
  created_at: string;
}
