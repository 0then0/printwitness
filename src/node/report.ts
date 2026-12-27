import { headerCliOnlyReason } from '../core/table-headers.ts';
import type { Report } from '../core/types.ts';
import { visualCliOnlyReason } from '../core/visual.ts';
import {
  defaultLocale,
  destinationLabel,
  diagnostic,
  findingSection,
  kindLabel,
  type Locale,
  paginationLabels,
  statusLabel,
  translator,
} from '../i18n/index.ts';

const escapeHtml = (value: string) =>
  value.replace(
    /[&<>"']/g,
    (char) =>
      ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char] ?? char,
  );
export function reportHtml(
  report: Report,
  images: string[],
  locale: Locale = defaultLocale,
  visualDiff?: Buffer,
): string {
  const t = translator(locale);
  const total = report.pdf.pageCount ?? (report.pdf.pages.length || '—');
  const findings = report.findings
    .map((f, index) => {
      const location = f.kind === 'bookmark-page' || f.kind === 'heading-page';
      const page =
        f.kind === 'bookmark-page'
          ? f.actualPages.length === 1
            ? f.actualPages[0]
            : undefined
          : f.kind === 'table-header-page'
            ? f.page
            : f.evidence[0]?.page;
      const id = `data-finding="${escapeHtml(f.id)}"`;
      const link = (label: string) =>
        page && page <= report.pdf.pages.length
          ? `<a href="#page-${page}" ${id}>${label}</a>`
          : `<span ${id}>${label}</span>`;
      const pagination = paginationLabels(locale, f);
      const expected = f.kind === 'page-count' ? '' : `<p>${escapeHtml(f.expected)}</p>`;
      const target = pagination
        ? `<p class="comparison"><span>${escapeHtml(pagination.expected)}</span>${link(escapeHtml(pagination.actual))}</p>`
        : f.internalTarget
          ? `<p>${escapeHtml(t('expectedHeading'))}: ${escapeHtml(f.internalTarget.heading ?? t('unresolved'))} <code>${escapeHtml(f.href ?? '')}</code><br>${escapeHtml(t('actualDestination'))}: ${escapeHtml(destinationLabel(locale, f.actualDestination, f.actualHref))}</p>`
          : f.href
            ? `<p>${escapeHtml(t('expectedUrl'))}: <code>${escapeHtml(f.href)}</code><br>${escapeHtml(t('actualUrl'))}: <code>${escapeHtml(f.actualHref ?? t('unresolved'))}</code></p>`
            : '';
      const diff =
        f.kind === 'visual-region' && f.diffFile && visualDiff
          ? `<p><img class="visual-diff" alt="Differing pixels in red" src="data:image/png;base64,${visualDiff.toString('base64')}"></p>`
          : '';
      const status = f.excluded
        ? t('excluded')
        : statusLabel(
            locale,
            f.status,
            f.kind === 'page-count' || f.kind === 'bookmark-page' || f.kind === 'visual-region',
          );
      const reason =
        (f.kind === 'visual-region' && f.reason !== visualCliOnlyReason) ||
        (f.kind === 'table-header-page' && f.reason !== headerCliOnlyReason)
          ? f.reason
          : diagnostic(locale, f.reason);
      const section = location ? '' : `${escapeHtml(findingSection(locale, f))} · `;
      const pageLabel =
        f.kind === 'table-header-page' && page ? ` · ${escapeHtml(t('pdfPage', { page }))}` : '';
      const label = `<strong>${escapeHtml(status)}</strong> · ${section}${escapeHtml(kindLabel(locale, f.kind))}${pageLabel}`;
      return `<li class="${f.status}" id="check-${index}" tabindex="-1"><div class="label">${pagination ? label : link(label)}</div>${expected}${target}<small>${escapeHtml(reason)}</small>${diff}</li>`;
    })
    .join('');
  const pages = report.pdf.pages
    .map(
      (p, i) =>
        `<figure id="page-${p.number}"><figcaption>${escapeHtml(t('pageOf', { page: p.number, total }))}</figcaption><div class="page" style="aspect-ratio:${p.width}/${p.height}">${images[i] ? `<img alt="${escapeHtml(t('pdfPage', { page: p.number }))}" src="${images[i]}">` : `<p>${escapeHtml(t('previewUnavailable'))}</p>`}<svg viewBox="0 0 ${p.width} ${p.height}" role="img" aria-label="${escapeHtml(t('evidenceLabel'))}">${report.findings.flatMap((f) => f.evidence.filter((e) => e.page === p.number).map((e) => `<rect data-evidence="${escapeHtml(f.id)}" x="${e.box.x}" y="${e.box.y}" width="${e.box.width}" height="${e.box.height}"/>`)).join('')}</svg></div></figure>`,
    )
    .join('');
  const date = new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeStyle: 'short' }).format(
    new Date(report.createdAt),
  );
  const status = statusLabel(
    locale,
    report.status,
    report.manifest.pagination?.pageCount !== undefined ||
      !!report.manifest.bookmarks ||
      report.manifest.visual !== undefined,
  );
  const firstIssue = report.findings.findIndex(
    (f) => !f.excluded && f.status === report.status && f.status !== 'found',
  );
  const verdict =
    firstIssue < 0
      ? escapeHtml(status)
      : `<a href="#check-${firstIssue}">${escapeHtml(status)} ↓</a>`;
  return `<!doctype html><html lang="${locale}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'; script-src 'unsafe-inline'; base-uri 'none'; form-action 'none'"><title>${escapeHtml(t('reportTitle'))}</title><style>
  *{box-sizing:border-box}
  body{--gutter:clamp(16px,2.5vw,36px);font:15px/1.5 system-ui;margin:0;color:#262626;background:#e6e4e0;overflow-wrap:anywhere}
  header,main{max-width:1390px;margin:auto;padding:20px var(--gutter)}
  header{border-bottom:1px solid #c8c4bc}
  .title,.meta,figcaption{display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:4px 16px}
  h1{font:400 clamp(27px,3vw,38px)/1.15 Georgia,serif;letter-spacing:-.035em;margin:0}
  .meta{font-size:14px;margin:10px 0 6px}
  header p{font-size:14px;margin:6px 0 0;color:#53514c}
  details{font-size:14px}
  summary{width:fit-content;cursor:pointer;padding:3px 0}
  code{font-size:.92em}
  main{display:grid;grid-template-columns:minmax(320px,34%) minmax(0,1fr);gap:var(--gutter);align-items:start}
  ul{list-style:none;padding:0;margin:0;min-width:0}
  li{background:white;border:1px solid #d2cec6;border-left:4px solid var(--accent);border-radius:8px;padding:14px 16px;margin-bottom:10px;scroll-margin:6px}
  .mismatch{--accent:#9c302a}.found{--accent:#366045}.manual{--accent:#795410}.unverifiable{--accent:#585550}
  strong{color:var(--accent)}
  .label{font-size:14px;color:#53514c}
  li p{margin:6px 0;white-space:pre-wrap}
  .label+p:not(.comparison){font-size:16px;font-weight:600}
  .comparison{display:flex;flex-wrap:wrap;gap:4px 18px;font-variant-numeric:tabular-nums;font-size:14px}
  .comparison>*{padding:3px 0}
  .comparison [data-finding]{font-weight:600;color:var(--accent)}
  small{display:block;color:#57554f;font-size:14px}
  a{color:inherit;text-underline-offset:3px}
  a:hover,summary:hover{text-decoration:underline;text-decoration-thickness:2px}
  a:focus-visible,summary:focus-visible,li:target{outline:2px solid #36597a;outline-offset:2px}
  figure{margin:0 auto 24px;max-width:850px;scroll-margin-top:12px}
  figcaption{font-size:14px;font-weight:600;margin-bottom:8px}
  .page{background:white;position:relative;border:1px solid #c5c1b9}
  .page img,.page svg{position:absolute;inset:0;width:100%;height:100%}
  .page svg{pointer-events:none}
  rect{display:none;fill:#dbc77c;fill-opacity:.35;stroke:#80601f;stroke-width:.6}
  rect.active{display:block}
  .visual-diff{display:block;max-width:100%;height:auto;border:1px solid #d8d5cf}
  @media screen and (min-width:751px){ul{position:sticky;top:12px;max-height:calc(100dvh - 24px);overflow-y:auto;padding:4px;margin:-4px}}
  @media(max-width:750px){main{grid-template-columns:minmax(0,1fr)}header,main{padding:14px}li{padding:12px}}
  @media print{main{display:block}li{break-inside:avoid}figure{break-before:page}rect,#back,summary{display:none}details::details-content{content-visibility:visible}}
  </style></head><body>
  <header>
    <div class="title"><h1>PrintWitness</h1><strong class="${report.status}">${verdict}</strong></div>
    <div class="meta"><span>${escapeHtml(report.pdf.name)} · ${escapeHtml(t('pageCount', { count: total }))}</span><span>${escapeHtml(date)}</span></div>
    <details><summary>${escapeHtml(t('technicalDetails'))}</summary>
      <p>${escapeHtml(t('pdfHash'))}: <code>${escapeHtml(report.pdf.sha256)}</code><br>${escapeHtml(t('sourceHash'))}: <code>${escapeHtml(report.manifest.source.sha256)}</code></p>
    </details>
    ${report.warnings.map((w) => `<p>${escapeHtml(diagnostic(locale, w))}</p>`).join('')}
  </header>
  <main><ul aria-label="${escapeHtml(t('checks'))}">${findings}</ul>
    <section id="pages" aria-label="${escapeHtml(t('pdfViewer'))}">${pages || `<p>${escapeHtml(t('noReadablePages'))}</p>`}</section>
  </main>
  <a hidden id="back">↑ ${escapeHtml(t('checks'))}</a>
  <script>
    document.querySelector('ul').addEventListener('click', event => {
      const a = event.target.closest('a[data-finding]');
      if (!a) return;
      document.querySelectorAll('[data-evidence]').forEach(r => r.classList.toggle('active', r.dataset.evidence === a.dataset.finding));
      const back = document.getElementById('back');
      back.href = '#' + a.closest('li').id;
      document.querySelector(a.hash + ' figcaption').append(back);
      back.hidden = false;
    });
  </script></body></html>`;
}
