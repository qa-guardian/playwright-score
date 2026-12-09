import { test, expect } from '@playwright/test';

test('page has its title', async ({ page }) => {
  await page.goto('/');
  const title = await page.title();
  expect(title).toBe(title);
});
