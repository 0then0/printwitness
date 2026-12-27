import { bookmarkKey, normalize } from './normalize.ts';
import type { Manifest, Section } from './types.ts';
import { maxVisualDimension, maxVisualRegionPixels, rasterBounds } from './visual.ts';

const maxExpectations = 10_000;
const object = (x: unknown): x is Record<string, unknown> =>
  !!x && typeof x === 'object' && !Array.isArray(x);
const str = (x: unknown): x is string => typeof x === 'string' && x.length <= 100_000;
const strings = (x: unknown): x is string[] => Array.isArray(x) && x.length <= 2000 && x.every(str);
const pageNumber = (x: unknown): x is number =>
  typeof x === 'number' && Number.isSafeInteger(x) && x > 0;

function invalidPagination(): never {
  throw new Error(
    'Invalid manifest: pagination needs a page count or non-conflicting heading expectations with positive integer page numbers.',
  );
}

function validatePagination(value: unknown) {
  if (value === undefined) return { size: 0 };
  if (!object(value)) invalidPagination();
  const { pageCount, headings = [] } = value;
  if (
    (pageCount !== undefined && !pageNumber(pageCount)) ||
    !Array.isArray(headings) ||
    (pageCount === undefined && !headings.length) ||
    headings.length > maxExpectations
  )
    invalidPagination();
  const pagesByHeading = new Map<string, number>();
  for (const heading of headings) {
    if (
      !object(heading) ||
      !str(heading.text) ||
      !pageNumber(heading.page) ||
      (pageCount !== undefined && heading.page > pageCount)
    )
      invalidPagination();
    const text = normalize(heading.text);
    const previous = pagesByHeading.get(text);
    if (!text || (previous !== undefined && previous !== heading.page)) invalidPagination();
    pagesByHeading.set(text, heading.page);
  }
  return { pageCount, size: headings.length + (pageCount === undefined ? 0 : 1) };
}

function bookmarkSize(value: unknown, pageCount?: number): number {
  if (value === undefined) return 0;
  function invalid(): never {
    throw new Error(
      'Invalid manifest: bookmarks need nonempty title paths and non-conflicting positive integer page numbers.',
    );
  }
  if (!Array.isArray(value) || !value.length || value.length > maxExpectations) invalid();
  const pages = new Map<string, number>();
  for (const entry of value) {
    if (
      !object(entry) ||
      !strings(entry.path) ||
      !entry.path.length ||
      !entry.path.every((title) => normalize(title)) ||
      !pageNumber(entry.page) ||
      (pageCount !== undefined && entry.page > pageCount)
    )
      invalid();
    const key = bookmarkKey(entry.path);
    if (pages.has(key) && pages.get(key) !== entry.page) invalid();
    pages.set(key, entry.page);
  }
  return value.length;
}

function repeatedHeaderSize(value: unknown, sections: Section[]): number {
  if (value === undefined) return 0;
  function invalid(): never {
    throw new Error(
      'Invalid manifest: repeatedTableHeaders needs distinct sections with rows and a single active table header identified by sectionId and headerId.',
    );
  }
  if (!Array.isArray(value) || !value.length || value.length > sections.length) invalid();
  const seen = new Set<string>();
  for (const entry of value) {
    if (
      !object(entry) ||
      !str(entry.sectionId) ||
      !str(entry.headerId) ||
      seen.has(entry.sectionId)
    )
      invalid();
    seen.add(entry.sectionId);
    const section = sections.find((s) => s.id === entry.sectionId);
    if (section?.headers.length !== 1) invalid();
    const headers = section.expectations.filter((e) => e.role === 'table-header');
    if (
      headers.length !== 1 ||
      headers[0].id !== entry.headerId ||
      headers[0].excluded ||
      !normalize(headers[0].text) ||
      normalize(headers[0].text) !== normalize(section.headers[0]) ||
      !section.expectations.some((e) => e.kind === 'row')
    )
      invalid();
  }
  return value.length;
}

function visualSize(value: unknown): number {
  if (value === undefined) return 0;
  const invalid = () => {
    throw new Error(
      'Invalid manifest: visual needs a one-based page number, a valid bounded region and a relative PNG reference path.',
    );
  };
  if (!object(value)) return invalid();
  const { page, region, reference } = value;
  if (
    !pageNumber(page) ||
    !object(region) ||
    typeof reference !== 'string' ||
    !reference.trim() ||
    reference.length > 4096 ||
    /^[\\/]|[:\p{Cc}]/u.test(reference)
  )
    return invalid();
  const { x, y, width, height } = region;
  if (
    typeof x !== 'number' ||
    typeof y !== 'number' ||
    typeof width !== 'number' ||
    typeof height !== 'number' ||
    ![x, y, width, height].every(Number.isFinite) ||
    x < 0 ||
    y < 0 ||
    x + width <= x ||
    y + height <= y ||
    x + width > maxVisualDimension ||
    y + height > maxVisualDimension
  )
    return invalid();
  const raster = rasterBounds({ x, y, width, height });
  if (raster.width * raster.height > maxVisualRegionPixels) return invalid();
  return 1;
}

