import { AsyncLocalStorage } from 'node:async_hooks';
import { subscribe, unsubscribe } from 'node:diagnostics_channel';
import {
  getDocument,
  isValidExplicitDest,
  type PageViewport,
  type PDFDocumentProxy,
  type PDFPageProxy,
} from 'pdfjs-dist/legacy/build/pdf.mjs';
import { bookmarkKey } from '../core/normalize.ts';
import type {
  BookmarkExpectation,
  Box,
  PdfDestination,
  PdfIndex,
  VisualExpectation,
} from '../core/types.ts';
import { maxVisualDimension, rasterBounds } from '../core/visual.ts';
import { maxVisualPagePixels, maxVisualRenderMs } from './limits.ts';
import { pdfResources } from './pdf-resources.ts';

async function resolveDestination(
  doc: PDFDocumentProxy,
  dest: string | unknown[],
  pageOnly = false,
): Promise<PdfDestination> {
  const observed: PdfDestination = typeof dest === 'string' ? { name: dest } : {};
  try {
    const explicit = typeof dest === 'string' ? await doc.getDestination(dest) : dest;
    if (!Array.isArray(explicit) || !isValidExplicitDest(explicit)) return observed;
    const [ref, mode, first, second] = explicit;
    observed.type = mode.name;
    const page = typeof ref === 'number' ? ref + 1 : (await doc.getPageIndex(ref)) + 1;
    if (page < 1 || page > doc.numPages) return observed;
    if (pageOnly && typeof ref !== 'number') {
      // getPageIndex can return zero for a detached /Page with no /Parent.
      const actual = (await doc.getPage(page)).ref;
      if (!actual || actual.num !== ref.num || actual.gen !== ref.gen) return observed;
    }
    observed.page = page;
    if (pageOnly) return observed;

    // XYZ supplies left/top, while FitH and FitBH only specify a usable top.
    // Other fit modes are page-level evidence for this check.
    const horizontalFit = mode.name === 'FitH' || mode.name === 'FitBH';
    if (mode.name !== 'XYZ' && !horizontalFit) return observed;
    const x = horizontalFit ? undefined : first;
    const y = horizontalFit ? first : second;
    const viewport = (await doc.getPage(page)).getViewport({ scale: 1 });
    const [, b, , d] = viewport.transform;
    // On a quarter-turned page the vertical position depends on PDF x instead of PDF y.
    if ((b && !Number.isFinite(x)) || (d && (!Number.isFinite(y) || (horizontalFit && y < 0))))
      return observed;
    const [, top] = viewport.convertToViewportPoint(b ? x : 0, d ? y : 0);
    if (top >= 0 && top <= viewport.height) observed.y = top;
  } catch {
    // A broken page reference or name leaves this destination unresolved.
  }
  return observed;
}

const outlineContext = new AsyncLocalStorage<PDFDocumentProxy>();

async function readOutline(doc: PDFDocumentProxy) {
  // PDF.js can catch an outline error and return the same null as for an absent
  // outline. Observe only this document's warning, without replacing console.warn.
  let failed = false;
  const onWarning = (args: unknown) => {
    if (
      outlineContext.getStore() === doc &&
      Array.isArray(args) &&
      args[0] === 'Warning: Unable to read document outline.'
    )
      failed = true;
  };
  subscribe('console.warn', onWarning);
  try {
    const outline = await outlineContext.run(doc, () => doc.getOutline());
    return failed ? null : (outline ?? []);
  } finally {
    unsubscribe('console.warn', onWarning);
  }
}

async function readBookmarks(doc: PDFDocumentProxy, expected: BookmarkExpectation[]) {
  const matches = new Map<string, (number | undefined)[]>();
  const depths = new Set<number>();
  for (const { path } of expected) {
    matches.set(bookmarkKey(path), []);
    depths.add(path.length);
  }
  const maxDepth = Math.max(...depths);
  try {
    const outline = await readOutline(doc);
    if (!outline) return null;
    const stack = [{ items: outline, parent: [] as string[] }];
    for (let level = stack.pop(); level; level = stack.pop()) {
      for (const { title, dest, items: children } of level.items) {
        const path = [...level.parent, title];
        if (children.length && path.length < maxDepth)
          stack.push({ items: children, parent: path });
        if (!depths.has(path.length)) continue;
        const pages = matches.get(bookmarkKey(path));
        if (pages)
          pages.push(dest === null ? undefined : (await resolveDestination(doc, dest, true)).page);
      }
    }
    return matches;
  } catch {
    // A partial traversal cannot establish either absence or uniqueness.
    return null;
  }
}

