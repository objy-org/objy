import { test, expect } from '@playwright/test';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

async function expectCollectionHeader(page) {
  const header = page.locator('.objects-header .pane-head');
  const meta = header.locator('[data-manage-collection]');
  await expect(meta).toHaveText('Meta');
  await expect(meta.locator('svg')).toBeVisible();
  await expect(meta.locator('svg')).toHaveCSS('width', '12px');
  const bounds = await header.boundingBox();
  const items = [];
  for (const selector of ['h2', '[data-manage-collection]', '.count', '[data-add-objects]']) {
    const box = await header.locator(selector).boundingBox();
    expect(box.x).toBeGreaterThanOrEqual(bounds.x);
    expect(box.y).toBeGreaterThanOrEqual(bounds.y);
    expect(box.x + box.width).toBeLessThanOrEqual(bounds.x + bounds.width);
    expect(box.y + box.height).toBeLessThanOrEqual(bounds.y + bounds.height);
    for (const previous of items) {
      expect(box.x >= previous.x + previous.width || previous.x >= box.x + box.width
        || box.y >= previous.y + previous.height || previous.y >= box.y + box.height,
      `${selector} must not overlap another header item`).toBe(true);
    }
    items.push(box);
  }
  expect(items[0].width).toBeGreaterThanOrEqual(12);
  const titleSize = await header.locator('h2').evaluate(element => {
    const style = getComputedStyle(element), context = document.createElement('canvas').getContext('2d');
    context.font = `${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
    return { available: element.getBoundingClientRect().width, required: Math.min(48, context.measureText(element.textContent).width) };
  });
  expect(titleSize.available + 0.5, 'collection title must retain readable space')
    .toBeGreaterThanOrEqual(titleSize.required);
  expect(await meta.evaluate(element => parseFloat(getComputedStyle(element).borderRadius)))
    .toBeGreaterThanOrEqual(items[1].height / 2);
  expect(await meta.evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true);
  expect(await header.evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true);
}

test('HTTP login persists and renews across tabs without IndexedDB or Web Locks', async ({ page, context }) => {
  const { testServer } = await import('../ui/tests/helpers/server.mjs');
  const backend = await testServer({ auth: { enabled: true, accessTokenTtlSeconds: 1 },
    environment: { OBJYDB_ADMIN_PASSWORD: 'http-ui-test-only' } });
  let logins = 0;
  backend.runtime.server.on('request', req => { if (req.url.endsWith('/auth')) logins++; });
  try {
    // A non-loopback HTTP origin gives the browser a real insecure context.
    // Route only this test hostname to its disposable local server.
    await context.route('http://objy-http.test/**', async route => {
      const request = new URL(route.request().url());
      await route.fulfill({ response: await route.fetch({ url: backend.url + request.pathname + request.search }) });
    });
    await context.addInitScript(() => {
      Object.defineProperty(window, 'indexedDB', { get() { throw new Error('Unexpected IndexedDB access'); } });
      Object.defineProperty(navigator, 'locks', { get() { throw new Error('Unexpected Web Locks access'); } });
    });
    await page.goto('http://objy-http.test/ui');
    expect(await page.evaluate(() => isSecureContext)).toBe(false);
    expect(await page.evaluate(() => typeof crypto.randomUUID)).toBe('undefined');
    await page.locator('#connection-control').click();
    await page.locator('[name=username]').fill('admin');
    await page.locator('[name=password]').fill('http-ui-test-only');
    await page.locator('.modal [type=submit]').click();
    await expect(page.locator('.modal')).toHaveCount(0);
    await expect(page.locator('[aria-label="_global, database"]')).toBeVisible();
    await expect(page.locator('#connection-notice')).toBeHidden();
    expect(await page.evaluate(() => {
      const records = Object.keys(localStorage).filter(key => key.startsWith('objy-studio-connections:connection:'));
      const saved = JSON.parse(localStorage.getItem(records[0]));
      return records.length === 1 && saved.url === 'http://objy-http.test/' &&
        Boolean(saved.session.accessToken && saved.session.refreshToken) &&
        !JSON.stringify(localStorage).includes('http-ui-test-only') &&
        localStorage.getItem('objy-studio-connections:active') === saved.id;
    })).toBe(true);
    await page.reload();
    await expect(page.locator('[aria-label="_global, database"]')).toBeVisible();
    const second = await context.newPage();
    await second.goto('http://objy-http.test/ui');
    await expect(second.locator('[aria-label="_global, database"]')).toBeVisible();
    await new Promise(resolve => setTimeout(resolve, 2100));
    await Promise.all([page, second].map(tab => tab.getByRole('button', { name: 'Refresh connection', exact: true }).click()));
    for (const tab of [page, second]) {
      await expect(tab.getByRole('button', { name: 'Refresh connection', exact: true })).toBeEnabled();
      await expect(tab.locator('#connection-notice')).toBeHidden();
      await expect(tab.locator('[aria-label="_global, database"]')).toBeVisible();
    }
    await page.reload();
    await expect(page.locator('[aria-label="_global, database"]')).toBeVisible();
    expect(logins).toBe(1);
    await page.locator('#connection-control').click();
    await page.locator('[data-action="disconnect"]').click();
    await expect(page.locator('#disconnected')).toBeVisible();
    await expect(second.locator('#disconnected')).toBeVisible();
    await page.reload();
    await expect(page.locator('#disconnected')).toBeVisible();
    expect(await page.evaluate(() => Object.keys(localStorage).filter(key => key.startsWith('objy-studio-connections:')))).toEqual([]);
  } finally {
    await backend.close();
  }
});

// CI runs the same authenticated, disposable-server suite used for manual checks.
// Each browser gets its own server, origin, credentials and in-memory database.
test('integrated database UI: connection, CRUD, queries, metadata, nodes and reload', async ({ page }) => {
  test.setTimeout(90_000);
  const child = spawn(process.execPath, ['ui/scripts/browser-tests.mjs', '--skip-build'], {
    cwd: fileURLToPath(new URL('..', import.meta.url)),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  const exited = new Promise(resolve => child.once('exit', code => resolve(code)));
  const ready = new Promise((resolve, reject) => {
    child.on('error', reject);
    child.once('exit', code => reject(new Error(`Runner exited ${code}: ${output}`)));
    child.stdout.on('data', chunk => {
      output += chunk;
      const match = output.match(/Browser regression tests: (http:\/\/127\.0\.0\.1:\d+\/__qa\/)/);
      if (match) resolve(match[1]);
    });
    child.stderr.on('data', chunk => { output += chunk; });
  });
  try {
    await page.goto(await ready);
    await page.getByRole('button', { name: 'Run checks', exact: true }).click();
    await expect(page.locator('#status')).toHaveAttribute('data-result', /passed|failed/, { timeout: 75_000 });
    expect(await page.locator('#status').getAttribute('data-result'), await page.locator('#results').innerText()).toBe('passed');
    await expect(page.locator('#status')).toHaveText('16 passed, 0 failed. Server state verified.');
    expect(await exited, output).toBe(0);
  } finally {
    if (child.exitCode === null) {
      child.kill('SIGTERM');
      await exited;
    }
  }
});

// Exercise real trusted clicks and pop-up navigation, beyond the regression
// harness's intercepted window.open/save boundary. Each test owns its server.
test('attachments open native image, text and PDF tabs through authenticated downloads', async ({ page, context }) => {
  const { testServer } = await import('../ui/tests/helpers/server.mjs');
  const { createServerAdapter } = await import('../ui/src/data/adapters.js');
  const { createFileService } = await import('../src/files.js');
  const { png, pdf } = await import('../ui/tests/helpers/attachment-fixtures.mjs');
  const backend = await testServer({ files: createFileService({ mode: 'memory' }),
    auth: { enabled: true }, environment: { OBJYDB_ADMIN_PASSWORD: 'native-tabs-only' } });
  const adapter = createServerAdapter({ url: backend.url, username: 'admin', password: 'native-tabs-only' });
  try {
    await adapter.open();
    await adapter.createDatabase('native_tabs');
    await adapter.createCollection('native_tabs', 'files');
    await adapter.insertFile('native_tabs', 'files', { _id: 'picture', name: 'pixel.png' }, new File([png], 'pixel.png', { type: 'image/png' }));
    await adapter.insertFile('native_tabs', 'files', { _id: 'text', name: 'note.txt' }, new File(['Native attachment text'], 'note.txt', { type: 'text/plain' }));
    await adapter.insertFile('native_tabs', 'files', { _id: 'pdf', name: 'document.pdf' }, new File([pdf], 'document.pdf', { type: 'application/pdf' }));
    await page.goto(backend.url);
    await page.locator('#connection-control').click();
    await page.locator('[name=username]').fill('admin');
    await page.locator('[name=password]').fill('native-tabs-only');
    await page.locator('.modal [type=submit]').click();
    await expect(page.locator('.modal')).toHaveCount(0);
    await page.locator('[aria-label="native_tabs, database"]').click();
    await page.locator('[aria-label="files, collection"]').click();
    for (const id of ['picture', 'text', 'pdf']) {
      await page.locator(`[aria-label="${id}"]`).click();
      const nextTab = context.waitForEvent('page').then(tab => ({ tab,
        opened: id === 'pdf' ? Promise.any([
          tab.waitForURL(/^blob:/).then(() => null),
          tab.waitForEvent('download'), // Some browser configurations save PDFs.
        ]) : tab.waitForURL(/^blob:/),
      }));
      await page.locator('[data-open-file]').click();
      const { tab, opened } = await nextTab;
      try {
        const download = await opened;
        await expect(page.locator('.modal')).toHaveCount(0);
        if (download) { expect(await download.failure()).toBeNull(); continue; }
        expect(await tab.evaluate(() => window.opener)).toBeNull();
        if (id === 'picture') await expect.poll(() => tab.locator('img').evaluate(img => img.naturalWidth)).toBe(1);
        if (id === 'text') await expect(tab.locator('body')).toContainText('Native attachment text');
      } finally { await tab.close(); }
    }
  } finally {
    await adapter.close();
    await backend.close();
  }
});

test('dark theme keeps text, controls and selection readable at desktop and mobile sizes', async ({ page }, testInfo) => {
  const { testServer } = await import('../ui/tests/helpers/server.mjs');
  const backend = await testServer({ auth: { enabled: true },
    environment: { OBJYDB_ADMIN_PASSWORD: 'theme-test-only' } });
  try {
    const node = backend.runtime.node;
    node.createCollection('inventory', 'assets');
    node.insertMany('inventory', 'assets', Array.from({ length: 250 }, (_, index) => ({
      _id: `asset-${String(index).padStart(3, '0')}`,
      name: ['ThinkPad X1 Carbon', 'Studio Display', 'MacBook Pro'][index % 3],
      status: index % 4 ? 'active' : 'maintenance',
      category: ['laptop', 'display', 'workstation'][index % 3],
      cost: 800 + index * 17,
      owner: { name: 'Alex Morgan', department: 'Engineering' },
    })));
    await page.setViewportSize({ width: 1440, height: 1000 });
    await page.goto(backend.url);
    await page.locator('#connection-control').click();
    await page.locator('[name=username]').fill('admin');
    await page.locator('[name=password]').fill('theme-test-only');
    await page.locator('.modal [type=submit]').click();
    await expect(page.locator('.modal')).toHaveCount(0);
    await page.getByRole('treeitem', { name: 'inventory, database', exact: true }).click();
    await page.getByRole('treeitem', { name: 'assets, collection', exact: true }).click();
    await page.getByRole('option', { name: 'asset-000', exact: true }).click();

    const expectCollectionIndent = async () => {
      const database = await page.getByRole('treeitem', { name: 'inventory, database', exact: true }).locator('.label').boundingBox();
      const collection = await page.getByRole('treeitem', { name: 'assets, collection', exact: true }).locator('.label').boundingBox();
      expect(collection.x - database.x).toBeGreaterThanOrEqual(24);
      expect(collection.width).toBeGreaterThan(30);
    };
    await expectCollectionIndent();

    await expectCollectionHeader(page);

    const contrasts = await page.evaluate(() => {
      const root = document.querySelector('objy-data-explorer').shadowRoot;
      const luminance = (color) => color.match(/[\d.]+/g).slice(0, 3).map(Number)
        .map(value => value / 255).map(value => value <= .04045 ? value / 12.92 : ((value + .055) / 1.055) ** 2.4)
        .reduce((sum, value, index) => sum + value * [.2126, .7152, .0722][index], 0);
      const contrast = (foreground, background) => {
        const values = [luminance(foreground), luminance(background)].sort((a, b) => b - a);
        return (values[0] + .05) / (values[1] + .05);
      };
      const background = (element) => {
        for (let current = element; current; current = current.parentElement || current.getRootNode().host) {
          const color = getComputedStyle(current).backgroundColor;
          if (color !== 'rgba(0, 0, 0, 0)' && color !== 'transparent') return color;
        }
        return getComputedStyle(document.documentElement).backgroundColor;
      };
      const text = selector => {
        const element = root.querySelector(selector);
        return contrast(getComputedStyle(element).color, background(element));
      };
      const input = root.querySelector('.query-input'), inputStyle = getComputedStyle(input);
      const run = root.querySelector('[data-run-query]');
      return {
        selectedPreview: text('.object-row[aria-selected="true"] .object-preview'),
        selectedLabel: text('.object-row[aria-selected="true"] .object-label'),
        selectedCount: text('.node[aria-selected="true"] .count'),
        preview: text('.object-row[aria-selected="false"] .object-preview'),
        editor: text('.json'),
        metaLabel: text('.meta-button'),
        placeholder: contrast(getComputedStyle(input, '::placeholder').color, background(input)),
        inputBorder: contrast(inputStyle.borderTopColor, background(input.parentElement)),
        runIcon: contrast(getComputedStyle(run).color, background(run)),
      };
    });
    for (const [name, value] of Object.entries(contrasts))
      expect(value, `${name} contrast`).toBeGreaterThanOrEqual(name === 'inputBorder' ? 3 : 4.5);
    await expect(page.locator('.object-row').first()).toHaveCSS('height', '52px');
    await expect(page.locator('.object-row[aria-selected="true"]')).not.toHaveCSS('box-shadow', 'none');
    await page.getByRole('textbox', { name: 'JSON query', exact: true }).focus();
    await expect(page.getByRole('textbox', { name: 'JSON query', exact: true })).toHaveCSS('outline-width', '2px');
    await page.keyboard.press('Tab');
    const run = page.getByRole('button', { name: 'Run query', exact: true });
    await run.focus();
    await expect(run).toBeFocused();
    await expect(run).toHaveCSS('outline-width', '2px');
    await expect(run).toHaveCSS('outline-color', 'rgb(23, 40, 29)');
    await page.getByRole('textbox', { name: 'JSON query', exact: true }).focus();
    await page.screenshot({ path: testInfo.outputPath('contrast-desktop.png'), fullPage: true });

    for (const viewport of [{ width: 390, height: 844 }, { width: 320, height: 720 }]) {
      await page.setViewportSize(viewport);
      await expect(page.getByRole('textbox', { name: 'JSON for asset-000', exact: true })).toBeVisible();
      await expectCollectionIndent();
      await expectCollectionHeader(page);
      await page.getByRole('button', { name: 'Query builder', exact: true }).click();
      await expect(page.getByRole('combobox', { name: 'Filter field', exact: true })).toBeVisible();
      await page.getByRole('combobox', { name: 'Aggregation', exact: true }).selectOption('$sum');
      const direction = page.getByRole('combobox', { name: 'Sort direction', exact: true });
      for (const fontFamily of ['', 'monospace']) {
        await direction.evaluate((element, font) => { element.style.fontFamily = font; }, fontFamily);
        for (const value of ['1', '-1']) {
          await direction.selectOption(value);
          const size = await direction.evaluate(element => {
            const style = getComputedStyle(element), context = document.createElement('canvas').getContext('2d');
            context.font = `${style.fontSize} ${style.fontFamily}`;
            return {
              required: context.measureText(element.selectedOptions[0].textContent).width
                + parseFloat(style.paddingLeft) + parseFloat(style.paddingRight) + 24,
              available: element.clientWidth,
            };
          });
          expect(size.required, `${viewport.width}px, ${fontFamily || 'system font'}, direction ${value}`)
            .toBeLessThanOrEqual(size.available);
        }
      }
      await direction.evaluate(element => { element.style.fontFamily = ''; });
      expect(await page.locator('.modal').evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      await page.screenshot({ path: testInfo.outputPath(`contrast-builder-${viewport.width}.png`), fullPage: true });
      await page.getByRole('button', { name: 'Cancel', exact: true }).click();
      await page.screenshot({ path: testInfo.outputPath(`contrast-mobile-${viewport.width}.png`), fullPage: true });
    }
    await page.setViewportSize({ width: 1440, height: 1000 });
    for (let loaded = 100; loaded <= 250; loaded += 50) {
      await page.getByRole('button', { name: 'Load more', exact: true }).click();
      await expect(page.locator(`[aria-label="${loaded} loaded of 250 results"]`)).toBeVisible();
    }
    await page.getByRole('option', { name: 'asset-000', exact: true }).focus();
    await page.keyboard.press('End');
    await expect(page.getByRole('option', { name: 'asset-249', exact: true })).toBeVisible();
    await expect(page.getByRole('textbox', { name: 'JSON for asset-249', exact: true })).toBeVisible();
    expect(await page.locator('.object-row').count()).toBeLessThan(200);
    await expect(page.locator('.object-row').first()).toHaveCSS('height', '52px');
  } finally { await backend.close(); }
});

test('collection headers retain readable titles and actions across panel widths, fonts and large counts', async ({ page }, testInfo) => {
  const { testServer } = await import('../ui/tests/helpers/server.mjs');
  const backend = await testServer();
  try {
    await page.setContent('<style>body{margin:0;font:14px system-ui}</style><objy-data-explorer></objy-data-explorer>');
    await page.addScriptTag({ url: `${backend.url}/components/data-explorer.js` });
    await page.evaluate(() => {
      const explorer = document.querySelector('objy-data-explorer');
      for (const name of ['manage-collection', 'create-objects'])
        explorer.addEventListener(name, event => { window.lastHeaderAction = { name, ...event.detail }; });
    });
    await page.setViewportSize({ width: 320, height: 900 });
    const emptyHeader = await page.locator('.objects-header').boundingBox();
    const emptyAction = page.getByRole('button', { name: 'Add objects', exact: true });
    await expect(emptyAction).toBeDisabled();
    expect((await emptyAction.boundingBox()).x).toBeGreaterThan(emptyHeader.x + emptyHeader.width / 2);
    const cases = [{ name: 'assets', count: 0 }, { name: 'assets', count: 250 },
      { name: 'customer_inventory_assets_with_a_very_long_collection_name', count: Number.MAX_SAFE_INTEGER }];
    for (const width of [280, 320, 390, 620, 621, 1024, 1440]) {
      await page.setViewportSize({ width, height: 900 });
      for (const font of ['', 'monospace']) {
        for (const sample of cases) {
          await page.locator('objy-data-explorer').evaluate((explorer, { sample, font }) => {
            explorer.style.fontFamily = font;
            explorer.databases = [{ id: 'inventory', collections: [{ id: 'assets', name: sample.name, count: sample.count }] }];
            explorer.selectCollection('inventory', 'assets');
          }, { sample, font });
          await expectCollectionHeader(page);
          await expect(page.locator('.objects-header .count')).toHaveText(String(sample.count));
          expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
        }
      }
      if (width === 320) await page.screenshot({ path: testInfo.outputPath('collection-header-320.png'), fullPage: true });
    }
    for (const width of [320, 1440]) {
      await page.setViewportSize({ width, height: 900 });
      for (const [label, name] of [['Collection metadata', 'manage-collection'], ['Add objects', 'create-objects']]) {
        await page.getByRole('button', { name: label, exact: true }).click();
        expect(await page.evaluate(() => window.lastHeaderAction)).toEqual({ name, databaseId: 'inventory', collectionId: 'assets' });
      }
    }
  } finally { await backend.close(); }
});
