import { expect, test, type Page } from '@playwright/test';

function makeGroups(count: number) {
  const sections = ['系统', '入口', 'AI', '地区'];
  return Array.from({ length: count }, (_, index) => {
    const num = String(index + 1).padStart(2, '0');
    return {
      id: `g-${num}`,
      name: `策略组 ${num}`,
      type: index % 2 === 0 ? 'select' : 'url-test',
      section: sections[Math.min(Math.floor(index / 12), sections.length - 1)],
      rank: (index + 1) * 10,
      proxies: ['DIRECT'],
    };
  });
}

async function mountGroupsWorkspace(page: Page, groups: ReturnType<typeof makeGroups>) {
  await page.addInitScript(() => localStorage.setItem('pm.admin-key', 'test-admin'));
  await page.route('**/api/v1/**', (route) => {
    const path = new URL(route.request().url()).pathname.slice('/api/v1'.length);
    const profiles = [{ id: 'p', name: 'home', kind: 'normal' }];
    if (path === '/proxy-groups') {
      return route.fulfill({ json: { data: groups, meta: { configVersion: 1 } } });
    }
    const data: Record<string, unknown> = {
      '/bootstrap': { profiles, status: { state: 'configured' } },
      '/profiles': profiles,
      '/rules/summary': { policies: {}, total: 0, enabled: 0, disabled: 0 },
      '/proxy-group-templates': [],
      '/subscriptions': [],
      '/collections': [],
      '/preview': {
        node_names: [],
        nodes_by_sub: {},
        node_types: {},
        has_proxy_providers: false,
      },
    };
    return route.fulfill({ json: { data: data[path] ?? [] } });
  });
}

test('long proxy group list scrolls to the last item without clipping the footer', async ({
  page,
}) => {
  await mountGroupsWorkspace(page, makeGroups(45));
  await page.goto('/p/home/groups');

  const aside = page.locator('main aside').first();
  const firstLink = aside.getByRole('link', { name: '选择策略组「策略组 01」' });
  const lastLink = aside.getByRole('link', { name: '选择策略组「策略组 45」' });
  const footer = aside.getByText('调整顺序，客户端里按这个顺序显示');

  await expect(firstLink).toBeVisible();
  await expect(lastLink).toBeAttached();

  const viewport = page.viewportSize();
  expect(viewport).not.toBeNull();

  const cardBox = await aside.boundingBox();
  expect(cardBox).not.toBeNull();
  expect(cardBox!.height).toBeLessThanOrEqual(viewport!.height - 48 + 1);

  const footerBox = await footer.boundingBox();
  expect(footerBox).not.toBeNull();
  expect(footerBox!.y + footerBox!.height).toBeLessThanOrEqual(cardBox!.y + cardBox!.height + 1);

  const beforeWheelBox = await lastLink.boundingBox();
  expect(beforeWheelBox).not.toBeNull();
  expect(beforeWheelBox!.y).toBeGreaterThanOrEqual(footerBox!.y - 1);

  await firstLink.hover();
  await page.mouse.wheel(0, 4000);
  await expect
    .poll(async () => (await lastLink.boundingBox())?.y ?? Number.POSITIVE_INFINITY)
    .toBeLessThan(beforeWheelBox!.y);

  await lastLink.scrollIntoViewIfNeeded();
  const afterScrollBox = await lastLink.boundingBox();
  expect(afterScrollBox).not.toBeNull();
  expect(afterScrollBox!.y).toBeGreaterThanOrEqual(cardBox!.y - 1);
  expect(afterScrollBox!.y + afterScrollBox!.height).toBeLessThanOrEqual(footerBox!.y + 1);

  await lastLink.click();
  await expect(page).toHaveURL(/\/p\/home\/groups\/g-45$/);
});

test('short proxy group list stays compact and interactive', async ({ page }) => {
  await mountGroupsWorkspace(page, makeGroups(2));
  await page.goto('/p/home/groups');

  const aside = page.locator('main aside').first();
  const secondLink = aside.getByRole('link', { name: '选择策略组「策略组 02」' });
  await expect(secondLink).toBeVisible();

  const cardBox = await aside.boundingBox();
  expect(cardBox).not.toBeNull();
  expect(cardBox!.height).toBeGreaterThan(150);
  expect(cardBox!.height).toBeLessThan(450);

  await secondLink.click();
  await expect(page).toHaveURL(/\/p\/home\/groups\/g-02$/);
});
