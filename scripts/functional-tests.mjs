import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { DatabaseSync } from 'node:sqlite';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const port = Number(process.env.FUNCTIONAL_TEST_PORT || 3009);
const baseUrl = `http://127.0.0.1:${port}`;
const dbPath = path.join(root, 'data', 'indiadata-local.sqlite');
const node = process.execPath;

const results = [];
let server;
let browser;
const tmpFiles = [];

function record(id, name, status, detail = '') {
  results.push({ id, name, status, detail });
  const icon = status === 'PASS' ? '✅ PASS' : '❌ FAIL';
  console.log(`${icon} [${id}] ${name}${detail ? ` — ${detail}` : ''}`);
}

async function runTest(id, name, fn) {
  try {
    const detail = await fn();
    record(id, name, 'PASS', typeof detail === 'string' ? detail : '');
  } catch (err) {
    record(id, name, 'FAIL', err instanceof Error ? err.message : String(err));
  }
}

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
      // still starting
    }
    await new Promise((resolve) => setTimeout(resolve, 400));
  }
  throw new Error(`Local app did not become ready at ${baseUrl}`);
}

function cleanupTestDbRows() {
  if (!fs.existsSync(dbPath)) return;
  try {
    const db = new DatabaseSync(dbPath);
    db.prepare("DELETE FROM community_layers WHERE slug LIKE 'comm-ft-%' OR slug LIKE 'ft-%' OR slug = 'verify-test-layer-local'").run();
    db.prepare("DELETE FROM insights WHERE title LIKE 'FT-%' OR author = 'functional-tests'").run();
    db.close();
  } catch (err) {
    console.warn('DB cleanup warning:', err);
  }
}

async function waitForMapReady(page, { requireStyle = true } = {}) {
  await page.locator('[data-boundaries-ready="true"]').waitFor({ state: 'attached', timeout: 30_000 });
  await page.locator('.maplibregl-canvas').first().waitFor({ state: 'visible', timeout: 20_000 });
  if (requireStyle) {
    try {
      await page.locator('[data-map-ready="true"]').waitFor({ state: 'attached', timeout: 15_000 });
    } catch {
      // In restricted networks external style tiles may be blocked; map controls & markers still work.
    }
  }
  await page.waitForTimeout(300);
}

async function openDesktopPage(context, urlPath = '/') {
  const page = await context.newPage();
  const pageErrors = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`${baseUrl}${urlPath}`, { waitUntil: 'domcontentloaded' });
  await page.locator('#root > *').first().waitFor({ state: 'visible', timeout: 20_000 });
  return { page, pageErrors };
}

async function clearContextState(context) {
  await context.clearCookies();
  const pages = context.pages();
  for (const p of pages) {
    try {
      if (p.url().startsWith(baseUrl)) {
        await p.evaluate(() => localStorage.clear());
      }
    } catch { /* ignore */ }
  }
}

async function runDesktopSuite(browserInstance, fn) {
  const ctx = await browserInstance.newContext({ viewport: { width: 1440, height: 900 } });
  try {
    await fn(ctx);
  } finally {
    await clearContextState(ctx);
    await ctx.close();
  }
}

async function openMobilePage(context, urlPath = '/') {
  const page = await context.newPage();
  const pageErrors = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`${baseUrl}${urlPath}`, { waitUntil: 'domcontentloaded' });
  await page.locator('#root > *').first().waitFor({ state: 'visible', timeout: 20_000 });
  return { page, pageErrors };
}

function getSearchParam(page, key) {
  return new URL(page.url()).searchParams.get(key);
}

