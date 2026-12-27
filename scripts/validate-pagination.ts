import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { Report } from '../src/core/types.ts';
import { capture, chromium, sha256 } from '../src/node/source.ts';

export async function validatePagination() {
  const fixture = new URL('../fixtures/pagination/', import.meta.url);
  const cli = fileURLToPath(new URL('../src/node/cli.ts', import.meta.url));
  const source = await readFile(new URL('source.html', fixture), 'utf8');
  const manifestPath = fileURLToPath(new URL('manifest.json', fixture));
  const output = await mkdtemp(resolve('artifacts/validation/pagination-'));
  const browser = await chromium.launch({ args: ['--disable-logging'] });
  try {
    const page = await browser.newPage({ offline: true });
    const offline = await browser.newPage({ offline: true });
    async function check(manifest: string, pdf: string, variant: string, exit: number) {
      const reports = join(output, variant);
      const result = spawnSync(
        process.execPath,
        [cli, 'check', '--manifest', manifest, '--pdf', pdf, '--output', reports, '--json'],
        { encoding: 'utf8', timeout: 60_000 },
      );
      assert.ifError(result.error);
      assert.equal(result.status, exit, `${variant}: ${result.stderr}`);
      const json = await readFile(join(reports, 'printwitness-report.json'), 'utf8');
      assert.equal(result.stdout, json);
      const report = JSON.parse(json) as Report;
      assert.equal(report.status, exit === 0 ? 'found' : 'mismatch');
      await offline.goto(pathToFileURL(join(reports, 'printwitness-report.html')).href);
      return report;
    }
    await page.setContent(source);
    for (const [variant, pages, headingPage, countStatus, headingStatus, exit] of [
      ['correct', 2, 2, 'found', 'found', 0],
      ['leading-page', 3, 3, 'mismatch', 'manual', 1],
      ['moved-heading', 2, 1, 'found', 'mismatch', 1],
    ] as const) {
      await page.evaluate((variant) => {
        document.documentElement.dataset.variant = variant;
      }, variant);
      const pdf = join(output, `${variant}.pdf`);
      await page.pdf({ path: pdf, preferCSSPageSize: true, printBackground: true, tagged: true });

      const report = await check(manifestPath, pdf, variant, exit);
      assert.equal(report.pdf.pageCount, pages);
      assert.equal(report.findings.length, 2);
      const [count, heading] = report.findings;
      assert.equal(count.kind, 'page-count');
      assert.equal(count.expectedPageCount, 2);
      assert.equal(count.actualPageCount, pages);
      assert.equal(count.status, countStatus, count.reason);
      assert.match(count.reason, countStatus === 'found' ? /expected number/ : /differs/);
      assert.equal(heading.kind, 'heading-page');
      assert.equal(heading.expected, 'Release approval');
      assert.equal(heading.expectedPage, 2);
      assert.deepEqual(heading.actualPages, [headingPage]);
      assert.equal(heading.status, headingStatus, heading.reason);
      assert.match(
        heading.reason,
        /expected PDF page|different PDF page|lack usable extracted text/,
      );

      assert.equal(await offline.locator('figure').count(), pages);
      for (const finding of [count, heading]) {
        const item = offline
          .locator('li')
          .filter({ has: offline.locator(`[data-finding="${finding.id}"]`) });
        assert.equal(await item.getAttribute('class'), finding.status);
        assert.equal(await item.locator('small').textContent(), finding.reason);
      }
      const countItem = (await offline.locator('li').nth(0).textContent()) ?? '';
      assert(countItem.includes('Expected page count: 2'));
      assert(countItem.includes(`Actual page count: ${pages}`));
      const headingItem = (await offline.locator('li').nth(1).textContent()) ?? '';
      assert(headingItem.includes('Release approval'));
      assert(headingItem.includes('Expected page: 2'));
      assert(headingItem.includes(`Detected pages: ${headingPage}`));
      assert.equal(
        await offline.locator(`[data-finding="${heading.id}"]`).getAttribute('href'),
        `#page-${headingPage}`,
      );
      console.log(
        `Pagination ${variant}: ${pages} pages, heading on ${headingPage}, ${countStatus}/${headingStatus}, exit ${exit}`,
      );
    }
    const html = '<!doctype html><h1>Report</h1><h2 style="break-before:page">Results</h2>';
    await page.setContent(html);
    const path = ['Report', 'Results'];
    for (const outline of [true, false]) {
      await page.pdf({ path: join(output, `outline-${outline}.pdf`), tagged: true, outline });
    }
    for (const expected of [2, 1]) {
      const manifest = {
        schema: 'printwitness/1',
        createdAt: new Date().toISOString(),
        source: { name: 'report.html', sha256: sha256(html), readiness: 'dom' },
        sections: [],
        exclusions: [],
        pagination: { headings: [{ text: 'Results', page: 2 }] },
        bookmarks: [{ path, page: expected }],
      };
      await writeFile(
        join(output, `bookmarks-${expected}.json`),
        JSON.stringify(manifest, null, 2),
      );
    }
    for (const [variant, outline, expected, exit, reason] of [
      ['bookmarked', true, 2, 0, /expected PDF page/],
      ['no-outline', false, 2, 1, /missing/],
      ['wrong-page', true, 1, 1, /different PDF page/],
    ] as const) {
      const report = await check(
        join(output, `bookmarks-${expected}.json`),
        join(output, `outline-${outline}.pdf`),
        variant,
        exit,
      );
      assert.equal(report.pdf.pageCount, 2);
      assert.equal(report.pdf.pages[0].text, 'Report');
      const [heading, bookmark] = report.findings;
      assert.equal(heading.kind, 'heading-page');
      assert.equal(heading.status, 'found', heading.reason);
      assert.deepEqual(heading.actualPages, [2]);
      assert.equal(bookmark.kind, 'bookmark-page');
      assert.deepEqual(bookmark.path, path);
      assert.equal(bookmark.expectedPage, expected);
      assert.deepEqual(bookmark.actualPages, outline ? [2] : []);
      assert.equal(bookmark.status, report.status);
      assert.match(bookmark.reason, reason);
      const item = offline.locator('li').filter({ hasText: 'Report → Results' });
      assert.equal(await item.getAttribute('class'), bookmark.status);
      assert.equal(await item.locator('small').textContent(), bookmark.reason);
      const text = (await item.textContent()) ?? '';
      assert(text.includes(`Expected page: ${expected}`));
      assert(text.includes(`Actual page: ${outline ? 2 : '—'}`));
      if (!outline) assert.equal(await item.locator('a').count(), 0);
      else {
        const destination = item.getByRole('link', { name: 'Actual page: 2' });
        assert.equal(await destination.getAttribute('href'), '#page-2');
        for (const width of [1280, 320]) {
          await offline.setViewportSize({ width, height: 720 });
          assert(await offline.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
          if (exit) {
            await offline.getByRole('link', { name: /Mismatch/ }).click();
            assert.equal(await item.evaluate((el) => el.matches(':target')), true);
          }
          await destination.press('Enter');
          assert.equal(await offline.locator('figure:target').getAttribute('id'), 'page-2');
          if (width === 1280)
            assert(await item.evaluate((el) => el.getBoundingClientRect().top >= 0));
          await offline.locator('figure:target a').click();
          assert.equal(await item.evaluate((el) => el.matches(':target')), true);
        }
      }
      console.log(
        `Bookmark ${variant}: ${bookmark.status}, heading ${heading.status}, exit ${exit}`,
      );
    }
    const rows = Array.from({ length: 50 }, (_, i) => [`Item-${101 + i}`, String(1001 + i)]);
    const table = `<!doctype html><style>
      @page { size: A4; margin: 12mm }
      table { width: 100%; border-collapse: collapse }
      th, td { text-align: left }
      tr { height: 36px; break-inside: avoid }
      </style><section id="prices"><h1>Prices</h1><p>All prices in USD.</p>
      <table><thead><tr><th>Product</th><th>Amount</th></tr></thead>
      <tbody>${rows.map(([a, b]) => `<tr><td>${a}</td><td>${b}</td></tr>`).join('')}</tbody></table></section>`;
    const sourcePath = join(output, 'prices.html');
    await writeFile(sourcePath, table);
    const original = await capture({
      source: sourcePath,
      selectors: ['#prices'],
      exclusions: [],
      ready: { mode: 'dom', value: '', timeout: 10000 },
    });
    const section = original.sections[0];
    const header = section.expectations.find((e) => e.role === 'table-header');
    assert(header);
    const repeatedTableHeaders = [{ sectionId: section.id, headerId: header.id }];
    const once = join(output, 'once.json');
    const repeated = join(output, 'repeated.json');
    await writeFile(once, JSON.stringify(original));
    await writeFile(repeated, JSON.stringify({ ...original, repeatedTableHeaders }));
    await page.setContent(table);
    for (const display of ['table-header-group', 'table-row-group']) {
      const repeats = display === 'table-header-group';
      await page.locator('thead').evaluate((el, value) => {
        el.style.display = value;
      }, display);
      const pdf = join(output, `${display}.pdf`);
      await page.pdf({ path: pdf, format: 'A4', tagged: true });
      const legacy = await check(once, pdf, `${display}-once`, 0);
      assert.equal(legacy.pdf.pageCount, 2);
      assert.deepEqual(
        legacy.pdf.pages.map((p) => p.text.includes('Product Amount')),
        [true, repeats],
      );
      assert.deepEqual(
        legacy.pdf.pages.flatMap((p) => p.text.match(/Item-\d+ \d+/g) ?? []),
        rows.map((r) => r.join(' ')),
      );
      assert(!legacy.findings.some((f) => f.kind === 'table-header-page'));
      assert.equal(await offline.locator('li:not(.found)').count(), 0);

      const report = await check(repeated, pdf, display, repeats ? 0 : 1);
      const findings = report.findings.filter((f) => f.kind === 'table-header-page');
      assert.deepEqual(
        findings.map((f) => [f.page, f.status]),
        [
          [1, 'found'],
          [2, repeats ? 'found' : 'mismatch'],
        ],
      );
      assert.equal(report.findings.filter((f) => f.status !== 'found').length, repeats ? 0 : 1);
      for (const f of findings) {
        assert.equal(f.sectionId, section.id);
        assert.equal(f.headerId, header.id);
        assert.equal(f.expected, 'Product Amount');
        const item = offline
          .locator('li')
          .filter({ has: offline.locator(`[data-finding="${f.id}"]`) });
        assert.equal(await item.getAttribute('class'), f.status);
        assert.equal(await item.locator('small').textContent(), f.reason);
        assert((await item.textContent())?.includes(f.expected));
        const link = item.getByRole('link', {
          name: `Prices · Repeated table header · PDF page ${f.page}`,
        });
        assert.equal(await link.getAttribute('href'), `#page-${f.page}`);
        if (f.status === 'mismatch') {
          assert.match(f.reason, /missing/);
          for (const width of [1280, 320]) {
            await offline.setViewportSize({ width, height: 720 });
            assert(
              await offline.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
            );
            await offline.getByRole('link', { name: /Mismatch ↓/ }).click();
            await link.click();
            assert.equal(await offline.locator('figure:target').getAttribute('id'), 'page-2');
            assert((await offline.locator('figure:target rect.active').count()) > 0);
            await offline.locator('figure:target a').click();
          }
        }
      }
      console.log(`${display}: 2 pages, 50 rows, once ${legacy.status}, repeated ${report.status}`);
    }
    console.log(`Pagination and bookmark PDFs and CLI reports: ${output}`);
  } finally {
    await browser.close();
  }
}
