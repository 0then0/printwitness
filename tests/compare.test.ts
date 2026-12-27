import assert from 'node:assert/strict';
import { test } from 'node:test';
import { compare } from '../src/core/compare.ts';
import { parseManifest } from '../src/core/manifest.ts';
import { normalize } from '../src/core/normalize.ts';
import type { Expectation, Manifest, PdfIndex, PdfToken } from '../src/core/types.ts';

const exp = (text: string, extra: Partial<Expectation> = {}): Expectation => ({
  id: text,
  text,
  kind: 'text',
  ...extra,
});
const manifest = (entries: Expectation[]): Manifest => ({
  schema: 'printwitness/1',
  createdAt: '2026-10-23',
  source: { name: 'test', sha256: 'test', readiness: 'dom' },
  exclusions: [],
  sections: [
    {
      id: 's1',
      title: 'Required',
      selector: '#required',
      anchor: 'Required',
      before: 'Title',
      after: 'Appendix',
      endContext: 'Appendix',
      startContext: 'Title',
      anchorInside: true,
      headers: [],
      expectations: entries,
    },
  ],
});
function index(...pageLines: string[][]): PdfIndex {
  const tokens = pageLines.flatMap((lines, page) =>
    lines.map(
      (text, i): PdfToken => ({
        text,
        page: page + 1,
        lineEnd: true,
        box: { x: 10, y: 20 + i * 20, width: text.length * 6, height: 10 },
      }),
    ),
  );
  return {
    pageCount: pageLines.length,
    pages: pageLines.map((lines, i) => ({
      number: i + 1,
      width: 600,
      height: 800,
      text: lines.join(' '),
    })),
    tokens,
    links: [],
    warnings: [],
  };
}
const check = (m: Manifest, p: PdfIndex) => compare(m, p, { name: 'test.pdf', sha256: 'test' });
test('duplicate in a different section never covers a loss', () => {
  const r = check(
    manifest([exp('Must survive')]),
    index(['Title', 'Required', 'Appendix', 'Must survive']),
  );
  assert.equal(r.findings[0].status, 'mismatch');
});
test('occurrences are consumed; repeating headings cannot replenish paragraphs', () => {
  const m = manifest([exp('Approval', { id: 'a1' }), exp('Approval', { id: 'a2' })]);
  const r = check(m, index(['Title', 'Required', 'Approval', 'Appendix', 'Approval']));
  assert.deepEqual(
    r.findings.map((f) => f.status),
    ['found', 'mismatch'],
  );
});
test('separately selected sections sharing one anchor cannot reuse a PDF occurrence', () => {
  const m = manifest([exp('Approval', { id: 'one' })]);
  m.sections.push({
    ...m.sections[0],
    id: 's2',
    selector: '#second',
    expectations: [exp('Approval', { id: 'two' })],
  });
  assert.deepEqual(
    check(m, index(['Title', 'Required', 'Approval', 'Appendix'])).findings.map((f) => f.status),
    ['manual', 'manual'],
  );
});
test('complete hidden section is missing within surviving neighbour anchors', () => {
  const r = check(
    manifest([exp('Required'), exp('Secret terms')]),
    index(['Title', 'Appendix', 'Secret terms']),
  );
  assert.deepEqual(
    r.findings.map((f) => f.status),
    ['mismatch', 'mismatch'],
  );
});
test('missing and ambiguous context require manual review', () => {
  const m = manifest([exp('Terms')]);
  for (const lines of [['Terms'], ['Title', 'Required', 'Terms', 'Required', 'Appendix']])
    assert.equal(check(m, index(lines)).status, 'manual');
});
test('a wholly absent selected section does not invalidate the previous table boundary', () => {
  const m = manifest([exp('Row A', { kind: 'row', cells: ['Row A'] })]);
  m.sections[0].after = 'Hidden';
  m.sections[0].endContext = 'Hidden';
  m.sections.push({
    ...m.sections[0],
    id: 's2',
    title: 'Hidden',
    anchor: 'Hidden',
    before: 'Required',
    after: 'Appendix',
    endContext: 'Appendix',
    expectations: [exp('Hidden terms')],
  });
  const r = check(m, index(['Title', 'Required', 'Row A', 'Appendix', 'Hidden terms']));
  assert.deepEqual(
    r.findings.map((f) => f.status),
    ['found', 'mismatch'],
  );
  // When the heading alone is missing, surviving content cannot leak into the table.
  assert.equal(
    check(m, index(['Title', 'Required', 'Row A', 'Hidden terms', 'Appendix'])).findings[0].status,
    'manual',
  );
});
test('Unicode composition, compatibility ligatures, NBSP and soft hyphens', () => {
  assert.equal(normalize('café\u00a0ﬁnal\u00ad'), 'café final');
  assert.equal(
    check(
      manifest([exp('café final Москва')]),
      index(['Title', 'Required', 'café ﬁnal\u00a0Москва', 'Appendix']),
    ).status,
    'found',
  );
});
test('line breaks and discretionary line-end hyphens preserve word matching', () => {
  const m = manifest([exp('A mandatory confirmation')]);
  assert.equal(
    check(m, index(['Title', 'Required', 'A mandatory con-', 'firmation', 'Appendix'])).status,
    'found',
  );
});
test('substrings of record numbers and words cannot satisfy a record', () => {
  assert.equal(
    check(manifest([exp('PW-042')]), index(['Title', 'Required', 'PW-0420', 'Appendix'])).status,
    'mismatch',
  );
});
test('cell values scattered across rows do not establish a body record', () => {
  const r = check(
    manifest([exp('ID-1 Alice 100', { kind: 'row', cells: ['ID-1', 'Alice', '100'] })]),
    index(['Title', 'Required', 'ID-1', 'Alice', '100', 'Appendix']),
  );
  assert.equal(r.status, 'manual');
});
test('merged row items need review and repeating headers do not mask a lost record', () => {
  const m = manifest([
    exp('ID-1 Alice 100', { kind: 'row', cells: ['ID-1', 'Alice', '100'] }),
    exp('ID-2 Bob 200', { kind: 'row', cells: ['ID-2', 'Bob', '200'] }),
  ]);
  m.sections[0].headers = ['ID Name Amount'];
  assert.deepEqual(
    check(
      m,
      index([
        'Title',
        'Required',
        'ID Name Amount',
        'ID-1 Alice 100',
        'ID Name Amount',
        'Appendix',
      ]),
    ).findings.map((f) => f.status),
    ['manual', 'mismatch'],
  );
});
test('body row identical to a header remains ambiguous', () => {
  const m = manifest([exp('ID Name', { kind: 'row', cells: ['ID', 'Name'] })]);
  m.sections[0].headers = ['ID Name'];
  assert.equal(check(m, index(['Title', 'Required', 'ID Name', 'Appendix'])).status, 'manual');
});
test('repeated table headers cannot replenish an identical missing paragraph', () => {
  const m = manifest([
    exp('ID Name', { id: 'paragraph' }),
    exp('ID Name', { id: 'header', role: 'table-header' }),
  ]);
  m.sections[0].headers = ['ID Name'];
  assert.deepEqual(
    check(m, index(['Title', 'Required', 'ID Name', 'ID Name', 'Appendix'])).findings.map(
      (f) => f.status,
    ),
    ['manual', 'found'],
  );
});
test('reordered cell extraction cannot become a confirmed missing-row claim', () => {
  const m = manifest([exp('ID-1 Alice 100', { kind: 'row', cells: ['ID-1', 'Alice', '100'] })]);
  assert.equal(
    check(m, index(['Title', 'Required', 'Alice', '100', 'ID-1', 'Appendix'])).status,
    'manual',
  );
});
test('changed URL is detected at its label, unrelated correct URL cannot satisfy it', () => {
  const m = manifest([exp('Read guide', { kind: 'link', href: 'https://example.org/good' })]);
  const p = index(['Title', 'Required', 'Read guide', 'Other guide', 'Appendix']);
  p.links = [
    { page: 1, box: p.tokens[2].box, href: 'https://example.org/bad' },
    { page: 1, box: p.tokens[3].box, href: 'https://example.org/good' },
  ];
  assert.equal(check(m, p).status, 'mismatch');
});
test('repeated link labels each need an independent annotation', () => {
  const m = manifest([
    exp('guide', { id: 'a1', kind: 'link', href: 'https://example.org/' }),
    exp('guide', { id: 'a2', kind: 'link', href: 'https://example.org/' }),
  ]);
  const p = index(['Title', 'Required', 'guide', 'guide', 'Appendix']);
  p.links = [2, 3].map((i) => ({ page: 1, box: p.tokens[i].box, href: 'https://example.org/' }));
  assert.equal(check(m, p).status, 'found');
});
test('no annotation is manual, unreadable or image-only PDFs are unverifiable', () => {
  assert.equal(
    check(
      manifest([exp('guide', { kind: 'link', href: 'https://example.org/' })]),
      index(['Title', 'Required', 'guide', 'Appendix']),
    ).status,
    'manual',
  );
  assert.equal(check(manifest([exp('Required')]), index([])).status, 'unverifiable');
  const p = index(['Title', 'Required', 'Appendix']);
  p.error = 'Encrypted document';
  assert.equal(check(manifest([exp('Required')]), p).status, 'unverifiable');
});
test('an empty-text page prevents confident absence claims for mixed PDFs', () => {
  const p = index(['Title', 'Required', 'Appendix']);
  p.pages.push({ number: 2, width: 600, height: 800, text: '' });
  assert.equal(check(manifest([exp('Missing')]), p).status, 'manual');
});
test('explicit exclusions are retained and never produce an all-excluded pass', () => {
  const m = manifest([exp('Missing', { excluded: 'Screen only' })]);
  assert.equal(check(m, index(['Title', 'Required', 'Appendix'])).status, 'unverifiable');
  assert.equal(check(m, index([])).findings[0].excluded, 'Screen only');
});
test('portable manifest validation rejects duplicate IDs and malformed records', () => {
  const m = manifest([exp('hello')]);
  assert.deepEqual(parseManifest(JSON.parse(JSON.stringify(m))), m);
  for (const bad of [
    null,
    {},
    { ...m, schema: 'future' },
    manifest([exp('hello'), exp('hello')]),
    manifest([exp('row', { kind: 'row' })]),
    manifest([exp('link', { kind: 'link' })]),
  ])
    assert.throws(() => parseManifest(bad), /Invalid manifest/);
});

