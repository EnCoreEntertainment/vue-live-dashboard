import type { Item, SummaryResponse } from '@live-dashboard/shared';
import { expect, test, type Page } from '@playwright/test';
import {
  ApiServer,
  disconnectClients,
  getItems,
  getMetrics,
  getSummary,
  setGeneratorPaused,
} from './api';

test.describe.configure({ mode: 'serial' });

let api!: ApiServer;

test.beforeAll(async () => {
  api = new ApiServer();
  await api.start();
});

test.afterAll(async () => {
  await api.cleanup();
});

function trackPageErrors(page: Page): string[] {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(`pageerror: ${error.message}`));
  page.on('console', (message) => {
    if (message.type() === 'error') errors.push(`console.error: ${message.text()}`);
  });
  return errors;
}

function parseNumber(text: string): number {
  return Number(text.replace(/[^\d-]/g, ''));
}

async function readLastEventId(page: Page): Promise<number> {
  return parseNumber(await page.getByTestId('last-event-id').innerText());
}

async function waitForConnected(page: Page, timeout = 25_000): Promise<void> {
  await expect(page.getByTestId('connection-status')).toHaveAttribute('data-status', 'connected', {
    timeout,
  });
}

async function waitForLastEventIdAbove(page: Page, target: number, timeout = 15_000) {
  await expect
    .poll(async () => readLastEventId(page), { timeout })
    .toBeGreaterThan(target);
}

async function pauseGeneratorAndWaitForConvergence(page: Page): Promise<void> {
  await setGeneratorPaused(true);
  await expect
    .poll(
      async () => {
        const [metrics, lastEventId] = await Promise.all([getMetrics(), readLastEventId(page)]);
        return lastEventId === metrics.lastEventId;
      },
      { timeout: 15_000, intervals: [100, 100, 150, 200, 300] },
    )
    .toBe(true);
}

async function fetchAllItemsById(): Promise<Item[]> {
  const result: Item[] = [];
  let cursor: string | null = null;
  let guard = 0;
  do {
    const suffix = cursor ? `&cursor=${encodeURIComponent(cursor)}` : '';
    const page = await getItems(`sort=id&order=asc&limit=1000${suffix}`);
    result.push(...page.items);
    cursor = page.nextCursor;
    guard += 1;
    if (guard > 20) throw new Error('Pagination did not terminate');
  } while (cursor);
  return result;
}

/**
 * Compares the Pinia store state (exposed for tests via window.__liveDashboard)
 * with the REST API while the generator is paused, so both sides see the exact
 * same event position. Also checks that the virtualized DOM shows the leading
 * rows in the same order as REST.
 */
async function expectStoreMatchesRest(page: Page): Promise<void> {
  const snapshot = await page.evaluate(() => window.__liveDashboard!.snapshot());
  const [metrics, summary, allItems] = await Promise.all([
    getMetrics(),
    getSummary(),
    fetchAllItemsById(),
  ]);

  expect(metrics.generatorPaused).toBe(true);
  expect(snapshot.lastEventId).toBe(metrics.lastEventId);
  expect(snapshot.lastEventId).toBe(summary.asOfEventId);
  expect(snapshot.epoch).toBe(summary.epoch);
  expect(snapshot.total).toBe(summary.total);
  expect(snapshot.summary).toEqual(summary.byStatus);
  expect(allItems).toHaveLength(summary.total);

  const serverById = new Map(allItems.map((item) => [item.id, item]));
  const seen = new Set<string>();
  for (const item of snapshot.items) {
    expect(seen.has(item.id), `duplicate item ${item.id} in store`).toBe(false);
    seen.add(item.id);
    const remote = serverById.get(item.id);
    expect(remote, `store has item ${item.id} missing on the server`).toBeDefined();
    expect({ id: item.id, version: item.version, status: item.status }).toEqual({
      id: remote!.id,
      version: remote!.version,
      status: remote!.status,
    });
  }
  expect(snapshot.loaded).toBe(snapshot.items.length);

  const scrollTop = await page
    .locator('.table-viewport')
    .evaluate((element) => element.scrollTop);
  if (scrollTop === 0) {
    expect(snapshot.items.length).toBeGreaterThan(10);
    const domRows = await page.locator('.tr').evaluateAll((rows) =>
      rows.map((row) => ({
        id: (row as HTMLElement).dataset.itemId,
        version: Number((row as HTMLElement).dataset.version),
      })),
    );
    expect(domRows.length).toBeGreaterThan(0);
    for (const [index, row] of domRows.entries()) {
      const remote = allItems[index];
      expect(remote, `REST has no item at index ${index}`).toBeDefined();
      expect(row).toEqual({ id: remote!.id, version: remote!.version });
    }
  }
}

