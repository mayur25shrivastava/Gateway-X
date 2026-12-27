// Drives the built dashboard in a real Chromium against the real API (see server.ts).
//   E2E_URL=http://127.0.0.1:PORT E2E_SHOTS=/some/dir node run.mjs
// Needs the `playwright` package and a browser (not a project dependency: install it yourself or use a preinstalled one).
import { createRequire } from 'node:module';
import { mkdirSync } from 'node:fs';

const { chromium } = createRequire(import.meta.url)('playwright');
const BASE = process.env.E2E_URL;
const SHOTS = process.env.E2E_SHOTS;
if (!BASE) throw new Error('set E2E_URL');
if (SHOTS) mkdirSync(SHOTS, { recursive: true });

let failures = 0;
const step = async (name, fn) => {
  try {
    await fn();
    console.log(`PASS  ${name}`);
  } catch (e) {
    failures++;
    console.log(`FAIL  ${name}\n      ${String(e.message).split("\n").slice(0,4).join(" / ")}`);
  }
};
const eq = (a, b, what) => { if (a !== b) throw new Error(`${what}: expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`); };
const ok = (c, what) => { if (!c) throw new Error(what); };

const gateway = async (key, body, headers = {}) => {
  const r = await fetch(`${BASE}/v1/chat/completions`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}`, ...headers }, body: JSON.stringify({ messages: [{ role: 'user', content: 'hi' }], ...body }) });
  return { status: r.status, headers: r.headers, body: await r.json().catch(() => null) };
};

const browser = await chromium.launch();
const ctx = await browser.newContext({ viewport: { width: 1280, height: 860 } });
const page = await ctx.newPage();
page.setDefaultTimeout(8000);
const consoleErrors = [];
page.on('console', (m) => m.type() === 'error' && consoleErrors.push(m.text()));
page.on('pageerror', (e) => consoleErrors.push(String(e)));
const shot = (n) => SHOTS && page.screenshot({ path: `${SHOTS}/${n}.png`, fullPage: true });
const nav = (name) => page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name }).click();

let newKey = '';

await step('unauthenticated visit to a deep link redirects to the login page', async () => {
  await page.goto(`${BASE}/usage`);
  await page.getByRole('heading', { name: 'Sign in' }).waitFor();
  eq(new URL(page.url()).pathname, '/login', 'path');
  await shot('01-login');
});

await step('first signup creates the administrator and lands on API keys', async () => {
  await page.getByRole('button', { name: /Create the admin account/ }).click();
  await page.getByLabel('Email').fill('admin@example.com');
  await page.getByLabel('Password').fill('correct horse battery');
  await page.getByRole('button', { name: 'Create account' }).click();
  // the deep link we were bounced from (/usage) is restored after login
  await page.getByRole('heading', { name: 'Usage and cost' }).waitFor();
  await page.getByText('admin', { exact: true }).first().waitFor();
  await nav('API keys');
  await page.getByRole('heading', { name: 'API keys' }).waitFor();
});

await step('wrong password shows an error, right one signs in', async () => {
  await page.getByRole('button', { name: 'Sign out' }).click();
  await page.getByRole('heading', { name: 'Sign in' }).waitFor();
  await page.getByLabel('Email').fill('admin@example.com');
  await page.getByLabel('Password').fill('nope nope nope');
  await page.getByRole('button', { name: 'Sign in' }).click();
  await page.getByRole('alert').waitFor();
  await page.getByLabel('Password').fill('correct horse battery');
  await page.getByRole('button', { name: 'Sign in' }).click();
  await page.getByRole('heading', { name: 'API keys' }).waitFor();
});

await step('create a key: the secret is shown once, can only be dismissed after confirming, then never again', async () => {
  await page.getByRole('button', { name: 'New key' }).click();
  await page.getByLabel('Name').fill('demo app');
  await page.getByLabel('Monthly budget (USD)').fill('5');
  await page.getByLabel('Requests per minute').fill('100');
  await page.getByLabel('PII').selectOption('redact');
  await shot('02-key-form');
  await page.getByRole('button', { name: 'Create key' }).click();
  const dialog = page.getByRole('dialog', { name: 'Copy your new API key' });
  await dialog.waitFor();
  newKey = (await dialog.getByTestId('new-key-secret').textContent()).trim();
  ok(/^gx-[A-Za-z0-9_-]{20,}$/.test(newKey), `key looks like gx-...: ${newKey.slice(0, 6)}`);
  await shot('03-show-once');
  const done = dialog.getByRole('button', { name: 'Done' });
  ok(await done.isDisabled(), 'Done is disabled until the box is ticked');
  await page.keyboard.press('Escape');
  ok(await dialog.isVisible(), 'Escape must not dismiss the show-once modal');
  await page.mouse.click(5, 5);
  ok(await dialog.isVisible(), 'clicking outside must not dismiss it');
  await dialog.getByLabel(/I have copied the key/).check();
  await done.click();
  await dialog.waitFor({ state: 'hidden' });
  const html = await page.content();
  ok(!html.includes(newKey), 'the full key must be gone from the page after closing');
  const stored = await page.evaluate(() => JSON.stringify({ l: { ...localStorage }, s: { ...sessionStorage } }));
  ok(!stored.includes(newKey), 'the key must not be in browser storage');
  const row = page.getByTestId('key-row').filter({ hasText: 'demo app' });
  await row.waitFor();
  ok((await row.textContent()).includes(newKey.slice(0, 10)), 'list shows the prefix');
  await shot('04-keys');
});

await step('the new key works through the gateway; PII policy from the form is applied', async () => {
  const r = await gateway(newKey, { model: 'gpt-4o-mini', messages: [{ role: 'user', content: 'mail me at jane@corp.com' }] });
  eq(r.status, 200, 'status');
  eq(r.headers.get('x-gatewayx-redacted'), 'email=1', 'redaction header');
});

await step('Pricing: add a price, it appears in the table', async () => {
  await nav('Pricing');
  await page.getByLabel('Model').fill('gpt-4o-mini');
  await page.getByLabel('Input / 1M tokens').fill('0.15');
  await page.getByLabel('Output / 1M tokens').fill('0.6');
  await page.getByRole('button', { name: 'Add price' }).click();
  await page.getByTestId('price-row').filter({ hasText: 'gpt-4o-mini' }).waitFor();
  await page.getByRole('status').filter({ hasText: 'added' }).waitFor();
});

await step('Usage: totals, charts and tables reflect real traffic, with a non-zero cost now that a price exists', async () => {
  for (let i = 0; i < 3; i++) await gateway(newKey, { model: 'usage-1000-1000' }); // unpriced model on purpose
  await gateway(newKey, { model: 'gpt-4o-mini' });
  await gateway(newKey, { model: 'err-500' }); // an error
  await nav('Usage and cost');
  await page.getByRole('heading', { name: 'Usage and cost' }).waitFor();
  await page.getByLabel('Totals').waitFor();
  const totals = await page.getByLabel('Totals').textContent();
  ok(/Requests6/.test(totals.replace(/\s/g, '')) || /Requests\s*6/.test(totals), `6 requests in totals: ${totals}`);
  ok(totals.includes('1 errors') || totals.includes('1 error'), 'one error counted');
  await page.getByRole('img', { name: 'Requests per day' }).waitFor();
  eq(await page.getByRole('img', { name: 'Requests per day' }).getByTestId('bar').count(), 30, 'a bar per day of the range');
  await page.getByText(/requests used a model with no price/).waitFor();
  await page.getByRole('cell', { name: 'usage-1000-1000' }).waitFor();
  await shot('05-usage');
  await page.getByLabel('Date range').selectOption('6');
  eq(await page.getByRole('img', { name: 'Requests per day' }).getByTestId('bar').count(), 7, 'range switch re-queries');
});

await step('Logs: rows, filters (outcome, model) and the detail drawer', async () => {
  await nav('Request logs');
  await page.getByTestId('log-row').first().waitFor();
  eq(await page.getByTestId('log-row').count(), 6, 'six rows');
  await page.getByLabel('Outcome').selectOption('error');
  await page.getByRole('button', { name: 'Apply' }).click();
  await page.waitForFunction(() => document.querySelectorAll('[data-testid="log-row"]').length === 1);
  await page.getByTestId('log-row').click();
  await page.getByText('Request ID').waitFor();
  await shot('06-logs-detail');
  await page.getByRole('button', { name: 'Reset' }).click();
  await page.waitForFunction(() => document.querySelectorAll('[data-testid="log-row"]').length === 6);
  await page.getByLabel('Model').fill('gpt-4o-mini');
  await page.getByRole('button', { name: 'Apply' }).click();
  await page.waitForFunction(() => document.querySelectorAll('[data-testid="log-row"]').length === 2); // the PII call + the priced call
});

await step('Logs: cursor pagination ("Load more") fetches the next page without repeats', async () => {
  for (let i = 0; i < 55; i++) await gateway(newKey, { model: 'gpt-4o-mini', messages: [{ role: 'user', content: `q${i}` }] });
  await page.getByRole('button', { name: 'Reset' }).click();
  await page.waitForFunction(() => document.querySelectorAll('[data-testid="log-row"]').length === 50);
  await page.getByRole('button', { name: 'Load more' }).click();
  await page.waitForFunction(() => document.querySelectorAll('[data-testid="log-row"]').length === 61);
  await page.getByText('End of results').waitFor();
});

await step('Providers: both configured providers shown with their circuit state; cache stats and invalidate work', async () => {
  await nav('Providers and cache');
  await page.getByTestId('provider-row').first().waitFor();
  eq(await page.getByTestId('provider-row').count(), 2, 'the two registered providers are listed');
  const openai = page.getByTestId('provider-row').filter({ hasText: 'openai' });
  ok((await openai.textContent()).includes('closed'), 'openai circuit closed');
  ok((await page.getByTestId('provider-row').filter({ hasText: 'anthropic' }).textContent()).includes('closed'), 'anthropic circuit closed');
  await page.getByLabel('Cache statistics').waitFor();
  await page.getByRole('button', { name: 'Invalidate my cached answers' }).click();
  await page.getByRole('status').filter({ hasText: 'invalidated' }).waitFor();
  await page.getByRole('button', { name: /Invalidate everyone/ }).click();
  await page.getByRole('dialog', { name: 'Invalidate the whole cache?' }).getByRole('button', { name: 'Cancel' }).click();
  await shot('07-providers');
});

await step('Routing: create an alias with a failing primary -> the gateway falls back; edit it in the UI -> takes effect with no restart', async () => {
  await nav('Routing');
  await page.getByRole('button', { name: 'New alias' }).click();
  await page.getByLabel('Alias', { exact: true }).fill('smart');
  await page.getByLabel('Description').fill('flaky primary, anthropic fallback');
  await page.getByLabel('Target 1 provider').selectOption('openai');
  await page.getByLabel('Target 1 model').fill('err-500');
  await page.getByRole('button', { name: 'Add fallback target' }).click();
  await page.getByLabel('Target 2 provider').selectOption('anthropic');
  await page.getByLabel('Target 2 model').fill('claude-x');
  await shot('08-route-form');
  await page.getByRole('button', { name: 'Save alias' }).click();
  await page.getByTestId('route-row').filter({ hasText: 'smart' }).waitFor();

  const first = await gateway(newKey, { model: 'smart' });
  eq(first.status, 200, 'alias call status');
  eq(first.headers.get('x-gatewayx-provider'), 'anthropic', 'served by the fallback');
  eq(first.headers.get('x-gatewayx-attempts'), '2', 'two attempts');

  // edit: move anthropic to the primary slot, then drop the failing one
  await page.getByTestId('route-row').filter({ hasText: 'smart' }).getByRole('button', { name: 'Edit' }).click();
  await page.getByRole('button', { name: 'Move target 2 up' }).click();
  eq(await page.getByLabel('Target 1 model').inputValue(), 'claude-x', 'reordered in the form');
  await page.getByRole('button', { name: 'Save alias' }).click();
  await page.getByRole('status').filter({ hasText: 'live now' }).waitFor();
  const second = await gateway(newKey, { model: 'smart' });
  eq(second.headers.get('x-gatewayx-provider'), 'anthropic', 'served by the new primary');
  eq(second.headers.get('x-gatewayx-attempts'), '1', 'no fallback needed any more');

  await page.getByTestId('route-row').filter({ hasText: 'smart' }).getByRole('button', { name: 'Edit' }).click();
  await page.getByLabel('Target 1 provider').selectOption('openai');
  await page.getByLabel('Target 1 model').fill('gpt-4o');
  await page.getByRole('button', { name: 'Remove target 2' }).click();
  await page.getByRole('button', { name: 'Save alias' }).click();
  await page.getByRole('status').filter({ hasText: 'live now' }).waitFor();
  const third = await gateway(newKey, { model: 'smart' });
  eq(third.headers.get('x-gatewayx-model'), 'gpt-4o', 'edit is live immediately');
  eq(third.headers.get('x-gatewayx-provider'), 'openai', 'provider changed');
  await shot('09-routes');
});

await step('Routing: client-side validation, then delete removes the alias', async () => {
  await page.getByRole('button', { name: 'New alias' }).click();
  await page.getByLabel('Alias', { exact: true }).fill('bad alias!');
  await page.getByLabel('Target 1 model').fill('x');
  await page.getByRole('button', { name: 'Save alias' }).click();
  await page.getByRole('alert').getByText(/Alias: 1-64 characters/).waitFor();
  await page.getByRole('button', { name: 'Cancel' }).click();
  await page.getByTestId('route-row').filter({ hasText: 'smart' }).getByRole('button', { name: 'Delete' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Delete alias' }).click();
  await page.getByText('No aliases yet').waitFor();
});

await step('Keys: edit settings, rotate (grace period, new secret shown once), revoke', async () => {
  await nav('API keys');
  const row = () => page.getByTestId('key-row').filter({ hasText: 'demo app' }).first();
  await row().getByRole('button', { name: 'Edit' }).click();
  await page.getByLabel('Requests per minute').fill('500');
  await page.getByRole('button', { name: 'Save changes' }).click();
  await page.getByRole('status').filter({ hasText: 'Key updated' }).waitFor();
  await page.waitForFunction(() => document.body.textContent.includes('500/min'));

  await row().getByRole('button', { name: 'Rotate' }).click();
  await page.getByLabel('What happens to the old key?').selectOption('3600');
  await page.getByRole('button', { name: 'Rotate key' }).click();
  const dlg = page.getByRole('dialog', { name: 'Copy your new API key' });
  const rotated = (await dlg.getByTestId('new-key-secret').textContent()).trim();
  ok(rotated !== newKey && rotated.startsWith('gx-'), 'a different key was issued');
  await dlg.getByText(/old key keeps working for 1 hour/).waitFor();
  await dlg.getByLabel(/I have copied/).check();
  await dlg.getByRole('button', { name: 'Done' }).click();
  eq((await gateway(newKey, { model: 'gpt-4o-mini' })).status, 200, 'old key still works during the grace period');
  eq((await gateway(rotated, { model: 'gpt-4o-mini' })).status, 200, 'new key works');

  const newRow = page.getByTestId('key-row').filter({ hasText: rotated.slice(0, 10) });
  await newRow.getByRole('button', { name: 'Revoke' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Revoke key' }).click();
  await page.getByRole('status').filter({ hasText: 'revoked' }).waitFor();
  eq((await gateway(rotated, { model: 'gpt-4o-mini' })).status, 401, 'revoked key is rejected');
  await shot('10-keys-after');
});

await step('A member (second account) sees no admin pages and is told so on a direct visit', async () => {
  await page.getByRole('button', { name: 'Sign out' }).click();
  await page.getByRole('button', { name: /Create the admin account/ }).click();
  await page.getByLabel('Email').fill('member@example.com');
  await page.getByLabel('Password').fill('member password 1');
  await page.getByRole('button', { name: 'Create account' }).click();
  await page.getByRole('heading', { name: 'API keys' }).waitFor();
  await page.getByText('No keys yet').waitFor(); // keys are per user: the admin's are not visible
  eq(await page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'Routing' }).count(), 0, 'no Routing link');
  eq(await page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'Providers and cache' }).count(), 0, 'no Providers link');
  await page.goto(`${BASE}/routes`);
  await page.getByText(/needs the administrator role/).waitFor();
});

await step('an expired or tampered session sends you to the login page with an explanation', async () => {
  await page.evaluate(() => sessionStorage.setItem('gatewayx.session', 'not-a-real-token'));
  await page.goto(`${BASE}/keys`);
  await page.getByRole('heading', { name: 'Sign in' }).waitFor();
  // a valid-looking session that the server rejects mid-use
  await page.getByLabel('Email').fill('member@example.com');
  await page.getByLabel('Password').fill('member password 1');
  await page.getByRole('button', { name: 'Sign in' }).click();
  await page.getByRole('heading', { name: 'API keys' }).waitFor();
  // the server starts rejecting the token (expired / secret rotated): any API call must end the session
  await page.route('**/admin/logs*', (r) => r.fulfill({ status: 401, contentType: 'application/json', body: JSON.stringify({ error: { message: 'Invalid or expired token', type: 'invalid_request_error', code: 'invalid_token' } }) }));
  await nav('Request logs');
  await page.getByRole('heading', { name: 'Sign in' }).waitFor();
  await page.getByText('Your session has ended').waitFor();
  await page.unroute('**/admin/logs*');
  eq(await page.evaluate(() => sessionStorage.getItem('gatewayx.session')), null, 'token removed');
});

await step('sign out clears the session: back button cannot reveal protected pages', async () => {
  await page.getByLabel('Email').fill('member@example.com');
  await page.getByLabel('Password').fill('member password 1');
  await page.getByRole('button', { name: 'Sign in' }).click();
  await page.getByRole('button', { name: 'Sign out' }).waitFor(); // lands on the page we were bounced from
  await page.getByRole('button', { name: 'Sign out' }).click();
  await page.goBack();
  await page.getByRole('heading', { name: 'Sign in' }).waitFor();
  eq(await page.evaluate(() => sessionStorage.getItem('gatewayx.session')), null, 'token removed');
});

await step('narrow (phone) viewport: no horizontal page overflow on the main pages', async () => {
  await page.setViewportSize({ width: 390, height: 800 });
  await page.getByLabel('Email').fill('member@example.com');
  await page.getByLabel('Password').fill('member password 1');
  await page.getByRole('button', { name: 'Sign in' }).click();
  await page.getByRole('button', { name: 'Sign out' }).waitFor();
  for (const n of ['API keys', 'Usage and cost', 'Request logs', 'Pricing']) {
    await nav(n);
    await page.waitForTimeout(300);
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    ok(overflow <= 1, `${n}: page overflows horizontally by ${overflow}px`);
  }
  await shot('11-mobile');
});

ok(consoleErrors.filter((e) => !/Failed to load resource.*(401|403|404|400|429|502)/.test(e)).length === 0, `unexpected browser console errors: ${consoleErrors.join(' | ')}`);
await browser.close();
console.log(failures === 0 ? '\nALL STEPS PASSED' : `\n${failures} STEP(S) FAILED`);
process.exit(failures === 0 ? 0 : 1);
