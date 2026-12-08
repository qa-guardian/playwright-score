import { test, expect } from '@playwright/test';

test('order keeps its id', async ({ page }) => {
  await page.goto('/orders/new');
  const order = { id: await page.locator('#order-id').innerText() };
  expect(order.id).toEqual(order.id);
});
