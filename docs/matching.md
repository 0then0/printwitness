# Manifest and matching reference

## Portable manifest

`printwitness/1` records expectations before export. It contains no executable source copy. Import validation enforces supported kinds, field types, unique IDs and resource bounds.

A minimal captured section has this shape:

```json
{
  "schema": "printwitness/1",
  "createdAt": "2026-10-24T10:00:00.000Z",
  "source": {
    "name": "document.html",
    "sha256": "<SHA-256 of the serialized ready DOM>",
    "readiness": "signal:PRINTWITNESS_READY; timeout=10000ms"
  },
  "exclusions": [],
  "sections": [
    {
      "id": "s1",
      "selector": "#required",
      "title": "Required",
      "anchor": "Required",
      "before": "Title",
      "after": "Appendix",
      "endContext": "Appendix",
      "startContext": "Title",
      "anchorInside": true,
      "headers": [],
      "expectations": [
        {
          "id": "s1-e1",
          "kind": "text",
          "text": "Approval recorded."
        }
      ]
    }
  ]
}
```

The source hash covers Chromium's serialized DOM after readiness, rather than the original file bytes. Capture time and readiness are provenance, not proof of a source's authenticity. IDs are stable within a captured manifest; recapturing can produce different IDs.

Expectation kinds are `text`, `row` and `link`. A row has a nonempty `cells` array in source order; a link has a nonempty `href`. A table header uses `kind: "text"` and `role: "table-header"`. An optional nonempty `excluded` string records a user-supplied exclusion reason. Source selector exclusions are stored separately in `exclusions`.

An internal link also records `internalTarget` with its decoded `fragment` and the source `heading` text when available. An `issue` records a missing fragment, duplicate element ID, non-heading element, unavailable text or ambiguous heading text. `labelInHeading` preserves a link label that is itself part of a heading. The optional manifest-level `headingTexts` list supplies other heading labels for same-page comparison, including headings outside the selected sections. These fields are additive in `printwitness/1`. Older manifests are still readable and can be recaptured to acquire internal-link expectations.

## Pagination expectations

Add the optional top-level `pagination` object to a saved `printwitness/1` manifest before checking the PDF. Enter the expected values yourself and keep any existing section expectations you want to check. For a pagination-only manifest, set `sections` to `[]`. The [pagination fixture manifest](../fixtures/pagination/manifest.json) is a complete example.

- `pageCount` is the exact number of physical PDF pages. Omit `headings` for a count-only check.
- `headings` is an array of `{ "text": "Release approval", "page": 2 }` entries. Each `text` must be nonempty after normalization. The same normalized text cannot name different pages. Omit `pageCount` to check only heading locations.

Supply at least one pagination expectation if you include the object. Counts and page numbers must be positive safe integers, and a heading page cannot exceed `pageCount` when that field is present. Page 1 means the first physical PDF page, regardless of printed numbers or PDF page labels. The parser rejects invalid expectations before PDF analysis. Manifests without `pagination` use the existing section checks.

The count comes from PDF.js `numPages` as soon as the PDF opens. Pages with missing or unavailable text still count. Heading checks search the entire PDF for standalone heading text. They share the text and geometry analysis used for internal links, preserve normalized line wraps, and reject matches assembled from separate columns on the same line. One match on the expected page passes. One match elsewhere is a mismatch when extraction supports a confident result. Repeated text, an unlocated heading or incomplete extraction requires manual review. Even one match can be inconclusive when another page has no usable text. An unopened PDF leaves pagination unverifiable.

