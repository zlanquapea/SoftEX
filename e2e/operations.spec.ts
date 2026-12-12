import { expect, test } from '@playwright/test';
import { signIn, trackErrors } from './helpers';

const run = () => Date.now().toString(36);

test('HR: a member asks for leave, their manager approves it, and the balance updates', async ({ page, browser }) => {
  const noErrors = trackErrors(page);
  await signIn(page, 'jordan@acme.test');
  await page.goto('/hr');
  // Stat numbers count up when they appear: read the balance once they've settled.
  await expect(page.locator('[data-counting]')).toHaveCount(0);
  const left = Number((await page.getByText(/^\d+(\.\d+)? days$/).first().textContent())!.split(' ')[0]);
  await page.getByRole('button', { name: 'Ask for leave' }).click();
  const dialog = page.getByRole('dialog', { name: 'Ask for leave' });
  // A Monday to Wednesday a few weeks ahead, inside this year if there's room.
  const d = new Date(Date.now() + 14 * 86_400_000);
  d.setDate(d.getDate() + ((8 - d.getDay()) % 7));
  const iso = (x: Date) => `${x.getFullYear()}-${String(x.getMonth() + 1).padStart(2, '0')}-${String(x.getDate()).padStart(2, '0')}`;
  const start = iso(d);
  const end = iso(new Date(d.getFullYear(), d.getMonth(), d.getDate() + 2));
  // The date pickers also accept typing through the API; use it to keep the test independent of the calendar widget.
  const res = await page.evaluate(async ({ start, end }) => (await fetch('/api/hr/leave', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ kind: 'annual', startDate: start, endDate: end, reason: 'e2e' }) })).json(), { start, end });
  expect(res.days).toBe(3);
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  await page.reload();
  await expect(page.getByRole('listitem').filter({ hasText: 'Annual leave · 3 days' }).first()).toContainText('pending');

  // Maya manages Jordan: she sees it waiting, and approves.
  const maya = await browser.newContext().then((c) => c.newPage());
  await signIn(maya, 'maya@acme.test');
  await maya.goto('/hr?tab=team');
  const row = maya.getByRole('listitem').filter({ hasText: 'Jordan Wells' }).filter({ hasText: '3 days' }).first();
  await row.getByRole('button', { name: 'Approve' }).click();
  await expect(maya.getByText(/Approved Jordan Wells’s leave/)).toBeVisible();
  await maya.context().close();

  await page.reload();
  await expect(page.getByRole('listitem').filter({ hasText: 'Annual leave · 3 days' }).first()).toContainText('approved');
  if (start.slice(0, 4) === String(new Date().getFullYear())) await expect(page.getByText(`${left - 3} days`, { exact: true })).toBeVisible();
  noErrors();
});

test('HR payroll: approve and pay, and it lands in Accounting as a Salaries expense', async ({ page }) => {
  const noErrors = trackErrors(page);
  await signIn(page, 'alex@acme.test');
  // Joseph's overtime waits for approval first: approve part of one day, then the rest.
  await page.goto('/hr?tab=attendance&view=overtime');
  const rows = page.locator('.overtime-row');
  await expect(rows.first()).toBeVisible();
  const first = rows.first();
  await expect(first).toContainText('Joseph Flomo');
  await first.getByRole('button', { name: /^Approve part of/ }).click();
  const part = page.getByRole('dialog', { name: 'Approve part of the overtime' });
  await part.getByLabel('Hours').fill('0');
  await part.getByLabel('Minutes').fill('20');
  await part.getByLabel('Note (optional)').fill('Only the airport run');
  await part.getByRole('button', { name: 'Approve 20m' }).click();
  await expect(page.getByText('Approved Joseph Flomo’s overtime')).toBeVisible();
  if (await page.getByRole('button', { name: 'Approve all' }).isVisible()) {
    await page.getByRole('button', { name: 'Approve all' }).click();
    await page.getByRole('alertdialog').getByRole('button', { name: 'Approve all' }).click();
  } else if (await rows.count()) await rows.first().getByRole('button', { name: /^Approve Joseph/ }).click();
  await expect(page.getByText('No overtime waiting')).toBeVisible();
  await page.getByRole('button', { name: 'Decided' }).click();
  await expect(rows.filter({ hasText: 'Only the airport run' })).toContainText('20m approved');

  await page.goto('/hr?tab=payroll');
  await page.locator('.payroll-row').first().click();
  const panel = page.getByRole('dialog', { name: /^Payroll ·/ });
  await expect(panel.getByText('Overtime waiting for approval')).toBeHidden();
  // The seed leaves this month's payroll as a draft.
  await expect(panel.getByRole('button', { name: 'Approve' })).toBeVisible();
  {
    // Joseph is paid by the hour: his payslip shows the hours it comes from, and recalculating takes
    // them again from attendance (he may have clocked out since the seed made the draft).
    await expect(panel.getByRole('row').filter({ hasText: 'Joseph Flomo' })).toContainText(/\d+h.* at \$4\.50\/h/);
    await panel.getByRole('button', { name: 'Recalculate hours' }).click();
    await expect(page.getByText('Hours recalculated from attendance')).toBeVisible();
    await panel.getByRole('button', { name: /Adjust Maya Singh/ }).click();
    const adjust = page.getByRole('dialog', { name: /Adjust Maya Singh/ });
    await adjust.getByLabel('Allowances').fill('50');
    await adjust.getByRole('button', { name: 'Save' }).click();
    await expect(panel.getByRole('row').filter({ hasText: 'Maya Singh' })).toContainText('$3,250.00');
    await panel.getByRole('button', { name: 'Approve' }).click();
  }
  await panel.getByRole('button', { name: 'Mark as paid' }).click();
  await page.getByRole('alertdialog').getByRole('button', { name: 'Mark as paid' }).click();
  await expect(panel.getByText(/Salaries expense/)).toBeVisible();
  await page.goto('/accounting?tab=expenses');
  await expect(page.getByText(/^Payroll \d{4}-\d{2}$/).first()).toBeVisible();
  noErrors();
});

