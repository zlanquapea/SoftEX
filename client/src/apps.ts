import type { Feature, Me } from './api';

/**
 * Every app in Küü, the way the launcher shows them. Ids are stored on the server (pinned apps, apps a workspace
 * turned off), so never rename one.
 */
export type AppCategory = 'communicate' | 'work' | 'business' | 'knowledge' | 'insights' | 'people' | 'workspace';

export interface AppDef {
  id: string;
  name: string;
  /** One line under the name in the catalogue. */
  description: string;
  path: string;
  icon: string;
  /** A palette colour (--c-…). */
  color: string;
  category: AppCategory;
  /** Extra words people may search by. */
  keywords?: string;
  /** Hidden from guests. */
  members?: boolean;
  /** Only for this role and up. */
  role?: 'lead' | 'admin';
  /** Hosted (SaaS) workspaces only. */
  saas?: boolean;
  /** Needs a plan feature; shown with the plan to upgrade to when it isn't included. */
  feature?: Feature;
  /** Can't be turned off for the workspace. */
  core?: boolean;
}

export const CATEGORIES: { id: AppCategory; label: string }[] = [
  { id: 'communicate', label: 'Communicate' },
  { id: 'work', label: 'Plan & deliver' },
  { id: 'business', label: 'Business' },
  { id: 'knowledge', label: 'Knowledge' },
  { id: 'insights', label: 'Insights' },
  { id: 'people', label: 'People' },
  { id: 'workspace', label: 'Workspace' },
];

export const APPS: AppDef[] = [
  { id: 'chats', name: 'Chats', description: 'Direct messages, groups and your Saved notes', path: '/chats', icon: 'chat', color: 'blue', category: 'communicate', keywords: 'dm messages saved', core: true },
  { id: 'channels', name: 'Channels', description: 'Team and project conversations', path: '/channels', icon: 'hash', color: 'purple', category: 'communicate', keywords: 'chat rooms' },
  { id: 'activities', name: 'Activities', description: 'Mentions, assignments and updates for you', path: '/activities', icon: 'inbox', color: 'gold', category: 'communicate', keywords: 'inbox notifications', core: true },
  { id: 'meetings', name: 'Meetings', description: 'Agendas, notes, recordings and follow-ups', path: '/meetings', icon: 'video', color: 'green', category: 'communicate', keywords: 'calendar calls' },
  { id: 'my-work', name: 'My work', description: 'Your tasks from every project, by day', path: '/my-work', icon: 'check', color: 'orange', category: 'work', keywords: 'tasks todo', core: true },
  { id: 'projects', name: 'Projects', description: 'Boards, lists, timelines and milestones', path: '/projects', icon: 'folder', color: 'sky', category: 'work', keywords: 'kanban gantt timeline' },
  { id: 'goals', name: 'Goals', description: 'Objectives and key results, with live progress', path: '/goals', icon: 'target', color: 'coral', category: 'work', keywords: 'okr objectives', members: true, feature: 'goals' },
  { id: 'requests', name: 'Approvals', description: 'Requests to approve, and what you asked for', path: '/requests', icon: 'inboxCheck', color: 'mint', category: 'work', keywords: 'requests purchase leave expense' },
  { id: 'timesheet', name: 'Timesheet', description: 'Time tracked on tasks this week', path: '/timesheet', icon: 'calendar', color: 'lilac', category: 'work', keywords: 'time tracking hours' },
  { id: 'later', name: 'Later', description: 'Reminders and scheduled messages', path: '/later', icon: 'clock', color: 'gold', category: 'work', keywords: 'reminders snooze scheduled' },
  { id: 'crm', name: 'CRM', description: 'Pipeline, contacts, companies and every conversation with them', path: '/crm', icon: 'target', color: 'blue', category: 'business', keywords: 'sales deals leads customers clients pipeline', members: true },
  { id: 'accounting', name: 'Accounting', description: 'Invoices, payments, expenses and profit', path: '/accounting', icon: 'billing', color: 'green', category: 'business', keywords: 'invoices finance books money expenses profit receivables', role: 'admin' },
  { id: 'social', name: 'Social', description: 'Plan, review and schedule posts for every network', path: '/social', icon: 'megaphone', color: 'coral', category: 'business', keywords: 'social media marketing posts facebook instagram x linkedin tiktok calendar', members: true },
  { id: 'inventory', name: 'Inventory', description: 'Stock levels, purchase orders and suppliers', path: '/inventory', icon: 'board', color: 'gold', category: 'business', keywords: 'stock products warehouse purchasing purchase orders suppliers reorder', members: true },
  { id: 'knowledge', name: 'Knowledge', description: 'Docs, wikis, policies and how-tos', path: '/knowledge', icon: 'book', color: 'green', category: 'knowledge', keywords: 'wiki docs pages' },
  { id: 'files', name: 'Files', description: 'Every file you can open, in one place', path: '/files', icon: 'files', color: 'blue', category: 'knowledge', keywords: 'documents drive uploads' },
  { id: 'boards', name: 'Whiteboards', description: 'Sketch and plan together', path: '/boards', icon: 'whiteboard', color: 'orange', category: 'knowledge', keywords: 'whiteboard canvas' },
  { id: 'decisions', name: 'Decisions', description: 'What was decided, by whom, and why', path: '/decisions', icon: 'gavel', color: 'purple', category: 'knowledge', keywords: 'decision log' },
  { id: 'dashboards', name: 'Dashboards', description: 'Charts of the work you can see', path: '/dashboards', icon: 'chart', color: 'sky', category: 'insights', keywords: 'reports charts analytics', members: true },
  { id: 'workload', name: 'Workload', description: 'Who has room this week', path: '/workload', icon: 'board', color: 'coral', category: 'insights', keywords: 'capacity resourcing', members: true },
  { id: 'hr', name: 'HR', description: 'Leave, payslips, the people who work here, and payroll', path: '/hr', icon: 'users', color: 'lilac', category: 'people', keywords: 'human resources leave vacation holiday payroll salary employees staff', members: true },
  { id: 'directory', name: 'People', description: 'Everyone in the workspace, and its teams', path: '/directory', icon: 'users', color: 'mint', category: 'people', keywords: 'directory teams org members' },
  { id: 'settings', name: 'Settings', description: 'Your profile, notifications and devices', path: '/settings', icon: 'settings', color: 'lilac', category: 'workspace', keywords: 'profile preferences account', core: true },
  { id: 'admin', name: 'Admin', description: 'Members, security, apps and integrations', path: '/admin', icon: 'shield', color: 'purple', category: 'workspace', keywords: 'administration members security', role: 'lead' },
  { id: 'billing', name: 'Billing', description: 'Plan, usage and payments', path: '/admin?tab=billing', icon: 'billing', color: 'green', category: 'workspace', keywords: 'plan subscription invoice', role: 'admin', saas: true },
  { id: 'help', name: 'Help', description: 'Guides and answers', path: '/help', icon: 'help', color: 'sky', category: 'workspace', keywords: 'support docs', core: true },
];