function summaryTotal(summary: SummaryResponse): number {
  return summary.total;
}

test('1. загрузка, WS-подключение, 1000+ строк, виртуализация и live-обновления без ошибок в консоли', async ({
  page,
}) => {
  const errors = trackPageErrors(page);
  await page.goto('/');
  await waitForConnected(page);

  const rows = page.locator('.tr');
  await expect.poll(async () => rows.count(), { timeout: 15_000 }).toBeGreaterThan(5);
  const initialRowCount = await rows.count();
  expect(initialRowCount).toBeLessThanOrEqual(60);

  // За время загрузки могли прийти live-создания, поэтому строк ≥ 1000, но не сильно больше.
  const loadedCount = parseNumber(await page.getByTestId('loaded-count').innerText());
  expect(loadedCount).toBeGreaterThanOrEqual(1000);
  expect(loadedCount).toBeLessThan(1100);
  expect(
    parseNumber(await page.getByTestId('total-count').innerText()),
  ).toBeGreaterThanOrEqual(1000);
  await expect(page.getByTestId('load-more')).toBeVisible();

  // REST-снапшот тоже отдаёт ≥ 1000 строк.
  const restSummary = await getSummary();
  expect(summaryTotal(restSummary)).toBeGreaterThanOrEqual(1000);
  const restPage = await getItems('limit=1000&sort=id&order=asc');
  expect(restPage.items).toHaveLength(1000);
  expect(restPage.nextCursor).not.toBeNull();

  // Live-поток: lastEventId растёт, счётчик событий/с положительный, строки подсвечиваются.
  const firstEventId = await readLastEventId(page);
  expect(firstEventId).toBeGreaterThan(0);
  await waitForLastEventIdAbove(page, firstEventId + 10);
  await expect
    .poll(async () => parseNumber(await page.getByTestId('events-per-sec').innerText()), {
      timeout: 10_000,
    })
    .toBeGreaterThan(0);
  await expect
    .poll(async () => page.locator('.tr.is-flash').count(), { timeout: 15_000 })
    .toBeGreaterThan(0);

  // Виртуализация: при прокрутке вниз в DOM всё ещё ≤ 60 строк, окно сдвигается.
  const firstBefore = await rows.first().getAttribute('data-item-id');
  await page
    .locator('.table-viewport')
    .evaluate((element) => {
      element.scrollTop = element.scrollHeight;
    });
  await expect
    .poll(async () => rows.first().getAttribute('data-item-id'), { timeout: 5_000 })
    .not.toBe(firstBefore);
  const bottomRowCount = await rows.count();
  expect(bottomRowCount).toBeLessThanOrEqual(60);
  expect(bottomRowCount).toBeGreaterThan(5);

  await page
    .locator('.table-viewport')
    .evaluate((element) => {
      element.scrollTop = 0;
    });
  await expect.poll(async () => rows.count(), { timeout: 5_000 }).toBeLessThanOrEqual(60);

  expect(errors, errors.join('\n')).toEqual([]);
});