test('unbounded legacy manifests cannot accept foreign text after the selected element', () => {
  const m = manifest([exp('Approval')]);
  delete m.sections[0].endContext;
  m.sections[0].after = null;
  assert.equal(check(m, index(['Title', 'Required', 'Approval'])).status, 'manual');
  m.sections[0].endContext = 'Approval';
  assert.notEqual(check(m, index(['Title', 'Required', 'Approval'])).status, 'found');
});
test('table cell partitions cannot be established by flattened text', () => {
  const m = manifest([exp('A B C', { kind: 'row', cells: ['A B', 'C'] })]);
  const p = index(['Title', 'Required', 'A', 'B C', 'Appendix']);
  p.tokens[3].box = { x: 50, y: p.tokens[2].box.y, width: 40, height: 10 };
  assert.equal(check(m, p).status, 'manual');
  m.sections[0].expectations[0].cells = ['A', 'B C'];
  assert.equal(check(m, p).status, 'found');
});
test('merged text items cannot lend unrelated URL annotations to individual labels', () => {
  const m = manifest([exp('alpha', { kind: 'link', href: 'https://example.org/alpha' })]);
  const p = index(['Title', 'Required', 'alpha beta', 'Appendix']);
  p.links = [{ page: 1, box: p.tokens[2].box, href: 'https://example.org/alpha' }];
  assert.equal(check(m, p).status, 'manual');
});
test('Japanese line wraps preserve continuous text', () => {
  assert.equal(
    check(
      manifest([exp('この文書には重要な情報があります。確認してください。')]),
      index([
        'Title',
        'Required',
        'この文書には重要な',
        '情報があります。確認してください。',
        'Appendix',
      ]),
    ).status,
    'found',
  );
});
test('manifest validation rejects coerced discriminators and malformed optional values', () => {
  for (const extra of [
    { kind: ['link'] },
    { href: {} },
    { cells: {} },
    { role: 'table-header', kind: 'row', cells: ['hello'] },
  ]) {
    const m = manifest([exp('hello')]);
    Object.assign(m.sections[0].expectations[0], extra);
    assert.throws(() => parseManifest(m), /Invalid manifest/);
  }
});