test('Inventory: take stock out, order more, and receive it', async ({ page, browser }) => {
  const noErrors = trackErrors(page);
  const id = run();
  await signIn(page, 'alex@acme.test');
  await page.goto('/inventory');
  await page.getByRole('button', { name: 'Product', exact: true }).click();
  const form = page.getByRole('dialog', { name: 'New product' });
  await form.getByLabel('Name').fill(`Water bottles ${id}`);
  await form.getByLabel('Counted in').fill('crate');
  await form.getByLabel(/^Cost/).fill('12');
  await form.getByLabel('Reorder at').fill('3');
  await form.getByLabel('In stock now').fill('5');
  await form.getByRole('button', { name: 'Add product' }).click();
  await expect(page.getByRole('dialog', { name: `Water bottles ${id}` })).toContainText('5crate in stock');
  await page.keyboard.press('Escape');

  // A member uses some; it drops below the reorder level.
  const nina = await browser.newContext().then((c) => c.newPage());
  await signIn(nina, 'nina@acme.test');
  await nina.goto('/inventory');
  await nina.getByRole('searchbox', { name: /Search by name/ }).fill(`Water bottles ${id}`);
  await nina.locator('.product-row').first().click();
  const product = nina.getByRole('dialog', { name: `Water bottles ${id}` });
  await expect(product.getByRole('radio', { name: 'Received' }).or(product.getByRole('button', { name: 'Received' }))).toHaveCount(0);
  await product.getByLabel('How many').fill('3');
  await product.getByLabel('Note').fill('Team offsite');
  await product.getByRole('button', { name: 'Save' }).click();
  await expect(product).toContainText('2crate in stock');
  await expect(product).toContainText('Team offsite');
  await nina.context().close();

  // Order more and receive it.
  await page.getByRole('button', { name: 'Purchase order' }).click();
  const po = page.getByRole('dialog', { name: 'New purchase order' });
  await po.getByLabel('Item 1', { exact: true }).selectOption({ label: `Water bottles ${id}` });
  await po.getByLabel('Item 1 quantity').fill('10');
  await expect(po.getByLabel('Item 1 unit cost')).toHaveValue('12.00');
  await po.getByRole('button', { name: 'Save as draft' }).click();
  await page.locator('.order-row').first().click();
  const order = page.getByRole('dialog', { name: /^Purchase order PO-/ });
  await order.getByRole('button', { name: 'Mark as ordered' }).click();
  await order.getByRole('button', { name: 'Receive' }).click();
  await page.getByRole('dialog', { name: /^Receive PO-/ }).getByRole('button', { name: 'Receive' }).click();
  await expect(order.getByText('Booked as an Inventory expense in Accounting.')).toBeVisible();
  await page.keyboard.press('Escape');
  await page.goto('/inventory');
  await page.getByRole('searchbox', { name: /Search by name/ }).fill(`Water bottles ${id}`);
  await expect(page.locator('.product-row').first()).toContainText('12');
  noErrors();
});
