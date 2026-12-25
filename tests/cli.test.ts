import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import {
  chmod,
  copyFile,
  cp,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  symlink,
  truncate,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { crc32, deflateSync } from 'node:zlib';
import { createCanvas, loadImage } from '@napi-rs/canvas';
import { compare } from '../src/core/compare.ts';
import { parseManifest } from '../src/core/manifest.ts';
import type { Manifest, Report } from '../src/core/types.ts';
import { exitCodes, reportFiles } from '../src/node/cli.ts';
import { sha256 } from '../src/node/hash.ts';
import { maxJsonBytes, maxPdfBytes, maxReferencePngBytes } from '../src/node/limits.ts';
import { analyzePdf } from '../src/node/pdf.ts';
import { startServer } from '../src/node/server.ts';

const here = (path: string) => fileURLToPath(new URL(path, import.meta.url));
const cli = here('../src/node/cli.ts');
const preload = here('./support/cli-fault.ts');
const pdfFixture = (name: string) => here(`../fixtures/pdf/${name}.pdf`);
const base = JSON.parse(await readFile(here('../fixtures/pdf/cmap-manifest.json'), 'utf8'));

// plain.pdf contains "Required Plain control End". Every manifest here is written by hand
// from that known text, never derived from extraction output.
const section = (id: string, anchor: string, texts: string[]) => ({
  ...base.sections[0],
  id,
  selector: `#${id}`,
  title: id,
  anchor,
  endContext: 'End',
  expectations: texts.map((text, i) => ({ id: `${id}-${i}`, kind: 'text', text })),
});
const manifestOf = (...sections: unknown[]): Manifest => ({ ...base, sections });
const found = manifestOf(section('ok', 'Required', ['Plain control']));
const lost = manifestOf(section('lost', 'Required', ['Plain control', 'Missing record']));
// The anchor is absent, so the section boundary cannot be established.
const ambiguous = manifestOf(section('vague', 'Absent anchor', ['Plain control']));
const lostAndAmbiguous = manifestOf(
  section('lost', 'Required', ['Plain control', 'Missing record']),
  section('vague', 'Absent anchor', ['Plain control']),
);

interface Workspace {
  dir: string;
  file(name: string): string;
}
async function workspace(t: { after(fn: () => Promise<void>): void }): Promise<Workspace> {
  const dir = await mkdtemp(join(tmpdir(), 'printwitness cli 日本語 '));
  t.after(() => rm(dir, { recursive: true, force: true }));
  for (const name of ['plain', 'textless', 'corrupt', 'predefined-cmap'])
    await copyFile(pdfFixture(name), join(dir, `${name}.pdf`));
  return { dir, file: (name) => join(dir, name) };
}
const put = (w: Workspace, name: string, value: unknown) =>
  writeFile(w.file(name), typeof value === 'string' ? value : JSON.stringify(value));

function run(w: Workspace, args: string[], env: Record<string, string> = {}, preloaded = false) {
  const result = spawnSync(
    process.execPath,
    [...(preloaded ? ['--import', preload] : []), cli, ...args],
    // Relative paths resolve against the caller's directory, not the checkout.
    { cwd: w.dir, encoding: 'utf8', timeout: 60_000, env: { ...process.env, ...env } },
  );
  assert.ifError(result.error);
  return result;
}
const check = (manifest: string, pdf: string, output: string, ...more: string[]) => [
  'check',
  '--manifest',
  manifest,
  '--pdf',
  pdf,
  '--output',
  output,
  ...more,
];
const createReference = (manifest: string, pdf: string) => [
  'create-reference',
  '--manifest',
  manifest,
  '--pdf',
  pdf,
];
const readReport = async (path: string) => JSON.parse(await readFile(path, 'utf8')) as Report;
// JSON drops undefined fields; compare the serialized contract without the run time.
const semantic = ({ createdAt: _, ...report }: Report) => JSON.parse(JSON.stringify(report));

test('check resolves internal link actions and still accepts a legacy URL manifest', async (t) => {
  const w = await workspace(t);
  const pdf = 'link-actions.pdf';
  const bytes = await readFile(pdfFixture('link-actions'));
  await writeFile(w.file(pdf), bytes);
  const cases = [
    ['Named control', 'found', { name: 'renderer-name', type: 'XYZ', page: 1, y: 272.5 }],
    ['Direct control', 'found', { type: 'FitH', page: 1, y: 272.5 }],
    ['Wrong heading', 'mismatch', { name: 'expected', type: 'XYZ', page: 1, y: 335 }],
    ['Wrong page', 'mismatch', { type: 'XYZ', page: 2, y: 62.5 }],
    ['Page only', 'manual', { type: 'Fit', page: 1 }],
    ['No top', 'manual', { type: 'XYZ', page: 1 }],
    ['Unknown name', 'manual', { name: 'missing' }],
    ['No annotation', 'mismatch', undefined],
  ] as const;
  const toc = {
    ...section('toc', 'Contents', []),
    endContext: 'Expected heading',
  };
  const external = {
    id: 'external',
    kind: 'link',
    text: 'External control',
    href: 'https://example.org/reference',
  };
  const legacy = manifestOf({ ...toc, expectations: [external] });
  const manifest = parseManifest({
    ...manifestOf({
      ...toc,
      expectations: cases.map(([text], i) => ({
        id: `link-${i}`,
        kind: 'link',
        text,
        href: '#expected',
        internalTarget: { fragment: 'expected', heading: 'Expected heading' },
      })),
    }),
    headingTexts: ['Contents', 'Expected heading', 'Other heading'],
  });
  await put(w, 'expected.json', manifest);
  const result = run(w, check('expected.json', pdf, 'out', '--json'));
  assert.equal(result.status, exitCodes.mismatch, result.stderr);
  const report = await readReport(w.file(`out/${reportFiles.json}`));
  assert.deepEqual(JSON.parse(result.stdout), report);
  const html = await readFile(w.file(`out/${reportFiles.html}`), 'utf8');
  for (const [i, [label, status, destination]] of cases.entries()) {
    const f = report.findings[i];
    assert.equal(f.expected, label);
    assert.equal(f.status, status, f.reason);
    assert.deepEqual(f.actualDestination, destination);
    const item = html.split('<li ').find((item) => item.includes(`data-finding="${f.id}"`));
    assert(item);
    assert(item.startsWith(`class="${status}"`));
    assert(item.includes(`<p>${label}</p>`));
    assert(item.includes('Expected heading: Expected heading'));
    assert(item.includes(f.reason));
    if (destination && 'page' in destination) assert(item.includes(`p. ${destination.page}`));
    if (destination && 'y' in destination) assert(item.includes(`y ${destination.y} pt`));
  }
  assert.match(report.findings[2].reason, /different heading on the same page/);
  assert.match(report.findings[3].reason, /different page/);
  assert.match(report.findings[7].reason, /No PDF link annotation/);

  const server = await startServer({ port: 0 });
  t.after(() => server.close());
  const response = await fetch(`${server.url}/api/check`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-PrintWitness': '1' },
    body: JSON.stringify({ manifest, name: pdf, pdf: bytes.toString('base64') }),
  });
  assert.equal(response.status, 200);
  assert.deepEqual(
    semantic(((await response.json()) as { report: Report }).report),
    semantic(report),
  );

  await put(w, 'legacy.json', legacy);
  const old = run(w, check('legacy.json', pdf, 'out-legacy', '--json'));
  assert.equal(old.status, exitCodes.passed, old.stderr);
  const legacyReport = JSON.parse(old.stdout) as Report;
  assert.deepEqual(legacyReport.manifest, legacy);
  assert.deepEqual(
    legacyReport.findings.map((f) => f.kind),
    ['link'],
  );
  assert.equal(legacyReport.findings[0].actualHref, external.href);
});