test('partial or overlapping URL rectangles do not establish a unique label destination', () => {
  const m = manifest([exp('Read guide', { kind: 'link', href: 'https://example.org/good' })]);
  const p = index(['Title', 'Required', 'Read guide', 'Appendix']);
  p.links = [{ page: 1, box: { ...p.tokens[2].box, width: 12 }, href: 'https://example.org/good' }];
  assert.equal(check(m, p).status, 'manual');
  p.links = ['good', 'bad'].map((value) => ({
    page: 1,
    box: p.tokens[2].box,
    href: `https://example.org/${value}`,
  }));
  assert.equal(check(m, p).status, 'manual');
});

const contentsLink = () =>
  manifest([
    exp('Read guide', {
      kind: 'link',
      href: '#appendix',
      internalTarget: { fragment: 'appendix', heading: 'Appendix' },
    }),
  ]);

test('a lone copy of a repeated end marker cannot distinguish the label from the boundary', () => {
  const m = contentsLink();
  [m.sections[0].expectations[0].text, m.sections[0].endContextNext] = ['Appendix', 'Terms'];
  const only = index(['Title', 'Required', 'Appendix', 'Terms']);
  only.linkAnnotationPages = [1];
  assert.equal(check(m, only).status, 'manual');
});

test('an internal label must be unique and fully localized before a missing annotation is a mismatch', () => {
  const m = contentsLink();
  const make = (...labels: string[]) => index(['Title', 'Required', ...labels, 'Appendix']);
  const plain = make('Read guide');
  assert.equal(check(m, plain).status, 'manual', 'the annotation scan did not complete');
  plain.linkAnnotationPages = [1];
  assert.equal(check(m, plain).status, 'mismatch');

  const repeated = make('Read guide', 'Read guide');
  repeated.linkAnnotationPages = [1];
  repeated.links = [{ page: 1, box: repeated.tokens[2].box, destination: { page: 1, y: 100 } }];
  assert.match(check(m, repeated).findings[0].reason, /label cannot be located unambiguously/);

  const columns = make('Read', 'guide');
  columns.linkAnnotationPages = [1];
  columns.tokens[3].box = { ...columns.tokens[3].box, x: 400, y: columns.tokens[2].box.y };
  assert.equal(check(m, columns).status, 'manual', 'two columns cannot form one link label');

  plain.links = [{ page: 1, box: { ...plain.tokens[2].box, width: 12 } }];
  assert.equal(check(m, plain).status, 'manual', 'a partial annotation makes absence uncertain');
});

