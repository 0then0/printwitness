import { normalize } from './normalize.ts';
import type { Evidence, Finding, PdfIndex, Section, TableHeaderFinding } from './types.ts';

export const headerCliOnlyReason = 'Use the CLI check command to verify repeated table headers.';

interface HeaderHit {
  items: Evidence[];
  standalone: boolean;
}

const usable = ({ box }: Evidence) =>
  [box.x, box.y, box.width, box.height].every(Number.isFinite) && box.width > 0 && box.height > 0;

// A positioned cell may be painted after the body. Geometry can rule out
// confident absence, but cannot by itself establish the reading order.
export function reorderedHeaders(items: Evidence[], label: string) {
  const lines = new Map<number, Evidence[]>();
  const ordered = items
    .map((item, index) => ({ item, index }))
    .sort((a, b) => a.item.page - b.item.page || a.item.box.y - b.item.box.y);
  for (let i = 0; i < ordered.length; ) {
    const { page, box } = ordered[i].item;
    let end = i + 1;
    while (
      end < ordered.length &&
      ordered[end].item.page === page &&
      ordered[end].item.box.y - box.y < 2
    )
      end++;
    const line = ordered.slice(i, end).sort((a, b) => a.item.box.x - b.item.box.x);
    if (
      line.some(({ index }, j) => index !== line[0].index + j) &&
      normalize(line.map(({ item }) => item.text).join(' ')) === label
    )
      lines.set(
        page,
        line.map(({ item }) => item),
      );
    i = end;
  }
  return lines;
}

// The frozen header has no cell delimiters. Compare where column gaps
// divide the same normalized text, independent of PDF item fragmentation.
function headerPartition({ items, standalone }: HeaderHit, columns: number) {
  if (!standalone || !items.length) return;
  const breaks: number[] = [];
  let length = 0;
  for (const [i, item] of items.entries()) {
    if (!usable(item) || item.page !== items[0].page || Math.abs(item.box.y - items[0].box.y) >= 2)
      return;
    const previous = items[i - 1]?.box;
    if (previous) {
      const gap = item.box.x - previous.x - previous.width;
      if (gap < -2) return;
      if (gap > Math.max(3, item.box.height * 0.5)) breaks.push(length);
    }
    length += normalize(item.text).replaceAll(' ', '').length;
  }
  if (breaks.length + 1 === columns) return breaks.join(',');
}

interface TableContext {
  pdf: PdfIndex;
  rows: Finding[];
  reordered: Map<number, Evidence[]>;
  certain: boolean;
  desktop: boolean;
  uniqueId(base: string): string;
  locateHeader(): HeaderHit[];
  competingPages(label: string, count: number): number[];
}