test('bookmark paths distinguish parents, preserve duplicate matches and resolve page-only destinations', async (t) => {
  const w = await workspace(t);
  await copyFile(pdfFixture('link-actions'), w.file('links.pdf'));
  const bookmarks = [
    { path: ['Report', ' Results '], page: 1 },
    { path: ['Appendix', 'Results'], page: 2 },
    { path: ['Report', 'Duplicate'], page: 2 },
    { path: ['Report', 'Broken'], page: 1 },
    { path: ['Report'], page: 1 },
  ];
  await put(w, 'bookmarks.json', { ...manifestOf(), bookmarks });
  const result = run(
    w,
    check('bookmarks.json', 'links.pdf', 'out', '--json'),
    { PW_FAULT: 'outline-items' },
    true,
  );
  assert.equal(result.status, exitCodes.incomplete, result.stderr);
  const report = JSON.parse(result.stdout) as Report;
  assert.equal(report.status, 'manual');
  assert.deepEqual(
    report.findings.map((f) => {
      assert.equal(f.kind, 'bookmark-page');
      return [f.status, f.actualPages];
    }),
    [
      ['found', [1]],
      ['found', [2]],
      ['manual', [1, 2]],
      ['manual', []],
      ['manual', []],
    ],
  );
  assert.match(report.findings[2].reason, /Multiple bookmarks/);
  assert.match(report.findings[3].reason, /could not be resolved/);
  const html = await readFile(w.file(`out/${reportFiles.html}`), 'utf8');
  for (const f of report.findings) assert(html.includes(f.reason));

  await put(w, 'missing.json', {
    ...manifestOf(),
    bookmarks: [
      { path: ['Results'], page: 1 },
      { path: ['Report → Results'], page: 1 },
      { path: ['<Report>', 'Results'], page: 1 },
    ],
  });
  const missing = run(
    w,
    check('missing.json', 'links.pdf', 'missing', '--json'),
    { PW_FAULT: 'outline-items' },
    true,
  );
  assert.equal(missing.status, exitCodes.mismatch, missing.stderr);
  const missingFindings = (JSON.parse(missing.stdout) as Report).findings;
  assert(missingFindings.every((f) => f.status === 'mismatch'));
  assert.equal(missingFindings[1].expected, '"Report → Results"');
  assert(
    (await readFile(w.file(`missing/${reportFiles.html}`), 'utf8')).includes(
      '&quot;Report → Results&quot;',
    ),
  );
  assert(
    (await readFile(w.file(`missing/${reportFiles.html}`), 'utf8')).includes(
      '&lt;Report&gt; → Results',
    ),
  );
});

test('a detached page reference and a damaged outline both require manual review', async (t) => {
  const w = await workspace(t);
  await put(w, 'review.json', {
    ...manifestOf(),
    pagination: { pageCount: 1 },
    bookmarks: [{ path: ['Results'], page: 1 }],
  });
  for (const [fixture, reason] of [
    ['bookmark-orphan', /destination page could not be resolved/],
    ['bookmark-unreadable', /outline could not be read/],
  ] as const) {
    const result = run(w, check('review.json', pdfFixture(fixture), fixture, '--json'));
    assert.equal(result.status, exitCodes.incomplete, result.stderr);
    const [count, bookmark] = (JSON.parse(result.stdout) as Report).findings;
    assert.equal(count.status, 'found');
    assert.equal(bookmark.kind, 'bookmark-page');
    assert.equal(bookmark.status, 'manual');
    assert.deepEqual(bookmark.actualPages, []);
    assert.match(bookmark.reason, reason);
    const html = await readFile(w.file(`${fixture}/${reportFiles.html}`), 'utf8');
    assert(html.includes(bookmark.reason));
  }
});

test('an outline read failure needs manual review without invalidating independent checks', async (t) => {
  const w = await workspace(t);
  for (const pageCount of [1, 2]) {
    await put(w, 'outline.json', {
      ...found,
      pagination: { pageCount },
      bookmarks: [{ path: ['Required'], page: 1 }],
    });
    const result = run(
      w,
      check('outline.json', 'plain.pdf', `out-${pageCount}`, '--json'),
      { PW_FAULT: 'outline-error' },
      true,
    );
    assert.equal(
      result.status,
      pageCount === 1 ? exitCodes.incomplete : exitCodes.mismatch,
      result.stderr,
    );
    const [text, count, bookmark] = (JSON.parse(result.stdout) as Report).findings;
    assert.equal(text.status, 'found');
    assert.equal(count.status, pageCount === 1 ? 'found' : 'mismatch');
    assert.equal(bookmark.kind, 'bookmark-page');
    assert.equal(bookmark.status, 'manual');
    assert.deepEqual(bookmark.actualPages, []);
    assert.match(bookmark.reason, /outline could not be read/);
    const html = await readFile(w.file(`out-${pageCount}/${reportFiles.html}`), 'utf8');
    assert(html.includes(bookmark.reason));
  }
});

test('a page count alone is checked on textless PDFs and stays unknown on unreadable PDFs', async (t) => {
  const w = await workspace(t);
  await put(w, 'count.json', { ...base, sections: [], pagination: { pageCount: 1 } });
  for (const [input, status, exit, pages] of [
    ['textless', 'found', exitCodes.passed, 1],
    ['corrupt', 'unverifiable', exitCodes.incomplete, null],
  ] as const) {
    const result = run(w, check('count.json', `${input}.pdf`, input, '--json'));
    assert.equal(result.status, exit, result.stderr);
    const report = JSON.parse(result.stdout) as Report;
    assert.equal(report.status, status);
    assert.equal(report.findings.length, 1);
    const [count] = report.findings;
    assert.equal(count.kind, 'page-count');
    assert.equal(count.expectedPageCount, 1);
    assert.equal(count.actualPageCount, pages);
  }
});

