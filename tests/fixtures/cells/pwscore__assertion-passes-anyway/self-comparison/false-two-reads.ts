import { test, expect } from '@playwright/test';

test('title is stable', async ({ page }) => {
  await page.goto('/');
  const first = await page.title();
  expect(await page.title()).toBe(first);
});