test('2. поиск с debounce 300 мс, фильтр по статусу и сортировка через REST', async ({
  page,
}) => {
  await page.goto('/');
  await waitForConnected(page);
  await setGeneratorPaused(true);
  try {
    await expect
      .poll(async () => (await readLastEventId(page)) === (await getMetrics()).lastEventId, {
        timeout: 15_000,
      })
      .toBe(true);

    // Берём существующую строку из REST: за время теста 1 часть item-000x могла быть удалена генератором.
    const firstPage = await getItems('limit=1000&sort=id&order=asc');
    const firstExpectedId = firstPage.items[0]!.id;
    const candidates = await getItems(
      `limit=50&sort=id&order=asc&q=${encodeURIComponent('Item 000')}`,
    );
    const target = candidates.items[candidates.items.length - 1]!;
    const partialQuery = target.name.slice(0, 8); // "Item 000"

    const itemRequests: URL[] = [];
    page.on('request', (request) => {
      const url = new URL(request.url());
      if (url.pathname === '/api/items') itemRequests.push(url);
    });

    const search = page.getByTestId('search-input');

    // Вводим значения через evaluate, чтобы пауза между ними гарантированно была меньше 300 мс
    // даже на медленной машине (обычный fill может занять больше времени из-за actionability checks).
    const typeSearch = (value: string): Promise<void> =>
      page.evaluate((next) => {
        const input = document.querySelector<HTMLInputElement>('[data-testid="search-input"]');
        if (!input) throw new Error('search input not found');
        input.value = next;
        input.dispatchEvent(new Event('input', { bubbles: true }));
      }, value);

    await typeSearch(partialQuery);
    await page.waitForTimeout(100);
    expect(itemRequests).toHaveLength(0);

    await typeSearch(target.name);
    // Сразу после ввода запрос ещё не уходит: ждём debounce 300 мс.
    expect(itemRequests).toHaveLength(0);
    await expect.poll(async () => itemRequests.length, { timeout: 5_000 }).toBe(1);
    // Старый таймер первого ввода отменён: запроса с partialQuery нет.
    expect(itemRequests[0]!.searchParams.get('q')).toBe(target.name);

    await expect(page.locator('.tr')).toHaveCount(1);
    await expect(page.locator('.tr').first()).toHaveAttribute('data-item-id', target.id);
    expect(parseNumber(await page.getByTestId('loaded-count').innerText())).toBe(1);
    expect(parseNumber(await page.getByTestId('total-count').innerText())).toBe(1);

    // Сброс поиска возвращает полную первую 1000 строк.
    await search.fill('');
    await expect
      .poll(async () => page.locator('.tr').first().getAttribute('data-item-id'), {
        timeout: 10_000,
      })
      .toBe(firstExpectedId);
    await expect
      .poll(async () => parseNumber(await page.getByTestId('loaded-count').innerText()), {
        timeout: 10_000,
      })
      .toBe(1000);

    // Серверная сортировка по сумме: первый клик включает desc.
    await page.locator('.th', { hasText: 'Сумма' }).click();
    const expectedTop = await getItems('limit=1000&sort=amount&order=desc');
    await expect
      .poll(async () => page.locator('.tr').first().getAttribute('data-item-id'), {
        timeout: 10_000,
      })
      .toBe(expectedTop.items[0]!.id);
    expect(
      itemRequests.some(
        (url) => url.searchParams.get('sort') === 'amount' && url.searchParams.get('order') === 'desc',
      ),
    ).toBe(true);

    // Серверный фильтр по статусу; сортировка по сумме сохраняется.
    await page.getByTestId('status-filter').selectOption('blocked');
    const summary = await getSummary();
    expect(summary.byStatus.blocked).toBeGreaterThan(0);
    expect(summary.byStatus.blocked).toBeLessThan(1000);
    await expect
      .poll(async () => parseNumber(await page.getByTestId('total-count').innerText()), {
        timeout: 10_000,
      })
      .toBe(summary.byStatus.blocked);

    const filtered = await getItems('limit=1000&status=blocked&sort=amount&order=desc');
    expect(filtered.items).toHaveLength(summary.byStatus.blocked);
    expect(filtered.nextCursor).toBeNull();
    await expect
      .poll(async () => page.locator('.tr').first().getAttribute('data-item-id'), {
        timeout: 10_000,
      })
      .toBe(filtered.items[0]!.id);
    await expect
      .poll(
        async () => {
          const count = await page.locator('.tr').count();
          return count > 0 && (await page.locator('.tr [data-status="blocked"]').count()) === count;
        },
        { timeout: 10_000 },
      )
      .toBe(true);
    expect(parseNumber(await page.getByTestId('loaded-count').innerText())).toBe(
      summary.byStatus.blocked,
    );
    expect(
      itemRequests.some(
        (url) =>
          url.searchParams.get('status') === 'blocked' &&
          url.searchParams.get('sort') === 'amount' &&
          url.searchParams.get('order') === 'desc',
      ),
    ).toBe(true);

    // Повторный клик по «Сумма» переключает направление на asc.
    await page.locator('.th', { hasText: 'Сумма' }).click();
    const ascending = await getItems('limit=1000&status=blocked&sort=amount&order=asc');
    await expect
      .poll(async () => page.locator('.tr').first().getAttribute('data-item-id'), {
        timeout: 10_000,
      })
      .toBe(ascending.items[0]!.id);

    // Сброс фильтра статуса.
    await page.getByTestId('status-filter').selectOption('');
    await expect
      .poll(async () => parseNumber(await page.getByTestId('loaded-count').innerText()), {
        timeout: 10_000,
      })
      .toBe(1000);
  } finally {
    await setGeneratorPaused(false);
  }
});

