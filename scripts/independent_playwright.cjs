const { mkdirSync, readFileSync, statSync } = require('node:fs');
const { resolve, isAbsolute, join, basename } = require('node:path');
const { randomUUID } = require('node:crypto');
const { createServer } = require('node:http');
const { parseArgs } = require('node:util');

async function main() {
  const { values } = parseArgs({ options: {
    out: { type: 'string' }, url: { type: 'string' },
    'smoke-test': { type: 'boolean', default: false },
  } });
  if (!values.out || !isAbsolute(values.out)) {
    throw new Error('Usage: node independent_playwright.cjs --out ABSOLUTE_DIR [--url HTTPS_PAGE | --smoke-test]');
  }
  if (values.url && values['smoke-test']) throw new Error('Choose either --url or --smoke-test.');
  const url = new URL(values.url ?? 'https://webvpn.zju.edu.cn/');
  if (url.protocol !== 'https:' || url.username || url.password) throw new Error('Use a normal HTTPS landing page.');
  const root = resolve(values.out);
  const profile = join(root, 'private-profile');
  const temporary = join(root, 'temporary');
  const inbox = join(root, 'pending-verification');
  for (const dir of [profile, temporary, inbox]) mkdirSync(dir, { recursive: true });
  process.env.TEMP = temporary;
  process.env.TMP = temporary;
  process.env.TMPDIR = temporary;
  const { chromium } = require('playwright');
  const context = await chromium.launchPersistentContext(profile, {
    channel: 'chrome', headless: false, chromiumSandbox: true,
    acceptDownloads: true, downloadsPath: temporary,
  });
  const initialPage = context.pages()[0] ?? await context.newPage();
  if (values['smoke-test']) {
    try { await smokeTest(initialPage, inbox); }
    finally { await context.close(); }
    return;
  }
  function monitor(page) {
    page.on('download', async download => {
      const name = basename(download.suggestedFilename()).replace(/[^\w.()-]+/g, '_').slice(-110) || 'download';
      const target = join(inbox, randomUUID() + '_' + name);
      try {
        await download.saveAs(target);
        console.log(JSON.stringify({ state: 'saved_pending_verification', path: target, bytes: statSync(target).size }));
      } catch (e) {
        console.error(JSON.stringify({ state: 'save_not_confirmed', error: e.name }));
      }
    });
  }
  context.pages().forEach(monitor);
  context.on('page', monitor);
  const closed = new Promise(resolve => context.once('close', resolve));
  try {
    const response = await initialPage.goto(url.href, { waitUntil: 'domcontentloaded', timeout: 25000 });
    console.log(JSON.stringify({ state: 'page_loaded_check_visually', http: response?.status(), host: new URL(initialPage.url()).hostname }));
  } catch {
    console.error(JSON.stringify({ state: 'navigation_not_confirmed', host: url.hostname }));
  }
  await closed;
}

async function smokeTest(page, inbox) {
  const message = 'playwright-download-check';
  const server = createServer((request, response) => {
    if (request.url === '/') {
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      response.end('<h1>Download check</h1><a href="/download">Save test file</a>');
    } else if (request.url === '/download') {
      response.writeHead(200, { 'content-type': 'text/plain', 'content-disposition': 'attachment; filename="check.txt"' });
      response.end(message);
    } else response.writeHead(404).end();
  });
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  try {
    await page.goto(`http://127.0.0.1:${server.address().port}/`);
    if (await page.getByRole('heading').innerText() !== 'Download check') throw new Error('Test page did not render.');
    const [download] = await Promise.all([
      page.waitForEvent('download', { timeout: 10000 }), page.getByRole('link', { name: 'Save test file' }).click(),
    ]);
    const target = join(inbox, 'smoke-test-' + randomUUID() + '.txt');
    await download.saveAs(target);
    if (readFileSync(target, 'utf8') !== message) throw new Error('Saved test bytes did not match.');
    console.log(JSON.stringify({ state: 'local_download_test_passed', path: target }));
  } finally { server.close(); }
}

main().catch(error => {
  console.error(error.code === 'MODULE_NOT_FOUND'
    ? 'Playwright is not resolvable. Use a trusted existing Node.js Playwright installation.'
    : JSON.stringify({ state: 'launcher_failed', error: error.name, code: error.code ?? null }));
  process.exitCode = 1;
});
