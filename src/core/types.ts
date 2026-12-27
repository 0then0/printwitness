export type Status = 'found' | 'mismatch' | 'manual' | 'unverifiable';
export type InternalTargetIssue =
  | 'missing-fragment'
  | 'duplicate-id'
  | 'not-heading'
  | 'heading-text-unavailable'
  | 'ambiguous-heading-text';
export interface InternalTarget {
  fragment: string;
  heading?: string;
  issue?: InternalTargetIssue;
  labelInHeading?: true;
}
export interface Expectation {
  id: string;
  kind: 'text' | 'row' | 'link';
  text: string;
  cells?: string[];
  href?: string;
  internalTarget?: InternalTarget;
  role?: 'table-header';
  excluded?: string;
}
export interface Section {
  id: string;
  selector: string;
  title: string;
  anchor: string;
  before: string | null;
  after: string | null;
  /** First following DOM block, or null only when no following content exists. */
  endContext?: string | null;
  /** Following block or document end, captured when the link label repeats endContext. */
  endContextNext?: string | null;
  /** Last preceding DOM block, or null at the document start. */
  startContext?: string | null;
  anchorInside?: boolean;
  headers: string[];
  expectations: Expectation[];
}
export interface Pagination {
  pageCount?: number;
  headings?: { text: string; page: number }[];
}
export interface BookmarkExpectation {
  path: string[];
  page: number;
}
export interface VisualExpectation {
  page: number;
  region: Box;
  reference: string;
}
export interface Manifest {
  schema: 'printwitness/1';
  createdAt: string;
  source: { name: string; sha256: string; readiness: string };
  exclusions: string[];
  headingTexts?: string[];
  pagination?: Pagination;
  repeatedTableHeaders?: { sectionId: string; headerId: string }[];
  bookmarks?: BookmarkExpectation[];
  visual?: VisualExpectation;
  sections: Section[];
}
export interface Box {
  x: number;
  y: number;
  width: number;
  height: number;
}
export interface PdfToken {
  text: string;
  page: number;
  box: Box;
  lineEnd?: boolean;
}
export interface PdfLink {
  page: number;
  box: Box;
  href?: string;
  destination?: PdfDestination;
  hitBoxes?: Box[];
}
export interface PdfDestination {
  name?: string;
  type?: string;
  page?: number;
  /** Vertical position in the destination page's scale-1 viewport. */
  y?: number;
}
export interface PdfPage {
  number: number;
  width: number;
  height: number;
  text: string;
}
export interface PdfIndex {
  /** Physical page count from the opened PDF, independent of page extraction. */
  pageCount?: number;
  pages: PdfPage[];
  tokens: PdfToken[];
  links: PdfLink[];
  linkAnnotationPages?: number[];
  /** One entry per matching outline item, including unresolved destinations. Null on read failure. */
  bookmarks?: Map<string, (number | undefined)[]> | null;
  warnings: string[];
  error?: string;
}
export interface Evidence {
  page: number;
  box: Box;
  text: string;
}
interface FindingBase {
  id: string;
  sectionId: string;
  section: string;
  expected: string;
  href?: string;
  actualHref?: string;
  internalTarget?: InternalTarget;
  actualDestination?: PdfDestination;
  status: Status;
  reason: string;
  evidence: Evidence[];
  excluded?: string;
}
export type PaginationFinding = FindingBase &
  (
    | { kind: 'page-count'; expectedPageCount: number; actualPageCount: number | null }
    | { kind: 'heading-page'; expectedPage: number; actualPages: number[] }
  );
export interface BookmarkFinding extends FindingBase {
  kind: 'bookmark-page';
  path: string[];
  expectedPage: number;
  actualPages: number[];
}
export interface TableHeaderFinding extends FindingBase {
  kind: 'table-header-page';
  headerId: string;
  page: number | null;
}
export interface VisualFinding extends FindingBase {
  kind: 'visual-region';
  page: number;
  region: Box;
  differingPixels: number | null;
  diffFile?: string;
}
export type Finding =
  | (FindingBase & { kind: Expectation['kind'] })
  | BookmarkFinding
  | PaginationFinding
  | TableHeaderFinding
  | VisualFinding;
export interface Report {
  schema: 'printwitness-report/1';
  createdAt: string;
  manifest: Manifest;
  pdf: { name: string; sha256: string; pageCount?: number; pages: PdfPage[] };
  status: Status;
  findings: Finding[];
  warnings: string[];
}
