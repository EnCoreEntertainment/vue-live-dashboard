#!/usr/bin/env node
/**
 * Генерирует docs/screenshot-light.png, docs/screenshot-dark.png и docs/demo.gif.
 *
 * Скрипт сам поднимает собранный API (server/dist/index.js) и Vite preview,
 * поэтому перед запуском нужен `npm run build`.
 *
 * Локально без установленных браузеров Playwright:
 *   mkdir -p /dev/shm/pw-tmp
 *   TMPDIR=/dev/shm/pw-tmp PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH=/usr/bin/chromium \
 *     npm run screenshots
 *
 * В CI с `npx playwright install chromium` переменная
 * PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH не нужна.
 */
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const root = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const docsDir = path.join(root, 'docs');
const serverEntry = path.join(root, 'server', 'dist', 'index.js');
const apiPort = Number(process.env.SCREENSHOT_API_PORT ?? 3110);
const webPort = Number(process.env.SCREENSHOT_WEB_PORT ?? 4180);
const apiUrl = `http://127.0.0.1:${apiPort}`;
const webUrl = `http://127.0.0.1:${webPort}`;
const stateFile = path.join(os.tmpdir(), `live-dashboard-shots-${process.pid}.json`);
const executablePath = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || undefined;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

if (!fs.existsSync(serverEntry)) {
  console.error('Нет server/dist/index.js — сначала выполните `npm run build`.');
  process.exit(1);
}
fs.mkdirSync(docsDir, { recursive: true });

const services = new Set();

function startService(name, command, args, env) {
  const child = spawn(command, args, {
    cwd: root,
    env: { ...process.env, ...env },
    detached: process.platform !== 'win32',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout?.on('data', (chunk) => {
    if (process.env.DEBUG) process.stdout.write(`[${name}] ${chunk}`);
  });
  child.stderr?.on('data', (chunk) => {
    if (process.env.DEBUG) process.stderr.write(`[${name}] ${chunk}`);
  });
  child.on('exit', () => services.delete(child));
  services.add(child);
  return child;
}

function stopService(child) {
  if (!child || child.exitCode !== null) return Promise.resolve();
  const exited = new Promise((resolve) => child.once('exit', resolve));
  try {
    if (process.platform === 'win32') child.kill('SIGTERM');
    else process.kill(-child.pid, 'SIGTERM');
  } catch {
    try {
      child.kill('SIGTERM');
    } catch {
      // already gone
    }
  }
  return Promise.race([exited, sleep(5_000)]);
}

function startApi() {
  return startService('api', process.execPath, [serverEntry], {
    HOST: '127.0.0.1',
    PORT: String(apiPort),
    STATE_FILE: stateFile,
    SEED: '42',
    EVENT_RATE: '45',
    INITIAL_ITEMS: '1500',
    RING_BUFFER_SIZE: '10000',
    LOG_LEVEL: 'warn',
    TEST_CONTROLS: 'on',
  });
}

function startPreview() {
  return startService(
    'web',
    'npm',
    [
      'run',
      'preview',
      '-w',
      'web',
      '--',
      '--host',
      '127.0.0.1',
      '--port',
      String(webPort),
      '--strictPort',
    ],
    {
      VITE_API_TARGET: apiUrl,
      VITE_WS_TARGET: apiUrl.replace(/^http/, 'ws'),
    },
  );
}

async function waitForHttp(url, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  let lastError = null;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(url);
      if (response.ok) return;
      lastError = new Error(`HTTP ${response.status}`);
    } catch (error) {
      lastError = error;
    }
    await sleep(200);
  }
  throw new Error(`Не дождались ${url}: ${lastError?.message ?? 'timeout'}`);
}

async function captureFrame(page, frameDir, frames) {
  const file = path.join(frameDir, `frame-${String(frames.length).padStart(2, '0')}.png`);
  await page.screenshot({ path: file });
  frames.push(file);
}

let api = null;
let web = null;
let browser = null;
let frameDir = null;

