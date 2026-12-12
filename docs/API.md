# Küü API and webhooks

Küü has a JSON REST API under `/api`. The web app uses the same API, so anything you can do in the app you can script.

## Authentication

Create a **personal API token** in *Settings → API tokens*. Send it as a bearer token:

```bash
curl -H "Authorization: Bearer sx_…" https://softex.example.com/api/my-work
```

- A token acts **as you**, with exactly your permissions. It can never see private channels, projects or files that you can't see.
- Read-only tokens can only make `GET` requests. Read-and-write tokens can also create and update records.
- Tokens can't manage your account (`/api/me/*`) or integrations (`/api/integrations/*`).
- The limit is 600 requests per minute per token. Revoke a token at any time. Revoked, expired and deactivated users' tokens stop working immediately.

Errors use standard HTTP status codes with a JSON body: `{"error": "message", "details": …}`.

### The phone apps

The iOS and Android apps use the same endpoints as the web app, but they don't use cookies:

- A request with the header `X-Kuu-Client: mobile` that signs someone in (`/api/auth/login`, `/api/auth/register`, accepting an invitation…) also gets the session token back in the `X-Kuu-Session` response header.
- The app keeps that token in the phone's secure storage and sends it as `Authorization: Bearer <token>`, on the WebSocket too. It is an ordinary session: it appears under *Where you're signed in*, and signing out or deactivation ends it.
- **Single sign-on:**
  1. The app opens `GET /api/auth/sso/start?email=…&client=mobile&challenge=<S256 PKCE challenge>` in the system browser.
  2. After the identity provider, the server redirects to `kuu://sso?code=…` (or `?error=…`).
  3. The app swaps the code at `POST /api/auth/mobile/exchange` with `{ code, verifier }` for `{ token }`.
  4. Codes can be used once and expire after 5 minutes.

## Common endpoints

