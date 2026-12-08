import { test, expect } from '@playwright/test';

test('title matches heading', async ({ page }) => {
  await page.goto('/');
  const title = await page.title();
  const heading = await page.getByRole('heading').innerText();
  expect(title).toBe(heading);
});