test('3. пауза и возобновление потока, затем точная сверка store с REST-снапшотом', async ({
  page,
}) => {
  await page.goto('/');
  await waitForConnected(page);
  await waitForLastEventIdAbove(page, 3);

  const initialLastEventId = await readLastEventId(page);
  const pauseButton = page.getByTestId('pause-toggle');
  await pauseButton.click();
  await expect(page.getByTestId('paused-banner')).toBeVisible();
  await expect(pauseButton).toContainText('Продолжить');

  const pausedAt = await readLastEventId(page);
  await expect
    .poll(
      async () => {
        const text = await page.getByTestId('paused-banner').innerText();
        const match = /в буфере\s+(\d+)/.exec(text);
        return match ? Number(match[1]) : 0;
      },
      { timeout: 10_000 },
    )
    .toBeGreaterThan(5);

  // Пока поток на паузе, lastEventId и отрисованные строки не меняются.
  const domBefore = await page
    .locator('.tr')
    .evaluateAll((rows) => rows.map((row) => (row as HTMLElement).dataset.itemId));
  await page.waitForTimeout(600);
  expect(await readLastEventId(page)).toBe(pausedAt);
  const domDuring = await page
    .locator('.tr')
    .evaluateAll((rows) => rows.map((row) => (row as HTMLElement).dataset.itemId));
  expect(domDuring).toEqual(domBefore);

  // Возобновление применяет буфер: lastEventId догоняет сервер, дублей строк нет.
  await pauseButton.click();
  await expect(page.getByTestId('paused-banner')).toHaveCount(0);
  await expect(pauseButton).toContainText('Пауза');
  await waitForLastEventIdAbove(page, pausedAt + 5);
  const renderedIds = await page
    .locator('.tr')
    .evaluateAll((rows) => rows.map((row) => (row as HTMLElement).dataset.itemId));
  expect(new Set(renderedIds).size).toBe(renderedIds.length);

  // Останавливаем генератор и сверяем store с REST-снапшотом.
  await pauseGeneratorAndWaitForConvergence(page);
  await expectStoreMatchesRest(page);
  const snapshot = await page.evaluate(() => window.__liveDashboard!.snapshot());
  expect(snapshot.paused).toBe(false);
  expect(snapshot.lastEventId).toBeGreaterThan(initialLastEventId);
  expect(snapshot.loaded).toBe(snapshot.items.length);
  await setGeneratorPaused(false);
});

test('4. тёмная/светлая тема и адаптивность на 1024px', async ({ page }) => {
  await page.setViewportSize({ width: 1024, height: 800 });
  const errors = trackPageErrors(page);
  await page.goto('/');
  await waitForConnected(page);
  await expect.poll(async () => page.locator('.tr').count(), { timeout: 15_000 }).toBeGreaterThan(5);

  expect(
    await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1),
  ).toBe(true);
  await expect(page.getByTestId('summary-total')).toBeVisible();
  await expect(page.locator('.table-head')).toBeVisible();
  await expect(page.getByTestId('search-input')).toBeVisible();
  await expect(page.getByTestId('pause-toggle')).toBeVisible();

  const initialTheme = await page.locator('html').getAttribute('data-theme');
  expect(['light', 'dark']).toContain(initialTheme);
  const expectedTheme = initialTheme === 'dark' ? 'light' : 'dark';
  const bgBefore = await page.evaluate(() => getComputedStyle(document.body).backgroundColor);

  await page.getByTestId('theme-toggle').click();
  await expect(page.locator('html')).toHaveAttribute('data-theme', expectedTheme);
  await expect
    .poll(async () => page.evaluate(() => localStorage.getItem('live-dashboard-theme')))
    .toBe(expectedTheme);
  // У body есть transition 0.25s по background-color, поэтому ждём завершения перехода.
  await expect
    .poll(async () => page.evaluate(() => getComputedStyle(document.body).backgroundColor), {
      timeout: 3_000,
    })
    .not.toBe(bgBefore);
  expect(
    await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1),
  ).toBe(true);

  // Тема сохраняется после перезагрузки и восстанавливается до отрисовки.
  await page.reload();
  await expect(page.locator('html')).toHaveAttribute('data-theme', expectedTheme);
  await waitForConnected(page);
  await expect.poll(async () => page.locator('.tr').count(), { timeout: 15_000 }).toBeGreaterThan(5);
  expect(
    await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1),
  ).toBe(true);
  expect(errors, errors.join('\n')).toEqual([]);
});