test('a destination needs independent, unambiguous heading geometry', () => {
  const m = contentsLink();
  m.headingTexts = ['Appendix', 'Nearby heading'];
  const p = index(['Title', 'Required', 'Read guide', 'Appendix', 'Nearby heading']);
  const y = p.tokens[3].box.y;
  p.tokens[4].box.y = y + 6;
  const dest = { page: 1, y: y + 3 };
  p.links = [{ page: 1, box: p.tokens[2].box, destination: dest }];
  assert.match(check(m, p).findings[0].reason, /could not be associated with a unique heading/);
  dest.y = y - 10;
  assert.equal(check(m, p).status, 'manual', 'whitespace above the heading is insufficient');
  dest.y = y;
  assert.equal(check(m, p).status, 'found');

  // Keep the section boundary usable while adding a second copy of the target text.
  m.sections[0].endContext = 'Nearby heading';
  p.tokens.push({ ...p.tokens[3], box: { ...p.tokens[3].box, y: 180 } });
  m.sections[0].after = 'Nearby heading';
  assert.match(check(m, p).findings[0].reason, /expected heading could not be uniquely located/);
});

test('new optional manifest fields are validated before use', () => {
  const valid = contentsLink();
  assert.deepEqual(parseManifest(valid), valid);
  for (const internalTarget of [
    {},
    { fragment: 'appendix' },
    { fragment: '', heading: 'Appendix' },
    { fragment: 'appendix', issue: 'unknown' },
    { fragment: 'appendix', heading: 'Appendix', labelInHeading: 'true' },
  ]) {
    const malformed = structuredClone(valid);
    Object.assign(malformed.sections[0].expectations[0], { internalTarget });
    assert.throws(() => parseManifest(malformed), /Invalid manifest/);
  }
});