async function runSuiteA() {
  console.log('\n--- Suite A: Local Backend API & Database Integrity ---');

  await runTest('FT-01', 'GET /api/local/status reports healthy local SQLite DB with 740 boundaries', async () => {
    const res = await fetch(`${baseUrl}/api/local/status`);
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.ok, true);
    assert.equal(data.mode, 'local-sqlite');
    assert.equal(data.boundaries, 740);
    return `boundaries=${data.boundaries}`;
  });

  await runTest('FT-02', 'GET /api/local/boundaries returns exact counts & valid GeoJSON for all 4 tiers', async () => {
    const expected = { district: 7, constituency: 14, assembly: 107, ward: 612 };
    for (const [level, count] of Object.entries(expected)) {
      const res = await fetch(`${baseUrl}/api/local/boundaries?level=${level}`);
      assert.equal(res.status, 200, `level=${level} status`);
      const fc = await res.json();
      assert.equal(fc.type, 'FeatureCollection');
      assert.equal(fc.features.length, count, `level=${level} count`);
      for (const f of fc.features) {
        assert.ok(f.geometry && f.geometry.type && f.geometry.coordinates, `invalid geometry in ${f.properties?.code}`);
        assert.ok(String(f.properties?.code || '').trim(), `missing code in ${level}`);
        assert.ok(String(f.properties?.name || '').trim(), `missing name in ${f.properties?.code}`);
        assert.ok(String(f.properties?.state || '').trim(), `missing state in ${f.properties?.code}`);
      }
    }
    return '7/14/107/612 verified';
  });

  await runTest('FT-03', 'Assembly and Ward metadata properties (ac_no, pc_name, district_name, ward_no, ulb_name) are returned', async () => {
    const acRes = await fetch(`${baseUrl}/api/local/boundaries?level=assembly`);
    const acFc = await acRes.json();
    const ac = acFc.features.find((f) => f.properties.code === 'ac-dl-001') || acFc.features[0];
    assert.ok(ac.properties.ac_no !== undefined && ac.properties.ac_no !== null, 'missing ac_no on assembly');
    assert.ok(String(ac.properties.pc_name || '').trim(), 'missing pc_name on assembly');
    assert.ok(String(ac.properties.district_name || '').trim(), 'missing district_name on assembly');

    const wdRes = await fetch(`${baseUrl}/api/local/boundaries?level=ward`);
    const wdFc = await wdRes.json();
    const wd = wdFc.features[0];
    assert.ok(String(wd.properties.ward_no || '').trim(), 'missing ward_no on ward');
    assert.ok(String(wd.properties.ulb_name || '').trim(), 'missing ulb_name on ward');
    return `ac_no=${ac.properties.ac_no}, ward_no=${wd.properties.ward_no}`;
  });

  await runTest('FT-04', 'GET /api/local/spatial-layers returns 5 overlays (72 pts, 10 lines) & 21 CPCB stations with https:// URLs', async () => {
    const res = await fetch(`${baseUrl}/api/local/spatial-layers`);
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.overlayLayers.length, 5);
    const pts = data.overlayLayers.reduce((sum, l) => sum + (l.points?.length || 0), 0);
    const lines = data.overlayLayers.reduce((sum, l) => sum + (l.lines?.length || 0), 0);
    assert.equal(pts, 72);
    assert.equal(lines, 10);
    assert.equal(data.cpcbStations.length, 21);
    for (const ov of data.overlayLayers) {
      assert.ok(String(ov.sourceUrl || '').startsWith('https://'), `overlay ${ov.id} missing https URL`);
      for (const p of ov.points || []) {
        assert.ok(String(p.sourceUrl || '').startsWith('https://'), `point ${p.id} missing https URL`);
      }
      for (const ln of ov.lines || []) {
        assert.ok(String(ln.sourceUrl || '').startsWith('https://'), `line ${ln.id} missing https URL`);
      }
    }
    for (const st of data.cpcbStations) {
      assert.ok(String(st.sourceUrl || '').startsWith('https://'), `station ${st.station} missing https URL`);
    }
    return `5 overlays, ${pts} pts, ${lines} lines, 21 stations`;
  });

  await runTest('FT-05', 'GET /api/local/community-layers returns 200 and excludes archived rows', async () => {
    const res = await fetch(`${baseUrl}/api/local/community-layers`);
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.ok(Array.isArray(data.records));
    assert.ok(data.records.every((r) => r.category !== 'archived'), 'found archived layer in GET response');
  });

  await runTest('FT-06', 'POST /api/local/community-layers (snapshot choropleth) persists and round-trips via GET', async () => {
    const slug = `comm-ft-snap-${Date.now()}`;
    const postRes = await fetch(`${baseUrl}/api/local/community-layers`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        slug,
        name: 'FT Snapshot Layer',
        description: 'Functional test snapshot layer description',
        layer_type: 'choropleth',
        boundary_level: 'district',
        category: 'Uploaded Civic Dataset',
        metric_label: 'FT Score',
        unit: '%',
        publisher: 'FT Suite',
        source_url: 'https://fsi.nic.in/isfr-2023',
        feature_count: 2,
        available_dates: ['2025'],
        choropleth_by_date: { '2025': { 'dl-nct': 42.5, 'hr-ggn': 18.2 } },
      }),
    });
    assert.equal(postRes.status, 200);
    const getRes = await fetch(`${baseUrl}/api/local/community-layers`);
    const { records } = await getRes.json();
    const found = records.find((r) => r.slug === slug);
    assert.ok(found, 'saved snapshot layer not returned by GET');
    assert.equal(found.choropleth_by_date['2025']['dl-nct'], 42.5);
    assert.equal(found.source_mode, 'snapshot');
  });

  await runTest('FT-07', 'POST /api/local/community-layers (live-linked) persists config only & rejects invalid live_config', async () => {
    const badRes = await fetch(`${baseUrl}/api/local/community-layers`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        slug: `comm-ft-badlive-${Date.now()}`,
        name: 'Bad Live',
        source_url: 'https://data.gov.in',
        source_mode: 'live',
        live_config: { portal: 'evil.example', resourceId: '../etc' },
      }),
    });
    assert.equal(badRes.status, 400, 'expected 400 for invalid live_config');

    const slug = `comm-ft-live-${Date.now()}`;
    const okRes = await fetch(`${baseUrl}/api/local/community-layers`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        slug,
        name: 'FT Live Layer',
        description: 'Functional test live-linked dataset description',
        layer_type: 'choropleth',
        boundary_level: 'district',
        metric_label: 'Live Metric',
        unit: 'idx',
        publisher: 'FT Suite',
        source_url: 'https://data.gov.in/resource/3b01bcb8-0b14-4abf-b6f2-c1bfd384ba69',
        source_mode: 'live',
        live_config: {
          portal: 'data.gov.in',
          resourceId: '3b01bcb8-0b14-4abf-b6f2-c1bfd384ba69',
          areaColumn: 'District',
          valueColumn: 'Value',
          filters: { State: 'Delhi' },
        },
        choropleth_by_date: { '2025': { 'dl-nct': 999 } },
        points_by_date: { '2025': [{ lat: 28.6, lon: 77.2 }] },
      }),
    });
    assert.equal(okRes.status, 200);
    const getRes = await fetch(`${baseUrl}/api/local/community-layers`);
    const { records } = await getRes.json();
    const found = records.find((r) => r.slug === slug);
    assert.ok(found, 'saved live layer not returned by GET');
    assert.equal(found.source_mode, 'live');
    assert.deepEqual(found.choropleth_by_date, {});
    assert.deepEqual(found.points_by_date, {});
    assert.equal(found.live_config.resourceId, '3b01bcb8-0b14-4abf-b6f2-c1bfd384ba69');
  });

  await runTest('FT-08', 'POST /api/local/community-layers rejects missing or non-http(s) source_url with 400', async () => {
    for (const badUrl of ['', 'javascript:alert(1)', 'ftp://example.com/data', 'not-a-url']) {
      const res = await fetch(`${baseUrl}/api/local/community-layers`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          slug: `comm-ft-badurl-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
          name: 'Bad URL Layer',
          source_url: badUrl,
        }),
      });
      assert.equal(res.status, 400, `expected 400 for source_url=${JSON.stringify(badUrl)}, got ${res.status}`);
    }
  });

  await runTest('FT-09', 'Proxy endpoints reject malformed resource_id, malformed filters, and unsupported CKAN action', async () => {
    const dgBadId = await fetch(`${baseUrl}/api/datagov?resource_id=../etc/passwd&api_key=testkey123`);
    assert.equal(dgBadId.status, 400, `expected 400 for bad resource_id, got ${dgBadId.status}`);
    const dgBadFilters = await fetch(`${baseUrl}/api/datagov?resource_id=3b01bcb8-0b14-4abf-b6f2-c1bfd384ba69&filters=[1,2]&api_key=testkey123`);
    assert.equal(dgBadFilters.status, 400, `expected 400 for bad filters, got ${dgBadFilters.status}`);
    const dgNoKey = await fetch(`${baseUrl}/api/datagov?resource_id=3b01bcb8-0b14-4abf-b6f2-c1bfd384ba69`);
    assert.ok([400, 503].includes(dgNoKey.status), `expected 400/503 without key, got ${dgNoKey.status}`);
    const ckanBad = await fetch(`${baseUrl}/api/ckan?action=organization_list`);
    assert.equal(ckanBad.status, 400, `expected 400 for unsupported ckan action, got ${ckanBad.status}`);
  });

  await runTest('FT-10', 'POST and GET /api/local/insights round-trip cleanly', async () => {
    const title = `FT-Insight-${Date.now()}`;
    const postRes = await fetch(`${baseUrl}/api/local/insights`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        region_code: 'dl-nct',
        region_name: 'NCT of Delhi',
        title,
        summary: 'Automated functional test insight entry.',
        category: 'Environment',
        metric_name: 'Green Cover',
        metric_value: 23.06,
        metric_unit: '%',
        source_label: 'ISFR 2023',
        source_url: 'https://fsi.nic.in/isfr-2023',
        author: 'functional-tests',
      }),
    });
    assert.equal(postRes.status, 200);
    const getRes = await fetch(`${baseUrl}/api/local/insights`);
    assert.equal(getRes.status, 200);
    const { records } = await getRes.json();
    assert.ok(records.some((r) => r.title === title), 'saved insight not found in GET');
  });
}

async function runSuiteB(context) {
  console.log('\n--- Suite B: Initial Load, Default State & Map Canvas ---');
  const { page, pageErrors } = await openDesktopPage(context, '/');
  try {
    await runTest('FT-11', 'Home / loads with boundaries ready, map canvas visible, zero uncaught pageerrors', async () => {
      await waitForMapReady(page);
      assert.equal(await page.locator('[data-boundaries-ready="true"]').count(), 1);
      assert.ok(await page.locator('.maplibregl-canvas').first().isVisible());
      assert.equal(pageErrors.length, 0, `pageerrors: ${pageErrors.join(' | ')}`);
    });

    await runTest('FT-12', 'Default state: light theme, district tier, green_cover_pct active, 2 checked layers', async () => {
      const theme = await page.locator('[data-theme]').first().getAttribute('data-theme');
      assert.equal(theme, 'light');
      assert.equal(await page.getByRole('button', { name: 'Districts 7' }).getAttribute('aria-pressed'), 'true');
      const layersBtnText = await page.getByRole('button', { name: 'Toggle layers drawer' }).innerText();
      assert.match(layersBtnText, /2 active/, `expected "2 active", got "${layersBtnText}"`);
      assert.equal(getSearchParam(page, 'metric'), 'green_cover_pct');
    });

    await runTest('FT-13', 'Default legend shows Green & Forest Cover (ISFR 2023), 5 stops, source link & opacity', async () => {
      const legend = page.locator('.map-legend');
      await legend.waitFor({ state: 'visible' });
      const text = await legend.innerText();
      assert.match(text, /Green & Forest Cover \(ISFR 2023\)/);
      assert.match(text, /Opacity:\s*\d+%/);
      const href = await legend.getByRole('link', { name: /Verify Legend Source/i }).getAttribute('href');
      assert.equal(href, 'https://fsi.nic.in/isfr-2023');
      const swatchCount = await legend.locator('div.h-2\\.5').count();
      assert.equal(swatchCount, 5, `expected 5 color stops, got ${swatchCount}`);
    });

    await runTest('FT-14', '21 CPCB station markers render; clicking opens Inspector & Back to Region works', async () => {
      const markers = page.locator('.maplibregl-marker');
      await markers.first().waitFor({ state: 'attached', timeout: 10_000 });
      const count = await markers.count();
      assert.equal(count, 21, `expected 21 CPCB markers, got ${count}`);
      // Click via JS dispatch in case a marker overlaps edge/control
      const dispatched = await page.evaluate(() => {
        const list = [...document.querySelectorAll('.maplibregl-marker')];
        const m = list.find((el) => /^\d+$/.test((el.textContent || '').trim()));
        if (!m) return false;
        m.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
        return true;
      });
      assert.equal(dispatched, true, 'no numeric CPCB station marker found to click');
      const inspector = page.locator('aside[aria-label="Inspector"]');
      await inspector.waitFor({ state: 'visible' });
      assert.equal(await inspector.getAttribute('aria-hidden'), 'false');
      const text = await inspector.innerText();
      assert.match(text, /Verified CPCB Air Quality Station/i);
      assert.match(text, /National AQI/);
      assert.match(text, /PM2\.5 Concentration/);
      assert.match(text, /PM10 Concentration/);
      assert.match(text, /NO2 Concentration/);
      assert.ok(await inspector.getByRole('link', { name: /Open CPCB CAAQMS Live Portal/i }).isVisible());
      assert.ok(await inspector.getByRole('link', { name: /Open data\.gov\.in CPCB API Dataset/i }).isVisible());
      await inspector.getByRole('button', { name: 'Back to Region' }).click();
      await page.waitForTimeout(150);
      assert.match(await inspector.innerText(), /Selected Layers & Source Links/i);
      await page.getByRole('button', { name: 'Close inspector' }).click();
    });

    await runTest('FT-15', 'Theme toggle switches light <-> dark & syncs ?theme=dark URL reload', async () => {
      await page.getByRole('button', { name: 'Toggle dark or light basemap' }).click();
      await page.waitForTimeout(150);
      assert.equal(await page.locator('[data-theme]').first().getAttribute('data-theme'), 'dark');
      assert.equal(getSearchParam(page, 'theme'), 'dark');
      await page.reload({ waitUntil: 'domcontentloaded' });
      await waitForMapReady(page, { requireStyle: false });
      assert.equal(await page.locator('[data-theme]').first().getAttribute('data-theme'), 'dark');
      await page.getByRole('button', { name: 'Toggle dark or light basemap' }).click();
      await page.waitForTimeout(150);
      assert.equal(await page.locator('[data-theme]').first().getAttribute('data-theme'), 'light');
      assert.equal(getSearchParam(page, 'theme'), null);
    });

    await runTest('FT-16', 'Map controls (Zoom in/out, Reset north, Choose location) are interactive', async () => {
      const group = page.getByRole('group', { name: 'Map controls' });
      await group.getByRole('button', { name: 'Zoom in' }).click();
      await group.getByRole('button', { name: 'Zoom out' }).click();
      await group.getByRole('button', { name: 'Reset north' }).click();
      await group.getByRole('button', { name: 'Choose location' }).click();
      const dialog = page.getByRole('dialog', { name: 'Choose a location' });
      await dialog.waitFor({ state: 'visible' });
      await page.getByRole('button', { name: 'Close location picker' }).click();
      await dialog.waitFor({ state: 'hidden' });
    });
  } finally {
    await page.close();
  }
}

async function selectHub(page, label) {
  await page.locator('.location-selector').click();
  const dlg = page.getByRole('dialog', { name: 'Choose a location' });
  await dlg.waitFor({ state: 'visible' });
  await dlg.getByRole('button', { name: label, exact: true }).click();
  await dlg.waitFor({ state: 'hidden' });
  await page.waitForTimeout(200);
}

async function runSuiteC(context) {
  console.log('\n--- Suite C: Boundary Tiers, Focus Hubs & Region Search ---');
  const { page } = await openDesktopPage(context, '/');
  try {
    await waitForMapReady(page, { requireStyle: false });
    await selectHub(page, 'All NCR');

    await runTest('FT-17', 'Switching boundary tiers updates active tab, ?tier URL & area counts', async () => {
      const cases = [
        ['Districts 7', 'district', '7 areas'],
        ['Lok Sabha 14', 'constituency', '14 areas'],
        ['Assemblies 107', 'assembly', '107 areas'],
        ['Wards 612', 'ward', '612 areas'],
      ];
      for (const [label, tier, countText] of cases) {
        await page.getByRole('button', { name: label }).click();
        await page.waitForTimeout(200);
        assert.equal(await page.getByRole('button', { name: label }).getAttribute('aria-pressed'), 'true');
        assert.equal(getSearchParam(page, 'tier'), tier);
        const headerText = await page.locator('header').innerText();
        assert.ok(headerText.includes(countText), `expected "${countText}" in header for tier=${tier}`);
      }
      return '7/14/107/612 verified in UI';
    });

    await runTest('FT-18', 'Wards tier displays the rural/industrial gap notice banner', async () => {
      await page.locator('.ward-gap-banner').waitFor({ state: 'visible' });
      const text = await page.locator('.ward-gap-banner').innerText();
      assert.match(text, /612 digitized Urban Local Body/);
    });

    await runTest('FT-19', 'Focus Hubs filter areas accurately & sync ?focus URL param', async () => {
      await page.getByRole('button', { name: 'Assemblies 107' }).click();
      await page.waitForTimeout(150);
      await selectHub(page, 'Gurugram');
      assert.equal(getSearchParam(page, 'focus'), 'hr-ggn');
      const ggnText = await page.locator('header').innerText();
      const ggnMatch = ggnText.match(/(\d+)\s+areas/);
      assert.ok(ggnMatch && Number(ggnMatch[1]) > 0 && Number(ggnMatch[1]) < 107, `expected filtered Gurugram count, got "${ggnText}"`);

      await selectHub(page, 'All NCR');
      assert.equal(getSearchParam(page, 'focus'), 'all');
      assert.ok((await page.locator('header').innerText()).includes('107 areas'));

      for (const hubLabel of ['Delhi', 'Faridabad', 'Noida', 'Ghaziabad', 'Sonipat', 'Jhajjar']) {
        await selectHub(page, hubLabel);
        const param = getSearchParam(page, 'focus');
        assert.ok(param && param !== 'all', `expected specific focus param for ${hubLabel}, got ${param}`);
      }
      return 'all 8 hubs verified';
    });

    await runTest('FT-20', 'Switching tier while focused on Gurugram selects a Gurugram region (not Delhi)', async () => {
      await selectHub(page, 'Gurugram');
      await page.getByRole('button', { name: 'Districts 7' }).click();
      await page.waitForTimeout(150);
      await page.getByRole('button', { name: 'Assemblies 107' }).click();
      await page.waitForTimeout(200);
      await page.getByRole('button', { name: 'Open inspector' }).click();
      await page.waitForTimeout(150);
      const inspectorText = await page.locator('aside[aria-label="Inspector"]').innerText();
      assert.match(inspectorText, /Haryana|Gurugram|Gurgaon/i, `expected Gurugram region in inspector, got:\n${inspectorText.slice(0, 300)}`);
      await page.getByRole('button', { name: 'Close inspector' }).click();
    });

    await runTest('FT-21', 'Region search filters by name, representative, or code & clear button restores', async () => {
      await selectHub(page, 'All NCR');
      const input = page.getByRole('textbox', { name: 'Search regions or representatives' });
      await input.fill('Kalkaji');
      await page.waitForTimeout(150);
      assert.ok((await page.locator('header').innerText()).includes('1 areas'), 'expected 1 area for Kalkaji');
      await page.getByRole('button', { name: 'Clear search' }).click();
      await page.waitForTimeout(150);
      assert.ok((await page.locator('header').innerText()).includes('107 areas'), 'expected 107 areas after clearing search');

      // Search by code
      await input.fill('ac-dl-001');
      await page.waitForTimeout(150);
      assert.ok((await page.locator('header').innerText()).includes('1 areas'), 'expected 1 area for code ac-dl-001');
      await page.getByRole('button', { name: 'Clear search' }).click();
      await page.waitForTimeout(100);

      // Search by rep name (Khatri matches 2 Delhi MLAs: Raj Karan Khatri in Narela & Surya Prakash Khatri in Timarpur)
      await input.fill('Khatri');
      await page.waitForTimeout(150);
      assert.ok((await page.locator('header').innerText()).includes('2 areas'), 'expected 2 areas for rep search "Khatri"');
      await page.getByRole('button', { name: 'Clear search' }).click();
    });

    await runTest('FT-22', 'Searching unmatched text shows 0 areas and empty-state message in Data Table', async () => {
      const input = page.getByRole('textbox', { name: 'Search regions or representatives' });
      await input.fill('ZZZ_NONEXISTENT_999');
      await page.waitForTimeout(150);
      assert.ok((await page.locator('header').innerText()).includes('0 areas'));
      await page.getByRole('button', { name: 'Toggle data table' }).click();
      const table = page.getByRole('region', { name: 'Region data table' });
      await table.waitFor({ state: 'visible' });
      assert.match(await table.innerText(), /No areas match/);
      await page.getByRole('button', { name: 'Clear search' }).click();
      await page.waitForTimeout(150);
    });

    await runTest('FT-23', 'Clicking a row in the Data Table selects region and opens Inspector', async () => {
      const table = page.getByRole('region', { name: 'Region data table' });
      await table.locator('tbody tr').filter({ hasText: 'Narela' }).first().click();
      await page.waitForTimeout(200);
      const inspector = page.locator('aside[aria-label="Inspector"]');
      assert.equal(await inspector.getAttribute('aria-hidden'), 'false');
      assert.match(await inspector.innerText(), /Narela/);
      await page.getByRole('button', { name: 'Close inspector' }).click();
    });
  } finally {
    await page.close();
  }
}

async function runSuiteD(context) {
  console.log('\n--- Suite D: Layer Catalog Drawer, Search, Filters, Opacity & Overlays ---');
  const { page } = await openDesktopPage(context, '/');
  try {
    await waitForMapReady(page, { requireStyle: false });
    await page.getByRole('button', { name: 'Toggle layers drawer' }).click();
    const drawer = page.locator('aside[aria-label="Layer catalog"]');
    await drawer.waitFor({ state: 'visible' });

    await runTest('FT-24', 'Layers drawer shows Active on map (2 items A->Z) above Data catalog (16 items A->Z)', async () => {
      const checkboxes = drawer.getByRole('checkbox');
      const total = await checkboxes.count();
      const checkedCount = await drawer.locator('[role="checkbox"][aria-checked="true"]').count();
      assert.equal(checkedCount, 2, `expected 2 checked items, got ${checkedCount}`);
      assert.ok(total >= 18, `expected >= 18 catalog items (13 metrics + 5 overlays), got ${total}`);
      const activeText = await drawer.innerText();
      assert.match(activeText, /Active on map/i);
      assert.match(activeText, /Data catalog/i);
      const checkedTitles = await drawer.locator('.rounded-xl').filter({
        has: drawer.page().locator('[role="checkbox"][aria-checked="true"]'),
      }).locator('span.text-xs.font-bold').allInnerTexts();
      assert.equal(checkedTitles.length, 2, `expected 2 checked layer titles, got ${checkedTitles.length}`);
      assert.ok(checkedTitles[0].includes('Air Pollution') && checkedTitles[1].includes('Green & Forest'), `expected A->Z checked order, got: ${checkedTitles.join(' | ')}`);
    });

    await runTest('FT-25', 'Layer search filters items; unmatched query shows reset button', async () => {
      const search = drawer.getByPlaceholder(/Search CGWB/i);
      await search.fill('CGWB');
      await page.waitForTimeout(150);
      const cgwbCount = await drawer.getByRole('checkbox').count();
      assert.ok(cgwbCount >= 2 && cgwbCount < 10, `expected filtered CGWB items, got ${cgwbCount}`);
      await search.fill('NONEXISTENT_DATASET_XYZ');
      await page.waitForTimeout(150);
      assert.match(await drawer.innerText(), /No datasets match/);
      await drawer.getByRole('button', { name: 'Show all datasets' }).click();
      await page.waitForTimeout(150);
      assert.ok((await drawer.getByRole('checkbox').count()) >= 18);
    });

    await runTest('FT-26', 'Layer category filter pills accurately filter catalog items', async () => {
      await drawer.getByRole('button', { name: 'Env & Water' }).click();
      await page.waitForTimeout(100);
      const envText = await drawer.innerText();
      assert.match(envText, /Green & Forest Cover/);
      assert.match(envText, /Groundwater Extraction/);
      assert.doesNotMatch(envText, /Cognizable Crime Rate/);

      await drawer.getByRole('button', { name: 'Health & Edu' }).click();
      await page.waitForTimeout(100);
      const heText = await drawer.innerText();
      assert.match(heText, /Pupil-Teacher Ratio/);
      assert.doesNotMatch(heText, /Green & Forest Cover/);

      await drawer.getByRole('button', { name: 'Transit & Infra' }).click();
      await page.waitForTimeout(100);
      assert.match(await drawer.innerText(), /Clean Cooking Fuel/);

      await drawer.getByRole('button', { name: 'Safety & Census' }).click();
      await page.waitForTimeout(100);
      assert.match(await drawer.innerText(), /Literacy Rate/);

      await drawer.getByRole('button', { name: 'Uploaded' }).click();
      await page.waitForTimeout(100);
      // Reset to All
      await drawer.getByRole('button', { name: 'All', exact: true }).click();
      await page.waitForTimeout(100);
    });

    await runTest('FT-27', 'Checking Groundwater Extraction moves it active, updates legend & Inspector', async () => {
      const gwCard = drawer.locator('.rounded-xl').filter({ hasText: 'Groundwater Extraction Stage (CGWB)' }).first();
      await gwCard.getByRole('checkbox').click();
      await page.waitForTimeout(150);
      assert.equal(await gwCard.getByRole('checkbox').getAttribute('aria-checked'), 'true');
      const legendText = await page.locator('.map-legend').innerText();
      assert.match(legendText, /Groundwater Extraction Stage \(CGWB\)/);
      const legendHref = await page.locator('.map-legend').getByRole('link', { name: /Verify Legend Source/i }).getAttribute('href');
      assert.match(legendHref || '', /cgwb\.gov\.in/);
      // Verify Inspector lists it
      await page.getByRole('button', { name: 'Open inspector' }).click();
      await page.waitForTimeout(150);
      assert.match(await page.locator('aside[aria-label="Inspector"]').innerText(), /Groundwater Extraction Stage \(CGWB\)/);
      await page.getByRole('button', { name: 'Toggle layers drawer' }).click();
      await page.waitForTimeout(150);
    });

    await runTest('FT-28', 'Unchecking Air Pollution removes CPCB markers; re-checking restores 21 markers', async () => {
      const aqiCard = drawer.locator('.rounded-xl').filter({ hasText: 'Air Pollution — CPCB AQI (CAAQMS)' }).first();
      await aqiCard.getByRole('checkbox').click();
      await page.waitForTimeout(200);
      assert.equal(await page.locator('.maplibregl-marker').count(), 0, 'expected 0 CPCB markers when unchecked');
      await aqiCard.getByRole('checkbox').click();
      await page.waitForTimeout(200);
      assert.equal(await page.locator('.maplibregl-marker').count(), 21, 'expected 21 CPCB markers when re-checked');
    });

    await runTest('FT-29', 'AQI display mode switcher (Stations / IDW Field / Both) controls station markers', async () => {
      const aqiCard = drawer.locator('.rounded-xl').filter({ hasText: 'Air Pollution — CPCB AQI (CAAQMS)' }).first();
      await aqiCard.getByRole('button', { name: 'IDW Field' }).click();
      await page.waitForTimeout(200);
      assert.equal(await page.locator('.maplibregl-marker').count(), 0, 'expected 0 station markers in IDW Field mode');
      await aqiCard.getByRole('button', { name: 'Stations' }).click();
      await page.waitForTimeout(200);
      assert.equal(await page.locator('.maplibregl-marker').count(), 21, 'expected 21 markers in Stations mode');
      await aqiCard.getByRole('button', { name: 'Both' }).click();
      await page.waitForTimeout(200);
      assert.equal(await page.locator('.maplibregl-marker').count(), 21, 'expected 21 markers in Both mode');
    });

    await runTest('FT-30', 'Opacity slider updates percentage display and legend opacity readout', async () => {
      const gwCard = drawer.locator('.rounded-xl').filter({ hasText: 'Groundwater Extraction Stage (CGWB)' }).first();
      const slider = gwCard.locator('input[type="range"]');
      await slider.fill('0.35');
      await slider.dispatchEvent('input');
      await page.waitForTimeout(150);
      assert.match(await gwCard.innerText(), /35%/);
      assert.match(await page.locator('.map-legend').innerText(), /Opacity:\s*35%/);
    });

    await runTest('FT-31', 'Set Map Fill switches active map fill and legend to Green Cover', async () => {
      const greenCard = drawer.locator('.rounded-xl').filter({ hasText: 'Green & Forest Cover (ISFR 2023)' }).first();
      await greenCard.getByRole('button', { name: 'Set Map Fill' }).click();
      await page.waitForTimeout(150);
      assert.match(await page.locator('.map-legend').innerText(), /Green & Forest Cover \(ISFR 2023\)/);
      assert.ok(await greenCard.getByRole('button', { name: 'Active Map Fill' }).isVisible());
    });

    await runTest('FT-32', 'Checking spatial overlay renders point markers; clicking opens Inspector with source links', async () => {
      const ovCard = drawer.locator('.rounded-xl').filter({ hasText: /Hospital|CGWB.*DWLR|Fire Station/i }).first();
      const beforeCount = await page.locator('.maplibregl-marker').count();
      await ovCard.getByRole('checkbox').click();
      await page.waitForTimeout(250);
      const afterCount = await page.locator('.maplibregl-marker').count();
      assert.ok(afterCount > beforeCount, `expected overlay markers to increase count (${beforeCount} -> ${afterCount})`);

      // Click the newly added overlay marker (non-pure-numeric text)
      const dispatched = await page.evaluate(() => {
        const list = [...document.querySelectorAll('.maplibregl-marker')];
        const m = list.find((el) => !/^\d+$/.test((el.textContent || '').trim()));
        if (!m) return false;
        m.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
        return true;
      });
      assert.equal(dispatched, true, 'no spatial overlay point marker found to click');
      await page.waitForTimeout(200);
      const inspector = page.locator('aside[aria-label="Inspector"]');
      assert.equal(await inspector.getAttribute('aria-hidden'), 'false');
      const text = await inspector.innerText();
      assert.match(text, /Operating Agency:/);
      const httpsLinks = await inspector.locator('a[href^="https://"]').count();
      assert.ok(httpsLinks >= 1, 'expected at least 1 https:// link in overlay inspector');
      await page.getByRole('button', { name: 'Close inspector' }).click();
    });
  } finally {
    await page.close();
  }
}

async function runSuiteE(context) {
  console.log('\n--- Suite E: Civic Lenses ---');
  const { page } = await openDesktopPage(context, '/');
  try {
    await waitForMapReady(page, { requireStyle: false });

    await runTest('FT-33', 'Each civic lens updates aria-pressed, ?lens, and ?metrics presets', async () => {
      const expected = {
        Balanced: ['balanced', 'green_cover_pct,aqi_pm25'],
        Environment: ['environment', 'green_cover_pct,aqi_pm25,groundwater_extraction_pct'],
        Wellbeing: ['wellbeing', 'clean_fuel_pct,piped_water_pct,stunting_pct,hospital_beds_per_10k'],
        Opportunity: ['opportunity', 'pupil_teacher_ratio,literacy_rate,population_density'],
        Safety: ['safety', 'crime_rate_per_lakh,sex_ratio,population_density'],
      };
      for (const [label, [lensKey, metricsCsv]] of Object.entries(expected)) {
        const btn = page.locator('[aria-label="Civic lenses"]').getByRole('button', { name: label });
        await btn.click();
        await page.waitForTimeout(150);
        assert.equal(await btn.getAttribute('aria-pressed'), 'true', `${label} not pressed`);
        assert.equal(getSearchParam(page, 'lens'), lensKey, `wrong ?lens for ${label}`);
        assert.equal(getSearchParam(page, 'metrics'), metricsCsv, `wrong ?metrics for ${label}`);
      }
    });

    await runTest('FT-34', 'Switching to a lens without aqi_pm25 (Wellbeing) hides CPCB markers & unchecks AQI', async () => {
      await page.locator('[aria-label="Civic lenses"]').getByRole('button', { name: 'Wellbeing' }).click();
      await page.waitForTimeout(200);
      assert.equal(await page.locator('.maplibregl-marker').count(), 0, 'expected 0 CPCB markers under Wellbeing lens');
      await page.getByRole('button', { name: 'Toggle layers drawer' }).click();
      const drawer = page.locator('aside[aria-label="Layer catalog"]');
      await drawer.waitFor({ state: 'visible' });
      const aqiCard = drawer.locator('.rounded-xl').filter({ hasText: 'Air Pollution — CPCB AQI (CAAQMS)' }).first();
      assert.equal(await aqiCard.getByRole('checkbox').getAttribute('aria-checked'), 'false', 'expected AQI unchecked under Wellbeing lens');
    });
  } finally {
    await page.close();
  }

  const { page: wbPage } = await openDesktopPage(context, '/?lens=wellbeing');
  try {
    await waitForMapReady(wbPage, { requireStyle: false });
    await runTest('FT-35', 'Loading /?lens=wellbeing directly starts with AQI unchecked and 0 CPCB markers', async () => {
      assert.equal(await wbPage.locator('.maplibregl-marker').count(), 0, 'expected 0 CPCB markers on initial Wellbeing load');
      await wbPage.getByRole('button', { name: 'Toggle layers drawer' }).click();
      const drawer = wbPage.locator('aside[aria-label="Layer catalog"]');
      const aqiCard = drawer.locator('.rounded-xl').filter({ hasText: 'Air Pollution — CPCB AQI (CAAQMS)' }).first();
      assert.equal(await aqiCard.getByRole('checkbox').getAttribute('aria-checked'), 'false', 'expected AQI unchecked on initial Wellbeing load');
    });
  } finally {
    await wbPage.close();
  }
}

async function runSuiteF(context) {
  console.log('\n--- Suite F: Inspector Panel, Source Links & Benchmark Charts ---');
  const { page } = await openDesktopPage(context, '/?tier=assembly&focus=dl-nct&region=ac-dl-040');
  try {
    await waitForMapReady(page, { requireStyle: false });

    await runTest('FT-36', 'Inspector displays assembly subtitle, checked metrics, rep card & GIS source links', async () => {
      await page.getByRole('button', { name: 'Open inspector' }).click();
      const inspector = page.locator('aside[aria-label="Inspector"]');
      await inspector.waitFor({ state: 'visible' });
      const text = await inspector.innerText();
      assert.match(text, /New Delhi/);
      assert.match(text, /Lok Sabha PC:/, 'expected Lok Sabha PC subtitle on assembly region');
      assert.match(text, /GIS Area:/);
      assert.match(text, /Selected Layers & Source Links/i);
      assert.match(text, /GIS Polygon:/);
      assert.ok((await inspector.locator('a[href^="https://"]').count()) >= 3, 'expected >=3 official https links');
    });

    await runTest('FT-37', 'Benchmark chart renders radar SVG and toggles cleanly to bar mode', async () => {
      const inspector = page.locator('aside[aria-label="Inspector"]');
      const svgCount = await inspector.locator('svg polygon').count();
      assert.ok(svgCount >= 2, `expected radar SVG polygons, got ${svgCount}`);
      await inspector.getByRole('button', { name: 'bar', exact: true }).click();
      await page.waitForTimeout(100);
      assert.match(await inspector.innerText(), /vs avg/);
      await inspector.getByRole('button', { name: 'radar', exact: true }).click();
    });

    await runTest('FT-38', 'Mutually exclusive desktop panels & Escape closes Inspector -> Layers -> Table', async () => {
      const inspector = page.locator('aside[aria-label="Inspector"]');
      const drawer = page.locator('aside[aria-label="Layer catalog"]');
      assert.equal(await inspector.getAttribute('aria-hidden'), 'false');
      await page.getByRole('button', { name: 'Toggle layers drawer' }).click();
      await page.waitForTimeout(150);
      assert.equal(await drawer.getAttribute('aria-hidden'), 'false');
      assert.equal(await inspector.getAttribute('aria-hidden'), 'true');
      await page.keyboard.press('Escape');
      await page.waitForTimeout(150);
      assert.equal(await drawer.getAttribute('aria-hidden'), 'true');

      await page.getByRole('button', { name: 'Toggle data table' }).click();
      await page.waitForTimeout(150);
      assert.equal(await page.locator('[aria-label="Region data table"]').getAttribute('aria-hidden'), 'false');
      await page.keyboard.press('Escape');
      await page.waitForTimeout(150);
      assert.equal(await page.locator('[aria-label="Region data table"]').getAttribute('aria-hidden'), 'true');
    });
  } finally {
    await page.close();
  }

  // FT-39: narrow viewport hover tooltip clamping
  const { page: narrowPage } = await openDesktopPage(context, '/');
  try {
    await narrowPage.setViewportSize({ width: 520, height: 800 });
    await waitForMapReady(narrowPage, { requireStyle: false });
    await runTest('FT-39', 'Hovering a station marker on narrow viewport clamps tooltip left >= 8px', async () => {
      const dispatched = await narrowPage.evaluate(() => {
        const m = document.querySelector('.maplibregl-marker');
        if (!m) return false;
        m.dispatchEvent(new MouseEvent('mouseenter', { clientX: 50, clientY: 300, bubbles: true }));
        return true;
      });
      assert.equal(dispatched, true, 'no station marker found to hover');
      await narrowPage.waitForTimeout(150);
      const tooltip = narrowPage.locator('div.pointer-events-none.absolute').filter({ hasText: 'CPCB CAAQMS Monitoring Station' }).first();
      await tooltip.waitFor({ state: 'visible' });
      const leftPx = await tooltip.evaluate((el) => parseFloat(el.style.left || getComputedStyle(el).left));
      assert.ok(Number.isFinite(leftPx) && leftPx >= 8, `expected tooltip left >= 8px, got ${leftPx}`);
    });
  } finally {
    await narrowPage.close();
  }

  // FT-69: BenchmarkChart missing value (null) vs actual zero (0)
  const { page: nullPage } = await openDesktopPage(context, '/');
  try {
    await nullPage.route('**/api/local/boundaries?level=district', async (route) => {
      const res = await route.fetch();
      const json = await res.json();
      const delhi = json.features.find((f) => f.properties.code === 'dl-nct');
      if (delhi) {
        delhi.properties.green_cover_pct = 0;
        delhi.properties.aqi_pm25 = null;
      }
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(json) });
    });
    await nullPage.goto(`${baseUrl}/`, { waitUntil: 'domcontentloaded' });
    await waitForMapReady(nullPage, { requireStyle: false });
    await runTest('FT-69', 'BenchmarkChart distinguishes null (Data unavailable) from actual zero (0)', async () => {
      await nullPage.getByRole('button', { name: 'Open inspector' }).click();
      const inspector = nullPage.locator('aside[aria-label="Inspector"]');
      await inspector.waitFor({ state: 'visible' });
      await inspector.getByRole('button', { name: 'bar', exact: true }).click();
      await nullPage.waitForTimeout(150);
      const text = await inspector.innerText();
      assert.match(text, /Data unavailable/, 'expected "Data unavailable" for null metric');
      assert.match(text, /0\s*%/, 'expected numeric "0 %" for zero metric');
    });
  } finally {
    await nullPage.close();
  }

  // FT-70: Polygon hover tooltip shows all checked layers
  const { page: hoverPage } = await openDesktopPage(context, '/');
  try {
    await waitForMapReady(hoverPage, { requireStyle: true });
    await runTest('FT-70', 'Polygon hover tooltip dynamically lists all 3 checked metrics', async () => {
      const mapReady = await hoverPage.locator('[data-map-ready="true"]').count();
      if (mapReady === 0) {
        throw new Error('Map style tiles did not load (data-map-ready != true); cannot verify polygon WebGL hover');
      }
      await hoverPage.getByRole('button', { name: 'Toggle layers drawer' }).click();
      const drawer = hoverPage.locator('aside[aria-label="Layer catalog"]');
      await drawer.locator('.rounded-xl').filter({ hasText: 'Groundwater Extraction Stage (CGWB)' }).first().getByRole('checkbox').click();
      await hoverPage.waitForTimeout(200);
      await hoverPage.keyboard.press('Escape');
      await hoverPage.waitForTimeout(200);
      const box = await hoverPage.locator('.maplibregl-canvas').first().boundingBox();
      assert.ok(box, 'map canvas boundingBox missing');
      let foundTooltip = false;
      for (const [dx, dy] of [[0, 0], [30, -20], [-30, 20], [50, 30], [-45, -35]]) {
        await hoverPage.mouse.move(box.x + box.width / 2 + dx, box.y + box.height / 2 + dy, { steps: 3 });
        await hoverPage.waitForTimeout(150);
        const tt = hoverPage.locator('div.pointer-events-none.absolute').filter({ hasText: 'Checked Region Metrics (3):' }).first();
        if (await tt.isVisible()) {
          const ttText = await tt.innerText();
          assert.match(ttText, /Green Cover:/);
          assert.match(ttText, /CPCB Air Quality \(AQI\):/);
          assert.match(ttText, /Groundwater Extraction:/);
          foundTooltip = true;
          break;
        }
      }
      assert.equal(foundTooltip, true, 'expected polygon hover tooltip displaying "Checked Region Metrics (3):"');
    });
  } finally {
    await hoverPage.close();
  }
}

async function runSuiteG(context) {
  console.log('\n--- Suite G: Compare Regions Modal ---');
  const { page } = await openDesktopPage(context, '/');
  try {
    await waitForMapReady(page, { requireStyle: false });

    await runTest('FT-40', 'Compare button opens modal dialog & syncs areaA/areaB in URL', async () => {
      await page.getByRole('button', { name: 'Compare regions' }).click();
      const dlg = page.getByRole('dialog', { name: 'Compare Regions' });
      await dlg.waitFor({ state: 'visible' });
      assert.equal(await dlg.getAttribute('aria-modal'), 'true');
      assert.ok(getSearchParam(page, 'areaA'), 'expected areaA URL param');
      assert.ok(getSearchParam(page, 'areaB'), 'expected areaB URL param');
    });

    await runTest('FT-41', 'Tier filter pills filter Area A/B dropdown pools cleanly', async () => {
      const dlg = page.getByRole('dialog', { name: 'Compare Regions' });
      await dlg.getByRole('button', { name: /DISTRICT/i }).click();
      await page.waitForTimeout(100);
      assert.equal(await dlg.locator('#compare-region-a option').count(), 7);
      await dlg.getByRole('button', { name: /ASSEMBLY/i }).click();
      await page.waitForTimeout(100);
      assert.equal(await dlg.locator('#compare-region-a option').count(), 107);
      await dlg.getByRole('button', { name: /All Tiers/i }).click();
      await page.waitForTimeout(100);
      assert.equal(await dlg.locator('#compare-region-a option').count(), 740);
    });

    await runTest('FT-42', 'Changing Area A/B updates values & Swap swaps both selections and URL params', async () => {
      const dlg = page.getByRole('dialog', { name: 'Compare Regions' });
      await dlg.locator('#compare-region-a').selectOption('dl-nct');
      await dlg.locator('#compare-region-b').selectOption('hr-ggn');
      await page.waitForTimeout(100);
      assert.equal(getSearchParam(page, 'areaA'), 'dl-nct');
      assert.equal(getSearchParam(page, 'areaB'), 'hr-ggn');
      assert.match(await dlg.innerText(), /%\s*Δ/);
      await dlg.getByRole('button', { name: /Swap Area A/i }).click();
      await page.waitForTimeout(100);
      assert.equal(await dlg.locator('#compare-region-a').inputValue(), 'hr-ggn');
      assert.equal(await dlg.locator('#compare-region-b').inputValue(), 'dl-nct');
      assert.equal(getSearchParam(page, 'areaA'), 'hr-ggn');
      assert.equal(getSearchParam(page, 'areaB'), 'dl-nct');
    });

    await runTest('FT-43', 'Sector filter tabs filter comparison metric rows accurately', async () => {
      const dlg = page.getByRole('dialog', { name: 'Compare Regions' });
      await dlg.getByRole('button', { name: 'Env & Water' }).click();
      await page.waitForTimeout(100);
      const envText = await dlg.innerText();
      assert.match(envText, /Green & Forest Cover/);
      assert.doesNotMatch(envText, /Cognizable Crime Rate/);
      await dlg.getByRole('button', { name: 'Health & Edu' }).click();
      await page.waitForTimeout(100);
      assert.match(await dlg.innerText(), /Pupil-Teacher Ratio/);
      await dlg.getByRole('button', { name: 'Safety & Fuel' }).click();
      await page.waitForTimeout(100);
      assert.match(await dlg.innerText(), /Clean Cooking Fuel/);
      await dlg.getByRole('button', { name: 'Demographics' }).click();
      await page.waitForTimeout(100);
      assert.match(await dlg.innerText(), /Literacy Rate/);
      await dlg.getByRole('button', { name: /All \(13\)/ }).click();
    });

    await runTest('FT-44', 'Expanding Governance & Admin shows rep info and official links', async () => {
      const dlg = page.getByRole('dialog', { name: 'Compare Regions' });
      const details = dlg.locator('details.governance-details').first();
      await details.locator('summary').click();
      await page.waitForTimeout(100);
      assert.ok((await details.locator('a[href^="https://"]').count()) >= 1);
    });

    await runTest('FT-45', 'Closing Compare Modal via X, backdrop, or Escape removes areaA/areaB from URL', async () => {
      const dlg = page.getByRole('dialog', { name: 'Compare Regions' });
      await dlg.getByRole('button', { name: 'Close comparison' }).click();
      await dlg.waitFor({ state: 'hidden' });
      assert.equal(getSearchParam(page, 'areaA'), null);
      assert.equal(getSearchParam(page, 'areaB'), null);

      await page.getByRole('button', { name: 'Compare regions' }).click();
      await dlg.waitFor({ state: 'visible' });
      await page.keyboard.press('Escape');
      await dlg.waitFor({ state: 'hidden' });
      assert.equal(getSearchParam(page, 'areaA'), null);

      await page.getByRole('button', { name: 'Compare regions' }).click();
      await dlg.waitFor({ state: 'visible' });
      await page.locator('.compare-overlay').click({ position: { x: 8, y: 8 } });
      await dlg.waitFor({ state: 'hidden' });
      assert.equal(getSearchParam(page, 'areaB'), null);
    });
  } finally {
    await page.close();
  }
}

async function runSuiteH(context) {
  console.log('\n--- Suite H: Location Picker Modal ---');
  const { page } = await openDesktopPage(context, '/');
  try {
    await waitForMapReady(page, { requireStyle: false });

    await runTest('FT-46', 'Location button opens Choose a location modal dialog', async () => {
      await page.locator('.location-selector').click();
      const dlg = page.getByRole('dialog', { name: 'Choose a location' });
      await dlg.waitFor({ state: 'visible' });
      assert.equal(await dlg.getAttribute('aria-modal'), 'true');
    });

    await runTest('FT-47', 'Searching NCR area selects it, sets Manual badge & persists localStorage', async () => {
      const dlg = page.getByRole('dialog', { name: 'Choose a location' });
      await dlg.locator('#location-search').fill('Kalkaji');
      await page.waitForTimeout(150);
      await dlg.getByRole('button', { name: /Kalkaji/i }).first().click();
      await dlg.waitFor({ state: 'hidden' });
      assert.match(await page.locator('.location-selector').innerText(), /Kalkaji/);
      assert.match(await page.locator('.location-selector').innerText(), /Manual/i);
      const saved = await page.evaluate(() => JSON.parse(localStorage.getItem('indiadata_manual_location') || 'null'));
      assert.equal(saved?.kind, 'region');
      assert.match(saved?.label || '', /Kalkaji/);
    });

    await runTest('FT-48', 'Quick focus button inside modal switches focus hub and closes modal', async () => {
      await page.locator('.location-selector').click();
      const dlg = page.getByRole('dialog', { name: 'Choose a location' });
      await dlg.getByRole('button', { name: 'Gurugram' }).click();
      await dlg.waitFor({ state: 'hidden' });
      assert.equal(getSearchParam(page, 'focus'), 'hr-ggn');
    });

    await runTest('FT-49', 'Coordinates form validates invalid input & accepts valid inside/outside NCR coords', async () => {
      await page.locator('.location-selector').click();
      const dlg = page.getByRole('dialog', { name: 'Choose a location' });
      await dlg.getByLabel('Latitude').fill('999');
      await dlg.getByLabel('Longitude').fill('77.2');
      await dlg.getByRole('button', { name: 'Go', exact: true }).click();
      assert.ok(await dlg.getByRole('alert').isVisible());

      await dlg.getByLabel('Latitude').fill('28.6139');
      await dlg.getByLabel('Longitude').fill('77.2090');
      await dlg.getByRole('button', { name: 'Go', exact: true }).click();
      await dlg.waitFor({ state: 'hidden' });
      assert.equal(getSearchParam(page, 'focus'), 'dl-nct');

      await page.locator('.location-selector').click();
      await dlg.waitFor({ state: 'visible' });
      await dlg.getByLabel('Latitude').fill('19.0760');
      await dlg.getByLabel('Longitude').fill('72.8777');
      await dlg.getByRole('button', { name: 'Go', exact: true }).click();
      await dlg.waitFor({ state: 'hidden' });
      assert.equal(getSearchParam(page, 'focus'), 'all');
    });

    await runTest('FT-50', 'Pick on map enters picking mode, Escape cancels, map click sets location, and Use GPS sets GPS badge', async () => {
      await page.locator('.location-selector').click();
      const dlg = page.getByRole('dialog', { name: 'Choose a location' });
      await dlg.getByRole('button', { name: 'Pick on map' }).click();
      await dlg.waitFor({ state: 'hidden' });
      await page.getByText('Click the map to choose a location').waitFor({ state: 'visible' });
      await page.keyboard.press('Escape');
      await page.getByText('Click the map to choose a location').waitFor({ state: 'hidden' });

      // Pick on map completion via canvas click
      await page.locator('.location-selector').click();
      await dlg.waitFor({ state: 'visible' });
      await dlg.getByRole('button', { name: 'Pick on map' }).click();
      await page.getByText('Click the map to choose a location').waitFor({ state: 'visible' });
      const box = await page.locator('.maplibregl-canvas').first().boundingBox();
      assert.ok(box, 'map canvas boundingBox missing');
      await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
      await page.getByText('Click the map to choose a location').waitFor({ state: 'hidden' });
      assert.match(await page.locator('.location-selector').innerText(), /Manual/i);

      // Use GPS sets GPS badge when geolocation returns an NCR point
      const ctx = page.context();
      await ctx.grantPermissions(['geolocation']);
      await ctx.setGeolocation({ latitude: 28.6139, longitude: 77.209 });
      await page.locator('.location-selector').click();
      await dlg.waitFor({ state: 'visible' });
      await dlg.getByRole('button', { name: 'Use GPS' }).click();
      await dlg.waitFor({ state: 'hidden' });
      assert.match(await page.locator('.location-selector').innerText(), /GPS/i);
    });
  } finally {
    await page.close();
  }
}

async function runSuiteI(context) {
  console.log('\n--- Suite I: Dedicated Upload Page (/upload) & Round-Trip to Map ---');
  const { page } = await openDesktopPage(context, '/');
  try {
    await waitForMapReady(page, { requireStyle: false });

    await runTest('FT-51', 'Upload button navigates to /upload SPA route and Back to Map returns to /', async () => {
      await page.getByRole('button', { name: 'Upload data' }).click();
      await page.waitForURL('**/upload**');
      await page.locator('.upload-page').waitFor({ state: 'visible' });
      await page.getByRole('button', { name: 'Back to Map' }).click();
      await page.waitForURL((u) => new URL(u).pathname === '/');
      await page.locator('.maplibregl-canvas').first().waitFor({ state: 'visible' });
    });

    await runTest('FT-52', 'Upload stepper disables Steps 2 & 3 until CSV loaded; pasting CSV enables Step 2', async () => {
      await page.goto(`${baseUrl}/upload`, { waitUntil: 'domcontentloaded' });
      await page.locator('[data-boundaries-ready="true"]').waitFor({ state: 'attached', timeout: 20_000 });
      assert.equal(await page.getByRole('button', { name: /Match & preview/i }).isDisabled(), true);
      assert.equal(await page.getByRole('button', { name: /Style, provenance/i }).isDisabled(), true);
      const csv = [
        'Constituency,State,Score',
        'New Delhi,NCT of Delhi,88',
        'Kalkaji,NCT of Delhi,72',
        'Narela,NCT of Delhi,54',
        'Unknown AC,NCT of Delhi,61',
      ].join('\n');
      await page.locator('textarea').last().fill(csv);
      await page.getByRole('button', { name: 'Parse Pasted CSV Table' }).click();
      await page.waitForTimeout(200);
      assert.equal(await page.getByRole('button', { name: /Match & preview/i }).isDisabled(), false);
      await page.getByRole('button', { name: 'Continue to boundary preview' }).click();
      await page.waitForTimeout(150);
    });

    await runTest('FT-53', 'Step 2 shows 3/4 matched, auto-match scores, aggregation & manual override reaches 4/4', async () => {
      const bodyText = await page.locator('main').innerText();
      assert.match(bodyText, /3 of 4 rows mapped/i);
      assert.match(bodyText, /1 source names did not match/i);
      assert.match(bodyText, /Auto-Match Scores/i);
      const overrideSelect = page.locator('section').filter({ hasText: 'did not match' }).locator('select').last();
      await overrideSelect.selectOption('ac-dl-002');
      await page.waitForTimeout(150);
      assert.match(await page.locator('main').innerText(), /4 of 4 rows mapped/i);
      await page.getByRole('button', { name: 'Continue to provenance' }).click();
      await page.waitForTimeout(150);
    });

    await runTest('FT-54', 'Step 3 provenance validation rejects short description', async () => {
      const sec = page.locator('section:not([hidden])');
      await sec.getByPlaceholder(/Delhi Assembly Rooftop Solar/i).fill('FT Uploaded Assembly Layer');
      await sec.getByPlaceholder(/Ministry of New & Renewable Energy/i).fill('FT Department');
      await sec.getByPlaceholder(/https:\/\/data\.gov\.in\/resource/i).fill('https://fsi.nic.in/isfr-2023');
      await sec.getByPlaceholder(/Explain what this dataset measures/i).fill('Too short');
      await sec.getByPlaceholder(/Installed Solar Capacity/i).fill('FT Score');
      await sec.getByPlaceholder(/%, MW/i).fill('pts');
      await page.getByRole('button', { name: /Publish Dataset & Open on Home Map/i }).click();
      await page.waitForTimeout(150);
      assert.match(await page.locator('main').innerText(), /at least 15 characters/i);
    });

    const uploadedTitle = `FT-Choropleth-${Date.now()}`;
    await runTest('FT-55', 'Publishing valid CSV persists layer, redirects to /, renders custom legend stops & Inspector value', async () => {
      const sec = page.locator('section:not([hidden])');
      await sec.getByPlaceholder(/Delhi Assembly Rooftop Solar/i).fill(uploadedTitle);
      await sec.getByPlaceholder(/Explain what this dataset measures/i).fill('Functional test assembly dataset verifying end-to-end choropleth upload and rendering.');
      const [postRes] = await Promise.all([
        page.waitForResponse((res) => res.url().includes('/api/local/community-layers') && res.request().method() === 'POST'),
        page.getByRole('button', { name: /Publish Dataset & Open on Home Map/i }).click(),
      ]);
      assert.equal(postRes.status(), 200);
      await page.waitForURL((u) => new URL(u).pathname === '/');
      await waitForMapReady(page, { requireStyle: false });
      assert.equal(getSearchParam(page, 'tier'), 'assembly');
      const legendText = await page.locator('.map-legend').innerText();
      assert.ok(legendText.includes(uploadedTitle), `expected legend title "${uploadedTitle}", got "${legendText}"`);
      // Min value is 54, max value is 88 -> legend stops must reflect ~54..88, NOT green cover 4..32
      assert.match(legendText, /54/, `expected custom min stop 54 in legend, got: ${legendText}`);
      assert.match(legendText, /88/, `expected custom max stop 88 in legend, got: ${legendText}`);
      const legendHref = await page.locator('.map-legend').getByRole('link', { name: /Verify Legend Source/i }).getAttribute('href');
      assert.equal(legendHref, 'https://fsi.nic.in/isfr-2023');

      // Select New Delhi via search and verify Inspector shows 88 pts
      await page.getByRole('textbox', { name: 'Search regions or representatives' }).fill('New Delhi');
      await page.waitForTimeout(150);
      await page.getByRole('button', { name: 'Toggle data table' }).click();
      await page.getByRole('region', { name: 'Region data table' }).locator('tbody tr').first().click();
      await page.waitForTimeout(150);
      assert.match(await page.locator('aside[aria-label="Inspector"]').innerText(), /88\s*pts/);
    });

    await runTest('FT-71', 'CompareModal displays custom uploaded choropleth layer row with values, dash for unmatched & sourceUrl', async () => {
      await page.getByRole('button', { name: 'Compare regions' }).click();
      const dlg = page.getByRole('dialog', { name: 'Compare Regions' });
      await dlg.waitFor({ state: 'visible' });
      await dlg.getByRole('button', { name: /ASSEMBLY/i }).click();
      await page.waitForTimeout(100);
      await dlg.locator('#compare-region-a').selectOption('ac-dl-040');
      await dlg.locator('#compare-region-b').selectOption('ac-dl-005');
      await page.waitForTimeout(150);
      const customRow = dlg.locator('div.border-sky-500\\/30').filter({ hasText: uploadedTitle }).first();
      await customRow.waitFor({ state: 'visible' });
      const rowText = await customRow.innerText();
      assert.match(rowText, /88\s*pts/, 'expected 88 pts for New Delhi in CompareModal custom row');
      assert.match(rowText, /—/, 'expected "—" for unmatched region in CompareModal custom row');
      const srcHref = await customRow.locator('a[href="https://fsi.nic.in/isfr-2023"]').getAttribute('href');
      assert.equal(srcHref, 'https://fsi.nic.in/isfr-2023');
      await dlg.getByRole('button', { name: 'Close comparison' }).click();
    });

    await runTest('FT-56', 'Reloading / persists uploaded layer from SQLite under Uploaded filter', async () => {
      await page.reload({ waitUntil: 'domcontentloaded' });
      await waitForMapReady(page, { requireStyle: false });
      await page.getByRole('button', { name: 'Toggle layers drawer' }).click();
      const drawer = page.locator('aside[aria-label="Layer catalog"]');
      await drawer.getByRole('button', { name: 'Uploaded' }).click();
      await page.waitForTimeout(150);
      assert.ok((await drawer.innerText()).includes(uploadedTitle), 'uploaded layer missing after reload');
    });

    await runTest('FT-57', 'Uploading GPS Point CSV renders custom markers and drops out-of-India coords', async () => {
      await page.goto(`${baseUrl}/upload`, { waitUntil: 'domcontentloaded' });
      await page.locator('[data-boundaries-ready="true"]').waitFor({ state: 'attached', timeout: 20_000 });
      const ptTitle = `FT-Points-${Date.now()}`;
      const csv = [
        'Lat,Lon,Station,Value',
        '28.6139,77.2090,Delhi Center,12',
        '28.4595,77.0266,Gurugram Hub,18',
        '0.0,0.0,Invalid Zero,99',
      ].join('\n');
      await page.locator('textarea').last().fill(csv);
      await page.getByRole('button', { name: 'Parse Pasted CSV Table' }).click();
      await page.getByRole('button', { name: 'Continue to boundary preview' }).click();
      await page.getByLabel('Administrative Level').selectOption('point');
      await page.getByRole('button', { name: 'Continue to provenance' }).click();
      const sec = page.locator('section:not([hidden])');
      await sec.getByPlaceholder(/Delhi Assembly Rooftop Solar/i).fill(ptTitle);
      await sec.getByPlaceholder(/Ministry of New & Renewable Energy/i).fill('FT Sensors');
      await sec.getByPlaceholder(/https:\/\/data\.gov\.in\/resource/i).fill('https://airquality.cpcb.gov.in');
      await sec.getByPlaceholder(/Explain what this dataset measures/i).fill('Functional test GPS point upload validating India coordinate filtering and map marker rendering.');
      await sec.getByPlaceholder(/Installed Solar Capacity/i).fill('Reading');
      await sec.getByPlaceholder(/%, MW/i).fill('units');
      await page.getByRole('button', { name: /Publish Dataset & Open on Home Map/i }).click();
      await page.waitForURL((u) => new URL(u).pathname === '/');
      await waitForMapReady(page, { requireStyle: false });
      const customDots = await page.locator('.maplibregl-marker.w-3\\.5').count();
      assert.equal(customDots, 2, `expected 2 valid India custom point markers (0,0 dropped), got ${customDots}`);
    });

    await runTest('FT-58', 'JSON / GeoJSON tab parses uploaded JSON file and enables Step 2', async () => {
      await page.goto(`${baseUrl}/upload`, { waitUntil: 'domcontentloaded' });
      await page.locator('[data-boundaries-ready="true"]').waitFor({ state: 'attached', timeout: 20_000 });
      await page.getByRole('button', { name: 'JSON / GeoJSON' }).click();
      const tmpJson = path.join(os.tmpdir(), `ft-upload-${Date.now()}.json`);
      tmpFiles.push(tmpJson);
      fs.writeFileSync(tmpJson, JSON.stringify([
        { District: 'NCT of Delhi', Score: 91 },
        { District: 'Gurugram', Score: 75 },
      ]));
      await page.locator('input[type="file"][accept=".json,.geojson"]').setInputFiles(tmpJson);
      await page.waitForTimeout(200);
      assert.equal(await page.getByRole('button', { name: /Match & preview/i }).isDisabled(), false);
      await page.getByRole('button', { name: 'Continue to boundary preview' }).click();
      assert.match(await page.locator('main').innerText(), /2 rows loaded/i);
    });

    await runTest('FT-59', 'data.gov.in API preset fills metadata & Search OpenCity Catalog renders mocked CKAN results', async () => {
      await page.goto(`${baseUrl}/upload`, { waitUntil: 'domcontentloaded' });
      await page.locator('[data-boundaries-ready="true"]').waitFor({ state: 'attached', timeout: 20_000 });
      await page.getByRole('button', { name: 'data.gov.in API' }).click();
      await page.getByRole('button', { name: /CPCB Real-Time Air Quality Index/i }).click();
      await page.waitForTimeout(100);
      assert.match(await page.locator('input[value*="3b01bcb8"]').inputValue(), /3b01bcb8/);

      await page.route('**/api/ckan**', async (route) => {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            success: true,
            result: {
              results: [{
                id: 'pkg-1',
                name: 'delhi-wards-demo',
                title: 'Delhi Wards Demo Dataset',
                organization: { title: 'OpenCity Mock' },
                resources: [
                  { id: 'res-live-1', name: 'Live Table', format: 'CSV', datastore_active: true },
                  { id: 'res-dead-1', name: 'PDF Report', format: 'PDF', datastore_active: false },
                ],
              }],
            },
          }),
        });
      });
      await page.getByRole('button', { name: 'Search OpenCity Catalog' }).click();
      await page.getByPlaceholder(/Search OpenCity datasets/i).fill('wards');
      await page.getByRole('button', { name: 'Search', exact: true }).click();
      await page.getByText('Delhi Wards Demo Dataset').waitFor({ state: 'visible' });
      assert.ok(await page.getByRole('button', { name: /Live Table · CSV/ }).isVisible());
      assert.ok(await page.getByText(/PDF Report · no live API/).isVisible());
    });
  } finally {
    await page.close();
  }
}

async function runSuiteJ(context) {
  console.log('\n--- Suite J: URL Deep-Linking & State Persistence ---');

  const { page: p1 } = await openDesktopPage(
    context,
    '/?tier=assembly&focus=dl-nct&metric=literacy_rate&metrics=literacy_rate,green_cover_pct&region=ac-dl-040&theme=dark'
  );
  try {
    await waitForMapReady(p1, { requireStyle: false });
    await runTest('FT-60', 'Deep link restores tier, focus, metric, metrics, region & dark theme', async () => {
      assert.equal(await p1.locator('[data-theme]').first().getAttribute('data-theme'), 'dark');
      assert.equal(await p1.getByRole('button', { name: 'Assemblies 107' }).getAttribute('aria-pressed'), 'true');
      assert.equal(getSearchParam(p1, 'focus'), 'dl-nct');
      assert.equal(getSearchParam(p1, 'metric'), 'literacy_rate');
      assert.equal(getSearchParam(p1, 'metrics'), 'literacy_rate,green_cover_pct');
      await p1.getByRole('button', { name: 'Open inspector' }).click();
      assert.match(await p1.locator('aside[aria-label="Inspector"]').innerText(), /New Delhi/);
      assert.match(await p1.locator('.map-legend').innerText(), /Literacy Rate/);
    });
  } finally {
    await p1.close();
  }

  const { page: p2 } = await openDesktopPage(context, '/?areaA=dl-nct&areaB=hr-ggn');
  try {
    await waitForMapReady(p2, { requireStyle: false });
    await runTest('FT-61', 'Deep link with areaA & areaB opens Compare Modal pre-populated', async () => {
      const dlg = p2.getByRole('dialog', { name: 'Compare Regions' });
      await dlg.waitFor({ state: 'visible' });
      assert.equal(await dlg.locator('#compare-region-a').inputValue(), 'dl-nct');
      assert.equal(await dlg.locator('#compare-region-b').inputValue(), 'hr-ggn');
    });
  } finally {
    await p2.close();
  }

  const { page: p3 } = await openDesktopPage(context, '/?region=nonexistent-code');
  try {
    await waitForMapReady(p3, { requireStyle: false });
    await runTest('FT-62', 'Invalid ?region falls back gracefully to dl-nct without crashing', async () => {
      await p3.getByRole('button', { name: 'Open inspector' }).click();
      await p3.waitForTimeout(150);
      assert.match(await p3.locator('aside[aria-label="Inspector"]').innerText(), /NCT of Delhi|Delhi/);
      assert.equal(getSearchParam(p3, 'region'), 'dl-nct');
    });
  } finally {
    await p3.close();
  }

  // FT-72: Boundary loading error & Retry UI
  const { page: errPage } = await openDesktopPage(context, '/');
  try {
    let failBoundaries = true;
    await errPage.route('**/api/local/boundaries**', async (route) => {
      if (failBoundaries) {
        await route.fulfill({
          status: 500,
          contentType: 'application/json',
          body: JSON.stringify({ error: 'Simulated SQLite outage' }),
        });
      } else {
        await route.continue();
      }
    });
    await errPage.goto(`${baseUrl}/`, { waitUntil: 'domcontentloaded' });
    await runTest('FT-72', 'Boundary API 500 shows error banner and Retry button recovers cleanly', async () => {
      const banner = errPage.locator('.boundary-error-banner[role="alert"]');
      await banner.waitFor({ state: 'visible', timeout: 15_000 });
      assert.match(await banner.innerText(), /Boundaries could not be loaded/);
      failBoundaries = false;
      await banner.getByRole('button', { name: /Retry loading boundaries/i }).click();
      await errPage.locator('[data-boundaries-ready="true"]').waitFor({ state: 'attached', timeout: 20_000 });
      await banner.waitFor({ state: 'hidden' });
    });
  } finally {
    await errPage.close();
  }

  // FT-73: Live-linked layer runtime fetch error & retry recovery
  const { page: livePage } = await openDesktopPage(context, '/');
  try {
    const liveSlug = `comm-ft-runtime-live-${Date.now()}`;
    const seedRes = await fetch(`${baseUrl}/api/local/community-layers`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        slug: liveSlug,
        name: 'FT Runtime Live Dataset',
        description: 'Live-linked dataset testing runtime error handling and retry recovery.',
        layer_type: 'choropleth',
        boundary_level: 'district',
        metric_label: 'Live Value',
        unit: 'idx',
        publisher: 'FT Live Test',
        source_url: 'https://data.gov.in/resource/3b01bcb8-0b14-4abf-b6f2-c1bfd384ba69',
        source_mode: 'live',
        live_config: {
          portal: 'data.gov.in',
          resourceId: '3b01bcb8-0b14-4abf-b6f2-c1bfd384ba69',
          areaColumn: 'District',
          valueColumn: 'Score',
          aggregate: 'avg',
        },
      }),
    });
    assert.equal(seedRes.status, 200);
    let failLive = true;
    await livePage.route('**/api/datagov**', async (route) => {
      if (failLive) {
        await route.fulfill({
          status: 502,
          contentType: 'application/json',
          body: JSON.stringify({ error: 'Upstream portal timeout' }),
        });
      } else {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            total: '1',
            field: [{ id: 'District' }, { id: 'Score' }],
            records: [{ District: 'NCT of Delhi', Score: '77' }],
          }),
        });
      }
    });
    await livePage.goto(`${baseUrl}/`, { waitUntil: 'domcontentloaded' });
    await waitForMapReady(livePage, { requireStyle: false });
    await runTest('FT-73', 'Live-linked layer shows runtime error on 502 and loads values on toggle-off/on retry', async () => {
      await livePage.getByRole('button', { name: 'Toggle layers drawer' }).click();
      const drawer = livePage.locator('aside[aria-label="Layer catalog"]');
      const card = drawer.locator('.rounded-xl').filter({ hasText: 'FT Runtime Live Dataset' }).first();
      await card.waitFor({ state: 'visible' });
      await card.getByRole('checkbox').click();
      await livePage.waitForTimeout(300);
      assert.match(await card.innerText(), /LIVE · source unavailable/i);

      failLive = false;
      await card.getByRole('checkbox').click(); // toggle off
      await livePage.waitForTimeout(100);
      await card.getByRole('checkbox').click(); // toggle on (triggers refetch)
      await livePage.waitForTimeout(400);
      assert.match(await card.innerText(), /LIVE · 1\/1 rows mapped/i);
      await livePage.getByRole('button', { name: 'Open inspector' }).click();
      await livePage.waitForTimeout(150);
      assert.match(await livePage.locator('aside[aria-label="Inspector"]').innerText(), /77\s*idx/);
    });
  } finally {
    await livePage.close();
  }
}

async function runSuiteK(context) {
  console.log('\n--- Suite K: Export PNG Card & Keyboard Accessibility ---');
  const { page } = await openDesktopPage(context, '/');
  try {
    await waitForMapReady(page, { requireStyle: false });

    await runTest('FT-63', 'Export PNG map card triggers a non-empty .png download', async () => {
      const [download] = await Promise.all([
        page.waitForEvent('download', { timeout: 10_000 }),
        page.getByRole('button', { name: 'Export PNG map card' }).click(),
      ]);
      const filename = download.suggestedFilename();
      assert.match(filename, /^indiadata-.*\.png$/);
      const savePath = await download.path();
      const stat = fs.statSync(savePath);
      assert.ok(stat.size > 1000, `expected non-empty PNG > 1000 bytes, got ${stat.size}`);
      return `${filename} (${stat.size} bytes)`;
    });

    await runTest('FT-64', 'Keyboard Tab/Shift+Tab focus trap holds inside Compare and Location dialogs', async () => {
      await page.getByRole('button', { name: 'Compare regions' }).click();
      const cmp = page.getByRole('dialog', { name: 'Compare Regions' });
      await cmp.waitFor({ state: 'visible' });
      await page.keyboard.press('Shift+Tab');
      assert.equal(await cmp.evaluate((el) => el.contains(document.activeElement)), true, 'Compare Shift+Tab escaped dialog');
      await page.keyboard.press('Tab');
      assert.equal(await cmp.evaluate((el) => el.contains(document.activeElement)), true, 'Compare Tab escaped dialog');
      await page.keyboard.press('Escape');

      await page.locator('.location-selector').click();
      const loc = page.getByRole('dialog', { name: 'Choose a location' });
      await loc.waitFor({ state: 'visible' });
      await page.keyboard.press('Shift+Tab');
      assert.equal(await loc.evaluate((el) => el.contains(document.activeElement)), true, 'Location Shift+Tab escaped dialog');
      await page.keyboard.press('Tab');
      assert.equal(await loc.evaluate((el) => el.contains(document.activeElement)), true, 'Location Tab escaped dialog');
      await page.keyboard.press('Escape');
    });
  } finally {
    await page.close();
  }
}

async function runSuiteL(browserInstance) {
  console.log('\n--- Suite L: Mobile Responsive Layout (390x844) ---');
  const mobileCtx = await browserInstance.newContext({
    viewport: { width: 390, height: 844 },
    isMobile: true,
    hasTouch: true,
  });
  const { page, pageErrors } = await openMobilePage(mobileCtx, '/');
  try {
    await waitForMapReady(page, { requireStyle: false });

    await runTest('FT-65', 'Zero horizontal overflow on /, Compare Modal, and /upload at 390x844', async () => {
      const homeOverflow = await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);
      assert.equal(homeOverflow, true, 'horizontal overflow on / mobile');

      await page.getByRole('navigation', { name: 'Map panels' }).getByRole('button', { name: 'Compare regions' }).click();
      await page.locator('.compare-shell').waitFor({ state: 'visible' });
      const cmpOverflow = await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);
      assert.equal(cmpOverflow, true, 'horizontal overflow in Compare modal mobile');
      await page.getByRole('button', { name: 'Close comparison' }).click();

      await page.goto(`${baseUrl}/upload`, { waitUntil: 'domcontentloaded' });
      await page.waitForTimeout(200);
      const upOverflow = await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);
      assert.equal(upOverflow, true, 'horizontal overflow on /upload mobile');

      await page.goto(`${baseUrl}/`, { waitUntil: 'domcontentloaded' });
      await waitForMapReady(page, { requireStyle: false });
      assert.equal(pageErrors.length, 0, `mobile pageerrors: ${pageErrors.join(' | ')}`);
    });

    await runTest('FT-66', 'Mobile bottom nav tabs open/close bottom sheet tabs and Compare Modal', async () => {
      const nav = page.getByRole('navigation', { name: 'Map panels' });
      const layersTab = nav.getByRole('button', { name: /Layers \d+/ });
      await layersTab.click();
      await page.waitForTimeout(150);
      assert.equal(await page.locator('aside[aria-label="Layer catalog"]').getAttribute('aria-hidden'), 'false');
      assert.equal(await layersTab.getAttribute('aria-pressed'), 'true');
      await layersTab.click();
      await page.waitForTimeout(150);
      assert.equal(await layersTab.getAttribute('aria-pressed'), 'false');
      const collapsedClass = await page.locator('aside[aria-label="Layer catalog"]').getAttribute('class');
      assert.match(collapsedClass || '', /mobile-sheet-peek/, 'expected Layers sheet to collapse back to peek');

      await nav.getByRole('button', { name: 'Inspect' }).click();
      await page.waitForTimeout(150);
      assert.equal(await page.locator('aside[aria-label="Inspector"]').getAttribute('aria-hidden'), 'false');

      await nav.getByRole('button', { name: 'Table' }).click();
      await page.waitForTimeout(150);
      assert.equal(await page.getByRole('region', { name: 'Region data table' }).getAttribute('aria-hidden'), 'false');

      await nav.getByRole('button', { name: 'Compare regions' }).click();
      await page.locator('.compare-shell').waitFor({ state: 'visible' });
      await page.getByRole('button', { name: 'Close comparison' }).click();
    });

    await runTest('FT-74', 'Mobile peek summary & sheet handle resize transitions work for Layers and Inspector', async () => {
      const nav = page.getByRole('navigation', { name: 'Map panels' });
      const layersSheet = page.locator('aside[aria-label="Layer catalog"]');
      // Ensure layers sheet is in peek mode
      await nav.getByRole('button', { name: /Layers \d+/ }).click();
      await page.waitForTimeout(100);
      await nav.getByRole('button', { name: /Layers \d+/ }).click();
      await page.waitForTimeout(150);
      assert.match((await layersSheet.getAttribute('class')) || '', /mobile-sheet-peek/);

      // Tap .mobile-peek-summary to expand to half
      const peekBtn = layersSheet.locator('.mobile-peek-summary');
      await peekBtn.waitFor({ state: 'visible' });
      await peekBtn.click();
      await page.waitForTimeout(150);
      assert.match((await layersSheet.getAttribute('class')) || '', /h-\[44dvh\]/);

      // Sheet handle ArrowUp -> full, ArrowDown -> half, ArrowDown -> peek
      const handle = layersSheet.locator('.sheet-handle');
      await handle.focus();
      await page.keyboard.press('ArrowUp');
      await page.waitForTimeout(100);
      assert.match((await layersSheet.getAttribute('class')) || '', /h-\[88dvh\]/);
      await page.keyboard.press('ArrowDown');
      await page.waitForTimeout(100);
      assert.match((await layersSheet.getAttribute('class')) || '', /h-\[44dvh\]/);

      // Switch to Inspect, cycle down to peek, verify .inspector-peek-summary re-opens Inspector
      await nav.getByRole('button', { name: 'Inspect' }).click();
      await page.waitForTimeout(150);
      const inspector = page.locator('aside[aria-label="Inspector"]');
      const inspHandle = inspector.locator('.sheet-handle');
      await inspHandle.focus();
      await page.keyboard.press('ArrowDown');
      await page.waitForTimeout(150);
      const inspPeek = page.locator('.inspector-peek-summary');
      await inspPeek.waitFor({ state: 'visible' });
      assert.match(await inspPeek.innerText(), /Tap to open/i);
      await inspPeek.click();
      await page.waitForTimeout(150);
      assert.equal(await inspector.getAttribute('aria-hidden'), 'false');
    });

    await runTest('FT-67', 'Mobile filter minimize toggle hides and restores search row & lenses strip', async () => {
      const toggle = page.getByRole('button', { name: /Minimize map filters/i });
      await toggle.click();
      await page.waitForTimeout(150);
      assert.equal(await page.locator('.map-search-row').isVisible(), false, 'expected search row hidden');
      await page.getByRole('button', { name: /Expand map filters/i }).click();
      await page.waitForTimeout(150);
      assert.equal(await page.locator('.map-search-row').isVisible(), true, 'expected search row visible');
    });

    await runTest('FT-68', 'Mobile location selector opens Location Picker and shows Manual badge after pick', async () => {
      await page.locator('.location-selector-mobile').click();
      const dlg = page.getByRole('dialog', { name: 'Choose a location' });
      await dlg.waitFor({ state: 'visible' });
      await dlg.getByRole('button', { name: 'Gurugram' }).click();
      await dlg.waitFor({ state: 'hidden' });
      assert.match(await page.locator('.location-selector-mobile').innerText(), /Gurugram/);
      assert.match(await page.locator('.location-selector-mobile').innerText(), /Manual/i);
    });
  } finally {
    await page.close();
    await mobileCtx.close();
  }
}

try {
  console.log('==========================================================');
  console.log('🧪 IndiaData.viz — Exhaustive Functional Test Suite');
  console.log('==========================================================');

  await runNode(['scripts/seed-local-db.mjs']);
  cleanupTestDbRows();

  server = spawn(
    node,
    ['node_modules/vite/bin/vite.js', '--host', '127.0.0.1', '--port', String(port), '--strictPort'],
    { cwd: root, stdio: 'pipe', env: { ...process.env, DISABLE_HMR: 'true' } },
  );
  await waitForServer(server);
  browser = await chromium.launch({ headless: true });

  await runSuiteA();
  await runDesktopSuite(browser, runSuiteB);
  await runDesktopSuite(browser, runSuiteC);
  await runDesktopSuite(browser, runSuiteD);
  await runDesktopSuite(browser, runSuiteE);
  await runDesktopSuite(browser, runSuiteF);
  await runDesktopSuite(browser, runSuiteG);
  await runDesktopSuite(browser, runSuiteH);
  await runDesktopSuite(browser, runSuiteI);
  await runDesktopSuite(browser, runSuiteJ);
  await runDesktopSuite(browser, runSuiteK);
  await runSuiteL(browser);

  const passed = results.filter((r) => r.status === 'PASS').length;
  const failed = results.filter((r) => r.status === 'FAIL').length;
  console.log('\n==========================================================');
  console.log(`📊 Functional Test Summary: ${passed} PASSED, ${failed} FAILED (Total: ${results.length})`);
  console.log('==========================================================');
  if (failed > 0) {
    console.log('\nFailed tests:');
    for (const r of results.filter((x) => x.status === 'FAIL')) {
      console.log(`  - [${r.id}] ${r.name}: ${r.detail}`);
    }
    process.exitCode = 1;
  }
} catch (err) {
  console.error('Fatal test runner error:', err);
  process.exitCode = 1;
} finally {
  await browser?.close();
  if (server && server.exitCode === null) {
    server.kill('SIGTERM');
  }
  for (const f of tmpFiles) {
    try { fs.unlinkSync(f); } catch { /* ignore */ }
  }
  cleanupTestDbRows();
}
