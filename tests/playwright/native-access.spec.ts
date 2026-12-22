import { expect, test } from '@playwright/test';
import { loginAsAdmin } from './helpers.js';
import { docxMime, sampleDocx, samplePdf } from '../sample-documents.js';

test('native login keeps password recovery available on an incomplete SSO redirect', async ({ page }) => {
  await page.route('**/api/v4/sso/providers', async route => route.fulfill({ json: { oidc: { enabled: true } } }));
  await page.route('**/api/v4/auth/oathweave/start', async route => {
    expect(route.request().method()).toBe('POST');
    await route.fulfill({ json: { authorization_url: 'https://identity.example.test/auth/authorize' } });
  });
  await page.route('https://identity.example.test/auth/authorize', async route => route.fulfill({ body: 'Synthetic consent page' }));
  await page.goto('/login');
  const sso = page.getByRole('button', { name: 'Continue with Oathweave' });
  await expect(sso).toBeVisible();
  await page.screenshot({ path: 'output/playwright/native-login.png' });
  await sso.click();
  await expect(page).toHaveURL('https://identity.example.test/auth/authorize');
  await page.goto('/login?sso=refused');
  await expect(page.getByRole('alert')).toContainText('Oathweave sign-in failed');
  await expect(page.getByRole('button', { name: 'Sign in', exact: true })).toBeVisible();
});

for (const [width, height] of [[1360, 900], [390, 844]] as const) {
  test(`native chat sends documents without inline previews at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    await loginAsAdmin(page);
    const message = 'Attachments for review ' + String(width);
    await page.getByLabel('Message', { exact: true }).fill(message);
    await page.locator('input[type=file][name=files]').setInputFiles([
      { name: 'summary.pdf', mimeType: 'application/pdf', buffer: samplePdf },
      { name: 'summary.docx', mimeType: docxMime, buffer: sampleDocx() }
    ]);
    await expect(page.getByLabel('Selected attachments')).toContainText('summary.docx');
    await page.getByRole('button', { name: 'Send', exact: true }).click();
    const post = page.getByRole('article').filter({ hasText: message });
    for (const name of ['summary.pdf', 'summary.docx']) {
      const link = post.getByRole('link', { name: 'Attachment ' + name });
      await expect(link).toBeVisible();
      const file = await link.getAttribute('href');
      if (!file) throw new Error('Missing authenticated attachment URL');
      const response = await page.request.get(file);
      expect(response.status()).toBe(200);
      expect(response.headers()['content-disposition']).toContain('attachment');
    }
    await expect(post.getByAltText('Attachment preview')).toHaveCount(0);
    expect(await page.evaluate(() => document.body.scrollWidth <= innerWidth)).toBe(true);
    await page.screenshot({ path: 'output/playwright/native-chat-' + String(width) + '.png' });
  });
}