test('5. перезапуск сервера и разрыв WS: reconnecting → connected, resume через lastEventId без REST-сброса', async ({
  page,
}) => {
  await page.goto('/');
  await waitForConnected(page);
  await waitForLastEventIdAbove(page, 5);

  let itemRequests = 0;
  page.on('request', (request) => {
    const url = new URL(request.url());
    if (url.pathname === '/api/items') itemRequests += 1;
  });

  const epochBefore = (await getMetrics()).epoch;
  const beforeRestart = await readLastEventId(page);

  // --- Перезапуск процесса сервера: SIGTERM → сохранение состояния → старт ---
  await api.stop();
  await expect(page.getByTestId('connection-status')).toHaveAttribute(
    'data-status',
    'reconnecting',
    { timeout: 10_000 },
  );
  await expect(page.getByTestId('connection-status')).toContainText('Переподключение');
  // Пока сервер лежит, lastEventId заморожен на значении после последнего полученного батча.
  const stoppedAt = await readLastEventId(page);
  expect(stoppedAt).toBeGreaterThanOrEqual(beforeRestart);
  await page.waitForTimeout(3000);
  await expect(page.getByTestId('connection-status')).toHaveAttribute(
    'data-status',
    'reconnecting',
  );
  expect(await readLastEventId(page)).toBe(stoppedAt);

  await api.start();
  await waitForConnected(page);
  const metricsAfterRestart = await getMetrics();
  expect(metricsAfterRestart.epoch).toBe(epochBefore);
  expect(metricsAfterRestart.lastEventId).toBeGreaterThanOrEqual(beforeRestart);
  expect(itemRequests).toBe(0); // resume, а не REST-resync

  const afterRestart = await readLastEventId(page);
  await waitForLastEventIdAbove(page, Math.max(afterRestart, beforeRestart) + 5);
  await expect.poll(async () => (await getMetrics()).wsClients, { timeout: 10_000 }).toBe(1);

  // --- Разрыв WS при работающем сервере: события копятся, replay их догоняет ---
  const requestsBeforeDrop = itemRequests;
  const lastBeforeDrop = await readLastEventId(page);
  await page.evaluate(() => {
    const element = document.querySelector('[data-testid="connection-status"]');
    const log: string[] = [];
    (window as unknown as { __statusLog: string[] }).__statusLog = log;
    if (element) {
      log.push(element.getAttribute('data-status') ?? '');
      new MutationObserver(() => log.push(element.getAttribute('data-status') ?? '')).observe(element, {
        attributes: true,
        attributeFilter: ['data-status'],
      });
    }
  });
  const dropped = await disconnectClients();
  expect(dropped.closed).toBe(1);
  // После разрыва клиент сам переподключается и получает replay пропущенных событий.
  await expect
    .poll(async () => readLastEventId(page), { timeout: 15_000 })
    .toBeGreaterThan(lastBeforeDrop);
  await waitForConnected(page, 15_000);
  const statusLog = await page.evaluate(
    () => (window as unknown as { __statusLog: string[] }).__statusLog,
  );
  expect(statusLog).toContain('reconnecting');
  expect(statusLog[statusLog.length - 1]).toBe('connected');
  // Если бы replay не пришёл, клиент обнаружил бы gap и запросил REST.
  expect(itemRequests).toBe(requestsBeforeDrop);
  await expect.poll(async () => (await getMetrics()).wsClients, { timeout: 10_000 }).toBe(1);

  // --- Консистентность с REST после всех переподключений ---
  await pauseGeneratorAndWaitForConvergence(page);
  await expectStoreMatchesRest(page);
  const snapshot = await page.evaluate(() => window.__liveDashboard!.snapshot());
  expect(snapshot.epoch).toBe(epochBefore);
  expect(snapshot.reloadCount).toBe(1);
  expect(itemRequests).toBe(requestsBeforeDrop);
  await setGeneratorPaused(false);
});