test('an invalid pagination contract is rejected before reading the PDF', async (t) => {
  const w = await workspace(t);
  await put(w, 'invalid.json', {
    ...base,
    pagination: { pageCount: 1, headings: [{ text: 'Release approval', page: 2 }] },
  });
  const result = run(w, check('invalid.json', 'absent.pdf', 'out', '--json'));
  assert.equal(result.status, exitCodes.error);
  assert.match(result.stderr, /error\[manifest-invalid\].*pagination/);
  assert.equal(result.stdout, '');
  assert(!(await readdir(w.dir)).includes('out'));
});

const visual = {
  page: 1,
  region: { x: 40.25, y: 92.25, width: 30.5, height: 20.5 },
  reference: 'assets/plot.png',
};
const visualManifest: Manifest = {
  ...found,
  pagination: { pageCount: 1, headings: [{ text: 'Required', page: 1 }] },
  visual,
};
const visualManifestPath = 'manifests/expected.json';
const referencePath = 'manifests/assets/plot.png';
function referencePng() {
  // PDF coordinates (44,192) through (54,204) on a 300-point page. The rounded
  // crop starts at viewport (40,92) and extends to (71,113).
  const canvas = createCanvas(31, 21);
  const context = canvas.getContext('2d');
  context.fillStyle = '#ffffff';
  context.fillRect(0, 0, 31, 21);
  context.fillStyle = '#000000';
  context.fillRect(4, 4, 10, 12);
  return canvas.toBuffer('image/png');
}
function pngChunk(type: string, data: Buffer = Buffer.alloc(0)) {
  const chunk = Buffer.alloc(12 + data.length);
  chunk.writeUInt32BE(data.length);
  chunk.write(type, 4);
  data.copy(chunk, 8);
  chunk.writeUInt32BE(crc32(chunk.subarray(4, -4)), chunk.length - 4);
  return chunk;
}
function indexedReferencePng(invalid = false) {
  const header = Buffer.from(referencePng().subarray(16, 29));
  header[8] = 2;
  header[9] = 3;
  // The same 31 × 21 crop with white index 0 and black index 1, packed four per byte.
  const stride = 9;
  const scanlines = Buffer.alloc(21 * stride);
  for (let y = 4; y < 16; y++)
    for (let x = 4; x < 14; x++) scanlines[y * stride + 1 + (x >> 2)] |= 1 << (6 - 2 * (x % 4));
  if (invalid) scanlines[6 * stride + 1] = 0x80;
  // Encode the PNG Up filter from bottom to top to keep the preceding row available.
  for (let y = 20; y > 0; y--) {
    const offset = y * stride;
    scanlines[offset] = 2;
    for (let i = 1; i < stride; i++) scanlines[offset + i] -= scanlines[offset - stride + i];
  }
  return Buffer.concat([
    referencePng().subarray(0, 8),
    pngChunk('IHDR', header),
    pngChunk('PLTE', Buffer.from([255, 255, 255, 0, 0, 0])),
    pngChunk('IDAT', deflateSync(scanlines)),
    pngChunk('IEND'),
  ]);
}
async function visualWorkspace(t: Parameters<typeof workspace>[0], { withReference = true } = {}) {
  const w = await workspace(t);
  await mkdir(w.file('manifests'));
  await put(w, visualManifestPath, visualManifest);
  if (withReference) {
    await mkdir(w.file('manifests/assets'));
    await writeFile(w.file(referencePath), referencePng());
  }
  await copyFile(pdfFixture('visual-region'), w.file('visual-region.pdf'));
  return w;
}

test('create-reference saves the fractional crop for immediate check and preserves existing files', async (t) => {
  const w = await visualWorkspace(t, { withReference: false });
  const pdf = 'visual-region.pdf';
  const manifestBefore = await readFile(w.file(visualManifestPath));
  const pdfBefore = await readFile(w.file(pdf));
  const args = createReference(visualManifestPath, pdf);
  const created = run(w, args);
  assert.equal(created.status, exitCodes.passed, created.stderr);
  assert(created.stdout.includes(w.file(referencePath)), created.stdout);
  const png = await readFile(w.file(referencePath));

  const checked = run(w, check(visualManifestPath, pdf, 'out', '--json'));
  assert.equal(checked.status, exitCodes.passed, checked.stderr);
  const report = JSON.parse(checked.stdout) as Report;
  const finding = report.findings.find((f) => f.kind === 'visual-region');
  assert.equal(finding?.status, 'found');
  assert.equal(finding.differingPixels, 0);

  const image = await loadImage(png);
  assert.equal(image.naturalWidth, 31);
  assert.equal(image.naturalHeight, 21);
  const repeated = run(w, args);
  assert.equal(repeated.status, exitCodes.error);
  assert.match(repeated.stderr, /error\[output-exists\].*plot\.png/);
  assert.equal(repeated.stdout, '');
  assert.deepEqual(await readdir(w.file('manifests/assets')), ['plot.png']);
  assert.deepEqual(await readFile(w.file(referencePath)), png);
  assert.deepEqual(await readFile(w.file(visualManifestPath)), manifestBefore);
  assert.deepEqual(await readFile(w.file(pdf)), pdfBefore);
});

test('create-reference finishes without rendering later previews', async (t) => {
  const w = await visualWorkspace(t, { withReference: false });
  const pdf = 'link-actions.pdf';
  await copyFile(pdfFixture('link-actions'), w.file(pdf));
  await put(w, visualManifestPath, { ...base, sections: [], visual });
  const marker = w.file('later-preview');
  const env = { PW_FAULT: 'later-preview', PW_MARKER: marker };

  const created = run(w, createReference(visualManifestPath, pdf), env, true);
  assert.equal(created.status, exitCodes.passed, created.stderr);
  await assert.rejects(stat(marker), { code: 'ENOENT' });

  await put(w, visualManifestPath, {
    ...base,
    sections: [],
    visual: { ...visual, page: 3, reference: 'assets/missing.png' },
  });
  const missing = run(w, createReference(visualManifestPath, pdf), env, true);
  assert.equal(missing.status, exitCodes.error);
  assert.match(missing.stderr, /physical page is missing/);
  await assert.rejects(stat(marker), { code: 'ENOENT' });
  await assert.rejects(stat(w.file('manifests/assets/missing.png')), { code: 'ENOENT' });

  await put(w, visualManifestPath, { ...base, sections: [], visual });
  const checked = run(w, check(visualManifestPath, pdf, 'out'), env, true);
  assert.equal(checked.status, exitCodes.passed, checked.stderr);
  assert.equal(await readFile(marker, 'utf8'), 'rendered');
});

