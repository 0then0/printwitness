# Changelog

Notable user-facing changes are recorded here. Release dates use UTC. Published packages and checksums are available on [GitHub Releases](https://github.com/0then0/PrintWitness/releases).

## [Unreleased]

## [0.8.0] - 2026-12-27

### Added

- CLI `check` can verify [repeated table headers](docs/matching.md#repeated-table-headers) on each physical PDF page with confirmed data rows. JSON and standalone HTML reports identify missing or misplaced column names even when all rows survive.

## [0.7.0] - 2026-12-25

### Added

- CLI `check` now verifies [PDF bookmarks](docs/matching.md#bookmark-expectations) by full outline path and physical destination page. JSON and standalone HTML reports flag missing or misdirected bookmarks even when the heading text stays on the expected page.

### Changed

- Standalone HTML reports link the overall status to the first matching issue and provide a return link from the PDF preview. The compact header keeps file hashes under **Technical details**.

## [0.6.0] - 2026-12-11

### Added

- `create-reference` saves the configured visual region of a verified PDF as a PNG using the same renderer and crop as `check`. It preserves any file already at the reference path. See the [CLI guide](docs/usage.md#create-a-visual-reference-from-a-verified-pdf).

## [0.5.0] - 2026-12-02

### Added

- The CLI can compare one PDF region with a local reference PNG alongside text and pagination checks. A mismatch records the physical page, region and differing pixel count and writes a PNG mask embedded in the standalone HTML report. See the [visual region reference](docs/matching.md#visual-region-expectation).
- A [Russian README](README.ru.md) covers installation, desktop use and CLI checks.

## [0.4.0] - 2026-11-21

### Added

- Optional manifest pagination expectations for an exact physical PDF page count and selected heading locations. JSON and offline HTML reports include the expected and observed values and verdict reasons. A confirmed page count mismatch is reported even when heading checks require manual review. See the [pagination reference](docs/matching.md#pagination-expectations).

### Fixed

- Keep Chromium diagnostic logs in a temporary directory during HTML capture and PDF export on Windows, preserving the desktop installation directory.

## [0.3.0] - 2026-11-21

### Added

- Check same-document links from an HTML table of contents to PDF headings, including destinations on the same page. The interface and CLI reports show the expected heading, observed page and position, and reason for the verdict. Existing manifests remain readable.

## [0.2.0] - 2026-11-08

### Added

- `node src/node/cli.ts check` compares a finished PDF with a saved manifest without the web interface, using the same parser, PDF.js analysis, comparator and standalone report. It writes JSON and HTML reports to a new output directory, supports `--json` for pure machine output, and exits with `0` (all found), `1` (mismatch), `2` (manual or unverifiable) or `3` (invalid arguments, input or output). See the [usage guide](docs/usage.md#check-a-finished-pdf-from-the-command-line).

### Changed

- Redrew the project icon on a consistent grid: matching source and PDF pages, one clean fold, a single marked missing line and lighter strokes that stay legible at small sizes. In dark mode the missing line now stays red instead of turning cyan.
- Added repository editor/Git conventions, community policies, issue forms and a pull request template.
- Refined CI permissions, action pinning, concurrency, artifact scope and desktop build triggers.

## [0.1.2] - 2026-10-31

### Fixed

- Disable Chromium file logging so Windows runtime checks do not create `debug.log` inside the installation.

- Resolve PDF.js CMaps, standard fonts and WASM from the same installed dependency as the PDF engine, including relocated desktop packages and paths containing spaces or Unicode.
- Report failed runtime-resource reads as incomplete, unverifiable processing instead of silently diagnosing a missing text layer. Disable system-font fallback for reproducible local resource use.

### Added

- Original synthetic PDF controls and a predefined `UniJIS-UCS2-H` extraction/comparison regression for 日本語, including isolated missing-resource failures.
- Packaged CMap checks, resource inventory verification and an outgoing-network-blocked extraction pass in the existing desktop smoke test. This verifies a specific horizontal-text path, not complete CJK, OCR, visual or accessibility support.
- Runtime-resource diagnostics in all seven supported languages and external-PDF documentation.

## [0.1.1] - 2026-10-24

### Fixed

- Retry macOS DMG creation up to three times for `Resource busy`, removing partial images and preserving failures for other errors.
- Exclude external lab fixtures from desktop distributions so separately licensed test materials are not shipped without their notices.
- Reject mismatched PDF/report identities before external lab verification or packaging overwrites existing outputs.

### Added

- An isolated, reproducible WeasyPrint #2469 case study with pinned revisions, frozen expectations and independent extraction, rendering and upstream regression checks. The buggy PDF remains `manual` because its section end boundary is missing; the fixed PDF is `found` against the same manifest.
- Regressions for DMG failures, changed or swapped PDFs, stale manifests and desktop fixture contents.

## [0.1.0] - 2026-10-24

### Added

- Local HTML and localhost source capture with CSS selectors, exclusions and bounded readiness.
- Frozen portable manifests and checks for required text, table records and link destinations in generated or existing PDFs.
- Separate found, mismatch, manual-review and unverifiable results with page previews and JSON/standalone HTML reports.
- Seven interface languages and system, light and dark themes.
- Standalone macOS arm64/x64, Windows x64 and Ubuntu 24.04 x64 packages with bundled Node.js and Chromium, native launchers and installer smoke tests.

[Unreleased]: https://github.com/0then0/PrintWitness/compare/v0.8.0...HEAD
[0.8.0]: https://github.com/0then0/PrintWitness/compare/v0.7.0...v0.8.0
[0.7.0]: https://github.com/0then0/PrintWitness/compare/v0.6.0...v0.7.0
[0.6.0]: https://github.com/0then0/PrintWitness/compare/v0.5.0...v0.6.0
[0.5.0]: https://github.com/0then0/PrintWitness/compare/v0.4.0...v0.5.0
[0.4.0]: https://github.com/0then0/PrintWitness/compare/v0.3.0...v0.4.0
[0.3.0]: https://github.com/0then0/PrintWitness/compare/v0.2.0...v0.3.0
[0.2.0]: https://github.com/0then0/PrintWitness/compare/v0.1.2...v0.2.0
[0.1.2]: https://github.com/0then0/PrintWitness/compare/v0.1.1...v0.1.2
[0.1.1]: https://github.com/0then0/PrintWitness/compare/v0.1.0...v0.1.1
[0.1.0]: https://github.com/0then0/PrintWitness/releases/tag/v0.1.0
