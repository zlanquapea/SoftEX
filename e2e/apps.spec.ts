import { expect, test, type Page } from '@playwright/test';
import { signIn, trackErrors } from './helpers';

const call = (page: Page, method: string, path: string, body?: unknown) =>
  page.evaluate(
    async ({ method, path, body }) => {
      const res = await fetch(`/api${path}`, { method, headers: { 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
      return res.json();
    },
    { method, path, body },
  );

test('signing in lands on the app launcher, with what is waiting in each app', async ({ page }) => {
  const noErrors = trackErrors(page);
  await signIn(page, 'alex@acme.test');
  const apps = page.getByRole('region', { name: 'Your apps' }).or(page.locator('section[aria-labelledby="your-apps"]'));
  await expect(apps.getByRole('link', { name: /^My work/ })).toBeVisible();
  await expect(apps.getByRole('link', { name: /^Approvals, 1 waiting for you/ })).toBeVisible();
  await apps.getByRole('link', { name: /^Projects/ }).click();
  await expect(page).toHaveURL(/\/projects$/);
  noErrors();
});

test('the app switcher opens from anywhere and finds an app by what it is for', async ({ page }) => {
  const noErrors = trackErrors(page);
  await signIn(page, 'alex@acme.test');
  await page.goto('/files');
  await expect(page.getByRole('heading', { name: 'Files', level: 1 })).toBeVisible();
  await page.keyboard.press('Alt+a');
  const find = page.getByRole('combobox', { name: 'Find an app' });
  await expect(find).toBeFocused();
  await find.fill('okr');
  await expect(page.getByRole('option', { name: 'Goals' })).toHaveAttribute('aria-selected', 'true');
  await find.press('Enter');
  await expect(page).toHaveURL(/\/goals$/);
  // Recently used apps show first next time.
  await page.getByRole('button', { name: /^Apps/ }).click();
  await expect(page.getByRole('group', { name: 'Recently used apps' }).getByRole('button', { name: 'Files' })).toBeVisible();
  await page.keyboard.press('Escape');
  noErrors();
});

test('pin apps to Home and arrange them; it follows you to other devices', async ({ page, browser }) => {
  const noErrors = trackErrors(page);
  await signIn(page, 'nina@acme.test');
  await call(page, 'PUT', '/me/apps', { pins: null });
  await page.goto('/apps');
  await page.getByRole('button', { name: 'Pin Whiteboards to Home' }).click();
  await expect(page.getByRole('button', { name: 'Unpin Whiteboards' }).first()).toBeVisible();
  await page.getByRole('button', { name: 'Arrange' }).click();
  await page.getByRole('button', { name: 'Move Whiteboards earlier' }).click();
  await page.getByRole('button', { name: 'Done' }).click();

  const other = await browser.newContext().then((c) => c.newPage());
  await signIn(other, 'nina@acme.test');
  const tiles = other.locator('section[aria-labelledby="your-apps"] .app-tile');
  const names = await tiles.evaluateAll((els) => els.map((e) => e.getAttribute('aria-label')?.split(',')[0]));
  expect(names.slice(-2)).toEqual(['Whiteboards', 'People']);
  await other.context().close();
  await call(page, 'PUT', '/me/apps', { pins: null });
  noErrors();
});

test('admins choose which apps the workspace uses', async ({ page, browser }) => {
  const noErrors = trackErrors(page);
  await signIn(page, 'alex@acme.test');
  await page.goto('/admin?tab=apps');
  const whiteboards = page.getByRole('switch', { name: /Whiteboards/ });
  await expect(whiteboards).toBeChecked();
  await expect(page.getByRole('switch', { name: /^Chats/ })).toBeDisabled();
  await whiteboards.click();
  await expect(page.getByText('Whiteboards turned off for everyone')).toBeVisible();

  const maya = await browser.newContext().then((c) => c.newPage());
  await signIn(maya, 'maya@acme.test');
  await expect(maya.getByRole('navigation').getByRole('link', { name: 'Whiteboards' })).toHaveCount(0);
  await maya.goto('/apps');
  await expect(maya.getByRole('heading', { name: 'Knowledge' })).toBeVisible();
  await expect(maya.getByRole('link', { name: /^Whiteboards/ })).toHaveCount(0);

  await whiteboards.click();
  await expect(whiteboards).toBeChecked();
  await maya.context().close();
  noErrors();
});