| Method & path | Purpose |
| --- | --- |
| `GET /api/me` | Your profile, workspace and role |
| `GET /api/home` | Today's focus, blocked work, meetings, mentions, decisions, recent changes |
| `GET /api/my-work` | Your tasks grouped into overdue, today, upcoming, blocked, review and later |
| `GET /api/search?q=…&type=all\|messages\|tasks\|pages\|files\|projects\|decisions\|meetings\|people` | Permission-aware search, including text inside uploaded files. Filters: `from`, `channelId`, `after`, `before`, `hasFile`, `limit`. Messages also match a forwarded copy's original text, include a `snippet`, and page with `offset` (the answer then includes `messages_has_more`); your Saved is searchable only by you |
| `GET /api/projects` · `POST /api/projects` · `GET/PATCH /api/projects/:id` | Projects |
| `GET /api/tasks?projectId=…` · `POST /api/tasks` · `GET/PATCH/DELETE /api/tasks/:id` | Tasks (`title`, `projectId`, `ownerId`, `teamId`, `dueDate` as YYYY-MM-DD, `priority`, `status`). A task given to a team (`teamId`, no `ownerId`) is told to everyone on it and visible to them; any of them can take it by setting `ownerId` |
| `POST /api/tasks/:id/comments` · `POST /api/tasks/:id/checklist` | Task comments and checklist items |
| `GET /api/channels` · `GET /api/channels/:id/messages` · `POST /api/channels/:id/messages` | Channels and messages (`body`, optional `parentId` for thread replies) |
| `POST /api/messages/:id/task` · `POST /api/decisions` | Turn a message into a task, or record a decision |
| `GET /api/pages` · `POST /api/pages` · `GET/PATCH /api/pages/:id` | Knowledge pages (Markdown `body`) |
| `GET /api/files` · `POST /api/files` (multipart `file`) · `GET /api/files/:id/download` | Files. The list holds every file you can open, each with `place` (the chat, channel, project, task or team it lives in); narrow it with `channelId`, `projectId` or `teamId`. Upload with `teamId` to share a file with a team you are on |
| `GET /api/channels/:id/overview` | A channel's details: who created it, tasks made from its messages (and its project's open tasks), its meetings, and file and pin counts |
| `GET /api/meetings?range=upcoming\|past` · `POST /api/meetings` · `GET /api/meetings/:id/ics` | Meetings and calendar invites |
| `GET /api/people` · `GET /api/teams` | Directory (`is_member` says whether you are on a team) |
| `GET /api/teams/:id` · `GET /api/teams/:id/inbox` | A team's members, channels and projects; and its shared inbox: open tasks given to the team (unclaimed first), messages that mention it in the last 30 days (`@[Name](team:<id>)`, which also notifies its members), and new files shared with it or in its channels. Channels created with `teamId` include everyone on the team, also people who join later |
| `GET /api/notifications` | Inbox. Unread updates about the same chat, task or meeting come as one row (the newest) with `group_count`; `group_key` says what it is about, and `unread` counts these groups |
| `POST /api/notifications/clear` | Delete your read notifications (unread ones stay) |
| `POST /api/notifications/:id/read` · `POST /api/notifications/read-group` (`{ group: "/tasks/<id>" }`) | Mark a row read (which reads its whole group), or everything about one thing. Reading a channel (`POST /api/channels/:id/read`) or writing in it also reads its notifications |
| `GET /api/export` | Everything you can access, as JSON |
| `GET /api/workload?weeks=4&projectId=…&teamId=…` | Open tasks per person per due week |
| `GET/POST /api/projects/:id/automations` · `PATCH/DELETE /api/automations/:id` · `GET /api/automations/:id/runs` | Project automations and their run log |
| `GET/POST /api/reminders` · `DELETE /api/reminders/:id` | Your reminders (`remindAt` ISO time, optional `note`, `messageId` or `taskId`) |
| `GET /api/scheduled-messages` · `POST /api/channels/:id/scheduled-messages` · `PATCH/DELETE /api/scheduled-messages/:id` | Messages to send later (`body`, `sendAt`, optional `parentId`) |
| `POST /api/ai/ask` | Ask a question and get an answer with cited sources (when AI is enabled) |
| `GET /api/admin/insights` | Workspace success measures (leads and admins) |
| `GET /api/public/plans` | Plans and prices (no sign-in needed) |
| `GET /api/billing` · `POST /api/billing/payments` · `DELETE /api/billing/payments/:id` | Current plan, usage and payments; submit a mobile money or bank payment for confirmation (admins, SaaS mode) |
| `DELETE /api/admin/workspace` | Permanently delete the workspace (owner; `password`, `confirmName`, and `code` when MFA is on) |
| `DELETE /api/me` | Delete your own account (`password`, and `code` when MFA is on) |
| `POST /api/projects/:id/import/tasks` | Import tasks from CSV text (`csv`; `dryRun: true` previews without saving). Recognises columns such as Title/Name, Description, Status/List, Priority, Due date, Start date, Assignee (email or name) and Estimate; up to 500 rows |
| `GET/POST /api/labels` · `PATCH/DELETE /api/labels/:id` · `PUT /api/tasks/:id/labels` | Workspace labels (`name`, `color`) and a task's labels (`labelIds`). Filter tasks with `GET /api/tasks?labelId=…` |
| `GET/POST /api/projects/:id/fields` · `PATCH/DELETE /api/fields/:id` · `PUT /api/tasks/:id/fields/:fieldId` | Custom fields per project (`text`, `number`, `date`, `select` with `options`, `person`, `checkbox`, `url`) and a task's value (`value`; `null` clears it). Tasks include `labels`, `fields` and `time_minutes` |
| `GET /api/tasks/:id/time` · `POST /api/tasks/:id/time/start` · `POST /api/time/stop` · `POST /api/tasks/:id/time` · `DELETE /api/time/:id` | Time tracking: one running timer per person, or manual entries (`minutes`, optional `date` and `note`) |
| `GET /api/time/me?week=YYYY-MM-DD` · `GET /api/projects/:id/time` | Your weekly timesheet; a project's time by person and by task |
| `GET/POST /api/goals` · `GET/PATCH/DELETE /api/goals/:id` · `POST /api/goals/:id/key-results` · `PATCH/DELETE /api/key-results/:id` | Goals (`title`, `ownerId`, `dueDate`, `parentId`, `projectIds`, `status`) and key results measured by a number (`startValue`, `targetValue`, `currentValue`, `unit`) or by tasks done in a project (`kind: "tasks"`, `projectId`). Not available to guests |
| `GET/POST /api/projects/:id/forms` · `GET/PATCH/DELETE /api/forms/:id` · `POST /api/forms/:id/responses` | Intake forms: `questions` (`id`, `label`, `type`, `required`, `options`, and `maps` to `title`, `description`, `due_date`, `priority` or a custom field id). Each response becomes a task |
| `GET/POST /api/public/forms/:token` | Public form (no sign-in): `answers`, optional `name` and `email`. Rate limited |
| `GET/POST /api/pages/:id/comments` · `PATCH/DELETE /api/page-comments/:id` | Page comments with @mentions; `resolved: true/false` |
| `POST /api/pages/:id/publish` · `GET /api/public/pages/:token` | Publish a page as a read-only web link (`public`, `newLink`); read it without signing in. Pages also take `parentId` (nesting) and `icon` |
| `GET /api/apps/status` | What's waiting for you in each app, for the launcher: `activities`, `chats`, `channels` (mentions), `overdue`, `due_today`, `approvals`, `meetings` (next 24 hours), `reviews`, `timer` |
| `PUT /api/me/apps` | Your pinned apps in the launcher, in order (`pins`: app ids, or `null` for the default set). `GET /api/me` returns them as `app_pins` |
| `PATCH /api/admin/apps` | Which apps the workspace uses (admins; `disabled`: app ids). Turned-off apps leave everyone's launcher, sidebar and search; nothing is deleted. CRM, Accounting and Social also refuse requests while turned off. Core apps (Home, Chats, Activities, My work, Settings, Help) stay on. `GET /api/me` returns them as `workspace.disabled_apps` |
| `GET /api/crm/summary` · `GET/POST /api/crm/deals` · `GET/PATCH/DELETE /api/crm/deals/:id` | CRM pipeline (members, not guests). Deals: `title`, `stage` (`lead`, `qualified`, `proposal`, `negotiation`, `won`, `lost`), `valueCents`, `companyId`, `contactId`, `ownerId`, `expectedClose`, `lostReason`. Stage changes are logged; the summary has open value, a weighted forecast and won/lost this month |
| `GET/POST /api/crm/companies` · `GET/PATCH/DELETE /api/crm/companies/:id` · `GET/POST /api/crm/contacts` · `GET/PATCH/DELETE /api/crm/contacts/:id` · `POST /api/crm/activities` | Companies (`name`, `industry`, `website`, `phone`, `address`, `notes`), contacts (`name`, `email`, `phone`, `title`, `companyId`), and calls, emails, meetings and notes on a deal, contact or company (`kind`, `body`). Deleting is for the creator, the owner or an admin |
| `GET /api/accounting/summary?year=` · `GET/PATCH /api/accounting/settings` · `GET /api/accounting/export.csv?year=` | Accounting (admins and owners only). Money in, money out and profit by month; receivables and their age; expenses by category; the workspace `currency` and `invoiceFooter`; a CSV of invoices, payments and expenses for the accountant |
| `GET/POST /api/accounting/invoices` · `GET/PATCH/DELETE /api/accounting/invoices/:id` · `POST /api/accounting/invoices/:id/payments` · `DELETE …/payments/:paymentId` | Invoices numbered INV-0001…, for a CRM company or contact or a typed name, with `lines` (`description`, `quantity`, `unitCents`), `taxPercent`, `issueDate`, `dueDate`. Status `draft` → `sent` → `paid` (or `void`); `state` adds `overdue` and `partly_paid`. Payments can't exceed what's owed; invoices with payments can't be edited; only drafts can be deleted |
| `GET/POST /api/accounting/expenses` · `PATCH/DELETE /api/accounting/expenses/:id` | Expenses (`spentOn`, `vendor`, `category`, `description`, `amountCents`, optional `projectId`, `fileId`) |
| `GET/POST/DELETE /api/social/accounts` · `GET/POST /api/social/posts` · `PATCH/DELETE /api/social/posts/:id` | Social media planning (members, not guests; leads and admins manage accounts). Posts: `body`, `accountIds`, `campaign`, `scheduledAt`; each network's length limit is checked. Küü doesn't post to networks itself |
| `POST /api/social/posts/:id/submit` · `/review` · `/published` · `/duplicate` | Ask someone to review a post (`approverId`), approve it or ask for changes (`approve`, `note`; not your own post), record it as published (`url`), or start a new draft from it. Approved posts remind their writer and reviewer when their time comes |
| `GET /api/hr/me` · `GET/POST /api/hr/employees` · `GET/PATCH/DELETE /api/hr/employees/:id` | HR (members, not guests). Employees may be linked to a Küü account (`userId`) and have a `managerId`, `salaryCents` (monthly), `annualLeaveDays`, `leaveFollowsPolicy`, `paymentDetails`. Each employee carries `leave_allowance` (this year's annual leave: from the leave policy by `service_year` when `leave_follows_policy`, otherwise their own `annual_leave_days`). New people follow the policy when there is one. Only admins add or change people; pay and personal details are shown only to admins and to the person themselves |
| `GET/POST /api/hr/leave` · `POST /api/hr/leave/:id/decision` · `GET /api/hr/away` | Leave: ask for your own (`kind`, `startDate`, `endDate`; working days are counted, overlaps and going over the annual allowance are refused), or admins book it for anyone. The person's manager (or an admin) approves or declines; the person can cancel. `away` lists approved leave as names and dates only |
| `GET/POST /api/hr/clock` · `PUT /api/hr/me/pin` | Time and attendance for yourself: your status, live hours today and this week, and lateness against your schedule (`scheduleStart`, `scheduleEnd`, `workDays` on the employee). `POST {action: 'in'\|'out', note}` clocks in or out; a clock-in left open from an earlier day is closed at that day's scheduled end. Set your own 4–8 digit kiosk PIN (stored hashed; guessable PINs like 1234 are refused) |
| `GET /api/hr/kiosk/roster` · `POST /api/hr/kiosk/punch` · `POST /api/hr/kiosk/unlock` | A shared kiosk device, opened by a lead or admin. Staff (with or without an account) clock in or out with `employeeId` and `pin`; five wrong PINs lock that person out for 15 minutes. Leaving kiosk mode takes the opener's own PIN |
| `GET /api/hr/attendance?date=` · `GET /api/hr/attendance/report?month=&employeeId=&format=csv` · `GET /api/hr/attendance/sessions` | The daily register (admins: everyone; managers: their team): who is in, late, absent, on leave, and missed clock-outs. The monthly report gives days present, late, absent and on leave, hours, overtime and a status for every day, as JSON or CSV. People can see their own month |
| `POST /api/hr/attendance` · `PATCH/DELETE /api/hr/attendance/:id` | Corrections by an admin or the person's manager (not their own): `date`, `start`, `end` (HH:MM on the office clock; an end before the start runs past midnight; `null` while still at work) and a required `note`. Overlaps are refused; every change is audited and the person is told |
| `GET/POST /api/hr/holidays` · `DELETE /api/hr/holidays/:id` · `GET/PATCH /api/hr/settings` · `GET /api/hr/leave/days` | Public holidays (admins change them), which aren't counted as leave or absence. HR settings: the office `timezone`, lateness `graceMinutes` and `overtimePercent` for hourly pay; the leave policy by years of service, `leaveTiers: [{fromYear, days}]` (must start at year 1; the last step carries on; `null` turns it off), `prorateFirstYear`, and `applyPolicyToEveryone` to move current staff onto it; and paid time off for hourly staff, `paidLeaveKinds` (any of annual, sick, parental, other) and `payHolidays`; overtime approval for hourly staff, `overtimeApproval` (on by default) and `declinedOvertime` (`'regular'`: turned-down overtime is paid at the normal rate, or `'unpaid'`). The service year is counted from the start date: the calendar year someone starts is year 1. `leave/days?start=&end=` says how many days a span of leave would use |
| `GET /api/hr/overtime` · `POST /api/hr/overtime/decisions` | Overtime approval for hourly staff (admins for everyone, managers for their team, never your own). `GET ?from=&to=&status=waiting\|decided\|all` lists days with overtime (from the start of last month by default, at most three months): worked and overtime minutes, and how much is `approved_minutes`, `declined_minutes` or `pending_minutes`. `POST {decision: 'approve'\|'decline'\|'reopen', items: [{employeeId, date, minutes?}], note}` decides up to 200 days at once (`minutes` approves part of a day; the rest is turned down). A decision covers the overtime seen when it was made; more overtime that day waits for a new one. Days in a month whose payroll is approved or paid can't change. The person is notified |
| `GET/POST /api/hr/payroll` · `GET/DELETE /api/hr/payroll/:id` · `PATCH …/payslips/:payslipId` · `POST …/hours` · `POST …/status` | Payroll (admins): a run per month makes a payslip for everyone salaried that month, and pays people with `payType: 'hourly'` their `hourlyRateCents` for the hours they clocked (finished stretches only; overtime beyond their working day, or on days off and holidays, at the `overtimePercent` HR setting, 150 by default). Hourly people are also paid their scheduled hours, at the normal rate, for each work day of approved leave of a paid kind (`leave_minutes`) and each public holiday on one of their work days (`holiday_minutes`), as the HR settings say. With overtime approval on, only approved overtime is paid at the overtime rate; turned-down overtime (`declined_overtime_minutes`) is paid at the normal rate or not at all, overtime still waiting isn't paid, and each draft payslip reports `pending_overtime_minutes`, which must be 0 before the run can be approved. Each hourly payslip shows its `hours`; `…/hours` takes them again from attendance after corrections, keeping allowances and deductions. A draft can't be approved while an hourly person has a missed clock-out that month or their hours no longer match attendance; adjust allowances and deductions while it's a draft, approve it, then mark it paid, which books the total as a Salaries expense in Accounting and tells people their payslip is ready |
| `GET /api/inventory/summary` · `GET/POST /api/inventory/products` · `GET/PATCH /api/inventory/products/:id` · `POST …/movements` | Inventory (members, not guests; leads and admins manage products). Stock never goes below zero; every change is logged with who and why. Members record stock used or sold; leads and admins record stock received, returns and recounts. Crossing the reorder level tells leads and admins |
| `GET/POST /api/inventory/suppliers` · `PATCH/DELETE …/:id` · `GET/POST /api/inventory/orders` · `GET/PATCH/DELETE …/:id` · `POST …/:id/status` | Purchase orders (leads and admins), numbered PO-0001…: draft → ordered → received (adds every line to stock and updates costs) or cancelled. Admins can book a received order as an Inventory expense (`recordExpense`) |
| `GET /api/favorites` · `PUT /api/favorites` | Your starred pages, projects, channels and goals (`kind`, `id`, `on`) |
| `POST /api/channels/:id/polls` · `POST /api/polls/:id/vote` · `POST /api/polls/:id/close` | Polls in chat (`question`, 2–10 `options`, `multiple`, `anonymous`); a vote replaces your earlier one |
| `POST /api/messages/:id/forward` · `GET /api/forward-targets` | Forward a **copy** of a message (`channelId`, or `"saved"` for your Saved; optional `comment`; optional `clientId` so a retry doesn't send twice). The copy keeps the original author, time, text and attachments (as new files that share the stored bytes) and stays when the original is edited or deleted, subject to retention. Its `forwarded.source` (a link back) is only included for people who can open the original conversation. `forward-targets` lists Saved and the conversations you can post in. `@channel`, `@everyone` and `@here` in a message notify the whole conversation (or those online) |
| `GET /api/saved/channel` · `POST /api/messages/:id/save` · `GET /api/saved` | Your private Saved conversation (one per person per workspace, created on first use; nobody else can open it, admins included). `save` copies a message into Saved, or takes it out again (`saved`, `removed`); deleting an item in Saved removes it for good (hidden instead under a legal hold). `GET /api/saved` lists its items for older apps |
| `POST /api/channels/:id/messages` | Send a message (`body`, `parentId`, `fileIds`, `urgent`, and an optional `clientId`: sending again with the same id returns the first message instead of posting twice) |
| `PUT /api/messages/:id/subscription` | Follow (`mode: "follow"`), mute (`"mute"`) or reset (`"none"`) a thread. People in a thread and followers are notified of replies unless they muted it; the thread response includes `subscription` |
| `PATCH /api/channels/:id/preferences` | Notifications per conversation: `notify` is `all` (all messages), `mentions` (mentions and thread replies) or `none` (muted; urgent messages still come through). Unread counts are kept either way |
| `GET/POST /api/dashboards` · `GET/PATCH/DELETE /api/dashboards/:id` | Dashboards (`name`, `description`, `visibility`: `workspace` or `private`, `widgets`). A new dashboard without `widgets` starts with a standard layout. Owners and admins can edit |
| `GET /api/dashboards/:id/data` | Each widget's numbers, computed for the caller from the projects they can open. Widget `type`: `number` (with `metric`), `status`, `priority`, `owner`, `label`, `field` (dropdown `fieldId`), `trend` (`weeks`), `time`, `goals`, `projects`, `due`, `note` (`text`); optional `projectIds`, `chart` (`bar`/`donut`), `size` (`half`/`full`) |
| `POST /api/collab/:kind/:id/sync` · `POST /api/collab/:kind/:id/update` · `POST /api/collab/:kind/:id/presence` | Live collaboration on a `page` or `board` with Yjs: send your state vector (`stateVector`, base64) to receive what you are missing; send edits as base64 Yjs updates (`update`); share who is here (`active`, `clientId`, optional `cursor` or `selection`). Other people's edits arrive over the realtime socket as `collab.update` events |
| `GET/POST /api/boards` · `GET/PATCH/DELETE /api/boards/:id` | Whiteboards (`title`, optional `projectId`; `archived` to archive). The drawing itself is a Yjs map `elements` edited through the collaboration endpoints |
| `GET/POST /api/meetings/:id/recordings` | A meeting's recordings, and start one (`kind`: `audio` or `screen`, `consent: true`, optional `language`) |
| `POST /api/recordings/:id/segments` · `POST /api/recordings/:id/upload` · `POST /api/recordings/:id/stop` | Live captions (`segments` of `startMs`, `endMs`, `text`); the finished file (multipart `file`, `durationSec`, `transcribe`); or stop without saving |
| `GET /api/recordings/:id/media` · `GET /api/recordings/:id/transcript` · `POST /api/recordings/:id/transcribe` · `DELETE /api/recordings/:id` | Stream the recording (byte ranges supported), read its transcript, ask the server to transcribe it, or delete it |
| `POST /api/admin/invitations/bulk` | Invite every email address found in `text` (a list or CSV) with one `role`; up to 200. Returns `invited` and `skipped` |

Browser-only (not available to API tokens):

| Method & path | Purpose |
| --- | --- |
| `GET /api/me/sessions` · `DELETE /api/me/sessions/:id` · `POST /api/me/sessions/revoke-others` | Where you're signed in |
| `GET/POST/DELETE /api/me/calendar-feed` | Your private calendar subscription link (the link is only returned by `POST`, which also replaces any earlier link). Calendar apps read it at `GET /api/calendar/<token>.ics` |
| `GET /api/push/config` · `POST/DELETE /api/me/push` · `POST /api/me/push/test` | Push notifications for this device (Web Push subscription `endpoint` and `keys`) |
| `POST/DELETE /api/me/mobile-push` | Push notifications for the iOS and Android apps (`{ token: "ExponentPushToken[…]", platform: "ios" \| "android" }`). `GET /api/push/config` reports `mobile: true` when the server sends them |

Example: create a task in a project.

```bash
curl -X POST https://softex.example.com/api/tasks \
  -H "Authorization: Bearer sx_…" -H "Content-Type: application/json" \
  -d '{"title":"Renew SSL certificate","projectId":"<project id>","dueDate":"2026-10-15","priority":"high"}'
```

## SCIM 2.0 provisioning

Admins generate a SCIM token under **Administration → Provisioning** and give the identity provider:

- **Base URL:** `https://<your Küü host>/scim/v2`
- **Authentication:** HTTP header `Authorization: Bearer scim_…`

Supported: `ServiceProviderConfig`, `ResourceTypes`, and `Users` with `GET` (filters `userName eq`, `externalId eq`, `emails eq`; paging with `startIndex` and `count`), `POST`, `PUT`, `PATCH` (`replace` of `active`, `displayName`, `name`, `title`, `externalId`) and `DELETE`.

- Setting `active` to `false`, or `DELETE`, deactivates the member. This signs them out everywhere, revokes their API tokens and closes their live connections. Their content is kept.
- Workspace owners cannot be deactivated through SCIM.
- New users join as members. Roles are managed in Küü.

## Webhooks

Admins add webhooks in *Administration → Webhooks*. Küü sends an HTTPS `POST` for each subscribed event:

```json
{
  "id": "b7c0…",
  "type": "task.status_changed",
  "created_at": "2026-09-24T15:04:05.000Z",
  "workspace_id": "…",
  "data": { "id": "…", "title": "Ship beta", "status": "done", "previous_status": "review", "project_id": "…" }
}
```

The events are `message.created`, `task.created`, `task.assigned`, `task.status_changed`, `document.version_added`, `meeting.ended`, `decision.recorded` and `project.created`. You can also subscribe to `*` for all of them.

- **Privacy:** events about private channels, private projects, direct messages and personal tasks are never sent.
- **Delivery:** at least once. If your endpoint doesn't reply with a 2xx status within 10 seconds, Küü retries up to 8 times with exponential backoff. Use `id` (also sent as `X-SoftEX-Delivery`) to ignore duplicates.
- **Security:** webhook URLs must be public `https` addresses. Private and internal network addresses are refused.

### Verifying signatures

Every request carries `X-Kuu-Event`, `X-Kuu-Delivery`, `X-Kuu-Timestamp` and `X-Kuu-Signature: sha256=<hex>` (the same headers are also sent with the product's former `X-SoftEX-` prefix, for integrations built before the rename). The signature is the HMAC-SHA256 of `"<timestamp>.<raw body>"`, keyed with the webhook's signing secret. Reject requests with a bad signature, and requests whose timestamp is more than 5 minutes old.

```js
import { createHmac, timingSafeEqual } from 'node:crypto';

function verify(req, rawBody, secret) {
  const ts = req.headers['x-softex-timestamp'];
  if (Math.abs(Date.now() / 1000 - Number(ts)) > 300) return false;
  const expected = 'sha256=' + createHmac('sha256', secret).update(`${ts}.${rawBody}`).digest('hex');
  const given = String(req.headers['x-softex-signature'] ?? '');
  return given.length === expected.length && timingSafeEqual(Buffer.from(given), Buffer.from(expected));
}
```