const paginationOnly = (pagination: Manifest['pagination']): Manifest => ({
  ...manifest([]),
  sections: [],
  pagination,
});

test('pagination validates normalized heading text and one-based page expectations', () => {
  const heading = { text: 'Release approval', page: 2 };
  for (const pagination of [
    { pageCount: 2 },
    { headings: [heading] },
    { pageCount: 2, headings: [heading] },
  ]) {
    const m = paginationOnly(pagination);
    assert.deepEqual(parseManifest(m), m);
  }
  assert.throws(() => parseManifest(paginationOnly(undefined)), /Invalid manifest/);
  for (const pagination of [
    null,
    {},
    { headings: [] },
    { pageCount: 2, headings: null },
    { pageCount: 1, headings: [heading] },
    { headings: [heading, { text: 'Ｒelease\u00a0approval', page: 1 }] },
    { headings: [{ text: '  \u00ad\u200b', page: 1 }] },
    ...[0, -1, 1.5, '2', Number.MAX_SAFE_INTEGER + 1].flatMap((page) => [
      { pageCount: page },
      { headings: [{ ...heading, page }] },
    ]),
  ]) {
    assert.throws(
      () => parseManifest({ ...paginationOnly(undefined), pagination }),
      /Invalid manifest: pagination/,
    );
  }
});

test('bookmark paths, physical pages and the shared expectation limit are validated', () => {
  const entry = { path: ['Report', 'Results'], page: 2 };
  const only = { ...paginationOnly(undefined), bookmarks: [entry] };
  assert.deepEqual(parseManifest(only), only);
  for (const bookmarks of [
    null,
    {},
    [],
    [null],
    [entry, { path: ['Ｒeport', ' Results\u200b '], page: 1 }],
    ...[
      [],
      'Report',
      [null],
      ['A', '\u00ad \u200b'],
      ['x'.repeat(100_001)],
      Array(2001).fill('A'),
    ].map((path) => [{ ...entry, path }]),
    ...[0, -1, 1.5, '2', Number.MAX_SAFE_INTEGER + 1].map((page) => [{ ...entry, page }]),
  ]) {
    assert.throws(() => parseManifest({ ...only, bookmarks }), /Invalid manifest: bookmarks/);
  }
  assert.throws(
    () => parseManifest({ ...only, pagination: { pageCount: 1 } }),
    /Invalid manifest: bookmarks/,
  );
  const full = { ...only, bookmarks: Array(10_000).fill(entry) };
  assert.doesNotThrow(() => parseManifest(full));
  assert.throws(() => parseManifest({ ...full, pagination: { pageCount: 2 } }), /Invalid manifest/);
});

test('a repeated heading needs review even when one match is on the expected page', () => {
  const m = paginationOnly({ headings: [{ text: 'Release approval', page: 1 }] });
  for (const [pdf, pages] of [
    [index(['Release approval'], ['Release approval']), [1, 2]],
    [index(['Release approval', 'Release approval']), [1]],
  ] as const) {
    const report = check(m, pdf);
    const [heading] = report.findings;
    assert.equal(report.status, 'manual');
    assert.equal(heading.kind, 'heading-page');
    assert.equal(heading.expectedPage, 1);
    assert.deepEqual(heading.actualPages, pages);
    assert.equal(heading.evidence.length, 2);
    assert.match(heading.reason, /multiple matches/);
  }
});

