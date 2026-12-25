// Preloaded into CLI subprocesses to inject a deterministic fault without product hooks.
//   PW_FAULT=resource-missing  reading the UniJIS-UCS2-H CMap fails with ENOENT
//   PW_FAULT=resource-hang     the same read never completes; PW_MARKER is written first
//   PW_FAULT=html-write        writing the HTML report fails after the JSON report was staged
//   PW_FAULT=no-hard-links     report publication must use copies, with an optional PW_RACE_TARGET
//   PW_FAULT=visual-render     the PDF.js task for the visual crop is cancelled
//   PW_FAULT=outline-error     PDF.js rejects the outline read
//   PW_FAULT=outline-items     synthetic outline over the real link-actions.pdf destinations
//   PW_FAULT=later-preview    record the second page render in PW_MARKER
//   PW_FAULT=reference-write  writing the staged PNG fails after writing a partial file
//   PW_FAULT=reference-race   a concurrent writer claims the reference path at publication
//   PW_FAULT=reference-directory-race  a concurrent writer creates PW_RACE_TARGET before a write fails
import { readFileSync, writeFileSync } from 'node:fs';
import fsp from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { dirname, resolve } from 'node:path';
import type { PDFPageProxy } from 'pdfjs-dist/legacy/build/pdf.mjs';

const fault = process.env.PW_FAULT;
const { copyFile, link, mkdir, readFile, writeFile } = fsp;
const isCMap = (path: unknown) => String(path).endsWith('UniJIS-UCS2-H.bcmap');

fsp.readFile = (async (...args: Parameters<typeof readFile>) => {
  if (isCMap(args[0]) && fault === 'resource-missing') {
    // Library diagnostics that Node would otherwise send to stdout.
    console.log('simulated library noise via console.log');
    console.info('simulated library noise via console.info');
    throw Object.assign(new Error('ENOENT: simulated missing PDF.js resource'), { code: 'ENOENT' });
  }
  if (isCMap(args[0]) && fault === 'resource-hang') {
    writeFileSync(process.env.PW_MARKER ?? '', 'reading');
    setInterval(() => {}, 1000); // keep the process alive until a signal arrives
    await new Promise(() => {});
  }
  return readFile(...args);
}) as typeof readFile;
fsp.writeFile = (async (...args: Parameters<typeof writeFile>) => {
  if (fault === 'html-write' && String(args[0]).includes('printwitness-report.html'))
    throw Object.assign(new Error('ENOSPC: simulated full disk'), { code: 'ENOSPC' });
  if (
    (fault === 'reference-write' || fault === 'reference-directory-race') &&
    String(args[0]).includes('.printwitness-reference.')
  ) {
    await writeFile(args[0], 'partial PNG', { flag: 'wx' });
    throw Object.assign(new Error('ENOSPC: simulated full disk'), { code: 'ENOSPC' });
  }
  return writeFile(...args);
}) as typeof writeFile;

if (fault === 'no-hard-links') {
  fsp.link = async () => {
    throw Object.assign(new Error('Hard links are unavailable'), { code: 'ENOTSUP' });
  };
  const raceTarget = process.env.PW_RACE_TARGET;
  fsp.copyFile = async (source, target, mode) => {
    if (raceTarget && String(target).endsWith(raceTarget))
      await writeFile(target, 'concurrent report', { flag: 'wx' });
    return copyFile(source, target, mode);
  };
}
if (fault === 'reference-race') {
  fsp.link = async (source, target) => {
    await writeFile(target, 'concurrent reference', { flag: 'wx' });
    return link(source, target);
  };
}
if (fault === 'reference-directory-race') {
  const claimed = resolve(process.env.PW_RACE_TARGET ?? '');
  const parent = dirname(claimed);
  fsp.mkdir = (async (...args: Parameters<typeof mkdir>) => {
    const [path, options] = args;
    if (path === claimed && typeof options === 'object' && options?.recursive) {
      await mkdir(parent);
      await mkdir(claimed);
      return parent;
    }
    const created = await mkdir(...args);
    if (path === parent) await mkdir(claimed);
    return created;
  }) as typeof mkdir;
}
syncBuiltinESMExports();

if (
  fault === 'visual-render' ||
  fault === 'later-preview' ||
  fault === 'outline-error' ||
  fault === 'outline-items'
) {
  const { getDocument } = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const data = new Uint8Array(
    readFileSync(new URL('../../fixtures/pdf/plain.pdf', import.meta.url)),
  );
  const task = getDocument({ data });
  try {
    const doc = await task.promise;
    if (fault === 'outline-error' || fault === 'outline-items') {
      Object.getPrototypeOf(doc).getOutline = async () => {
        if (fault === 'outline-error') throw new Error('simulated outline failure');
        const item = (title: string, dest: unknown, items: unknown[] = []) => ({
          title,
          dest,
          items,
        });
        const second = [1, { name: 'Fit' }];
        return [
          item('Ｒeport', null, [
            item('Results', 'renderer-name'),
            item('Duplicate', second),
            item('Duplicate\u200b', 'renderer-name'),
            item('Broken', 'unknown-name'),
          ]),
          item('Appendix', null, [item('Results', second)]),
        ];
      };
    } else {
      const prototype: PDFPageProxy = Object.getPrototypeOf(await doc.getPage(1));
      const render = prototype.render;
      prototype.render = function (parameters) {
        if (fault === 'later-preview' && this.pageNumber === 2)
          writeFileSync(process.env.PW_MARKER ?? '', 'rendered');
        const task = render.call(this, parameters);
        if (fault === 'visual-render' && parameters.background === '#ffffff') task.cancel();
        return task;
      };
    }
  } finally {
    await task.destroy();
  }
}