const ROLE_RANK: Record<string, number> = { guest: 0, member: 1, lead: 2, admin: 3, owner: 4 };

/** Whether this person could use an app at all (role, guest access, hosted-only), ignoring the workspace's choices. */
export const allowed = (app: AppDef, me: Me) =>
  !(app.members && me.role === 'guest') && !(app.role && ROLE_RANK[me.role] < ROLE_RANK[app.role]) && !(app.saas && me.mode !== 'saas');

/** Apps this person sees: the ones they may use that the workspace hasn't turned off. */
export function visibleApps(me: Me) {
  const off = new Set(me.workspace.disabled_apps ?? []);
  return APPS.filter((a) => allowed(a, me) && (a.core || !off.has(a.id)));
}

/** Whether the workspace's plan includes what an app needs. */
export const included = (app: AppDef, me: Me) => !app.feature || me.workspace.plan.features.includes(app.feature);

/** Pinned apps when someone hasn't chosen their own. */
const DEFAULT_PINS = ['chats', 'my-work', 'projects', 'activities', 'channels', 'meetings', 'crm', 'accounting', 'social', 'inventory', 'hr', 'knowledge', 'files', 'requests', 'goals', 'dashboards', 'directory'];

export function pinnedApps(me: Me) {
  const visible = visibleApps(me);
  const ids = me.app_pins?.length ? me.app_pins : DEFAULT_PINS;
  return ids.map((id) => visible.find((a) => a.id === id)).filter((a): a is AppDef => !!a);
}

/** The app a page belongs to, for "recently used". */
export function appForPath(pathname: string) {
  if (pathname === '/' || pathname === '/apps') return null;
  if (pathname.startsWith('/tasks/')) return APPS.find((a) => a.id === 'my-work')!;
  if (pathname.startsWith('/people/') || pathname.startsWith('/teams/')) return APPS.find((a) => a.id === 'directory')!;
  // A conversation could be a chat or a channel; it counts as Chats.
  if (pathname.startsWith('/channels/')) return APPS.find((a) => a.id === 'chats')!;
  return APPS.find((a) => !a.path.includes('?') && (pathname === a.path || pathname.startsWith(`${a.path}/`))) ?? null;
}

/** Filter apps by what was typed: name first, then description and keywords. */
export function searchApps(apps: AppDef[], query: string) {
  const q = query.trim().toLowerCase();
  if (!q) return apps;
  const starts = apps.filter((a) => a.name.toLowerCase().startsWith(q));
  const rest = apps.filter((a) => !starts.includes(a) && `${a.name} ${a.description} ${a.keywords ?? ''}`.toLowerCase().includes(q));
  return [...starts, ...rest];
}
