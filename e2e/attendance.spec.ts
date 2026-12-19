import { expect, test } from '@playwright/test';
import { offscreen, signIn, trackErrors, PASSWORD } from './helpers';

test('Clocking in and out from HR, with the HR tile showing it', async ({ page }) => {
  const noErrors = trackErrors(page);
  await signIn(page, 'jordan@acme.test');
  await page.goto('/hr');
  const card = page.locator('.clock-card');
  // Start from clocked out, whatever an earlier run left behind.
  if (await card.getByRole('button', { name: 'Clock out' }).isVisible()) {
    await card.getByRole('button', { name: 'Clock out' }).click();
    await expect(card.getByRole('button', { name: 'Clock in' })).toBeVisible();
  }
  await card.getByRole('button', { name: 'Add a note' }).click();
  await card.getByLabel('Note for your manager').fill('At the client’s office');
  await card.getByRole('button', { name: 'Clock in' }).click();
  await expect(page.getByText(/Clocked in at .*(Have a good day|after your start time)/)).toBeVisible();
  await expect(card.getByText(/^Clocked in since/)).toBeVisible();
  await expect(card.getByRole('button', { name: 'Clock out' })).toBeVisible();

  await page.goto('/apps');
  await expect(page.getByText(/Clocked in since/).first()).toBeVisible();

  await page.goto('/hr');
  await page.locator('.clock-card').getByRole('button', { name: 'Clock out' }).click();
  await expect(page.getByText(/Clocked out · .* today/)).toBeVisible();
  await expect(page.locator('.clock-card').getByText('Clocked out', { exact: true })).toBeVisible();
  noErrors();
});

test('The kiosk: staff without an account clock in with a PIN, and leaving it takes the opener’s PIN', async ({ page }) => {
  const noErrors = trackErrors(page);
  await signIn(page, 'maya@acme.test');
  await page.goto('/hr?tab=attendance');
  await page.getByRole('link', { name: 'Open kiosk' }).click();
  await expect(page).toHaveURL(/\/hr\/kiosk$/);
  await expect(page.getByText('Tap your name')).toBeVisible();

  await page.locator('.kiosk-person').filter({ hasText: 'Esther Kollie' }).click();
  const pad = page.getByRole('dialog', { name: 'Esther Kollie' });
  for (const k of '1357') await pad.getByRole('button', { name: k, exact: true }).click();
  await pad.getByRole('button', { name: 'OK' }).click();
  await expect(pad.getByRole('alert')).toContainText('tries left');
  // Her real PIN, typed on a keyboard this time.
  await page.keyboard.type('3917');
  await page.keyboard.press('Enter');
  await expect(page.getByRole('heading', { name: /(Good (morning|afternoon|evening)|See you soon), Esther/ })).toBeVisible();
  await page.getByRole('button', { name: 'Done' }).click();

  await page.getByRole('button', { name: 'Exit' }).click();
  const exit = page.getByRole('dialog', { name: 'Leave kiosk mode' });
  await page.keyboard.type('5193');
  await exit.getByRole('button', { name: 'OK' }).click();
  await expect(page).toHaveURL(/\/hr\?tab=attendance/);
  await expect(page.getByRole('heading', { name: 'HR' })).toBeVisible();
  noErrors();
});