// Reuse the canvas factory bundled with PDF.js for previews and visual checks.
interface PdfCanvas {
  canvas: HTMLCanvasElement & { toBuffer(type: 'image/png'): Buffer };
  context: CanvasRenderingContext2D;
}
const resourceError = (failures: Set<string>) =>
  `PDF runtime resource unavailable: ${[...failures].join(', ')}. Processing is incomplete.`;

async function renderPage<T>(
  doc: PDFDocumentProxy,
  page: PDFPageProxy,
  viewport: PageViewport,
  read: (canvas: PdfCanvas) => T,
  { background, bounded }: { background?: string; bounded: boolean },
): Promise<T> {
  const factory = doc.canvasFactory as {
    create(width: number, height: number): PdfCanvas;
    destroy(canvas: PdfCanvas): void;
  };
  const canvas = factory.create(Math.ceil(viewport.width), Math.ceil(viewport.height));
  try {
    const task = page.render({
      canvas: canvas.canvas,
      canvasContext: canvas.context,
      viewport,
      background,
    });
    let timedOut = false;
    const deadline = bounded
      ? setTimeout(() => {
          timedOut = true;
          task.cancel();
        }, maxVisualRenderMs)
      : undefined;
    try {
      await task.promise;
    } catch (error) {
      if (timedOut)
        throw new Error(`PDF.js rendering exceeded ${maxVisualRenderMs / 1000} seconds`);
      throw error;
    } finally {
      clearTimeout(deadline);
    }
    return read(canvas);
  } finally {
    factory.destroy(canvas);
  }
}

export type VisualRender = { pixels: ImageData } | { error: string };

async function renderVisualRegion(
  doc: PDFDocumentProxy,
  page: PDFPageProxy,
  viewport: PageViewport,
  region: Box,
): Promise<VisualRender> {
  const width = Math.ceil(viewport.width);
  const height = Math.ceil(viewport.height);
  if (
    !(width > 0 && height > 0) ||
    width > maxVisualDimension ||
    height > maxVisualDimension ||
    width * height > maxVisualPagePixels
  )
    return { error: 'The PDF page raster is outside the visual rendering limits.' };
  if (region.x + region.width > viewport.width || region.y + region.height > viewport.height)
    return { error: 'The visual region extends outside the PDF page viewport.' };
  const crop = rasterBounds(region);
  try {
    const pixels = await renderPage(
      doc,
      page,
      viewport,
      ({ context }) => context.getImageData(crop.x, crop.y, crop.width, crop.height),
      { background: '#ffffff', bounded: true },
    );
    return { pixels };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { error: `Could not render the visual region (${message}).` };
  }
}