test('create-reference reports missing pages, invalid bounds and failed renders without creating a PNG', async (t) => {
  const w = await visualWorkspace(t, { withReference: false });
  for (const [selection, reason, fault] of [
    [{ ...visual, page: 2 }, /physical page is missing/],
    [{ ...visual, region: { ...visual.region, x: 280.25 } }, /outside the PDF page viewport/],
    [visual, /Could not render the visual region.*cancel/i, 'visual-render'],
  ] as const) {
    await put(w, visualManifestPath, { ...visualManifest, visual: selection });
    const args = createReference(visualManifestPath, 'visual-region.pdf');
    const failed = fault ? run(w, args, { PW_FAULT: fault }, true) : run(w, args);
    assert.equal(failed.status, exitCodes.error);
    assert.equal(failed.stdout, '');
    assert.match(failed.stderr, /error\[reference-render-failed\]/);
    assert.match(failed.stderr, reason);
    assert.deepEqual(await readdir(w.file('manifests')), ['expected.json']);
  }
});

test('create-reference cleans up a failed write and preserves a reference published during the run', async (t) => {
  const w = await visualWorkspace(t, { withReference: false });
  const args = createReference(visualManifestPath, 'visual-region.pdf');
  for (const [fault, reason] of [
    ['reference-write', /error\[output-failed\].*ENOSPC/],
    ['no-hard-links', /error\[output-failed\].*ENOTSUP/],
  ] as const) {
    const failed = run(w, args, { PW_FAULT: fault }, true);
    assert.equal(failed.status, exitCodes.error);
    assert.match(failed.stderr, reason);
    assert.equal(failed.stdout, '');
    assert.deepEqual(await readdir(w.file('manifests')), ['expected.json']);
  }

  const collision = run(w, args, { PW_FAULT: 'reference-race' }, true);
  assert.equal(collision.status, exitCodes.error);
  assert.match(collision.stderr, /error\[output-exists\].*plot\.png/);
  assert.equal(collision.stdout, '');
  assert.deepEqual(await readdir(w.file('manifests/assets')), ['plot.png']);
  assert.equal(await readFile(w.file(referencePath), 'utf8'), 'concurrent reference');
});

test('create-reference leaves a concurrently created directory intact after a write failure', async (t) => {
  const w = await visualWorkspace(t, { withReference: false });
  await put(w, visualManifestPath, {
    ...visualManifest,
    visual: { ...visual, reference: 'assets/nested/plot.png' },
  });
  const directory = 'manifests/assets/nested';
  const result = run(
    w,
    createReference(visualManifestPath, 'visual-region.pdf'),
    { PW_FAULT: 'reference-directory-race', PW_RACE_TARGET: directory },
    true,
  );
  assert.equal(result.status, exitCodes.error);
  assert.match(result.stderr, /error\[output-failed\].*ENOSPC/);
  assert.equal(result.stdout, '');
  assert.deepEqual(await readdir(w.file(directory)), []);
});

test('create-reference requires a visual expectation', async (t) => {
  const w = await workspace(t);
  await put(w, 'expected.json', found);
  const result = run(w, createReference('expected.json', 'plain.pdf'));
  assert.equal(result.status, exitCodes.error);
  assert.match(result.stderr, /error\[manifest-invalid\].*requires a visual expectation/);
  assert.equal(result.stdout, '');
});

test('check compares a decoded crop together with text and pagination and embeds the diff', async (t) => {
  const w = await visualWorkspace(t);
  const original = await readFile(w.file('visual-region.pdf'), 'utf8');
  const plot = '0 g 44 192 10 12 re f';
  // Same-length edits preserve the stream length and cross-reference offsets.
  await put(w, 'outside.pdf', original.replace('100 180 10 10 re f', '120 180 10 10 re f'));
  await put(w, 'missing.pdf', original.replace(plot, ' '.repeat(plot.length)));
  let baseline: Report | undefined;
  for (const [pdf, exit, count] of [
    ['visual-region', exitCodes.passed, 0],
    ['outside', exitCodes.passed, 0],
    ['missing', exitCodes.mismatch, 120],
  ] as const) {
    const checked = run(w, check(visualManifestPath, `${pdf}.pdf`, pdf, '--json'));
    assert.equal(checked.status, exit, checked.stderr);
    const report = await readReport(w.file(`${pdf}/${reportFiles.json}`));
    assert.deepEqual(JSON.parse(checked.stdout), report);
    baseline ??= report;
    assert.equal(report.pdf.pageCount, 1);
    assert.deepEqual(report.pdf.pages, baseline.pdf.pages);
    const visualFinding = report.findings.find((f) => f.kind === 'visual-region');
    assert(visualFinding);
    assert.equal(report.findings.length, 4);
    assert.deepEqual(report.findings.slice(0, 3), baseline.findings.slice(0, 3));
    assert(report.findings.slice(0, 3).every((f) => f.status === 'found'));
    assert.equal(visualFinding.status, count ? 'mismatch' : 'found');
    assert.equal(report.status, visualFinding.status);
    assert.equal(visualFinding.page, 1);
    assert.deepEqual(visualFinding.region, visual.region);
    assert.equal(visualFinding.differingPixels, count);
    assert.deepEqual(visualFinding.evidence, [{ page: 1, box: visual.region, text: '' }]);
    const html = await readFile(w.file(`${pdf}/${reportFiles.html}`), 'utf8');
    assert(html.includes('Page 1, region x=40.25, y=92.25, width=30.5, height=20.5'));
    if (!count) {
      assert(html.includes('<strong>Passed</strong> · Visual · Visual region'));
      assert.equal(visualFinding.diffFile, undefined);
      assert(!(await readdir(w.file(pdf))).includes(reportFiles.visualDiff));
      assert(!html.includes('class="visual-diff"'));
      continue;
    }
    assert.equal(visualFinding.diffFile, reportFiles.visualDiff);
    assert(html.includes('120 different pixels'));
    const diff = await readFile(w.file(`${pdf}/${visualFinding.diffFile}`));
    assert(html.includes(`data:image/png;base64,${diff.toString('base64')}`));
    const image = await loadImage(diff);
    assert.equal(image.naturalWidth, 31);
    assert.equal(image.naturalHeight, 21);
    const context = createCanvas(31, 21).getContext('2d');
    context.drawImage(image, 0, 0);
    const mask = context.getImageData(0, 0, 31, 21).data;
    let red = 0;
    for (let i = 0; i < mask.length; i += 4) {
      const ink = mask[i + 1] === 0;
      assert.deepEqual([...mask.subarray(i, i + 4)], ink ? [255, 0, 0, 255] : [255, 255, 255, 255]);
      if (ink) red++;
    }
    assert.equal(red, count);
  }
  // The same PDF continues to pass with an older manifest that only checks its text and pagination.
  const { visual: _, ...legacy } = visualManifest;
  await put(w, 'legacy.json', legacy);
  const result = run(w, check('legacy.json', 'missing.pdf', 'legacy', '--json'));
  assert.equal(result.status, exitCodes.passed, result.stderr);
  assert.deepEqual((JSON.parse(result.stdout) as Report).findings, baseline?.findings.slice(0, 3));
  assert.deepEqual((await readdir(w.file('legacy'))).sort(), [reportFiles.html, reportFiles.json]);
});