test('Managers correct attendance with a reason, and see the month', async ({ page }) => {
  const noErrors = trackErrors(page);
  await signIn(page, 'alex@acme.test');
  await page.goto('/hr?tab=attendance');
  await expect(page.getByRole('list', { name: 'Register' })).toBeVisible();
  // Go back to last Sunday, when nobody was in.
  const back = new Date().getUTCDay() || 7;
  for (let i = 0; i < back; i++) await page.getByRole('button', { name: 'Previous day' }).click();
  await expect(page.getByRole('button', { name: 'Next day' })).toBeEnabled();
  await page.locator('.attendance-row').filter({ hasText: 'Jordan Wells' }).click();
  const panel = page.getByRole('dialog', { name: 'Jordan Wells' });
  await expect(panel.getByText('No time recorded on this day.')).toBeVisible();

  await panel.getByRole('button', { name: 'Add time' }).click();
  const form = page.getByRole('dialog', { name: 'Add time for Jordan Wells' });
  await form.getByLabel('In at').fill('10:00');
  await form.getByLabel('Out at').fill('12:30');
  await form.getByLabel('Reason').fill('Came in for the weekend launch');
  await form.getByRole('button', { name: 'Add time' }).click();
  await expect(panel.locator('.session-row')).toContainText('10:00 AM – 12:30 PM');
  await expect(panel.locator('.session-row')).toContainText('Added by a manager');

  await panel.getByRole('button', { name: 'Correct these times' }).click();
  const fix = page.getByRole('dialog', { name: 'Correct these times' });
  await fix.getByLabel('Out at').fill('13:15');
  await fix.getByLabel('Reason').fill('Stayed for the wrap-up');
  await fix.getByRole('button', { name: 'Save' }).click();
  await expect(panel.locator('.session-row')).toContainText('10:00 AM – 01:15 PM');

  await panel.getByRole('button', { name: 'Remove these times' }).click();
  const remove = page.getByRole('dialog', { name: 'Remove these times?' });
  await remove.getByLabel('Why?').fill('Test entry');
  await remove.getByRole('button', { name: 'Remove' }).click();
  await expect(panel.getByText('No time recorded on this day.')).toBeVisible();
  await page.keyboard.press('Escape');

  // The month: totals for everyone, a CSV, and one person's calendar.
  await page.getByRole('radio', { name: 'Monthly report' }).or(page.getByRole('button', { name: 'Monthly report' })).first().click();
  await expect(page.getByRole('region', { name: 'Attendance by person' }).or(page.getByLabel('Attendance by person'))).toBeVisible();
  const download = page.waitForEvent('download');
  await page.getByRole('link', { name: 'Download CSV' }).click();
  expect((await download).suggestedFilename()).toMatch(/^attendance-\d{4}-\d{2}\.csv$/);
  await page.locator('.report-row').filter({ hasText: 'Nina Kaur' }).getByRole('button', { name: 'Nina Kaur' }).click();
  await expect(page.getByRole('list', { name: 'Days of the month' })).toBeVisible();
  noErrors();
});

test('Org chart, HR settings and holidays fit on a phone', async ({ browser }) => {
  const context = await browser.newContext({ viewport: { width: 360, height: 780 } });
  const page = await context.newPage();
  const noErrors = trackErrors(page);
  await signIn(page, 'alex@acme.test');
  await page.goto('/hr?tab=people');
  await page.getByRole('radio', { name: 'Org chart' }).or(page.getByRole('button', { name: 'Org chart' })).first().click();
  const chart = page.getByRole('list', { name: 'Org chart' });
  await expect(chart.locator('.org-node').first()).toContainText('Alex Parker');
  await chart.getByRole('button', { name: 'Hide Maya Singh’s team' }).click();
  await expect(chart.getByText('Nina Kaur')).toBeHidden();
  expect(await offscreen(page)).toEqual([]);

  await page.goto('/hr?tab=settings');
  await expect(page.getByLabel('Time zone')).toHaveValue('Africa/Monrovia');
  await expect(page.locator('.holiday-row').filter({ hasText: 'Christmas Day' })).toBeVisible();
  expect(await offscreen(page)).toEqual([]);
  noErrors();
  await context.close();
});

test('Leave policy by years of service, and paid time off for hourly staff', async ({ page }) => {
  const noErrors = trackErrors(page);
  await signIn(page, 'alex@acme.test');
  await page.goto('/hr?tab=settings');
  const policy = page.getByRole('region', { name: 'Leave policy' });
  await expect(policy.getByRole('button', { name: 'By years of service' })).toHaveAttribute('aria-pressed', 'true');
  await expect(policy.getByText('Year 1: 14 days · Year 2: 16 days · Years 3–4: 18 days · Year 5 onward: 21 days.', { exact: false })).toBeVisible();
  await expect(policy.getByText(/7 people follow the policy/)).toBeVisible();
  // Editing a step updates the summary straight away; nothing is saved until Save.
  await policy.getByLabel('Step 1: days a year').fill('12');
  await policy.getByRole('button', { name: 'Add a step' }).click();
  await policy.getByLabel('Step 5: from year').fill('10');
  await policy.getByLabel('Step 5: days a year').fill('25');
  await expect(policy.getByText(/Year 1: 12 days .* Years 5–9: 21 days · Year 10 onward: 25 days/)).toBeVisible();
  await policy.getByLabel('Step 5: from year').fill('3');
  await expect(policy.getByText('Already listed')).toBeVisible();
  await expect(policy.getByRole('button', { name: 'Save' })).toBeDisabled();
  await policy.getByRole('button', { name: 'Undo changes' }).click();
  await expect(policy.getByLabel('Step 1: days a year')).toHaveValue('14');

  const pay = page.getByRole('region', { name: 'Paid time off for hourly staff' });
  await expect(pay.getByRole('checkbox', { name: 'Annual leave' })).toBeChecked();
  await expect(pay.getByRole('checkbox', { name: 'Other leave' })).not.toBeChecked();
  await expect(pay.getByRole('checkbox', { name: 'Pay public holidays' })).toBeChecked();

  // Each person's form shows what the policy gives them this year.
  await page.goto('/hr?tab=people');
  await page.locator('.employee-card').filter({ hasText: 'Joseph Flomo' }).click();
  await page.getByRole('dialog', { name: 'Joseph Flomo' }).getByRole('button', { name: 'Edit' }).click();
  const form = page.getByRole('dialog', { name: 'Edit Joseph Flomo' });
  await expect(form.getByRole('button', { name: 'Leave policy' })).toHaveAttribute('aria-pressed', 'true');
  await expect(form.getByText(/\d+ days in \d{4}, their \d+(st|nd|rd|th) year/)).toBeVisible();
  await form.getByRole('button', { name: 'Their own number' }).click();
  await expect(form.getByLabel('Days a year')).toBeVisible();
  noErrors();
});