try {
  api = startApi();
  web = startPreview();
  await waitForHttp(`${apiUrl}/healthz`, 20_000);
  await waitForHttp(webUrl, 30_000);

  browser = await chromium.launch({
    executablePath,
    headless: true,
    args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu'],
  });
  const context = await browser.newContext({
    viewport: { width: 1280, height: 900 },
    locale: 'ru-RU',
    deviceScaleFactor: 1,
    colorScheme: 'light',
  });
  await context.addInitScript(() => {
    try {
      localStorage.setItem('live-dashboard-theme', 'light');
    } catch {
      // ignore
    }
  });

  const page = await context.newPage();
  const errors = [];
  const ignorableConsoleError =
    /WebSocket connection to .* failed|ERR_CONNECTION_REFUSED|ws proxy error/i;
  page.on('console', (message) => {
    if (message.type() !== 'error') return;
    const text = message.text();
    if (!ignorableConsoleError.test(text)) errors.push(text);
  });
  page.on('pageerror', (error) => errors.push(error.message));

  await page.goto(webUrl, { waitUntil: 'domcontentloaded', timeout: 30_000 });
  await page.waitForSelector('[data-testid="connection-status"][data-status="connected"]', {
    timeout: 20_000,
  });
  await page.waitForFunction(
    () => document.querySelectorAll('.tr[data-item-id]').length > 10,
    undefined,
    { timeout: 15_000 },
  );
  await page.waitForTimeout(1_500);

  await page.screenshot({ path: path.join(docsDir, 'screenshot-light.png') });
  console.log('✓ docs/screenshot-light.png');

  await page.getByTestId('theme-toggle').click();
  await page.waitForTimeout(500);
  await page.screenshot({ path: path.join(docsDir, 'screenshot-dark.png') });
  console.log('✓ docs/screenshot-dark.png');

  // GIF: живые обновления → остановка API (reconnecting) → старт (connected) → live снова.
  frameDir = fs.mkdtempSync(path.join(os.tmpdir(), 'live-dashboard-gif-'));
  const frames = [];
  for (let index = 0; index < 8; index += 1) {
    await captureFrame(page, frameDir, frames);
    await page.waitForTimeout(250);
  }

  console.log('… останавливаем API для демонстрации статуса reconnecting');
  await stopService(api);
  api = null;
  await page.waitForSelector('[data-testid="connection-status"][data-status="reconnecting"]', {
    timeout: 10_000,
  });
  await page.waitForTimeout(600);
  await captureFrame(page, frameDir, frames);
  await page.waitForTimeout(600);
  await captureFrame(page, frameDir, frames);

  console.log('… поднимаем API обратно');
  api = startApi();
  await waitForHttp(`${apiUrl}/healthz`, 20_000);
  await page.waitForSelector('[data-testid="connection-status"][data-status="connected"]', {
    timeout: 20_000,
  });
  await page.waitForTimeout(400);
  for (let index = 0; index < 5; index += 1) {
    await captureFrame(page, frameDir, frames);
    await page.waitForTimeout(250);
  }

  const gifPath = path.join(docsDir, 'demo.gif');
  const convert = spawnSync(
    'convert',
    ['-delay', '25', '-loop', '0', ...frames, '-resize', '900x', '-layers', 'Optimize', gifPath],
    { stdio: 'pipe' },
  );
  if (convert.status === 0 && fs.existsSync(gifPath)) {
    const sizeKb = Math.round(fs.statSync(gifPath).size / 1_024);
    console.log(`✓ docs/demo.gif (${frames.length} кадров, ${sizeKb} KB)`);
  } else {
    console.warn('ImageMagick (convert) недоступен — GIF пропущен, скриншоты готовы.');
  }

  if (errors.length > 0) {
    throw new Error(`Ошибки в консоли браузера:\n${errors.join('\n')}`);
  }
  console.log('Готово.');
} finally {
  await stopService(api);
  await stopService(web);
  if (browser) await browser.close().catch(() => {});
  for (const service of [...services]) await stopService(service);
  if (frameDir) fs.rmSync(frameDir, { recursive: true, force: true });
  fs.rmSync(stateFile, { force: true });
}
