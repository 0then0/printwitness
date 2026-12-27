import { bookmarkKey } from './normalize.ts';
import type { BookmarkFinding, Manifest, PaginationFinding, PdfIndex } from './types.ts';

export function findingIds(manifest: Manifest) {
  const ids = new Set(manifest.sections.flatMap((s) => [s.id, ...s.expectations.map((e) => e.id)]));
  return (base: string) => {
    let id = base;
    for (let suffix = 2; ids.has(id); suffix++) id = `${base}-${suffix}`;
    ids.add(id);
    return id;
  };
}

/** Build the same entries for a frozen checklist and for the report. */
export function paginationFindings(manifest: Manifest): PaginationFinding[] {
  if (!manifest.pagination) return [];
  const uniqueId = findingIds(manifest);
  const sectionId = uniqueId('pagination');
  const entry = (key: string, expected: string) => ({
    id: uniqueId(`${sectionId}-${key}`),
    sectionId,
    section: 'Pagination',
    expected,
    status: 'unverifiable' as const,
    reason: '',
    evidence: [],
  });
  const { pageCount, headings = [] } = manifest.pagination;
  const findings: PaginationFinding[] = [];
  if (pageCount !== undefined)
    findings.push({
      ...entry('count', String(pageCount)),
      kind: 'page-count',
      expectedPageCount: pageCount,
      actualPageCount: null,
    });
  for (const [i, { text, page }] of headings.entries())
    findings.push({
      ...entry(`heading-${i + 1}`, text),
      kind: 'heading-page',
      expectedPage: page,
      actualPages: [],
    });
  return findings;
}

export function bookmarkFindings(
  manifest: Manifest,
  bookmarks: PdfIndex['bookmarks'],
): BookmarkFinding[] {
  if (!manifest.bookmarks) return [];
  const uniqueId = findingIds(manifest);
  const sectionId = uniqueId('bookmarks');
  return manifest.bookmarks.map(({ path, page }, i) => {
    const matches = bookmarks?.get(bookmarkKey(path)) ?? [];
    const finding: BookmarkFinding = {
      kind: 'bookmark-page',
      id: uniqueId(`${sectionId}-${i + 1}`),
      sectionId,
      section: 'Bookmarks',
      path,
      expected: path
        .map((title) => (/[→"]/.test(title) ? JSON.stringify(title) : title))
        .join(' → '),
      expectedPage: page,
      actualPages: [...new Set(matches.filter((p) => p !== undefined))].sort((a, b) => a - b),
      evidence: [],
      status: 'manual',
      reason: '',
    };
    if (bookmarks === undefined) {
      finding.status = 'unverifiable';
      finding.reason = 'Use the CLI check command to verify PDF bookmarks.';
    } else if (bookmarks === null) {
      finding.reason = 'The PDF outline could not be read.';
    } else if (!matches.length) {
      finding.status = 'mismatch';
      finding.reason = 'The bookmark path is missing from the PDF outline.';
    } else if (matches.length > 1) {
      finding.reason = 'Multiple bookmarks have this full path in the PDF outline.';
    } else if (matches[0] === undefined) {
      finding.reason = 'The bookmark destination page could not be resolved.';
    } else {
      finding.status = matches[0] === page ? 'found' : 'mismatch';
      finding.reason =
        matches[0] === page
          ? 'The bookmark points to the expected PDF page.'
          : 'The bookmark points to a different PDF page.';
    }
    return finding;
  });
}