test('invalid visual manifest fields and PNG references are configuration errors', async (t) => {
  const w = await visualWorkspace(t);
  for (const invalid of [
    [visual],
    { ...visual, page: 0 },
    { ...visual, reference: 'file:///plot.png' },
    { ...visual, reference: '/plot.png' },
    { ...visual, region: { ...visual.region, x: -0.5 } },
    { ...visual, region: { ...visual.region, width: 0 } },
    { ...visual, region: { ...visual.region, width: Infinity } },
    { ...visual, region: { x: 0, y: 0, width: 4096, height: 4096 } },
  ]) {
    assert.throws(
      () => parseManifest({ ...visualManifest, visual: invalid }),
      /Invalid manifest: visual/,
    );
  }
  await writeFile(w.file(referencePath), indexedReferencePng());
  const indexed = run(w, check(visualManifestPath, 'visual-region.pdf', 'indexed', '--json'));
  assert.equal(indexed.status, exitCodes.passed, indexed.stderr);
  const png = referencePng();
  const insertAfterHeader = (...chunks: Buffer[]) =>
    Buffer.concat([png.subarray(0, 33), ...chunks, png.subarray(33)]);
  const withImageData = (data: Buffer) =>
    Buffer.concat([png.subarray(0, 33), pngChunk('IDAT', data), png.subarray(-12)]);
  const damaged = referencePng();
  damaged[damaged.length - 1] ^= 0xff;
  for (const [bytes, error] of [
    [Buffer.from('not a PNG'), /Expected a PNG image/],
    [createCanvas(32, 21).toBuffer('image/png'), /rounded region needs 31 × 21 px/],
    [referencePng().subarray(0, -12), /PNG chunk structure/],
    [damaged, /Invalid PNG checksum/],
    [withImageData(Buffer.from('invalid zlib stream')), /Invalid PNG compressed image data/],
    [withImageData(deflateSync(Buffer.alloc(10))), /Incomplete PNG image data/],
    [insertAfterHeader(pngChunk('ABCD')), /Unsupported critical PNG chunk ABCD/],
    [
      insertAfterHeader(pngChunk('IDAT'), pngChunk('tEXt', Buffer.from('Test\0value'))),
      /Invalid PNG chunk structure/i,
    ],
    [indexedReferencePng(true), /PNG pixel index is outside the palette/],
  ] as const) {
    await writeFile(w.file(referencePath), bytes);
    const result = run(w, check(visualManifestPath, 'visual-region.pdf', 'out', '--json'));
    assert.equal(result.status, exitCodes.error);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, /error\[reference-invalid\]/);
    assert.match(result.stderr, error);
  }
  await truncate(w.file(referencePath), maxReferencePngBytes + 1);
  const oversized = run(w, check(visualManifestPath, 'visual-region.pdf', 'out', '--json'));
  assert.equal(oversized.status, exitCodes.error);
  assert.match(oversized.stderr, /error\[input-too-large\].*Reference PNG/);
  await rm(w.file(referencePath));
  const missing = run(w, check(visualManifestPath, 'visual-region.pdf', 'out', '--json'));
  assert.equal(missing.status, exitCodes.error);
  assert.match(missing.stderr, /error\[input-not-found\].*Reference PNG/);
  assert(!(await readdir(w.dir)).includes('out'));
});

test('missing pages and out-of-viewport visual regions are unverifiable', async (t) => {
  const w = await visualWorkspace(t);
  for (const [variant, selection, reason] of [
    ['page', { ...visual, page: 2 }, /physical page is missing/],
    [
      'bounds',
      { ...visual, region: { ...visual.region, x: 280.25 } },
      /outside the PDF page viewport/,
    ],
  ] as const) {
    await put(w, visualManifestPath, { ...base, sections: [], visual: selection });
    const result = run(w, check(visualManifestPath, 'visual-region.pdf', variant, '--json'));
    assert.equal(result.status, exitCodes.incomplete, result.stderr);
    const report = JSON.parse(result.stdout) as Report;
    const [finding] = report.findings;
    assert.equal(report.status, 'unverifiable');
    assert.equal(finding.kind, 'visual-region');
    assert.equal(finding.status, 'unverifiable');
    assert.equal(finding.differingPixels, null);
    assert.equal(finding.diffFile, undefined);
    assert.match(finding.reason, reason);
  }
});

test('failed visual rendering is incomplete and preserves a confirmed pagination mismatch', async (t) => {
  const w = await visualWorkspace(t);
  for (const [output, count, exit, status] of [
    ['cancelled', 1, exitCodes.incomplete, 'unverifiable'],
    ['cancelled-and-mismatch', 2, exitCodes.mismatch, 'mismatch'],
  ] as const) {
    await put(w, visualManifestPath, { ...visualManifest, pagination: { pageCount: count } });
    const result = run(
      w,
      check(visualManifestPath, 'visual-region.pdf', output, '--json'),
      { PW_FAULT: 'visual-render' },
      true,
    );
    assert.equal(result.status, exit, result.stderr);
    const report = JSON.parse(result.stdout) as Report;
    assert.equal(report.status, status);
    const [text, pagination, finding] = report.findings;
    assert.equal(text.status, 'found');
    assert.equal(pagination.status, count === 1 ? 'found' : 'mismatch');
    assert.equal(finding.kind, 'visual-region');
    assert.equal(finding.status, 'unverifiable');
    assert.equal(finding.differingPixels, null);
    assert.match(finding.reason, /Could not render the visual region.*cancel/i);
    assert(!(await readdir(w.file(output))).includes(reportFiles.visualDiff));
  }
});