test('wrapped headings participate in pagination uniqueness checks', () => {
  for (const [text, first, second] of [
    ['Release approval', 'Release ap-', 'proval'],
    ['日本語', '日本', '語'],
  ]) {
    const m = paginationOnly({ headings: [{ text, page: 1 }] });
    const wrapped = index([first, second]);
    wrapped.tokens[1].box.y = wrapped.tokens[0].box.y + 14;
    assert.equal(check(m, wrapped).status, 'found');

    const repeated = index([text], [first, second]);
    repeated.tokens[2].box.y = repeated.tokens[1].box.y + 14;
    const [heading] = check(m, repeated).findings;
    assert.equal(heading.kind, 'heading-page');
    assert.equal(heading.status, 'manual');
    assert.deepEqual(heading.actualPages, [1, 2]);
    assert.match(heading.reason, /multiple matches/);
  }
});

test('pagination cannot assemble a heading from separate columns on one baseline', () => {
  const m = paginationOnly({ headings: [{ text: 'Release approval', page: 1 }] });
  const pdf = index(['Release', 'approval']);
  pdf.tokens[1].box.y = pdf.tokens[0].box.y;
  pdf.tokens[1].box.x = 300;
  const [heading] = check(m, pdf).findings;
  assert.equal(heading.kind, 'heading-page');
  assert.equal(heading.status, 'manual');
  assert.deepEqual(heading.actualPages, []);

  pdf.tokens[1].box.x = 56;
  assert.equal(check(m, pdf).status, 'found');
});

test('a partially indexed PDF retains its physical count and observed heading pages', () => {
  const m = paginationOnly({ pageCount: 2, headings: [{ text: 'Release approval', page: 1 }] });
  const pdf = index(['Cover'], ['Release approval']);
  pdf.pageCount = 3;
  const report = check(m, pdf);
  const [count, heading] = report.findings;
  assert.equal(report.status, 'mismatch');
  assert.equal(report.pdf.pageCount, 3);
  assert.equal(report.pdf.pages.length, 2);
  assert.equal(count.kind, 'page-count');
  assert.equal(count.status, 'mismatch');
  assert.equal(count.actualPageCount, 3);
  assert.equal(heading.kind, 'heading-page');
  assert.equal(heading.status, 'manual');
  assert.deepEqual(heading.actualPages, [2]);
  assert.match(heading.reason, /lack usable extracted text/);
});

const tableManifest = () => {
  const m = manifest([
    exp('Product Amount', { id: 'head', role: 'table-header' }),
    exp('Tea 10', { kind: 'row', cells: ['Tea', '10'] }),
    exp('Milk 20', { kind: 'row', cells: ['Milk', '20'] }),
  ]);
  m.sections[0].headers = ['Product Amount'];
  m.repeatedTableHeaders = [{ sectionId: 's1', headerId: 'head' }];
  return m;
};
function tableIndex(...pages: string[][]) {
  const pdf = index(...pages);
  pdf.tokens = pdf.tokens.flatMap((token) =>
    token.text.split('|').map((text, i) => ({
      ...token,
      text,
      box: { ...token.box, x: 10 + i * 120, width: text.length * 6 },
    })),
  );
  return pdf;
}
const headers = (pdf: PdfIndex, m = tableManifest()) =>
  check(m, pdf).findings.filter((f) => f.kind === 'table-header-page');
const start = ['Title', 'Required', 'Introduction', 'Product|Amount', 'Tea|10'];

test('repeated table header references require one active header and count towards the limit', () => {
  const m = tableManifest();
  assert.deepEqual(parseManifest(m), m);
  const entry = { sectionId: 's1', headerId: 'head' };
  for (const repeatedTableHeaders of [
    null,
    {},
    [],
    [null],
    [entry, entry],
    [{ ...entry, sectionId: 'unknown' }],
    [{ ...entry, headerId: 'Tea 10' }],
    [{ ...entry, headerId: ['head'] }],
  ])
    assert.throws(
      () => parseManifest({ ...m, repeatedTableHeaders }),
      /Invalid manifest: repeatedTableHeaders/,
    );
  const section = m.sections[0];
  const [header, ...rows] = section.expectations;
  for (const change of [
    { headers: ['Different'] },
    { headers: ['Product Amount', 'Product Amount'] },
    { expectations: [header] },
    { expectations: [{ ...header, excluded: 'optional' }, ...rows] },
    { expectations: [header, { ...header, id: 'second' }, ...rows] },
  ])
    assert.throws(
      () => parseManifest({ ...m, sections: [{ ...section, ...change }] }),
      /Invalid manifest: repeatedTableHeaders/,
    );
  assert.throws(
    () => parseManifest({ ...m, bookmarks: Array(9997).fill({ path: ['A'], page: 1 }) }),
    /Invalid manifest/,
  );
});