Use the same [`check` command](usage.md#check-a-finished-pdf-from-the-command-line) with the edited manifest. Pagination checks use the existing status priority and exit codes.

## Repeated table headers

For CLI `check`, add `repeatedTableHeaders` to a saved manifest. This example selects the **Prices** table and its **Product** and **Amount** header. Keep all the original row expectations in your own manifest.

```json
{
  "schema": "printwitness/1",
  "createdAt": "2026-12-26T10:00:00Z",
  "source": { "name": "prices.html", "sha256": "<source hash>", "readiness": "dom" },
  "exclusions": [],
  "sections": [
    {
      "id": "s1",
      "selector": "#prices",
      "title": "Prices",
      "anchor": "Prices",
      "before": null,
      "after": null,
      "startContext": null,
      "endContext": null,
      "anchorInside": true,
      "headers": ["Product Amount"],
      "expectations": [
        { "id": "s1-e1", "kind": "text", "text": "Prices" },
        { "id": "s1-e2", "kind": "text", "text": "All prices in USD." },
        { "id": "s1-e3", "kind": "text", "role": "table-header", "text": "Product Amount" },
        { "id": "s1-e4", "kind": "row", "cells": ["Tea", "10"], "text": "Tea 10" },
        { "id": "s1-e5", "kind": "row", "cells": ["Milk", "20"], "text": "Milk 20" }
      ]
    }
  ],
  "repeatedTableHeaders": [{ "sectionId": "s1", "headerId": "s1-e3" }]
}
```

The optional list must be nonempty. Each section can appear once and must contain row expectations. Its single active `role: "table-header"` expectation must match the sole entry in `headers` after normalization. Each reference counts once toward the manifest limit. Omit the list to keep the default once-per-table check. Desktop checks mark repetition as `unverifiable`.

Use this option only for a section containing one table with one `thead` row. The saved format groups rows by section and stores the header as ordered text. It cannot identify a second headerless table or recover the original cell delimiters. Select separate sections at capture time if necessary.

The CLI uses the established section boundaries and confirmed, non-excluded data rows. On each physical page with those rows, the expected labels must form a standalone line above the topmost row. The section title and introductory text may precede the header. Labels must appear in source order with distinct column gaps consistent with the body column count.

- Missing labels on a fully indexed data page or a header appearing only below the first row produce a `mismatch`.
- Ambiguous boundaries, split or competing row matches, unclear header geometry, or a separate record identical to the header require `manual` review. Header copies cannot replace missing records. The CLI also flags inconsistent column divisions across pages and conflicts between extraction order and text coordinates for review.
- No confirmed rows or incomplete text coverage require review. A confirmed mismatch on a fully analyzed page retains priority. A split or ambiguous row cannot hide a missing header on a page with another independently confirmed row. The ordinary row and header checks remain independent.

## Bookmark expectations

Add a top-level `bookmarks` list to a saved manifest for CLI `check`. The example checks two independent properties of **Results**. The heading must appear on physical page 2, and the bookmark under **Report** must open that page. If a generator drops the outline, the heading can still pass while the bookmark fails.

```json
{
  "schema": "printwitness/1",
  "createdAt": "2026-12-11T00:00:00.000Z",
  "source": {
    "name": "report.html",
    "sha256": "<SHA-256 of the serialized ready DOM>",
    "readiness": "dom"
  },
  "exclusions": [],
  "sections": [],
  "pagination": { "headings": [{ "text": "Results", "page": 2 }] },
  "bookmarks": [{ "path": ["Report", "Results"], "page": 2 }]
}
```

Omit `pagination` for a bookmark-only check. If supplied, `bookmarks` must contain at least one entry. Each `path` lists titles from the root through the target, with 1 to 2,000 levels and up to 100,000 characters per title. Each title must remain nonempty after [text normalization](#text-and-multiplicity). Matching preserves case and level boundaries. A top-level `Results` or `Appendix → Results` cannot satisfy `Report → Results`. The same normalized path cannot specify conflicting pages. Each `page` must be a positive safe integer within `pagination.pageCount` when supplied. Physical pages start at 1.

The CLI reads the PDF outline independently of link annotations and heading text. Named and explicit destinations need only identify a page. Coordinates on that page are irrelevant.

- A unique path pointing to the expected page is `found`. A different known page or a missing path is a `mismatch`.
- A repeated full path requires `manual` review even if one or all destinations point to the expected page. An unresolved destination or a failed outline read also requires `manual` review.
- PDF.js returns `null` for an absent outline. The CLI treats that as an empty tree unless PDF.js reports an outline read failure. A reference to a page object outside the physical page tree also requires manual review.

Only CLI `check` reads bookmarks. Desktop checks mark these expectations as `unverifiable`. Manifests without `bookmarks` skip outline extraction.

## Visual region expectation

Add one optional top-level `visual` object to a `printwitness/1` manifest. Keep any text and pagination expectations you want to check in the same CLI run. Use `"sections": []` if the manifest has no text, row or link expectations.

```json
{
  "visual": {
    "page": 2,
    "region": { "x": 72.25, "y": 144.5, "width": 288, "height": 180 },
    "reference": "references/approval-chart.png"
  }
}
```

`page` is the one-based physical page number. Coordinates are in the PDF.js viewport returned by `getViewport({ scale: 1 })`, which accounts for the page's crop box, rotation and user unit. The origin is at the top left. `x` and `y` must be finite and nonnegative. `width` and `height` must be finite and positive. The entire rectangle must fit in the viewport before rounding. `reference` is a local file path relative to the directory of `--manifest`. Use a relative path such as `references/approval-chart.png`.

Run `create-reference` on a verified PDF to prepare the PNG. Use the same installed PDF.js and Node canvas versions and rendering environment when you run `check`. See the [CLI guide](usage.md#create-a-visual-reference-from-a-verified-pdf).

Both commands render the selected page at viewport scale `1` with PDF.js's default display intent and a white (`#ffffff`) background. The canvas is `ceil(viewport.width) × ceil(viewport.height)` pixels, with one pixel per viewport unit. The crop starts at `floor(x)` and `floor(y)` and ends at the exclusive edges `ceil(x + width)` and `ceil(y + height)`. The example above produces a `289 × 181` PNG. `check` compares all four decoded 8-bit RGBA channels and counts a pixel as different if any channel differs.

The reference PNG may be up to 10 MiB. The page raster and region can be at most 4,096 pixels on either axis. The page raster may contain up to 8,000,000 pixels and the rounded region up to 2,000,000 pixels. Each PDF.js page render has a 30-second deadline when either command uses `visual`. For `check`, file, structural or PNG dimension errors in the reference are configuration errors. A missing page, a region that falls outside the viewport, an oversized page raster or a failed render is unverifiable. The existing overall status priority applies. Desktop checks mark a visual expectation as unverifiable.

## Section context

`anchor`, `before` and `after` record the selected section's heading and neighboring headings. `endContext` records the first following DOM text block, including unselected content before the next heading. `null` means no following DOM content existed at capture. `startContext` records the last preceding DOM text block, or `null` at the document start. `anchorInside` records whether the heading belongs to the selected element. When its heading disappears, a section also needs its preceding DOM boundary; text before the original element cannot replace a lost record.

Matching requires established, ordered boundaries. A repeated, missing or ambiguous boundary produces manual review instead of borrowing text from elsewhere. A missing selected section's end marker can be skipped only if none of that section's active expectations survives before the next established marker. Surviving neighboring boundaries can establish a completely hidden section's absence.

When an internal link label repeats the first block after its selected section, `endContextNext` also records the next block. The pair can distinguish the section boundary from the label. `null` records that the repeated boundary was the last block in the source.

Legacy manifests without `endContext` are accepted for inspection, but do not establish positive matches. Capture again to obtain DOM boundary context. Do not edit boundaries to make a failed check pass.

## Text and multiplicity

NFKC normalization handles composed accents and compatibility ligatures. Whitespace, NBSP, zero-width characters and soft hyphens are normalized. HTML line breaks and whitespace between inline elements are preserved as separators. PDF line wraps are normalized; continuous CJK text can span extraction lines without acquiring spaces. A second search form removes discretionary line-end hyphenation while retaining offsets into the original stream.

Matching preserves case, punctuation and numbers. Word/record boundaries prevent `PW-042` from matching `PW-0420`. Repeated expectations consume separate occurrences within their section. Matches are never counted as evidence of actual visibility.

## Tables and links

A row must match as an ordered record on one baseline and page. Cell boundaries must align with complete extraction items and distinguishable horizontal gaps. A flattened string such as `A B C` cannot establish whether the cells were `["A B", "C"]` or `["A", "B C"]`. Missing cell geometry, empty/merged cells, wrapping, reordering and page splits require manual review. A body record indistinguishable from a repeating header is also ambiguous.

A URL link requires a label and an independently consumed, spatially associated URL annotation. When a label occupies only part of a combined extraction item, its whole-item bounding box cannot establish the correct annotation. An unrelated correct URL cannot satisfy an altered link.

### Internal links

Capture covers ordinary same-document `href="#fragment"` links to a unique HTML `h1`–`h6` element with an `id`. Capture records a source issue when the heading cannot be identified by its text, for example when a different block repeats it. A uniquely located label in the table of contents can repeat the target heading's text. The comparator identifies that label inside its selected section and searches the PDF text layer independently for the heading. PDF bookmarks, actions in other files and JavaScript are outside this check.

PDF.js resolves named destinations to explicit arrays and also reads explicit arrays directly from link annotations. It uses the target page viewport at scale 1 to transform coordinates, including page rotation, crop origin and user unit. Supported destination evidence is:

- `XYZ` supplies vertical position when the explicit left or top operand required by the page transform is present.
- `FitH` and `FitBH` supply vertical position when an explicit usable top operand determines the viewport's vertical coordinate.
- `Fit`, `FitB`, `FitV`, `FitBV` and `FitR` are used as page-only evidence. Missing operands, out-of-page positions and unresolved destinations cannot confirm a position. The name alone carries no location evidence.

The destination must lie within 4 viewport points of the first extracted line's top and agree with just one heading. A missing or repeated PDF heading, a position that cannot identify a unique heading or a destination that establishes only the correct page requires manual review. A different page or a position that identifies a different heading on the same page is a mismatch. A missing annotation is a mismatch only for a unique, contiguous label made of complete text items on a page with a completed annotation scan. Partial or competing annotations require manual review.

## Report contract and limits

`printwitness-report/1` includes the frozen manifest, PDF hash and page metadata, overall status, findings, evidence coordinates and warnings. Evidence uses PDF page coordinates at scale 1 with a top-left origin. The standalone HTML export embeds page images separately; JSON contains page text and evidence, not raster images.

Internal link findings include the label, expected heading, reason and any observed destination in `actualDestination`. The page is one-based and `y` is measured down from the top of the destination page's viewport. The report can retain the raw destination name and fit type even when the location is unresolved. The interface and offline HTML display the observed page and position when available.

The report's `pdf.pageCount` is present when the PDF opens. `pdf.pages` describes the pages that were indexed. A `page-count` finding has `expectedPageCount` and `actualPageCount`, which is `null` when the count is unknown. A `heading-page` finding has the heading text in `expected`, a one-based `expectedPage` and a sorted `actualPages` list of distinct pages detected in the text layer. The list can include candidate pages on a manual result, or be empty when no match could be located. Both findings show the status and reason in JSON and the standalone HTML.

Each `table-header-page` finding identifies the table by `sectionId` and `section`, the header by `headerId` and `expected`, and the one-based physical `page`. A table-wide finding has `page: null` when the issue cannot be assigned to one page. Both reports include the status and reason. When available, evidence highlights the first data row and the header candidate.

A `bookmark-page` finding retains the original `path` array, the display path in `expected`, the one-based `expectedPage` and the sorted, distinct destination pages in `actualPages`. Titles containing `→` or double quotes appear as quoted JSON strings so a literal arrow stays distinguishable from a level boundary. An empty list means no page was established. Duplicate paths can have just one distinct destination and still require review. Both reports include the path, expected and detected pages, status and reason.

A `visual-region` finding includes the one-based `page`, manifest `region` and `differingPixels`. The count is zero for a match and `null` for an unverifiable result. A mismatch includes `diffFile`, the PNG filename relative to the report directory. The mask is the size of the rounded region and marks differing pixels in red and matching pixels in white. The standalone HTML embeds that mask and can highlight the region on the page preview.

The core has no filesystem, browser, React or PDF.js dependency. It operates on a typed extraction index, so extraction confidence remains separate from presentation.

PDF extraction order is not a semantic document tree. Multi-column layouts, repeated headings, rotated/vertical text, nested tables and unusual encodings can prevent reliable verification. Rotated/vertical extraction currently makes the index unverifiable. An empty-text page prevents confident missing-text claims even if that page is legitimately blank.

Capture covers ordinary light-DOM text. CSS pseudo-elements, canvas text, shadow DOM, form control values and text in images are outside the capture model. There is no OCR. No result certifies accessibility, legal compliance, PDF/A conformance or an intact visual layout.
