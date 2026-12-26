import { spawn } from 'node:child_process';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const port = Number(process.env.PREVIEW_SCREENSHOT_PORT || 3001);
const baseUrl = `http://127.0.0.1:${port}`;
const stamp = new Date().toISOString().replace(/[:.]/g, '-');
const outputDir = path.join(root, 'artifacts', 'previews', stamp);
const node = process.execPath;
let server;
let browser;

function runNode(args) {
  return new Promise((resolve, reject) => {
    const child = spawn(node, args, { cwd: root, stdio: 'inherit' });
    child.once('error', reject);
    child.once('exit', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`Command exited with code ${code}: node ${args.join(' ')}`));
    });
  });
}

async function waitForServer(child) {
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(`Vite exited early with code ${child.exitCode}`);
    }
    try {
      const response = await fetch(`${baseUrl}/api/local/status`, {
        signal: AbortSignal.timeout(1500),
      });
      if (response.ok) return;
    } catch {
      // Vite is still starting.
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error(`Local app did not become ready at ${baseUrl}`);
}

async function capture(page, name, route, viewport) {
  await page.setViewportSize(viewport);
  await page.goto(`${baseUrl}${route}`, { waitUntil: 'domcontentloaded' });
  await page.locator('#root > *').first().waitFor({ state: 'visible', timeout: 20_000 });
  if (new URL(route, baseUrl).pathname === '/') {
    await page.locator('.maplibregl-canvas').first().waitFor({ state: 'visible', timeout: 20_000 });
    await page.locator('[data-map-ready="true"]').waitFor({ state: 'attached', timeout: 30_000 });
    await page.locator('[data-boundaries-ready="true"]').waitFor({ state: 'attached', timeout: 30_000 });
    await page.locator('[data-map-idle="true"]').waitFor({ state: 'attached', timeout: 30_000 });
    await page.waitForTimeout(1200);
  } else {
    await page.waitForTimeout(500);
  }
  const file = path.join(outputDir, `${name}.png`);
  await page.screenshot({ path: file, fullPage: false, animations: 'disabled' });
  console.log(`Saved ${path.relative(root, file)}`);
}

try {
  await mkdir(outputDir, { recursive: true });
  await runNode(['scripts/seed-local-db.mjs']);

  server = spawn(
    node,
    ['node_modules/vite/bin/vite.js', '--host', '127.0.0.1', '--port', String(port), '--strictPort'],
    { cwd: root, stdio: 'inherit' },
  );
  await waitForServer(server);

  browser = await chromium.launch({ headless: true });
  const desktop = await browser.newPage({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 });
  const mobile = await browser.newPage({
    viewport: { width: 390, height: 844 },
    deviceScaleFactor: 1,
    isMobile: true,
    hasTouch: true,
  });

  await capture(desktop, 'map-desktop-light', '/', { width: 1440, height: 900 });
  await capture(desktop, 'map-desktop-dark', '/?theme=dark', { width: 1440, height: 900 });
  await capture(mobile, 'map-mobile', '/', { width: 390, height: 844 });
  await capture(mobile, 'map-mobile-dark', '/?theme=dark', { width: 390, height: 844 });
  await capture(desktop, 'upload-desktop-light', '/upload', { width: 1440, height: 900 });
  await capture(desktop, 'upload-desktop-dark', '/upload?theme=dark', { width: 1440, height: 900 });
  await capture(mobile, 'upload-mobile', '/upload', { width: 390, height: 844 });
  await capture(mobile, 'upload-mobile-dark', '/upload?theme=dark', { width: 390, height: 844 });

  await desktop.goto(baseUrl, { waitUntil: 'domcontentloaded' });
  await desktop.getByRole('button', { name: 'Compare regions' }).click();
  await desktop.locator('.compare-shell').waitFor({ state: 'visible', timeout: 20_000 });
  await desktop.waitForTimeout(400);
  await desktop.screenshot({
    path: path.join(outputDir, 'compare-desktop-light.png'),
    fullPage: false,
    animations: 'disabled',
  });
  console.log(`Saved ${path.relative(root, path.join(outputDir, 'compare-desktop-light.png'))}`);

  await desktop.goto(`${baseUrl}/?theme=dark`, { waitUntil: 'domcontentloaded' });
  await desktop.getByRole('button', { name: 'Compare regions' }).click();
  await desktop.locator('.compare-shell').waitFor({ state: 'visible', timeout: 20_000 });
  await desktop.waitForTimeout(400);
  await desktop.screenshot({
    path: path.join(outputDir, 'compare-desktop-dark.png'),
    fullPage: false,
    animations: 'disabled',
  });
  console.log(`Saved ${path.relative(root, path.join(outputDir, 'compare-desktop-dark.png'))}`);

  await mobile.goto(baseUrl, { waitUntil: 'domcontentloaded' });
  await mobile.getByRole('button', { name: 'Compare regions' }).click();
  await mobile.locator('.compare-shell').waitFor({ state: 'visible', timeout: 20_000 });
  await mobile.waitForTimeout(400);
  await mobile.screenshot({
    path: path.join(outputDir, 'compare-mobile-light.png'),
    fullPage: false,
    animations: 'disabled',
  });
  console.log(`Saved ${path.relative(root, path.join(outputDir, 'compare-mobile-light.png'))}`);

  await mobile.goto(`${baseUrl}/?theme=dark`, { waitUntil: 'domcontentloaded' });
  await mobile.getByRole('button', { name: 'Compare regions' }).click();
  await mobile.locator('.compare-shell').waitFor({ state: 'visible', timeout: 20_000 });
  await mobile.waitForTimeout(400);
  await mobile.screenshot({
    path: path.join(outputDir, 'compare-mobile-dark.png'),
    fullPage: false,
    animations: 'disabled',
  });
  console.log(`Saved ${path.relative(root, path.join(outputDir, 'compare-mobile-dark.png'))}`);

  console.log(`\nPreview screenshots are in: ${path.relative(root, outputDir)}`);
} catch (error) {
  console.error(error);
  if (String(error).includes('Executable doesn’t exist') || String(error).includes('Executable doesn\'t exist')) {
    console.error('Install the browser once with: npx playwright install chromium');
  } else if (String(error).includes('error while loading shared libraries')) {
    console.error('Install Chromium system dependencies once with: sudo npx playwright install-deps chromium');
  }
  process.exitCode = 1;
} finally {
  await browser?.close();
  if (server && server.exitCode === null) {
    server.kill('SIGTERM');
  }
}