export function tableHeaderFindings(
  section: Section,
  headerId: string,
  { pdf, rows, reordered, certain, desktop, uniqueId, locateHeader, competingPages }: TableContext,
): TableHeaderFinding[] {
  const expected = section.headers[0];
  const result = (
    status: TableHeaderFinding['status'],
    reason: string,
    page: number | null = null,
    evidence: Evidence[] = [],
  ): TableHeaderFinding => ({
    kind: 'table-header-page',
    id: uniqueId(`table-header-${headerId}-${page ?? 'review'}`),
    sectionId: section.id,
    section: section.title || section.selector || section.id,
    headerId,
    expected,
    page,
    status,
    reason,
    evidence,
  });
  const review = (reason: string) => [result('manual', reason)];
  if (desktop) return [result('unverifiable', headerCliOnlyReason)];
  if (pdf.error && pdf.pageCount === undefined) return [result('unverifiable', pdf.error)];
  if (pdf.error) return review(pdf.error);
  if (!pdf.pages.some((p) => normalize(p.text)))
    return review('No usable text layer is available to locate table rows.');
  if (!certain) return review('The table section boundaries could not be established.');
  const label = normalize(expected);
  let columns: number | undefined;
  let inTable = false;
  let collision = false;
  for (const entry of section.expectations) {
    if (entry.id === headerId) inTable = true;
    else if (entry.kind !== 'link' && normalize(entry.text) === label) collision = true;
    else if (entry.kind === 'text') inTable = false;
    else if (entry.kind === 'row') {
      columns ??= entry.cells?.length;
      if (!inTable || entry.cells?.length !== columns)
        return review('The rows cannot be assigned to a single table with consistent columns.');
    }
  }

  // A greedy match establishes multiplicity, but surplus copies leave the
  // physical location of an otherwise complete record uncertain.
  const counts = new Map<string, number>();
  for (const row of rows) {
    const label = normalize(row.expected);
    counts.set(label, (counts.get(label) ?? 0) + 1);
  }
  const ambiguousPages = new Map<number, string>();
  const competing = new Set<string>();
  for (const [label, count] of counts) {
    const pages = competingPages(label, count);
    if (pages.length) competing.add(label);
    for (const page of pages)
      ambiguousPages.set(page, 'Multiple matches prevent a unique page assignment for a data row.');
  }
  const firstRows = new Map<number, Evidence[]>();
  for (const row of rows) {
    if (competing.has(normalize(row.expected))) continue;
    const items = row.evidence;
    if (row.status !== 'found' || !items.every(usable)) {
      if (row.status === 'manual' || row.status === 'found') {
        const pages = new Set(items.map((item) => item.page));
        for (const page of pages)
          ambiguousPages.set(
            page,
            pages.size > 1
              ? 'A data row has text on multiple pages. Check for a split row.'
              : 'A data row cannot be positioned reliably on this page.',
          );
      }
      continue;
    }
    const { page, box } = items[0];
    const previous = firstRows.get(page);
    if (!previous || box.y < previous[0].box.y) firstRows.set(page, items);
  }
  const findings: TableHeaderFinding[] = [];
  const incomplete =
    pdf.pages.length !== pdf.pageCount || pdf.pages.some((p) => !normalize(p.text));
  if (!columns || (!firstRows.size && !ambiguousPages.size))
    return review(
      incomplete
        ? 'Incomplete text extraction prevents confirmation of any table rows.'
        : 'No data row could be confirmed for this table.',
    );
  const hits = locateHeader();
  const partitions = new Set(
    hits
      .filter((hit) => firstRows.has(hit.items[0]?.page))
      .map((hit) => headerPartition(hit, columns))
      .filter((partition) => partition !== undefined),
  );
  const pages = new Set([...firstRows.keys(), ...ambiguousPages.keys()]);
  for (const page of [...pages].sort((a, b) => a - b)) {
    const row = firstRows.get(page);
    const ambiguity = ambiguousPages.get(page);
    if (!row) {
      findings.push(
        result('manual', ambiguity ?? 'No confirmed data row on this page.', page, row),
      );
      continue;
    }
    if (!normalize(pdf.pages.find((p) => p.number === page)?.text ?? '')) {
      findings.push(result('manual', 'Text extraction on this page is incomplete.', page, row));
      continue;
    }
    const candidates = hits.filter((hit) => hit.items.some((item) => item.page === page));
    const line = reordered.get(page);
    if (line) {
      findings.push(
        result('manual', 'The header coordinates conflict with PDF text extraction order.', page, [
          ...line,
          ...row,
        ]),
      );
      continue;
    }
    if (!candidates.length) {
      findings.push(
        result('mismatch', 'The expected table header is missing on this data page.', page, row),
      );
      continue;
    }
    const evidence = [...candidates[0].items.filter((item) => item.page === page), ...row];
    const top = Math.min(...row.map(({ box }) => box.y));
    const bottom = Math.max(...row.map(({ box }) => box.y + box.height));
    const clear = candidates.every((hit) => headerPartition(hit, columns) !== undefined);
    if (collision)
      findings.push(
        result(
          'manual',
          'A separate row or text is indistinguishable from the table header.',
          page,
          evidence,
        ),
      );
    else if (clear && candidates.every((hit) => hit.items.every(({ box }) => box.y >= bottom)))
      findings.push(
        result('mismatch', 'The table header is below the first data row.', page, evidence),
      );
    else if (ambiguity) findings.push(result('manual', ambiguity, page, evidence));
    else if (partitions.size > 1)
      findings.push(
        result(
          'manual',
          'Column labels are grouped differently across table pages.',
          page,
          evidence,
        ),
      );
    else if (
      clear &&
      candidates.length === 1 &&
      candidates[0].items.every(({ box }) => box.y + box.height <= top)
    )
      findings.push(
        result('found', 'The table header is above the first data row.', page, evidence),
      );
    else
      findings.push(
        result(
          'manual',
          'The header columns or their position relative to the first data row are ambiguous.',
          page,
          evidence,
        ),
      );
  }
  if (incomplete)
    findings.push(result('manual', 'Incomplete text extraction may hide additional table pages.'));
  return findings;
}