test('compare checks only physical data pages, ignoring neighboring header copies', () => {
  const pdf = tableIndex(['Cover'], start, ['Milk|20', 'Appendix', 'Product|Amount']);
  const [first, second] = headers(pdf);
  assert.equal(first.page, 2);
  assert.equal(first.status, 'found');
  assert.equal(second.page, 3);
  assert.equal(second.status, 'mismatch');
  assert.match(second.reason, /missing/);
  assert.deepEqual(
    second.evidence.map((e) => e.text),
    ['Milk', '20'],
  );
  const before = tableIndex(
    ['Title', 'Product|Amount', 'Required', 'Tea|10'],
    ['Product|Amount', 'Milk|20', 'Appendix'],
  );
  assert.deepEqual(
    headers(before).map((f) => f.status),
    ['mismatch', 'found'],
  );
  assert.equal(headers(tableIndex([...start, 'Milk|20']))[0].status, 'manual');
});

test('header placement uses coordinates even if extraction order differs', () => {
  const pdf = tableIndex(start, ['Product|Amount', 'Milk|20', 'Appendix']);
  for (const t of pdf.tokens.filter((t) => t.page === 2 && t.box.y === 20)) t.box.y = 55;
  const [, misplaced] = headers(pdf);
  assert.equal(misplaced.status, 'mismatch');
  assert.match(misplaced.reason, /below/);
  for (const t of pdf.tokens.filter((t) => t.page === 2 && t.box.y === 55)) t.box.y = 34;
  assert.equal(headers(pdf)[1].status, 'manual');
  const reversed = tableIndex(start, ['Amount|Product', 'Milk|20', 'Appendix']);
  assert.equal(headers(reversed)[1].status, 'mismatch');
  const wrapped = tableIndex(start, ['Product', 'Amount', 'Milk|20', 'Appendix']);
  assert.equal(headers(wrapped)[1].status, 'manual');
});

test('split and competing row locations do not establish table pages', () => {
  for (const pdf of [
    tableIndex([...start, 'Milk'], ['20', 'Appendix']),
    tableIndex([...start, 'Milk|20'], ['Milk|20', 'Appendix']),
  ]) {
    const findings = headers(pdf);
    assert.deepEqual(
      findings.map((f) => [f.page, f.status]),
      [
        [1, 'manual'],
        [2, 'manual'],
      ],
    );
    assert.match(findings[1].reason, /row/);
  }
});

test('a body record identical to a header can establish neither record nor repetition', () => {
  const m = tableManifest();
  m.sections[0].expectations.push(
    exp('Product Amount', { id: 'body', kind: 'row', cells: ['Product', 'Amount'] }),
  );
  const pdf = tableIndex(start, ['Product|Amount', 'Milk|20', 'Appendix']);
  assert.equal(check(m, pdf).findings.find((f) => f.id === 'body')?.status, 'manual');
  assert.equal(headers(pdf, m)[0].status, 'manual');
  assert.match(headers(pdf, m)[0].reason, /indistinguishable/);
});

test('zero confirmed rows and incomplete extraction never pass the repetition check', () => {
  const missing = tableIndex(['Title', 'Required', 'Product|Amount', 'Appendix']);
  const [review] = headers(missing);
  assert.equal(review.status, 'manual');
  assert.equal(review.page, null);
  assert.match(review.reason, /No data row/);
  assert.equal(check(tableManifest(), missing).status, 'mismatch');
  const partial = tableIndex(start, ['Product|Amount', 'Milk|20', 'Appendix']);
  partial.pageCount = 3;
  assert.equal(check(tableManifest(), partial).status, 'manual');
  assert.match(headers(partial).at(-1)?.reason ?? '', /Incomplete/);
  partial.error = 'Extraction interrupted';
  assert.equal(headers(partial)[0].status, 'manual');
  assert.equal(headers(partial)[0].reason, partial.error);
  const blank = tableIndex(start, [], ['Milk|20', 'Appendix']);
  const findings = headers(blank);
  assert(findings.some((f) => f.status === 'manual'));
  assert(findings.some((f) => f.page === 3 && f.status === 'mismatch'));
});