// Validate imported portable manifests at the trust boundary, including resource limits.
export function parseManifest(value: unknown): Manifest {
  function fail(): never {
    throw new Error(
      'Invalid manifest: expected printwitness/1 with valid expectations and unique IDs.',
    );
  }
  const nonempty = (x: unknown): x is string => str(x) && !!x.trim();
  const nullable = (x: unknown) => x === null || str(x);
  const targetIssues = new Set([
    'missing-fragment',
    'duplicate-id',
    'not-heading',
    'heading-text-unavailable',
    'ambiguous-heading-text',
  ]);
  const internalTarget = (x: unknown) =>
    object(x) &&
    str(x.fragment) &&
    (x.heading === undefined || nonempty(x.heading)) &&
    (x.labelInHeading === undefined || (x.labelInHeading === true && nonempty(x.heading))) &&
    (x.issue === undefined
      ? !!x.fragment && nonempty(x.heading)
      : str(x.issue) &&
        targetIssues.has(x.issue) &&
        (!!x.fragment || x.issue === 'missing-fragment'));
  if (
    !object(value) ||
    value.schema !== 'printwitness/1' ||
    !str(value.createdAt) ||
    !object(value.source) ||
    !str(value.source.name) ||
    !str(value.source.sha256) ||
    !str(value.source.readiness) ||
    !strings(value.exclusions) ||
    (value.headingTexts !== undefined &&
      (!Array.isArray(value.headingTexts) || !value.headingTexts.every(nonempty))) ||
    !Array.isArray(value.sections) ||
    value.sections.length > 100
  )
    fail();
  const ids = new Set<string>();
  const pagination = validatePagination(value.pagination);
  let count =
    pagination.size +
    bookmarkSize(value.bookmarks, pagination.pageCount) +
    visualSize(value.visual);
  if (count > maxExpectations || (!count && !value.sections.length)) fail();
  for (const s of value.sections) {
    if (
      !object(s) ||
      !str(s.id) ||
      !s.id.trim() ||
      ids.has(s.id) ||
      !str(s.selector) ||
      !str(s.title) ||
      !str(s.anchor) ||
      !s.anchor.trim() ||
      !nullable(s.before) ||
      !nullable(s.after) ||
      (s.endContext !== undefined && !nullable(s.endContext)) ||
      (s.endContextNext !== undefined &&
        (!nonempty(s.endContext) || (s.endContextNext !== null && !nonempty(s.endContextNext)))) ||
      (s.startContext !== undefined && !nullable(s.startContext)) ||
      (s.anchorInside !== undefined && typeof s.anchorInside !== 'boolean') ||
      !strings(s.headers) ||
      !Array.isArray(s.expectations) ||
      !s.expectations.length
    )
      fail();
    ids.add(s.id);
    for (const e of s.expectations) {
      if (
        ++count > maxExpectations ||
        !object(e) ||
        !str(e.id) ||
        !e.id.trim() ||
        ids.has(e.id) ||
        (e.kind !== 'text' && e.kind !== 'row' && e.kind !== 'link') ||
        !str(e.text) ||
        !e.text.trim() ||
        (e.excluded !== undefined && (!str(e.excluded) || !e.excluded.trim())) ||
        (e.role !== undefined && (e.role !== 'table-header' || e.kind !== 'text')) ||
        (e.cells !== undefined && (!strings(e.cells) || e.kind !== 'row')) ||
        (e.href !== undefined && (!str(e.href) || e.kind !== 'link')) ||
        (e.internalTarget !== undefined &&
          (e.kind !== 'link' ||
            !str(e.href) ||
            !e.href.startsWith('#') ||
            !internalTarget(e.internalTarget))) ||
        (e.kind === 'row' && (!strings(e.cells) || !e.cells.length)) ||
        (e.kind === 'link' && (!str(e.href) || !e.href))
      )
        fail();
      ids.add(e.id);
    }
  }
  if (count + repeatedHeaderSize(value.repeatedTableHeaders, value.sections) > maxExpectations)
    fail();
  return structuredClone(value) as unknown as Manifest;
}