test('visual diff output is protected from overwrite and removed on a failed report write', async (t) => {
  const w = await visualWorkspace(t);
  await mkdir(w.file('reports'));
  await put(w, `reports/${reportFiles.visualDiff}`, 'existing diff');
  const blocked = run(w, check(visualManifestPath, 'plain.pdf', 'reports'));
  assert.equal(blocked.status, exitCodes.error);
  assert.match(blocked.stderr, /error\[output-exists\].*printwitness-visual-diff\.png/);
  assert.deepEqual(await readdir(w.file('reports')), [reportFiles.visualDiff]);
  assert.equal(
    await readFile(w.file(`reports/${reportFiles.visualDiff}`), 'utf8'),
    'existing diff',
  );
  const failed = run(
    w,
    check(visualManifestPath, 'plain.pdf', 'out'),
    { PW_FAULT: 'html-write' },
    true,
  );
  assert.equal(failed.status, exitCodes.error);
  assert.match(failed.stderr, /error\[output-failed\]/);
  assert(!(await readdir(w.dir)).includes('out'));
});

test('report publication without hard links preserves files claimed by a concurrent writer', async (t) => {
  const w = await visualWorkspace(t);
  const env = { PW_FAULT: 'no-hard-links' };
  const copied = run(w, check(visualManifestPath, 'plain.pdf', 'copied'), env, true);
  assert.equal(copied.status, exitCodes.mismatch, copied.stderr);
  assert.deepEqual((await readdir(w.file('copied'))).sort(), Object.values(reportFiles).sort());

  for (const name of [reportFiles.visualDiff, reportFiles.html]) {
    const output = `collision-${name}`;
    const collision = run(
      w,
      check(visualManifestPath, 'plain.pdf', output, '--json'),
      { ...env, PW_RACE_TARGET: name },
      true,
    );
    assert.equal(collision.status, exitCodes.error, collision.stderr);
    assert.match(collision.stderr, /error\[output-exists\]/);
    assert.equal(collision.stdout, '');
    assert.deepEqual(await readdir(w.file(output)), [name]);
    assert.equal(await readFile(w.file(`${output}/${name}`), 'utf8'), 'concurrent report');
  }
});

