/**
 * Seed a demo workspace through the real HTTP API so the data follows the same
 * validation and permission rules as production use.
 *
 *   npm run seed            # seed server/data/softex.db if it has no users
 *   npm run seed -- --reset # delete the database and uploads first
 */
import { existsSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createApp } from './app.js';
import { addDays, localDay, weekday, zonedToUtc } from './hrtime.js';

const here = dirname(fileURLToPath(import.meta.url));
const dataDir = process.env.SOFTEX_DATA_DIR ?? join(resolve(here, '..'), 'data');
const dbPath = process.env.SOFTEX_DB ?? join(dataDir, 'softex.db');

const databaseUrl = process.env.SOFTEX_DATABASE_URL || undefined;
if (process.argv.includes('--reset')) {
  if (databaseUrl) {
    console.error('--reset only works with the SQLite file. For PostgreSQL, seed an empty database (or a new ?schema=).');
    process.exit(1);
  }
  for (const p of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`, join(dataDir, 'uploads')]) if (existsSync(p)) rmSync(p, { recursive: true, force: true });
}

// On a hosted (SaaS) server the demo workspace starts its Organization trial like any new sign-up.
const mode = process.env.SOFTEX_MODE === 'saas' ? 'saas' : undefined;
const { server, ctx, close } = createApp({ dbPath, databaseUrl, uploadDir: join(dataDir, 'uploads'), mode });
if (await ctx.db.get('SELECT 1 FROM users LIMIT 1')) {
  console.log('Database already has data. Use `npm run seed -- --reset` to start over.');
  await close();
  process.exit(0);
}

await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;

class Client {
  cookie = '';
  async call<T = any>(method: string, path: string, body?: unknown): Promise<T> {
    const res = await fetch(base + path, {
      method,
      headers: { 'Content-Type': 'application/json', cookie: this.cookie },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const setCookie = res.headers.get('set-cookie');
    if (setCookie) this.cookie = setCookie.split(';')[0];
    const data = await res.json();
    if (!res.ok) throw new Error(`${method} ${path} → ${res.status}: ${JSON.stringify(data)}`);
    return data as T;
  }
  post = <T = any>(p: string, b: unknown = {}) => this.call<T>('POST', p, b);
  patch = <T = any>(p: string, b: unknown) => this.call<T>('PATCH', p, b);
  get = <T = any>(p: string) => this.call<T>('GET', p);
}

const PASSWORD = 'softex-demo';
const day = (offset: number) => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);
const at = (dayOffset: number, hour: number, minute = 0) => {
  const d = new Date();
  d.setDate(d.getDate() + dayOffset);
  d.setHours(hour, minute, 0, 0);
  return d.toISOString();
};
const m = (name: string, id: string) => `@[${name}](${id})`;

const alex = new Client();
const me = await alex.post('/auth/register', { name: 'Alex Parker', email: 'alex@acme.test', password: PASSWORD, workspaceName: 'Acme Studio', acceptTerms: true });
// Demo addresses can't receive email, so treat them as confirmed (hosted servers require it before inviting).
await ctx.db.run('UPDATE users SET email_verified_at = COALESCE(email_verified_at, created_at)');
await alex.patch('/me', { title: 'Head of Product', timezone: 'Europe/London', expertise: ['Product strategy', 'Roadmaps'] });

async function addPerson(name: string, email: string, role: string, profile: Record<string, unknown>, extra: Record<string, unknown> = {}) {
  const inv = await alex.post('/admin/invitations', { email, role, ...extra });
  const c = new Client();
  const res = await c.post(`/invitations/${inv.token}/accept`, { name, password: PASSWORD, acceptTerms: true });
  await c.patch('/me', profile);
  return { c, id: res.user.id as string, name };
}

const maya = await addPerson('Maya Singh', 'maya@acme.test', 'lead', { title: 'Brand Lead', timezone: 'Europe/Berlin', expertise: ['Brand', 'Copywriting', 'Figma'] });
const jordan = await addPerson('Jordan Wells', 'jordan@acme.test', 'member', { title: 'Mobile Engineer', timezone: 'America/New_York', expertise: ['React Native', 'TypeScript'] });
const nina = await addPerson('Nina Kaur', 'nina@acme.test', 'member', { title: 'User Researcher', timezone: 'Asia/Kolkata', expertise: ['Interviews', 'Synthesis', 'Accessibility'] });
const leo = await addPerson('Leo Ramos', 'leo@acme.test', 'admin', { title: 'Operations Manager', timezone: 'America/Los_Angeles', expertise: ['Finance', 'Vendors', 'IT'] });

const channels = await alex.get<any[]>('/channels');
const general = channels.find((c) => c.name === 'general');
const announcements = channels.find((c) => c.name === 'announcements');

// Teams
await alex.post('/teams', { name: 'Marketing', description: 'Brand, content and campaigns', memberIds: [maya.id] });
await alex.post('/teams', { name: 'Product', description: 'Product management, design and engineering', memberIds: [jordan.id, nina.id] });
await alex.post('/teams', { name: 'Operations', description: 'People, finance and tools', memberIds: [leo.id] });

// Projects
const brand = await alex.post('/projects', {
  name: 'Brand refresh',
  description: 'Refresh the Acme visual identity and launch messaging ahead of Q4.\n\n**Outcome:** a consistent brand across web, product and sales materials.',
  color: 'purple',
  memberIds: [maya.id, nina.id, jordan.id],
  template: 'product_launch',
  dueDate: day(30),
});
const mobile = await alex.post('/projects', {
  name: 'Mobile app',
  description: 'Ship the first version of the Acme mobile app with offline-friendly task lists.',
  color: 'blue',
  memberIds: [jordan.id, nina.id, maya.id],
  dueDate: day(55),
});
const research = await nina.c.post('/projects', {
  name: 'User research',
  description: 'Continuous discovery: monthly interviews and a shared insight library.',
  color: 'orange',
  memberIds: [me.user.id, maya.id],
});
const leadership = await alex.post('/projects', {
  name: 'Leadership planning',
  description: 'Private planning space for budget and hiring.',
  color: 'gold',
  visibility: 'private',
  memberIds: [leo.id],
  createChannel: true,
});

// Brand tasks
const brandTasks = await alex.get<any[]>(`/tasks?projectId=${brand.id}`);
await alex.patch(`/tasks/${brandTasks[0].id}`, { status: 'done' });
await alex.patch(`/tasks/${brandTasks[1].id}`, { status: 'done', ownerId: nina.id });
await alex.patch(`/tasks/${brandTasks[2].id}`, { status: 'in_progress', ownerId: maya.id, dueDate: day(2) });
const messaging = await alex.patch(`/tasks/${brandTasks[3].id}`, { title: 'Finalize Q4 launch messaging', ownerId: me.user.id, dueDate: day(0), priority: 'high', status: 'in_progress' });
await alex.patch(`/tasks/${brandTasks[4].id}`, { ownerId: maya.id, dueDate: day(12), reviewerId: me.user.id });
await alex.post(`/tasks/${messaging.id}/checklist`, { text: 'Draft headline options' });
await alex.post(`/tasks/${messaging.id}/checklist`, { text: 'Review with Maya' });
await alex.post(`/tasks/${messaging.id}/checklist`, { text: 'Legal sign-off' });
const logo = await maya.c.post('/tasks', { title: 'Export final logo files for web and print', projectId: brand.id, ownerId: maya.id, dueDate: day(-1), priority: 'high' });
await maya.c.post('/tasks', { title: 'Update email templates with new palette', projectId: brand.id, ownerId: jordan.id, dueDate: day(6) });
const guidelines = await maya.c.post('/tasks', {
  title: 'Publish brand guidelines page',
  projectId: brand.id,
  ownerId: maya.id,
  dueDate: day(8),
  status: 'blocked',
});
await maya.c.patch(`/tasks/${guidelines.id}`, { blockedReason: 'Waiting on final logo exports' });
await maya.c.post(`/tasks/${guidelines.id}/dependencies`, { dependsOnId: logo.id });

// Mobile tasks
const nav = await jordan.c.post('/tasks', { title: 'Review mobile navigation prototype', projectId: mobile.id, ownerId: me.user.id, dueDate: day(0), priority: 'medium' });
await jordan.c.post('/tasks', { title: 'Implement offline task sync', projectId: mobile.id, ownerId: jordan.id, dueDate: day(9), status: 'in_progress', priority: 'high' });
await jordan.c.post('/tasks', { title: 'Push notification permissions flow', projectId: mobile.id, ownerId: jordan.id, dueDate: day(14) });
const beta = await jordan.c.post('/tasks', { title: 'Set up beta distribution', projectId: mobile.id, ownerId: leo.id, dueDate: day(-2), status: 'blocked' });
await jordan.c.patch(`/tasks/${beta.id}`, { blockedReason: 'Need a company developer account — see purchase request' });
await jordan.c.post('/tasks', { title: 'Accessibility audit of core screens', projectId: mobile.id, ownerId: nina.id, dueDate: day(20) });
await jordan.c.post(`/projects/${mobile.id}/milestones`, { name: 'Internal beta', dueDate: day(21) });
await jordan.c.post(`/projects/${mobile.id}/milestones`, { name: 'Public launch', dueDate: day(55) });
await alex.patch(`/projects/${mobile.id}`, { health: 'at_risk' });
await jordan.c.post(`/projects/${mobile.id}/updates`, {
  health: 'at_risk',
  body: 'Offline sync is harder than expected — conflict handling needs another week. Beta distribution is blocked on the developer account purchase.',
});
await jordan.c.post(`/projects/${mobile.id}/risks`, { title: 'Offline sync conflicts corrupt local data', impact: 'high', mitigation: 'Server wins by default; add conflict log', ownerId: jordan.id });

// Research tasks
await nina.c.post('/tasks', { title: 'Share research synthesis with the team', projectId: research.id, ownerId: nina.id, dueDate: day(0) });
await nina.c.post('/tasks', { title: 'Recruit 6 participants for October interviews', projectId: research.id, ownerId: nina.id, dueDate: day(5), recurrence: 'monthly' });

// Personal task and private project task
await alex.post('/tasks', { title: 'Prepare 1:1 notes for Maya', dueDate: day(1) });
await alex.post('/tasks', { title: 'Draft 2027 hiring plan', projectId: leadership.id, ownerId: me.user.id, dueDate: day(10) });

// Conversations
const brandChannel = brand.channel_id;
await maya.c.post(`/channels/${brandChannel}/messages`, { body: `Morning! The updated logo direction is in Figma. ${m('Alex Parker', me.user.id)} can you take a look before 2pm?` });
const proposal = await nina.c.post(`/channels/${brandChannel}/messages`, {
  body: 'From the interviews: customers read our current tagline as "enterprise-only". Proposal: lead with **"Work, connected."** instead.',
});
await jordan.c.post(`/channels/${brandChannel}/messages`, { body: '+1, it also fits much better in the app header.', parentId: proposal.id });
await alex.post(`/channels/${brandChannel}/messages`, { body: 'Agreed — let’s go with it and update the launch copy.', parentId: proposal.id });
await alex.post(`/messages/${proposal.id}/reactions`, { emoji: '🎉' });
await maya.c.post(`/messages/${proposal.id}/reactions`, { emoji: '👍' });
await alex.post('/decisions', { title: 'Lead Q4 messaging with “Work, connected.”', rationale: 'Interview feedback showed the old tagline read as enterprise-only.', messageId: proposal.id });
await alex.post(`/messages/${proposal.id}/pin`);
const copyMsg = await maya.c.post(`/channels/${brandChannel}/messages`, { body: 'Someone needs to update the website hero copy with the new line.' });
await alex.post(`/messages/${copyMsg.id}/task`, { ownerId: maya.id, dueDate: day(3) });

await jordan.c.post(`/channels/${mobile.channel_id}/messages`, { body: 'Nav prototype v3 is ready for review — bottom tabs for Home, Inbox, Chats, My work and Search, per the spec.' });
await nina.c.post(`/channels/${mobile.channel_id}/messages`, { body: `${m('Jordan Wells', jordan.id)} the tab labels tested well. One participant missed the search tab, maybe add a label?` });

await leo.c.post(`/channels/${general.id}/messages`, { body: 'Welcome to Küü, everyone 👋 Use **#announcements** for company notices and project channels for day-to-day work.' });
await nina.c.post(`/channels/${general.id}/messages`, { body: 'Lunch & learn on Friday: “What customers told us in September”. Bring questions!' });
await alex.post(`/channels/${announcements.id}/messages`, { body: '**Office closed Monday** for the public holiday. Urgent issues: page Leo via Küü with the *Urgent* flag.' });

const dm = await maya.c.post('/dms', { userIds: [me.user.id] });
await maya.c.post(`/channels/${dm.id}/messages`, { body: 'Do you have 10 minutes after the sync to go through the launch copy?' });

// Meetings
const sync = await alex.post('/meetings', {
  title: 'Weekly product sync',
  startsAt: at(0, 16),
  durationMin: 45,
  projectId: mobile.id,
  participantIds: [jordan.id, nina.id, maya.id],
  agenda: '1. Beta blockers\n2. Offline sync plan\n3. Research highlights',
});
await jordan.c.post(`/meetings/${sync.id}/respond`, { response: 'accepted' });
await maya.c.post('/meetings', {
  title: 'Design critique',
  startsAt: at(1, 14),
  durationMin: 60,
  projectId: brand.id,
  location: 'Studio 2',
  video: false,
  participantIds: [me.user.id, nina.id],
  agenda: 'Logo lockups and colour contrast checks.',
});
const kickoff = await alex.post('/meetings', {
  title: 'Brand refresh kickoff',
  startsAt: at(-3, 10),
  durationMin: 30,
  projectId: brand.id,
  participantIds: [maya.id, nina.id],
  agenda: 'Goals, scope, owners.',
});
await alex.patch(`/meetings/${kickoff.id}`, { notes: '- Scope: web, product, sales deck\n- Maya owns the visual system\n- Nina to bring interview insights' });
await alex.post('/decisions', { title: 'Launch the refreshed brand on the website first', meetingId: kickoff.id });
await alex.post('/tasks', { title: 'Collect current sales deck versions', meetingId: kickoff.id, projectId: brand.id, ownerId: nina.id, dueDate: day(4) });
await alex.post(`/meetings/${kickoff.id}/end`);

// Knowledge
await leo.c.post('/pages', {
  title: 'Travel and expense policy',
  status: 'approved',
  reviewDate: day(90),
  body: `# Travel and expense policy

Applies to all employees and contractors travelling on Acme business.

## Booking
- Book **economy** for flights under 6 hours.
- Use the company travel account; personal bookings need prior approval.

## Expenses
1. Submit receipts within 30 days.
2. Meals up to the local daily allowance are reimbursed.
3. Anything over £500 needs an approval request in Küü (**Requests → Purchase**).

> Questions? Ask the page owner from the button above.`,
});
await alex.post('/pages', {
  title: 'How we use Küü',
  status: 'approved',
  reviewDate: day(-2),
  body: `# How we use Küü

- **Channels** for team and project discussion; **Chats** for quick 1:1s.
- Every task has **one owner** and a due date.
- Record decisions where they happen: message menu → *Record decision*.
- Post a project status update every Friday.
- Use focus time freely — urgent messages still get through.`,
});
await nina.c.post('/pages', {
  title: 'September interview insights',
  projectId: research.id,
  body: '## Top themes\n\n1. Customers want fewer tools, not more features.\n2. Search is the #1 frustration in current tools.\n3. Managers want status without meetings.',
});

// Requests, check-ins, onboarding
await jordan.c.post('/requests', { kind: 'purchase', title: 'Apple developer account (£79/yr)', details: 'Needed for beta distribution of the mobile app.', approverId: me.user.id });
await nina.c.post('/checkins', { projectId: research.id, done: 'Finished synthesis for 8 interviews', next: 'Share highlights at the sync', blockers: '' });
await jordan.c.post('/checkins', { projectId: mobile.id, done: 'Nav prototype v3', next: 'Offline sync conflict handling', blockers: 'Developer account for beta builds' });
for (const item of [
  { title: 'Complete your profile', description: 'Add your title, time zone and expertise so people can find you.', link: '/settings' },
  { title: 'Read “How we use Küü”', description: 'Our working agreements in five bullet points.', link: '/knowledge' },
  { title: 'Turn on multifactor authentication', description: 'Settings → Security.', link: '/settings?tab=security' },
  { title: 'Say hello in #general', link: `/channels/${general.id}` },
]) {
  await alex.post('/onboarding/items', item);
}

// Goals, a dashboard and a whiteboard, so every part of the product has something to show.
const launchGoal = await alex.post('/goals', {
  title: 'Launch the refreshed brand and the mobile beta',
  description: 'The two bets for this quarter: a consistent brand everywhere, and real customers using the app.',
  dueDate: day(60),
  projectIds: [brand.id, mobile.id],
});
await alex.post(`/goals/${launchGoal.id}/key-results`, { title: 'Brand refresh work completed', kind: 'tasks', projectId: brand.id });
await alex.post(`/goals/${launchGoal.id}/key-results`, { title: 'Beta testers signed up', startValue: 0, targetValue: 200, currentValue: 64, unit: 'people' });
const researchGoal = await alex.post('/goals', { title: 'Understand what customers need next', parentId: launchGoal.id, ownerId: nina.id, dueDate: day(30), projectIds: [research.id] });
await alex.post(`/goals/${researchGoal.id}/key-results`, { title: 'Customer interviews completed', startValue: 0, targetValue: 12, currentValue: 8, unit: 'interviews' });
await alex.post('/dashboards', { name: 'Leadership overview', description: 'Open work, overdue tasks and progress across every project.' });
await maya.c.post('/boards', { title: 'Q4 launch brainstorm', projectId: brand.id });

// Business apps: a sales pipeline, the books, and a content calendar.
const northwind = await alex.post('/crm/companies', { name: 'Northwind Traders', industry: 'Retail', website: 'https://northwind.example', phone: '+231 77 000 0101', address: 'Broad Street, Monrovia' });
const lonestar = await alex.post('/crm/companies', { name: 'Lonestar Logistics', industry: 'Transport', address: 'Freeport of Monrovia' });
const harbor = await alex.post('/crm/companies', { name: 'Harbor Health Clinic', industry: 'Healthcare' });
const casey = await alex.post('/crm/contacts', { name: 'Casey Morgan', title: 'Marketing Director', email: 'casey@northwind.example', companyId: northwind.id });
const kemah = await alex.post('/crm/contacts', { name: 'Kemah Tarr', title: 'Operations Manager', email: 'kemah@lonestar.example', phone: '+231 88 555 0142', companyId: lonestar.id });
await alex.post('/crm/contacts', { name: 'Dr. Ama Sirleaf', title: 'Director', email: 'ama@harbor.example', companyId: harbor.id });
const rebrand = await alex.post('/crm/deals', { title: 'Northwind brand refresh', contactId: casey.id, valueCents: 1_850_000, stage: 'proposal', expectedClose: day(9) });
await alex.post('/crm/deals', { title: 'Fleet tracking app', contactId: kemah.id, valueCents: 4_200_000, stage: 'negotiation', expectedClose: day(4) });
await alex.post('/crm/deals', { title: 'Patient booking site', companyId: harbor.id, valueCents: 950_000, stage: 'qualified', expectedClose: day(25) });
await alex.post('/crm/deals', { title: 'Lonestar driver training videos', companyId: lonestar.id, valueCents: 600_000, stage: 'lead' });
await alex.post('/crm/deals', { title: 'Northwind holiday campaign', companyId: northwind.id, valueCents: 1_200_000, stage: 'won' });
await alex.post('/crm/activities', { dealId: rebrand.id, kind: 'meeting', body: 'Walked Casey through the moodboards. They want a second option with warmer colours.' });
await alex.post('/crm/activities', { dealId: rebrand.id, kind: 'email', body: 'Sent the revised proposal with two design directions.' });

await alex.patch('/accounting/settings', { invoiceFooter: 'Pay by bank transfer to Acme Studio, Ecobank Liberia 0011-2233-44, or Orange Money 0770 000 000.\nThank you for your business!' });
const deposit = await alex.post('/accounting/invoices', {
  companyId: northwind.id,
  issueDate: day(-20),
  dueDate: day(10),
  taxPercent: 10,
  notes: 'Deposit for the holiday campaign.',
  lines: [{ description: 'Campaign concept and strategy', quantity: 1, unitCents: 400_000 }, { description: 'Social media assets (set of 12)', quantity: 12, unitCents: 25_000 }],
});
await alex.patch(`/accounting/invoices/${deposit.id}`, { status: 'sent' });
await alex.post(`/accounting/invoices/${deposit.id}/payments`, { amountCents: 300_000, paidOn: day(-5), method: 'Bank transfer' });
const late = await alex.post('/accounting/invoices', { companyId: lonestar.id, issueDate: day(-45), dueDate: day(-15), lines: [{ description: 'Discovery workshop', quantity: 2, unitCents: 150_000 }] });
await alex.patch(`/accounting/invoices/${late.id}`, { status: 'sent' });
const paid = await alex.post('/accounting/invoices', { companyId: harbor.id, issueDate: day(-60), dueDate: day(-30), lines: [{ description: 'Website audit', quantity: 1, unitCents: 220_000 }] });
await alex.patch(`/accounting/invoices/${paid.id}`, { status: 'sent' });
await alex.post(`/accounting/invoices/${paid.id}/payments`, { amountCents: 220_000, paidOn: day(-32), method: 'Orange Money' });
for (const [d, vendor, category, cents] of [[-28, 'Landlord', 'Rent', 180_000], [-21, 'Liberia Electricity Corporation', 'Utilities', 32_000], [-14, 'Figma', 'Software', 7_500], [-6, 'Monrovia Print Shop', 'Marketing', 45_000]] as const) {
  await alex.post('/accounting/expenses', { spentOn: day(d), vendor, category, amountCents: cents });
}

const fb = await alex.post('/social/accounts', { network: 'facebook', handle: 'Acme Studio' });
const ig = await alex.post('/social/accounts', { network: 'instagram', handle: '@acmestudio' });
const li = await alex.post('/social/accounts', { network: 'linkedin', handle: 'Acme Studio' });
const postAt = (days: number, hour: number) => {
  const d = new Date(Date.now() + days * 86_400_000);
  d.setUTCHours(hour, 0, 0, 0);
  return d.toISOString();
};
const teaser = await maya.c.post('/social/posts', { body: 'Something new is coming to Acme Studio next week 👀 #rebrand', accountIds: [ig.id, fb.id], campaign: 'Rebrand', scheduledAt: postAt(2, 10) });
await maya.c.post(`/social/posts/${teaser.id}/submit`, { approverId: me.user.id });
await maya.c.post('/social/posts', { body: 'We’re hiring a product designer in Monrovia. Know someone great? Tell them about us.', accountIds: [li.id], campaign: 'Hiring', scheduledAt: postAt(5, 9) });
await maya.c.post('/social/posts', { body: 'Behind the scenes: our team’s Friday design critique.', accountIds: [ig.id] });

// HR: everyone on staff (one without a Küü account), a leave request waiting for Maya, and this month's payroll draft.
const ledger = (name: string, userId: string | null, extra: Record<string, unknown>) => alex.post('/hr/employees', { name, userId, ...extra });
const hrAlex = await ledger('Alex Parker', me.user.id, { jobTitle: 'Founder & CEO', department: 'Leadership', salaryCents: 450_000, startDate: day(-900) });
const hrMaya = await ledger('Maya Singh', maya.id, { jobTitle: 'Brand Lead', department: 'Design', managerId: hrAlex.id, salaryCents: 320_000, startDate: day(-600), paymentDetails: 'Ecobank 0011-5566-77' });
await ledger('Leo Ramos', leo.id, { jobTitle: 'Operations Manager', department: 'Operations', managerId: hrAlex.id, salaryCents: 300_000, startDate: day(-500) });
await ledger('Jordan Wells', jordan.id, { jobTitle: 'Product Designer', department: 'Design', managerId: hrMaya.id, salaryCents: 260_000, startDate: day(-300) });
await ledger('Nina Kaur', nina.id, { jobTitle: 'User Researcher', department: 'Research', managerId: hrMaya.id, salaryCents: 240_000, startDate: day(-200) });
const hrLeo = (await alex.get<any[]>('/hr/employees')).find((e) => e.name === 'Leo Ramos');
const hrJoseph = await ledger('Joseph Flomo', null, { jobTitle: 'Driver', department: 'Operations', managerId: hrLeo.id, employmentType: 'part_time', payType: 'hourly', hourlyRateCents: 450, startDate: day(-120), phone: '+231 77 123 4567', paymentDetails: 'Orange Money 0770 123 456', scheduleStart: '07:00', scheduleEnd: '13:00', workDays: [1, 2, 3, 4, 5, 6], kioskPin: '4826' });
await ledger('Esther Kollie', null, { jobTitle: 'Office Cleaner', department: 'Operations', managerId: hrLeo.id, employmentType: 'part_time', salaryCents: 60_000, startDate: day(-90), scheduleStart: '06:00', scheduleEnd: '12:00', kioskPin: '3917' });

// Time and attendance: the office clock, Liberia's public holidays, and two weeks of clocking in and out.
await alex.patch('/hr/settings', { timezone: 'Africa/Monrovia', graceMinutes: 10 });
const year = new Date().getUTCFullYear();
for (const [md, name] of [['01-01', 'New Year’s Day'], ['02-11', 'Armed Forces Day'], ['03-12', 'Decoration Day'], ['03-15', 'J. J. Roberts’ Birthday'], ['04-10', 'Fast and Prayer Day'], ['05-14', 'National Unification Day'], ['07-26', 'Independence Day'], ['08-24', 'Flag Day'], ['11-06', 'Thanksgiving Day'], ['11-29', 'President Tubman’s Birthday'], ['12-25', 'Christmas Day']] as const) {
  await alex.post('/hr/holidays', { date: `${year}-${md}`, name });
}
{
  const tz = 'Africa/Monrovia';
  const today = localDay(Date.now(), tz);
  const holidays = new Set((await alex.get<{ date: string }[]>(`/hr/holidays?year=${year}`)).map((h) => h.date));
  const staff = (await ctx.db.all("SELECT * FROM employees WHERE workspace_id = (SELECT id FROM workspaces WHERE name = 'Acme Studio')")) as Record<string, string>[];
  let seed = 7;
  const jitter = (spread: number) => ((seed = (seed * 9301 + 49297) % 233280) / 233280) * spread;
  const hhmm = (minutes: number) => `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(Math.round(minutes) % 60).padStart(2, '0')}`;
  const toMin = (t: string) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3, 5));
  const at = (d: string, minutes: number) => zonedToUtc(d, hhmm(minutes), tz);
  const add = (e: Record<string, string>, d: string, inAt: string, outAt: string | null, source = 'self', note = '') =>
    ctx.db.insert('attendance', { id: crypto.randomUUID(), workspace_id: e.workspace_id, employee_id: e.id, work_date: d, clock_in: inAt, clock_out: outAt, source, note, created_at: inAt, updated_at: outAt ?? inAt });
  // Joseph took a day of annual leave a few days ago (paid at his scheduled hours, since he's hourly).
  const joseph = staff.find((x) => x.name === 'Joseph Flomo')!;
  const josephDays = joseph.work_days.split(',').map(Number);
  let josephLeave = '';
  for (let back = 2; back <= 7 && !josephLeave; back++) {
    const d = addDays(today, -back);
    if (josephDays.includes(weekday(d)) && !holidays.has(d)) josephLeave = d;
  }
  for (const e of staff) {
    const days = e.work_days.split(',').map(Number);
    const start = toMin(e.schedule_start);
    const end = toMin(e.schedule_end);
    for (let back = 14; back >= 0; back--) {
      const d = addDays(today, -back);
      if (!days.includes(weekday(d)) || holidays.has(d) || (e.start_date && e.start_date > d)) continue;
      if (e.id === joseph.id && d === josephLeave) continue;
      // Mostly on time, now and then late; a lunch break for full days.
      const lateDay = jitter(1) < 0.18;
      const inMin = start - 12 + jitter(lateDay ? 50 : 20);
      // Joseph, the driver, usually works past his hours: that's overtime for Leo or an admin to approve.
      const outMin = e.id === joseph.id ? end + 25 + jitter(60) : end - 5 + jitter(70);
      const inAt = at(d, inMin);
      if (Date.parse(inAt) > Date.now()) continue;
      const source = e.user_id ? 'self' : 'kiosk';
      if (back === 0) {
        // Today: Jordan is at a client meeting off-site; anyone whose day is over has gone home (except Leo, working late).
        if (e.name === 'Jordan Wells') continue;
        const outAt = at(d, outMin);
        await add(e, d, inAt, Date.parse(outAt) < Date.now() && e.name !== 'Leo Ramos' ? outAt : null, source);
        continue;
      }
      if (back === 1 && e.name === 'Leo Ramos') {
        await add(e, d, inAt, null, source); // forgot to clock out yesterday
        continue;
      }
      if (end - start >= 7 * 60) {
        await add(e, d, inAt, at(d, start + 4 * 60 - 10 + jitter(30)), source);
        await add(e, d, at(d, start + 5 * 60 - 15 + jitter(20)), at(d, outMin), source);
      } else await add(e, d, inAt, at(d, outMin), source);
    }
  }
  await alex.post('/hr/leave', { employeeId: hrJoseph.id, kind: 'annual', startDate: josephLeave, endDate: josephLeave, reason: 'Family wedding' });
  // Everyone gets a kiosk PIN so the shared-device kiosk works in the demo.
  for (const [name, pin] of [['Alex Parker', '4071'], ['Maya Singh', '5193'], ['Leo Ramos', '6482'], ['Jordan Wells', '7305'], ['Nina Kaur', '8264']]) {
    const e = staff.find((x) => x.name === name);
    if (e) await alex.patch(`/hr/employees/${e.id}`, { kioskPin: pin });
  }
}
// Joseph's overtime from more than a week ago has been decided (one evening turned down); the rest waits for approval.
{
  const t = new Date().toISOString().slice(0, 10);
  const from = new Date(Date.now() - 40 * 86_400_000).toISOString().slice(0, 10);
  const days = (await alex.get<{ rows: { date: string; employee: { id: string } }[] }>(`/hr/overtime?from=${from}&to=${t}`)).rows.filter((r) => r.employee.id === hrJoseph.id && r.date < new Date(Date.now() - 7 * 86_400_000).toISOString().slice(0, 10));
  const [declined, ...approved] = days;
  if (declined) await alex.post('/hr/overtime/decisions', { decision: 'decline', items: [{ employeeId: hrJoseph.id, date: declined.date }], note: 'Not agreed in advance' });
  if (approved.length) await alex.post('/hr/overtime/decisions', { decision: 'approve', items: approved.map((r) => ({ employeeId: hrJoseph.id, date: r.date })), note: 'Deliveries ran late' });
}
// Annual leave grows with years of service, and everyone on staff follows the policy.
await alex.patch('/hr/settings', { leaveTiers: [{ fromYear: 1, days: 14 }, { fromYear: 2, days: 16 }, { fromYear: 3, days: 18 }, { fromYear: 5, days: 21 }], applyPolicyToEveryone: true });
// This month's payroll draft, made after the attendance above so Joseph's hours are paid.
await alex.post('/hr/payroll', { period: new Date().toISOString().slice(0, 7) });
const leaveStart = (() => {
  const d = new Date(Date.now() + 21 * 86_400_000);
  d.setUTCDate(d.getUTCDate() + ((8 - d.getUTCDay()) % 7));
  return d.toISOString().slice(0, 10);
})();
await nina.c.post('/hr/leave', { kind: 'annual', startDate: leaveStart, endDate: new Date(Date.parse(`${leaveStart}T00:00:00Z`) + 4 * 86_400_000).toISOString().slice(0, 10), reason: 'Visiting family in Gbarnga' });

// Inventory: what the studio keeps in stock, a supplier, and an order on its way.
const supply = await alex.post('/inventory/suppliers', { name: 'Monrovia Office Supply', contactName: 'Patience Doe', email: 'sales@mos.example', phone: '+231 88 600 0700' });
const paper = await alex.post('/inventory/products', { name: 'A4 paper', sku: 'PAP-A4', unit: 'ream', category: 'Office', costCents: 450, priceCents: 0, reorderLevel: 10, quantity: 6 });
const toner = await alex.post('/inventory/products', { name: 'Printer toner', sku: 'TON-01', unit: 'cartridge', category: 'Office', costCents: 6_500, reorderLevel: 2, quantity: 5 });
await alex.post('/inventory/products', { name: 'Branded tote bags', sku: 'MER-TOTE', unit: 'each', category: 'Merchandise', costCents: 350, priceCents: 1_200, reorderLevel: 25, quantity: 140 });
await alex.post('/inventory/products', { name: 'Sticker sheets', sku: 'MER-STK', unit: 'sheet', category: 'Merchandise', costCents: 40, priceCents: 150, reorderLevel: 100, quantity: 420 });
const restock = await alex.post('/inventory/orders', { supplierId: supply.id, expectedOn: day(3), lines: [{ productId: paper.id, quantity: 40, unitCostCents: 450 }, { productId: toner.id, quantity: 3, unitCostCents: 6_500 }] });
await alex.post(`/inventory/orders/${restock.id}/status`, { status: 'ordered' });

// A guest from a client, limited to one channel.
const client = await alex.post('/channels', { name: 'client-northwind', kind: 'private', topic: 'Shared with Northwind (external guest)', memberIds: [maya.id] });
await addPerson('Casey Morgan', 'casey@northwind.test', 'guest', { title: 'Marketing Director, Northwind' }, { channelIds: [client.id], guestDays: 45 });

await new Promise((r) => setTimeout(r, 50));
await ctx.db.run('UPDATE users SET email_verified_at = COALESCE(email_verified_at, created_at)');
await close();
console.log(`
Seeded the “Acme Studio” demo workspace.

Sign in with any of these accounts (password: ${PASSWORD}):
  alex@acme.test    Owner
  leo@acme.test     Admin
  maya@acme.test    Team lead
  jordan@acme.test  Member
  nina@acme.test    Member
  casey@northwind.test  Guest (sees only #client-northwind)

HR kiosk PINs (/hr/kiosk): Alex 4071, Maya 5193, Leo 6482, Jordan 7305, Nina 8264, Joseph Flomo 4826 and Esther Kollie 3917 (no accounts)
`);