export interface PdfAnalysis {
  index: PdfIndex;
  images: string[];
  visual?: VisualRender;
}
export async function analyzePdf(
  bytes: Uint8Array,
  {
    resourceRoot,
    bookmarks,
    visual,
    stopAfterVisual = false,
  }: {
    resourceRoot?: URL;
    bookmarks?: BookmarkExpectation[];
    visual?: VisualExpectation;
    stopAfterVisual?: boolean;
  } = {},
): Promise<PdfAnalysis> {
  const index: PdfIndex = { pages: [], tokens: [], links: [], warnings: [] };
  if (bookmarks?.length) index.bookmarks = null;
  const linkAnnotationPages: number[] = [];
  index.linkAnnotationPages = linkAnnotationPages;
  const namedDestinations = new Map<string, PdfDestination>();
  const images: string[] = [];
  let visualRender: VisualRender | undefined;
  let doc: PDFDocumentProxy | undefined;
  const resources = pdfResources(resourceRoot);
  const task = getDocument({
    data: new Uint8Array(bytes),
    ...resources.options,
    stopAtErrors: true,
  });
  task.onPassword = () => task.destroy();
  try {
    doc = await task.promise;
    index.pageCount = doc.numPages;
    if (bookmarks?.length) index.bookmarks = await readBookmarks(doc, bookmarks);
    if (doc.numPages > 100) throw new Error('v0.1 supports up to 100 PDF pages.');
    const lastPage = stopAfterVisual && visual && visual.page > doc.numPages ? 0 : doc.numPages;
    for (let n = 1; n <= lastPage; n++) {
      const page = await doc.getPage(n);
      const viewport = page.getViewport({ scale: 1 });
      const rect = (r: number[]): Box => {
        const [a, b, c, d, e, f] = viewport.transform;
        const [x1, y1, x2, y2] = [
          a * r[0] + c * r[1] + e,
          b * r[0] + d * r[1] + f,
          a * r[2] + c * r[3] + e,
          b * r[2] + d * r[3] + f,
        ];
        return {
          x: Math.min(x1, x2),
          y: Math.min(y1, y2),
          width: Math.abs(x2 - x1),
          height: Math.abs(y2 - y1),
        };
      };
      const content = await page.getTextContent();
      const pageText: string[] = [];
      for (const item of content.items) {
        if (!('str' in item) || !item.str.trim()) continue;
        const [a, b, , , x, y] = item.transform;
        if (Math.abs(b) > 0.1 || a < 0 || item.dir === 'ttb')
          index.warnings.push(`Page ${n}: rotated/vertical text needs manual inspection.`);
        index.tokens.push({
          page: n,
          text: item.str,
          lineEnd: item.hasEOL,
          box: rect([x, y, x + item.width, y + Math.max(item.height, 1)]),
        });
        pageText.push(item.str);
      }
      index.pages.push({
        number: n,
        width: viewport.width,
        height: viewport.height,
        text: pageText.join(' '),
      });
      let linkRectanglesComplete = true;
      for (const annotation of await page.getAnnotations({ intent: 'display' })) {
        if (annotation.subtype !== 'Link') continue;
        if (
          !Array.isArray(annotation.rect) ||
          annotation.rect.length !== 4 ||
          !annotation.rect.every(Number.isFinite)
        ) {
          linkRectanglesComplete = false;
          continue;
        }
        const box = rect(annotation.rect);
        if (!box.width || !box.height) linkRectanglesComplete = false;
        const dest: unknown = annotation.dest;
        let destination: PdfDestination | undefined;
        if (typeof dest === 'string') {
          destination = namedDestinations.get(dest) ?? (await resolveDestination(doc, dest));
          namedDestinations.set(dest, destination);
        } else if (Array.isArray(dest)) {
          destination = await resolveDestination(doc, dest);
        }
        const hitBoxes: Box[] = [];
        if (annotation.quadPoints instanceof Float32Array) {
          const quad = annotation.quadPoints;
          for (let i = 0; i < quad.length; i += 8)
            hitBoxes.push(rect([quad[i], quad[i + 1], quad[i + 6], quad[i + 7]]));
        }
        index.links.push({
          page: n,
          box,
          href: typeof annotation.url === 'string' ? annotation.url : undefined,
          destination,
          hitBoxes: hitBoxes.length ? hitBoxes : undefined,
        });
      }
      if (linkRectanglesComplete) linkAnnotationPages.push(n);
      if (visual?.page === n) {
        visualRender = await renderVisualRegion(doc, page, viewport, visual.region);
        // A resource failure can leave PDF.js with fallback glyphs or missing image data.
        if ('pixels' in visualRender && resources.failures.size)
          visualRender = { error: resourceError(resources.failures) };
        // Reference creation follows check's analysis order through the selected crop.
        if (stopAfterVisual) break;
      }
      try {
        const areaScale = Math.sqrt(2_000_000 / (viewport.width * viewport.height));
        const scale = visual
          ? Math.min(
              1.25,
              areaScale,
              maxVisualDimension / Math.max(viewport.width, viewport.height),
            )
          : Math.min(1.25, areaScale);
        images.push(
          await renderPage(
            doc,
            page,
            page.getViewport({ scale }),
            ({ canvas }) =>
              `data:image/png;base64,${canvas.toBuffer('image/png').toString('base64')}`,
            { bounded: !!visual },
          ),
        );
      } catch {
        images.push('');
        index.warnings.push(`Page ${n}: preview could not be rendered.`);
      }
      page.cleanup();
    }
    if (index.warnings.some((w) => w.includes('rotated/vertical')))
      index.error =
        'Rotated or vertical text is not reliably mapped by v0.1. Inspect this PDF manually.';
  } catch (error) {
    index.error = `Cannot read PDF: ${error instanceof Error ? error.message : 'unknown PDF error'}`;
  } finally {
    await task.destroy();
  }
  if (resources.failures.size) index.error = resourceError(resources.failures);
  if (visual && !visualRender)
    visualRender = {
      error:
        index.pageCount !== undefined && visual.page > index.pageCount
          ? 'The selected physical page is missing from the PDF.'
          : (index.error ?? 'The PDF page could not be opened for visual rendering.'),
    };
  return { index, images, visual: visualRender };
}
