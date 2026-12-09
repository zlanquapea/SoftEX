import { afterEach, describe, expect, it } from 'vitest';
import { invite, registerOwner, setup, type TestEnv } from './helpers.js';

let env: TestEnv;
afterEach(async () => env?.cleanup());

describe('app launcher', () => {
  it('counts what is waiting in each app, for the person asking only', async () => {
    env = setup();
    const owner = await registerOwner(env, 'Ada Owner');
    const member = await invite(env, owner.agent, 'member', {}, 'Bo Member');
    const dm = (await owner.agent.post('/api/dms').send({ userIds: [member.id] })).body;
    await owner.agent.post(`/api/channels/${dm.id}/messages`).send({ body: 'hello' }).expect(201);
    await owner.agent.post(`/api/channels/${dm.id}/messages`).send({ body: 'are you there?' }).expect(201);
    const general = (await owner.agent.get('/api/channels')).body.find((c: { name: string }) => c.name === 'general');
    await owner.agent.post(`/api/channels/${general.id}/messages`).send({ body: `ping @[Bo Member](${member.id})` }).expect(201);
    const yesterday = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);
    const todayIso = new Date().toISOString().slice(0, 10);
    await owner.agent.post('/api/tasks').send({ title: 'Late', ownerId: member.id, dueDate: yesterday }).expect(201);
    await owner.agent.post('/api/tasks').send({ title: 'Now', ownerId: member.id, dueDate: todayIso }).expect(201);
    await member.agent.post('/api/requests').send({ kind: 'purchase', title: 'Laptop', approverId: owner.me.user.id }).expect(201);

    const mine = (await member.agent.get('/api/apps/status').expect(200)).body;
    expect(mine).toMatchObject({ chats: 2, channels: 1, overdue: 1, due_today: 1, approvals: 0, timer: false });
    expect(mine.activities).toBeGreaterThan(0);
    const theirs = (await owner.agent.get('/api/apps/status').expect(200)).body;
    expect(theirs).toMatchObject({ chats: 0, overdue: 0, approvals: 1 });

    // Reading the chat clears its count.
    await member.agent.post(`/api/channels/${dm.id}/read`).expect(200);
    expect((await member.agent.get('/api/apps/status')).body.chats).toBe(0);
  });

  it('pins follow the person; admins choose which apps the workspace uses', async () => {
    env = setup();
    const owner = await registerOwner(env);
    const member = await invite(env, owner.agent);
    expect((await member.agent.get('/api/me')).body.app_pins).toBeNull();
    await member.agent.put('/api/me/apps').send({ pins: ['projects', 'chats', 'projects', 'files'] }).expect(200);
    expect((await member.agent.get('/api/me')).body.app_pins).toEqual(['projects', 'chats', 'files']);
    // Only the member's own pins changed.
    expect((await owner.agent.get('/api/me')).body.app_pins).toBeNull();
    expect((await member.agent.put('/api/me/apps').send({ pins: ['<script>'] })).status).toBe(400);
    await member.agent.put('/api/me/apps').send({ pins: null }).expect(200);
    expect((await member.agent.get('/api/me')).body.app_pins).toBeNull();

    expect((await member.agent.patch('/api/admin/apps').send({ disabled: ['boards'] })).status).toBe(403);
    expect((await owner.agent.patch('/api/admin/apps').send({ disabled: ['chats'] })).status).toBe(400);
    await owner.agent.patch('/api/admin/apps').send({ disabled: ['boards', 'timesheet'] }).expect(200);
    expect((await member.agent.get('/api/me')).body.workspace.disabled_apps).toEqual(['boards', 'timesheet']);
    const entries = (await owner.agent.get('/api/admin/audit')).body as { action: string }[];
    expect(entries.some((e) => e.action === 'workspace.apps_changed')).toBe(true);
  });
});