test('HR overview links managers to team reviews and fits a phone', async ({ page }) => {
  await signIn(page, 'alex@acme.test');
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/hr');
  const team = page.getByRole('region', { name: 'Team today' });
  await expect(team.getByText('In now')).toBeVisible();
  await expect(page.getByRole('region', { name: 'Leave balance' })).toBeVisible();
  expect(await offscreen(page)).toEqual([]);
  await team.getByRole('link', { name: /Overtime/ }).click();
  await expect(page).toHaveURL(/tab=attendance&view=overtime/);
  await page.goBack();
  await team.getByRole('link', { name: /Leave requests/ }).click();
  await expect(page).toHaveURL(/tab=team/);
});

test('HR tools on mobile show installment rounding and open a field note', async ({ page }) => {
  await signIn(page, 'jordan@acme.test');
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/hr?tab=tools');
  await expect(page.getByText('Face Verification', { exact: true })).toBeVisible();
  expect(await offscreen(page)).toEqual([]);
  await page.getByRole('button', { name: /Credit System/ }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel(/Amount/).fill('100');
  await expect(dialog.locator('output strong')).toHaveText([/33.34/, /33.33/, /33.33/]);
  await page.keyboard.press('Escape');
  await page.getByRole('link', { name: /Field & Remote Staff/ }).click();
  await expect(page.getByLabel('Note for your manager')).toBeVisible();
});

test('People opens linked employees and prefills new employment records', async ({ page }) => {
  await signIn(page, 'alex@acme.test');
  await page.goto('/directory');
  await page
    .getByRole('link', { name: /Jordan Wells/ })
    .first()
    .click();
  await page.getByRole('link', { name: 'HR employee record' }).click();
  const existing = page.getByRole('dialog', { name: 'Jordan Wells' });
  await expect(existing.getByText('Product Designer', { exact: true })).toBeVisible();
  await existing.getByRole('link', { name: 'View in People' }).click();
  await expect(page).toHaveURL(/people\//);
  const email = 'newhire' + Date.now() + '@acme.test';
  const invite = await page.request.post('/api/admin/invitations', { data: { email, role: 'member' } });
  expect(invite.ok()).toBeTruthy();
  const token = (await invite.json()).token;
  const hire = await page
    .context()
    .browser()!
    .newContext({ baseURL: new URL(page.url()).origin });
  try {
    const accepted = await hire.request.post(`/api/invitations/${token}/accept`, { data: { name: 'New Hire', password: PASSWORD, acceptTerms: true } });
    expect(accepted.ok()).toBeTruthy();
    expect((await hire.request.patch('/api/me', { data: { title: 'Designer' } })).ok()).toBeTruthy();
    await page.goto('/people/' + (await accepted.json()).user.id);
  } finally {
    await hire.close();
  }
  await page.getByRole('link', { name: 'HR employee record' }).click();
  const form = page.getByRole('dialog', { name: 'Add employee' });
  await expect(form.getByLabel('Name', { exact: true })).toHaveValue('New Hire');
  await expect(form.getByLabel('Email', { exact: true })).toHaveValue(email);
  await expect(form.getByLabel('Job title', { exact: true })).toHaveValue('Designer');
});