test('ambiguous table boundaries, exclusions and desktop checks cannot yield a pass', () => {
  const m = tableManifest();
  const pdf = tableIndex(start, ['Product|Amount', 'Milk|20', 'Appendix']);
  const desktop = compare(m, pdf, { name: 'prices.pdf', sha256: 'test' }, undefined, 'desktop');
  assert.equal(desktop.status, 'unverifiable');
  assert.match(desktop.findings.at(-1)?.reason ?? '', /CLI/);
  const split = tableManifest();
  split.sections[0].expectations.splice(2, 0, exp('Other table'));
  assert.equal(headers(pdf, split)[0].status, 'manual');
  const rows = m.sections[0].expectations.filter((e) => e.kind === 'row');
  rows[1].excluded = 'Optional';
  assert.deepEqual(
    headers(pdf, m).map((f) => f.page),
    [1],
  );
  rows[0].excluded = 'Optional';
  assert.equal(check(m, pdf).status, 'manual');
});

test('ambiguous records cannot hide a missing header above an independent row', () => {
  for (const [cells, pdf] of [
    [['Coffee', '30'], tableIndex([...start, 'Coffee'], ['30', 'Milk|20', 'Appendix'])],
    [['Coffee', '30'], tableIndex([...start, 'Coffee|30'], ['Coffee|30', 'Milk|20', 'Appendix'])],
    [['Product', 'Amount'], tableIndex(start, ['Milk|20', 'Appendix'])],
  ] as const) {
    const m = tableManifest();
    m.sections[0].expectations.push(
      exp(cells.join(' '), { id: 'extra', kind: 'row', cells: [...cells] }),
    );
    const report = check(m, pdf);
    const findings = report.findings.filter((f) => f.kind === 'table-header-page');
    assert.equal(report.status, 'mismatch');
    assert.deepEqual(
      findings.map((f) => [f.page, f.status]),
      [
        [1, 'manual'],
        [2, 'mismatch'],
      ],
    );
    assert.match(findings[1].reason, /missing/);
    assert.deepEqual(
      findings[1].evidence.map((e) => e.text),
      ['Milk', '20'],
    );
  }
});

test('matching flattened header text cannot confirm inconsistent column labels', () => {
  const m = tableManifest();
  m.sections[0].expectations[0].text = m.sections[0].headers[0] = 'Unit Price Total';
  const first = ['Title', 'Required', 'Unit Price|Total', 'Tea|10'];
  const changed = tableIndex(first, ['Unit|Price Total', 'Milk|20', 'Appendix']);
  assert.equal(check(m, changed).status, 'manual');
  assert.match(headers(changed, m)[1].reason, /column/i);
  const same = tableIndex(first, ['Unit Price|Total', 'Milk|20', 'Appendix']);
  assert.equal(check(m, same).status, 'found');
});

test('header coordinates conflicting with extraction order require review, only inside the table', () => {
  const pdf = tableIndex([
    'Title',
    'Required',
    'Amount',
    'Tea|10',
    'Product',
    'Milk|20',
    'Appendix',
  ]);
  pdf.tokens[2].box.x = 130;
  pdf.tokens[5].box.y = pdf.tokens[2].box.y;
  const m = tableManifest();
  assert.equal(check(m, pdf).status, 'manual');
  assert.match(headers(pdf, m)[0].reason, /order/);
  delete m.repeatedTableHeaders;
  assert.equal(check(m, pdf).status, 'mismatch');
  const outside = tableIndex(start, ['Amount', 'Milk|20', 'Appendix', 'Product']);
  const amount = outside.tokens.find((t) => t.page === 2 && t.text === 'Amount');
  const product = outside.tokens.at(-1);
  assert(amount && product);
  amount.box.x = 130;
  product.box.y = amount.box.y;
  assert.equal(headers(outside)[1].status, 'mismatch');
});
