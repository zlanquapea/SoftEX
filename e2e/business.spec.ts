import { expect, test, type Page } from '@playwright/test';
import { signIn, trackErrors } from './helpers';

const run = () => Date.now().toString(36);
const call = (page: Page, method: string, path: string, body?: unknown) =>
  page.evaluate(
    async ({ method, path, body }) => {
      const res = await fetch(`/api${path}`, { method, headers: { 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
      return res.json();
    },
    { method, path, body },
  );

test('CRM: add a company, a contact and a deal, log a call, and win it', async ({ page }) => {
  const noErrors = trackErrors(page);
  await signIn(page, 'jordan@acme.test');
  const id = run();
  await page.goto('/crm?tab=companies');
  await page.getByRole('button', { name: 'Company', exact: true }).click();
  let dialog = page.getByRole('dialog', { name: 'New company' });
  await dialog.getByLabel('Name').fill(`Gbarnga Farms ${id}`);
  await dialog.getByLabel('Industry').fill('Agriculture');
  await dialog.getByRole('button', { name: 'Add company' }).click();
  const company = page.getByRole('dialog', { name: `Gbarnga Farms ${id}` });
  await company.getByRole('button', { name: 'Add', exact: true }).click();
  dialog = page.getByRole('dialog', { name: /New contact at/ });
  await dialog.getByLabel('Name').fill(`Musu Kamara ${id}`);
  await dialog.getByLabel('Email').fill(`musu-${id}@farms.example`);
  await dialog.getByRole('button', { name: 'Add contact' }).click();
  await expect(company.getByRole('button', { name: new RegExp(`Musu Kamara ${id}`) })).toBeVisible();
  await page.keyboard.press('Escape');

  await page.getByRole('button', { name: 'New deal' }).click();
  dialog = page.getByRole('dialog', { name: 'New deal' });
  await dialog.getByLabel('What’s the deal?').fill(`Irrigation pumps ${id}`);
  await dialog.getByLabel(/^Value/).fill('2500');
  await dialog.getByLabel('Company').selectOption({ label: `Gbarnga Farms ${id}` });
  await dialog.getByLabel('Contact').selectOption({ label: `Musu Kamara ${id}` });
  await dialog.getByRole('button', { name: 'Add deal' }).click();

  const deal = page.getByRole('dialog', { name: `Irrigation pumps ${id}` });
  await expect(deal).toContainText(/2,500\.00/);
  await deal.getByLabel('What happened').last().fill('Called Musu, they want 4 pumps');
  await deal.getByRole('button', { name: 'Log call' }).click();
  await expect(deal.getByText('Called Musu, they want 4 pumps')).toBeVisible();
  await deal.getByRole('button', { name: 'Mark won' }).click();
  await expect(deal.getByText('Won', { exact: true }).first()).toBeVisible();
  await page.keyboard.press('Escape');
  await page.getByRole('tab', { name: /^Pipeline/ }).click();
  const card = (stage: RegExp) => page.getByRole('listitem', { name: stage }).getByRole('button', { name: new RegExp(`Irrigation pumps ${id}`) });
  await expect(card(/^Won:/)).toBeVisible();

  // Alt + arrow moves a focused deal between stages, and focus follows it.
  await card(/^Won:/).focus();
  await page.keyboard.press('Alt+ArrowLeft');
  await expect(card(/^Negotiation:/)).toBeFocused();
  await expect(page.getByText('Moved to Negotiation')).toBeVisible();
  await page.keyboard.press('Alt+ArrowRight');
  await expect(card(/^Won:/)).toBeFocused();
  noErrors();
});

test('Accounting: only admins see it; an invoice goes from draft to paid', async ({ page, browser }) => {
  const noErrors = trackErrors(page);
  const member = await browser.newContext().then((c) => c.newPage());
  await signIn(member, 'nina@acme.test');
  await member.goto('/apps');
  await expect(member.getByRole('heading', { name: 'Business' })).toBeVisible();
  await expect(member.getByRole('link', { name: /^Accounting/ })).toHaveCount(0);
  expect((await member.evaluate(() => fetch('/api/accounting/invoices').then((r) => r.status)))).toBe(403);
  await member.context().close();

  await signIn(page, 'alex@acme.test');
  const id = run();
  await page.goto('/accounting');
  await page.getByRole('button', { name: 'New invoice', exact: true }).click();
  const editor = page.getByRole('dialog', { name: 'New invoice' });
  await editor.getByLabel('Or bill to').fill(`Walk-in ${id}`);
  await editor.getByLabel('Line 1 description').fill('Logo design');
  await editor.getByLabel('Line 1 quantity').fill('2');
  await editor.getByLabel('Line 1 price').fill('150');
  await editor.getByRole('button', { name: 'Add a line' }).click();
  await editor.getByLabel('Line 2 description').fill('Printing');
  await editor.getByLabel('Line 2 price').fill('45.50');
  await editor.getByLabel('Tax (%)').fill('10');
  await expect(editor.getByText(/380\.05/)).toBeVisible(); // (300 + 45.50) × 1.10
  await editor.getByRole('button', { name: 'Save as draft' }).click();

  const panel = page.getByRole('dialog', { name: /^Invoice INV-/ });
  await expect(panel.getByRole('article')).toContainText(`Walk-in ${id}`);
  await panel.getByRole('button', { name: 'Mark as sent' }).click();
  await panel.getByRole('button', { name: 'Record payment' }).click();
  const pay = page.getByRole('dialog', { name: 'Record a payment' });
  await expect(pay.getByLabel(/^Amount/)).toHaveValue('380.05');
  await pay.getByLabel('How').fill('Mobile money');
  await pay.getByRole('button', { name: 'Record payment' }).click();
  await expect(panel.getByText('Paid', { exact: true }).first()).toBeVisible();
  await expect(panel.getByText('Mobile money')).toBeVisible();
  noErrors();
});

test('Social: write a post, get it approved, and mark it published', async ({ page, browser }) => {
  const noErrors = trackErrors(page);
  await signIn(page, 'maya@acme.test');
  const alexId = (await call(page, 'GET', '/people')).find((p: { name: string }) => p.name === 'Alex Parker').id;
  const id = run();
  await page.goto('/social');
  await page.getByRole('button', { name: 'New post', exact: true }).click();
  const form = page.getByRole('dialog', { name: 'New post' });
  await form.getByLabel('Post').fill(`Launch day ${id} 🚀 ${'x'.repeat(280)}`);
  await form.getByText('@acmestudio').click();
  await expect(form.getByText(/characters · Instagram allows 2,200/)).toBeVisible();
  await form.getByLabel('Post').fill(`Launch day ${id} 🚀`);
  await form.getByRole('button', { name: 'Save draft' }).click();

  const panel = page.getByRole('dialog', { name: 'Post' });
  await expect(panel.getByRole('article', { name: 'Preview on Instagram' })).toContainText(`Launch day ${id}`);
  await panel.getByRole('button', { name: 'Send for review' }).click();
  await page.getByRole('dialog', { name: 'Send for review' }).getByLabel('Who should review it?').selectOption(alexId);
  await page.getByRole('dialog', { name: 'Send for review' }).getByRole('button', { name: 'Send' }).click();
  await expect(panel.getByText('Waiting for Alex Parker to review.')).toBeVisible();

  const alex = await browser.newContext().then((c) => c.newPage());
  await signIn(alex, 'alex@acme.test');
  const post = (await call(alex, 'GET', '/social/posts?status=review')).find((p: { body: string }) => p.body.includes(id));
  await alex.goto(`/social?post=${post.id}`);
  await alex.getByRole('dialog', { name: 'Post' }).getByRole('button', { name: 'Approve' }).click();
  await expect(alex.getByRole('dialog', { name: 'Post' }).getByText(/^Approved by/)).toBeVisible();
  await alex.context().close();

  await page.reload();
  await page.getByRole('dialog', { name: 'Post' }).getByRole('button', { name: 'Mark as published' }).click();
  await page.getByRole('dialog', { name: 'Mark as published' }).getByLabel(/Link to the post/).fill('https://instagram.com/p/abc');
  await page.getByRole('dialog', { name: 'Mark as published' }).getByRole('button', { name: 'Mark as published' }).click();
  await expect(page.getByRole('dialog', { name: 'Post' }).getByRole('link', { name: 'View post' })).toHaveAttribute('href', 'https://instagram.com/p/abc');
  noErrors();
});