test('6. переполнение кольцевого буфера: resync-required → REST-перезагрузка и консистентность', async ({
  page,
}) => {
  await page.goto('/');
  await waitForConnected(page);
  await waitForLastEventIdAbove(page, 10);
  await expect.poll(async () => (await getMetrics()).wsClients, { timeout: 10_000 }).toBe(1);

  let itemRequests = 0;
  page.on('request', (request) => {
    const url = new URL(request.url());
    if (url.pathname === '/api/items') itemRequests += 1;
  });

  const epochBefore = (await getMetrics()).epoch;

  // Пауза клиента замораживает его lastEventId, пока сервер продолжает генерировать события.
  await page.getByTestId('pause-toggle').click();
  await expect(page.getByTestId('paused-banner')).toBeVisible();
  const pausedAt = await readLastEventId(page);
  await page.waitForTimeout(1200);
  const metricsBeforeOutage = await getMetrics();
  expect(metricsBeforeOutage.lastEventId - pausedAt).toBeGreaterThan(10);
  const serverPosition = metricsBeforeOutage.lastEventId;

  // Сервер стартует с кольцевым буфером на 5 событий и выключенным генератором:
  // состояние и epoch сохранены, но клиентский lastEventId уже вне буфера.
  await api.restart({ env: { RING_BUFFER_SIZE: '5', GENERATOR: 'off' } });
  const metricsAfterRestart = await getMetrics();
  // Генератор мог успеть создать события между снятием метрик и остановкой процесса,
  // поэтому фиксируем позицию уже после старта с GENERATOR=off — дальше она не меняется.
  const resumePosition = metricsAfterRestart.lastEventId;
  expect(resumePosition).toBeGreaterThanOrEqual(serverPosition);
  expect(metricsAfterRestart.epoch).toBe(epochBefore);
  expect(metricsAfterRestart.bufferSize).toBe(5);
  expect(resumePosition - pausedAt).toBeGreaterThan(5);

  await expect(page.getByTestId('connection-status')).toHaveAttribute(
    'data-status',
    'reconnecting',
    { timeout: 10_000 },
  );
  await waitForConnected(page);
  // resync-required → клиент перезапросил REST (в отличие от resume).
  await expect.poll(async () => itemRequests, { timeout: 10_000 }).toBeGreaterThanOrEqual(1);
  await expect
    .poll(async () => page.evaluate(() => window.__liveDashboard!.snapshot().lastEventId), {
      timeout: 10_000,
    })
    .toBe(resumePosition);

  // Клиент всё ещё на паузе: буфер содержит старые события, которые после resume станут дублями.
  const snapshotPaused = await page.evaluate(() => window.__liveDashboard!.snapshot());
  expect(snapshotPaused.paused).toBe(true);
  expect(snapshotPaused.reloadCount).toBeGreaterThanOrEqual(2);
  expect(snapshotPaused.epoch).toBe(epochBefore);

  await page.getByTestId('pause-toggle').click();
  await expect(page.getByTestId('paused-banner')).toHaveCount(0);
  await expectStoreMatchesRest(page);
  const snapshot = await page.evaluate(() => window.__liveDashboard!.snapshot());
  expect(snapshot.duplicatesSkipped).toBeGreaterThan(0);
  expect(snapshot.loaded).toBe(snapshot.items.length);

  // Возвращаем обычную конфигурацию: клиент снова подключается без resync и получает live-поток.
  const requestsAfterResync = itemRequests;
  await api.restart();
  await waitForConnected(page);
  await expect.poll(async () => (await getMetrics()).wsClients, { timeout: 10_000 }).toBe(1);
  expect(itemRequests).toBe(requestsAfterResync);
  const afterRestore = await readLastEventId(page);
  await waitForLastEventIdAbove(page, Math.max(afterRestore, resumePosition) + 5);
  expect(itemRequests).toBe(requestsAfterResync);
});