test('a valid PDF and manifest pass with JSON and HTML evidence from one run', async (t) => {
  const w = await workspace(t);
  await put(w, 'expected.json', found);
  const before = await Promise.all(['expected.json', 'plain.pdf'].map((n) => readFile(w.file(n))));
  const times = await Promise.all(['expected.json', 'plain.pdf'].map((n) => stat(w.file(n))));
  const result = run(w, check('expected.json', 'plain.pdf', 'out/nested'));
  assert.equal(result.status, exitCodes.passed, result.stderr);
  assert.match(result.stdout, /^PrintWitness check: found \(exit 0\)/);
  assert.match(result.stdout, /Text-layer check only/);
  const report = await readReport(w.file(`out/nested/${reportFiles.json}`));
  assert.equal(report.status, 'found');
  assert.equal(report.pdf.name, 'plain.pdf');
  assert.equal(report.pdf.sha256, sha256(before[1]));
  assert.deepEqual(report.manifest, found);
  const html = await readFile(w.file(`out/nested/${reportFiles.html}`), 'utf8');
  assert(html.startsWith('<!doctype html>'));
  assert(html.includes(report.pdf.sha256), 'HTML must describe the same PDF as the JSON');
  assert(html.includes('data:image/png;base64,'), 'HTML embeds page previews');
  assert.equal(html.match(/<figure id="page-/g)?.length, report.pdf.pages.length);
  for (const finding of report.findings) assert(html.includes(`data-finding="${finding.id}"`));
  assert.deepEqual(
    (await readdir(w.file('out/nested'))).sort(),
    [reportFiles.html, reportFiles.json].sort(),
    'no staging files remain',
  );
  // Inputs are read-only evidence.
  assert.deepEqual(await readFile(w.file('expected.json')), before[0]);
  assert.deepEqual(await readFile(w.file('plain.pdf')), before[1]);
  assert.equal((await stat(w.file('plain.pdf'))).mtimeMs, times[1].mtimeMs);
  assert.equal((await stat(w.file('expected.json'))).mtimeMs, times[0].mtimeMs);
});

test('missing required content is a confirmed violation with exit code 1', async (t) => {
  const w = await workspace(t);
  await put(w, 'expected.json', lost);
  const result = run(w, check('expected.json', 'plain.pdf', 'out'));
  assert.equal(result.status, exitCodes.mismatch);
  assert.match(result.stdout, /mismatch: \[lost\] Missing record/);
  const report = await readReport(w.file(`out/${reportFiles.json}`));
  assert.equal(report.status, 'mismatch');
  assert.deepEqual(
    report.findings.map((f) => [f.expected, f.status]),
    [
      ['Plain control', 'found'],
      ['Missing record', 'mismatch'],
    ],
  );
});

test('a mismatch takes priority over manual review while the report keeps both', async (t) => {
  const w = await workspace(t);
  await put(w, 'expected.json', lostAndAmbiguous);
  const result = run(w, check('expected.json', 'plain.pdf', 'out'));
  assert.equal(result.status, exitCodes.mismatch);
  const statuses = (await readReport(w.file(`out/${reportFiles.json}`))).findings.map(
    (f) => f.status,
  );
  assert.deepEqual(statuses, ['found', 'mismatch', 'manual']);
});

test('manual and unverifiable results never exit with the success code', async (t) => {
  const w = await workspace(t);
  const cases: [string, Manifest, string, string][] = [
    ['manual', ambiguous, 'plain.pdf', 'manual'],
    ['textless', found, 'textless.pdf', 'unverifiable'],
    ['corrupt', found, 'corrupt.pdf', 'unverifiable'],
  ];
  for (const [name, manifest, pdf, status] of cases) {
    await put(w, `${name}.json`, manifest);
    const result = run(w, check(`${name}.json`, pdf, `out-${name}`));
    assert.equal(result.status, exitCodes.incomplete, `${name}: ${result.stderr}`);
    const report = await readReport(w.file(`out-${name}/${reportFiles.json}`));
    assert.equal(report.status, status);
    assert(report.findings.every((f) => f.status === status));
  }
  // A damaged PDF is incomplete evidence, not proof that content was lost.
  const corrupt = await readReport(w.file(`out-corrupt/${reportFiles.json}`));
  assert.match(corrupt.findings[0].reason, /^Cannot read PDF:/);
});

test('input and usage errors use exit code 3 with distinct codes and no output', async (t) => {
  const w = await workspace(t);
  await put(w, 'expected.json', found);
  await put(w, 'broken.json', '{ not json');
  await put(w, 'wrong-schema.json', { schema: 'other' });
  await mkdir(w.file('a-directory'));
  const errors: [string[], string][] = [
    [check('absent.json', 'plain.pdf', 'out'), 'input-not-found'],
    [check('expected.json', 'absent.pdf', 'out'), 'input-not-found'],
    [check('broken.json', 'plain.pdf', 'out'), 'manifest-invalid'],
    [check('wrong-schema.json', 'plain.pdf', 'out'), 'manifest-invalid'],
    [check('expected.json', 'a-directory', 'out'), 'input-(not-file|unreadable)'],
    [['check', '--pdf', 'plain.pdf'], 'usage'],
    [['check', '--manifest', 'a', '--manifest', 'b', '--pdf', 'p', '--output', 'o'], 'usage'],
    [[...check('expected.json', 'plain.pdf', 'out'), '--serve'], 'usage'],
    [['verify'], 'usage'],
  ];
  for (const [args, code] of errors) {
    const result = run(w, args);
    assert.equal(result.status, exitCodes.error, args.join(' '));
    assert.match(result.stderr, new RegExp(`^printwitness: error\\[${code}\\]`), args.join(' '));
    assert.equal(result.stdout, '', 'stdout stays empty on errors');
    const json = run(w, [...args, '--json']);
    assert.equal(json.status, exitCodes.error);
    assert.equal(json.stdout, '');
  }
  assert.deepEqual(
    (await readdir(w.dir)).filter((n) => n.startsWith('out')),
    [],
  );
});

test('a symlinked entry path still runs the check instead of exiting silently', {
  skip: process.platform === 'win32',
}, async (t) => {
  const w = await workspace(t);
  await put(w, 'expected.json', found);
  await symlink(here('..'), w.file('checkout'), 'dir');
  const result = spawnSync(
    process.execPath,
    [w.file('checkout/src/node/cli.ts'), ...check('expected.json', 'textless.pdf', 'out')],
    { cwd: w.dir, encoding: 'utf8', timeout: 60_000 },
  );
  assert.ifError(result.error);
  assert.equal(result.status, exitCodes.incomplete, result.stderr);
  assert.match(result.stdout, /^PrintWitness check: unverifiable/);
  assert((await readdir(w.file('out'))).includes(reportFiles.json));
});

test('uninstalled dependencies are an error, never the violation code', async (t) => {
  const w = await workspace(t);
  await put(w, 'expected.json', found);
  // A copy of the sources with no node_modules anywhere above it.
  await cp(here('../src'), w.file('app/src'), { recursive: true });
  await put(w, 'app/package.json', { type: 'module' });
  const result = spawnSync(
    process.execPath,
    [w.file('app/src/node/cli.ts'), ...check('expected.json', 'plain.pdf', 'out')],
    { cwd: w.dir, encoding: 'utf8', timeout: 60_000 },
  );
  assert.ifError(result.error);
  assert.equal(result.status, exitCodes.error, result.stderr);
  assert.match(
    result.stderr,
    /^printwitness: error\[dependency-unavailable\]: PDF\.js cannot be loaded/,
  );
  assert.match(result.stderr, /npm ci/);
  assert.equal(result.stdout, '');
  assert.deepEqual(
    (await readdir(w.dir)).filter((n) => n.startsWith('out')),
    [],
  );
});

test('input size limits are enforced before the file is loaded', async (t) => {
  const w = await workspace(t);
  await put(w, 'expected.json', found);
  // Sparse files: the limit check must reject them from metadata, not by reading them.
  await writeFile(w.file('huge.pdf'), '');
  await truncate(w.file('huge.pdf'), maxPdfBytes + 1);
  await writeFile(w.file('huge.json'), '');
  await truncate(w.file('huge.json'), maxJsonBytes + 1);
  for (const [args, label] of [
    [check('expected.json', 'huge.pdf', 'out'), 'PDF'],
    [check('huge.json', 'plain.pdf', 'out'), 'Manifest'],
  ] as const) {
    const result = run(w, args);
    assert.equal(result.status, exitCodes.error);
    assert.match(result.stderr, new RegExp(`error\\[input-too-large\\]: ${label} exceeds`));
  }
});

test('JSON mode keeps stdout machine-readable and identical to the saved report', async (t) => {
  const w = await workspace(t);
  await put(w, 'expected.json', lost);
  await put(w, 'cmap.json', base);
  for (const [manifest, pdf, status] of [
    ['expected.json', 'plain.pdf', exitCodes.mismatch],
    ['cmap.json', 'predefined-cmap.pdf', exitCodes.passed],
  ] as const) {
    const output = `json-${basename(pdf, '.pdf')}`;
    const result = run(w, check(manifest, pdf, output, '--json'));
    assert.equal(result.status, status, result.stderr);
    assert.deepEqual(
      JSON.parse(result.stdout),
      await readReport(w.file(`${output}/${reportFiles.json}`)),
    );
    assert.match(result.stderr, /^PrintWitness check: /, 'the human summary moves to stderr');
  }
  // Library diagnostics written with console.log/info must not reach stdout.
  const faulty = run(
    w,
    check('cmap.json', 'predefined-cmap.pdf', 'json-fault', '--json'),
    {
      PW_FAULT: 'resource-missing',
    },
    true,
  );
  assert.equal(faulty.status, exitCodes.incomplete);
  assert.equal(JSON.parse(faulty.stdout).status, 'unverifiable');
  assert.match(faulty.stderr, /simulated library noise via console\.log/);
  assert.match(faulty.stderr, /simulated library noise via console\.info/);
});

test('unavailable PDF.js resources are reported as incomplete, never as success', async (t) => {
  const w = await workspace(t);
  await put(w, 'cmap.json', base);
  const result = run(
    w,
    check('cmap.json', 'predefined-cmap.pdf', 'out'),
    { PW_FAULT: 'resource-missing' },
    true,
  );
  assert.equal(result.status, exitCodes.incomplete, result.stderr);
  assert.match(result.stdout, /PDF runtime resource unavailable:.*UniJIS-UCS2-H\.bcmap/);
  const report = await readReport(w.file(`out/${reportFiles.json}`));
  assert.equal(report.status, 'unverifiable');
  assert(report.findings.every((f) => /Processing is incomplete/.test(f.reason)));
});

test('a PDF.js extraction fault leaves the page count verdict independent of heading review', async (t) => {
  const w = await workspace(t);
  await put(w, 'pagination.json', {
    ...base,
    sections: [],
    pagination: { pageCount: 2, headings: [{ text: '日本語', page: 1 }] },
  });
  const result = run(
    w,
    check('pagination.json', 'predefined-cmap.pdf', 'out', '--json'),
    { PW_FAULT: 'resource-missing' },
    true,
  );
  assert.equal(result.status, exitCodes.mismatch, result.stderr);
  const report = JSON.parse(result.stdout) as Report;
  assert.equal(report.pdf.pageCount, 1);
  assert.equal(report.pdf.pages[0]?.text, '');
  const [count, heading] = report.findings;
  assert.equal(count.kind, 'page-count');
  assert.equal(count.status, 'mismatch');
  assert.equal(count.actualPageCount, 1);
  assert.equal(heading.kind, 'heading-page');
  assert.equal(heading.status, 'manual');
  assert.deepEqual(heading.actualPages, []);
  assert.match(heading.reason, /Processing is incomplete/);
});

test('existing reports are never overwritten, even partially', async (t) => {
  const w = await workspace(t);
  await put(w, 'expected.json', found);
  assert.equal(run(w, check('expected.json', 'plain.pdf', 'out')).status, exitCodes.passed);
  const original = await readFile(w.file(`out/${reportFiles.json}`));
  const again = run(w, check('expected.json', 'plain.pdf', 'out'));
  assert.equal(again.status, exitCodes.error);
  assert.match(again.stderr, /error\[output-exists\]: Refusing to overwrite/);
  assert.deepEqual(await readFile(w.file(`out/${reportFiles.json}`)), original);
  // A single leftover report name blocks the run before anything is written.
  await mkdir(w.file('partial'));
  await put(w, `partial/${reportFiles.html}`, 'precious');
  const blocked = run(w, check('expected.json', 'plain.pdf', 'partial'));
  assert.equal(blocked.status, exitCodes.error);
  assert.deepEqual(await readdir(w.file('partial')), [reportFiles.html]);
  assert.equal(await readFile(w.file(`partial/${reportFiles.html}`), 'utf8'), 'precious');
  // An existing directory with unrelated content is fine.
  await mkdir(w.file('shared'));
  await put(w, 'shared/notes.txt', 'keep');
  assert.equal(run(w, check('expected.json', 'plain.pdf', 'shared')).status, exitCodes.passed);
  assert.equal(await readFile(w.file('shared/notes.txt'), 'utf8'), 'keep');
});

test('a failed write reports an error and leaves no report or staging file', async (t) => {
  const w = await workspace(t);
  await put(w, 'expected.json', found);
  const result = run(
    w,
    check('expected.json', 'plain.pdf', 'out/new'),
    { PW_FAULT: 'html-write' },
    true,
  );
  assert.equal(result.status, exitCodes.error);
  assert.match(result.stderr, /error\[output-failed\]: Could not save reports/);
  assert.equal(result.stdout, '');
  assert.deepEqual(await readdir(w.dir).then((names) => names.filter((n) => n === 'out')), []);
  // Into an existing directory only this run's files are removed.
  await mkdir(w.file('kept'));
  await put(w, 'kept/notes.txt', 'keep');
  const again = run(
    w,
    check('expected.json', 'plain.pdf', 'kept', '--json'),
    { PW_FAULT: 'html-write' },
    true,
  );
  assert.equal(again.status, exitCodes.error);
  assert.equal(again.stdout, '');
  assert.deepEqual(await readdir(w.file('kept')), ['notes.txt']);
});

test('an unwritable output directory is an error, not a saved report', {
  skip: process.platform === 'win32' || process.getuid?.() === 0,
}, async (t) => {
  const w = await workspace(t);
  await put(w, 'expected.json', found);
  await mkdir(w.file('locked'));
  await chmod(w.file('locked'), 0o500);
  try {
    const result = run(w, check('expected.json', 'plain.pdf', 'locked'));
    assert.equal(result.status, exitCodes.error);
    assert.match(result.stderr, /error\[output-failed\]/);
    assert.deepEqual(await readdir(w.file('locked')), []);
  } finally {
    await chmod(w.file('locked'), 0o700);
  }
});

test('SIGTERM during PDF analysis exits 143 and writes nothing', {
  skip: process.platform === 'win32',
}, async (t) => {
  const w = await workspace(t);
  await put(w, 'cmap.json', base);
  const child = spawn(
    process.execPath,
    ['--import', preload, cli, ...check('cmap.json', 'predefined-cmap.pdf', 'out')],
    { cwd: w.dir, env: { ...process.env, PW_FAULT: 'resource-hang', PW_MARKER: w.file('marker') } },
  );
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (d) => {
    stdout += d;
  });
  child.stderr.on('data', (d) => {
    stderr += d;
  });
  const exit = new Promise<number | null>((done) => child.once('close', (code) => done(code)));
  for (
    let i = 0;
    i < 300 &&
    !(await stat(w.file('marker')).then(
      () => true,
      () => false,
    ));
    i++
  )
    await new Promise((done) => setTimeout(done, 100));
  await stat(w.file('marker'));
  child.kill('SIGTERM');
  assert.equal(await exit, 143, stderr);
  assert.equal(stdout, '');
  assert.match(stderr, /Interrupted by SIGTERM\. No reports were written\./);
  assert.deepEqual(
    (await readdir(w.dir)).filter((n) => n.startsWith('out')),
    [],
  );
});

test('CLI reports are semantically identical to the core and to the local server', async (t) => {
  const w = await workspace(t);
  const cases: [string, Manifest, string][] = [
    ['found', found, 'plain.pdf'],
    ['lost', lostAndAmbiguous, 'plain.pdf'],
    ['cmap', base, 'predefined-cmap.pdf'],
    ['textless', found, 'textless.pdf'],
  ];
  const server = await startServer({ port: 0 });
  t.after(() => server.close());
  for (const [name, manifest, pdf] of cases) {
    await put(w, `${name}.json`, manifest);
    const result = run(w, check(`${name}.json`, pdf, `out-${name}`));
    assert.notEqual(result.status, exitCodes.error, result.stderr);
    const viaCli = await readReport(w.file(`out-${name}/${reportFiles.json}`));
    const bytes = await readFile(w.file(pdf));
    const { index } = await analyzePdf(bytes);
    const viaCore = compare(parseManifest(manifest), index, { name: pdf, sha256: sha256(bytes) });
    assert.deepEqual(semantic(viaCli), semantic(viaCore));
    const response = await fetch(`${server.url}/api/check`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-PrintWitness': '1' },
      body: JSON.stringify({ manifest, name: pdf, pdf: bytes.toString('base64') }),
    });
    assert.deepEqual(
      semantic(((await response.json()) as { report: Report }).report),
      semantic(viaCli),
    );
  }
});

test('help prints usage with the exit-code contract', async (t) => {
  const w = await workspace(t);
  const result = run(w, ['--help']);
  assert.equal(result.status, exitCodes.passed);
  assert.match(result.stdout, /^Usage: node src\/node\/cli\.ts check/);
  assert.match(result.stdout, /create-reference --manifest <file> --pdf <file>/);
  assert.match(result.stdout, /3 {2}invalid arguments/);
  assert.equal(result.stderr, '');
});
