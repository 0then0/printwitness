import { randomUUID } from 'node:crypto';
import { constants as fsConstants, realpathSync } from 'node:fs';
import {
  copyFile,
  link,
  lstat,
  mkdir,
  open,
  rmdir,
  stat,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { constants as osConstants } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { compare } from '../core/compare.ts';
import { parseManifest } from '../core/manifest.ts';
import type { Report, Status, VisualExpectation } from '../core/types.ts';
import { rasterBounds } from '../core/visual.ts';
import { sha256 } from './hash.ts';
import { maxJsonBytes, maxPdfBytes, maxReferencePngBytes } from './limits.ts';
import { reportHtml } from './report.ts';
import { compareVisualRegion, decodeReferencePng, encodeVisualPng } from './visual.ts';

/** Process exit codes of `printwitness check`; interruption exits with 128 + signal number. */
export const exitCodes = { passed: 0, mismatch: 1, incomplete: 2, error: 3 } as const;
export const reportFiles = {
  json: 'printwitness-report.json',
  html: 'printwitness-report.html',
  visualDiff: 'printwitness-visual-diff.png',
} as const;

const usage = `Usage: node src/node/cli.ts check --manifest <file> --pdf <file> --output <dir> [--json]
       node src/node/cli.ts create-reference --manifest <file> --pdf <file>

check compares a finished PDF with a saved PrintWitness manifest and writes
${reportFiles.json} and ${reportFiles.html} to <dir>.
A visual mismatch also writes ${reportFiles.visualDiff}.

create-reference crops the configured visual region from a verified PDF and saves
it to visual.reference relative to the manifest. Existing files are never replaced.

Options:
  --manifest <file>  Frozen printwitness/1 manifest (read only)
  --pdf <file>       Input PDF (read only, up to 25 MiB)
  --output <dir>     Report directory for check, created if missing
  --json             Print the check JSON report to stdout
  -h, --help         Show this help

Exit codes for check:
  0  every applicable check passed
  1  confirmed violation (at least one mismatch)
  2  manual review needed or check incomplete (manual or unverifiable, no mismatch)
  3  invalid arguments, unreadable input, invalid manifest or failed report output

create-reference exits with 0 when it saves the PNG or 3 on error.
Both commands exit with 128 plus the signal number when interrupted
(130 for SIGINT, 143 for SIGTERM).
`;

class CliError extends Error {
  code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}
class Interrupted extends Error {
  signal: 'SIGINT' | 'SIGTERM';
  constructor(signal: 'SIGINT' | 'SIGTERM') {
    super(`Interrupted by ${signal}.`);
    this.signal = signal;
  }
}

const errno = (error: unknown) => (error as NodeJS.ErrnoException | undefined)?.code;
const exitFor = (status: Status) =>
  status === 'found'
    ? exitCodes.passed
    : status === 'mismatch'
      ? exitCodes.mismatch
      : exitCodes.incomplete;

// Reject oversized or non-regular files before and while reading them into memory.
async function readInput(path: string, limit: number, label: string): Promise<Buffer> {
  const tooLarge = () =>
    new CliError('input-too-large', `${label} exceeds ${limit / 1024 / 1024} MiB: ${path}`);
  try {
    // O_NONBLOCK keeps a FIFO from stalling open(); it is not defined on Windows.
    const handle = await open(path, fsConstants.O_RDONLY | (fsConstants.O_NONBLOCK ?? 0));
    try {
      const info = await handle.stat();
      if (!info.isFile())
        throw new CliError('input-not-file', `${label} is not a regular file: ${path}`);
      if (info.size > limit) throw tooLarge();
      const buffer = Buffer.allocUnsafe(info.size + 1);
      let length = 0;
      while (length < buffer.length) {
        const { bytesRead } = await handle.read(buffer, length, buffer.length - length, null);
        if (!bytesRead) break;
        length += bytesRead;
      }
      if (length !== info.size)
        throw new CliError('input-unreadable', `${label} changed while it was read: ${path}`);
      return buffer.subarray(0, length);
    } finally {
      await handle.close();
    }
  } catch (error) {
    if (error instanceof CliError) throw error;
    if (['ENOENT', 'ENOTDIR'].includes(errno(error) ?? ''))
      throw new CliError('input-not-found', `${label} not found: ${path}`);
    throw new CliError(
      'input-unreadable',
      `Cannot read ${label} ${path}: ${errno(error) ?? (error as Error).message}`,
    );
  }
}

function readManifest(bytes: Buffer, path: string) {
  let value: unknown;
  try {
    // The default decoder strips a UTF-8 BOM; fatal rejects invalid sequences.
    value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    throw new CliError('manifest-invalid', `Invalid manifest: ${path} is not valid UTF-8 JSON.`);
  }
  try {
    return parseManifest(value);
  } catch (error) {
    throw new CliError('manifest-invalid', `${(error as Error).message} (${path})`);
  }
}

const referencePath = (manifestPath: string, visual: VisualExpectation) =>
  resolve(dirname(manifestPath), visual.reference);

async function readReference(manifestPath: string, visual: VisualExpectation) {
  const path = referencePath(manifestPath, visual);
  const bytes = await readInput(path, maxReferencePngBytes, 'Reference PNG');
  try {
    return await decodeReferencePng(bytes, rasterBounds(visual.region));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new CliError('reference-invalid', `Cannot use reference PNG ${path} (${message}).`);
  }
}

const exists = (path: string) =>
  lstat(path).then(
    () => true,
    (error) => {
      if (errno(error) === 'ENOENT') return false;
      throw error;
    },
  );

// Fail before the expensive analysis if the output names are already taken.
async function assertOutputFree(
  directory: string,
  names: string[] = [reportFiles.json, reportFiles.html],
  hint = ' Choose a new --output directory.',
) {
  try {
    if (!(await stat(directory)).isDirectory())
      throw new CliError(
        'output-exists',
        `Output path exists and is not a directory: ${directory}`,
      );
  } catch (error) {
    if (error instanceof CliError) throw error;
    if (errno(error) === 'ENOENT') return;
    throw new CliError('output-failed', `Cannot use output ${directory}: ${errno(error)}`);
  }
  for (const name of names)
    if (await exists(join(directory, name)))
      throw new CliError('output-exists', `Refusing to overwrite ${join(directory, name)}.${hint}`);
}

async function createOutputDirectories(directory: string, created: string[]): Promise<void> {
  try {
    await mkdir(directory).catch(async (error) => {
      const parent = dirname(directory);
      if (errno(error) !== 'ENOENT' || parent === directory) throw error;
      await createOutputDirectories(parent, created);
      await mkdir(directory);
    });
    created.push(directory);
  } catch (error) {
    if (errno(error) !== 'EEXIST' || !(await stat(directory)).isDirectory()) throw error;
  }
}

/**
 * Stage every file before publishing. Reports can fall back to exclusive copies.
 * Reference readers need the complete PNG as soon as the path appears, so use a link.
 */
async function writeOutputs(
  directory: string,
  contents: Record<string, string | Uint8Array>,
  { kind = 'reports', signal }: { kind?: 'reports' | 'reference PNG'; signal?: AbortSignal } = {},
) {
  const created: string[] = [];
  const temporary: string[] = [];
  const published: string[] = [];
  try {
    await createOutputDirectories(directory, created).catch((error) => {
      throw new CliError('output-failed', `Cannot create ${directory}: ${errno(error)}`);
    });
    for (const [name, content] of Object.entries(contents)) {
      const prefix = kind === 'reports' ? name : 'printwitness-reference';
      const path = join(directory, `.${prefix}.${process.pid}.${randomUUID()}.tmp`);
      temporary.push(path);
      await writeFile(path, content, { flag: 'wx' }).catch((error) => {
        if (errno(error) === 'EEXIST') temporary.pop();
        throw error;
      });
    }
    for (const [index, name] of Object.keys(contents).entries()) {
      signal?.throwIfAborted();
      const target = join(directory, name);
      try {
        await link(temporary[index], target).catch((error) => {
          if (
            kind === 'reference PNG' ||
            !['ENOTSUP', 'EPERM', 'ENOSYS', 'EXDEV'].includes(errno(error) ?? '')
          )
            throw error;
          return copyFile(temporary[index], target, fsConstants.COPYFILE_EXCL);
        });
      } catch (error) {
        if (errno(error) === 'EEXIST')
          throw new CliError('output-exists', `Refusing to overwrite ${target}.`);
        throw error;
      }
      published.push(target);
    }
  } catch (error) {
    for (const path of published) await unlink(path).catch(() => {});
    for (const path of temporary) await unlink(path).catch(() => {});
    for (const path of created.reverse()) await rmdir(path).catch(() => {});
    if (error instanceof CliError || error instanceof Interrupted) throw error;
    throw new CliError(
      'output-failed',
      `Could not save ${kind} in ${directory}: ${errno(error) ?? (error as Error).message}`,
    );
  }
  for (const path of temporary) await unlink(path).catch(() => {});
}

// pdfjs-dist is loaded here, not at module load: without installed dependencies Node would
// otherwise exit with code 1, which this command reserves for a confirmed violation.
async function loadAnalyzer() {
  try {
    return (await import('./pdf.ts')).analyzePdf;
  } catch (error) {
    throw new CliError(
      'dependency-unavailable',
      `PDF.js cannot be loaded (${(error as Error).message.split('\n')[0]}). Run npm ci in the PrintWitness checkout.`,
    );
  }
}

function interruptible<T>(signal: AbortSignal, work: Promise<T>): Promise<T> {
  return new Promise((done, fail) => {
    if (signal.aborted) return fail(signal.reason);
    const onAbort = () => fail(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
    work.then(done, fail).finally(() => signal.removeEventListener('abort', onAbort));
  });
}

async function createReference(
  manifestPath: string,
  pdfPath: string,
  visual: VisualExpectation,
  signal: AbortSignal,
) {
  const path = referencePath(manifestPath, visual);
  const directory = dirname(path);
  const name = basename(path);
  await assertOutputFree(directory, [name], '');
  const pdf = await readInput(pdfPath, maxPdfBytes, 'PDF');
  signal.throwIfAborted();
  const analyzePdf = await loadAnalyzer();
  signal.throwIfAborted();
  const { visual: rendered } = await interruptible(
    signal,
    analyzePdf(pdf, { visual, stopAfterVisual: true }),
  );
  if (!rendered || 'error' in rendered)
    throw new CliError(
      'reference-render-failed',
      rendered?.error ?? 'The PDF render did not return the visual region.',
    );

  let png: Buffer;
  try {
    png = encodeVisualPng(rendered.pixels);
  } catch (error) {
    throw new CliError(
      'output-failed',
      `Could not encode the reference PNG (${(error as Error).message}).`,
    );
  }
  if (png.length > maxReferencePngBytes)
    throw new CliError(
      'output-failed',
      `Reference PNG exceeds ${maxReferencePngBytes / 1024 / 1024} MiB: ${path}`,
    );

  signal.throwIfAborted();
  await writeOutputs(directory, { [name]: png }, { kind: 'reference PNG', signal });
  await write(process.stdout, `Created reference PNG: ${path}\n`);
}

const plain = (value: string, max = 140) => {
  const text = value.replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, ' ').trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
};
function summary(report: Report, directory: string, code: number) {
  const tally = { found: 0, mismatch: 0, manual: 0, unverifiable: 0, excluded: 0 };
  for (const f of report.findings) tally[f.excluded ? 'excluded' : f.status]++;
  const open = report.findings.filter((f) => !f.excluded && f.status !== 'found');
  const pages =
    report.pdf.pageCount === undefined ? 'page count unavailable' : `${report.pdf.pageCount} pages`;
  const lines = [
    `PrintWitness check: ${report.status} (exit ${code})`,
    `PDF: ${plain(report.pdf.name)} · ${pages} · sha256 ${report.pdf.sha256}`,
    `Findings: ${tally.found} found, ${tally.mismatch} mismatch, ${tally.manual} manual, ${tally.unverifiable} unverifiable, ${tally.excluded} excluded`,
  ];
  for (const f of open.slice(0, 20)) {
    const page = f.kind === 'table-header-page' && f.page ? `, PDF page ${f.page}` : '';
    lines.push(
      `  ${f.status}: [${plain(f.section, 60)}${page}] ${plain(f.expected)} (${f.id}) — ${plain(f.reason, 200)}`,
    );
  }
  if (open.length > 20) lines.push(`  … ${open.length - 20} more in the JSON report.`);
  const diff = report.findings.find((f) => f.kind === 'visual-region')?.diffFile;
  lines.push(
    `Reports: ${join(directory, reportFiles.json)}`,
    `         ${join(directory, reportFiles.html)}`,
  );
  if (diff) lines.push(`         ${join(directory, diff)}`);
  lines.push(
    report.manifest.visual
      ? 'Visual coverage is limited to the configured region.'
      : report.manifest.pagination ||
          report.manifest.bookmarks ||
          report.manifest.repeatedTableHeaders
        ? 'Visual inspection is required to assess visibility and print quality.'
        : 'Text-layer check only: visibility, overlap and layout are not verified.',
  );
  return `${lines.join('\n')}\n`;
}

const options = {
  manifest: { type: 'string', multiple: true },
  pdf: { type: 'string', multiple: true },
  output: { type: 'string', multiple: true },
  json: { type: 'boolean' },
  help: { type: 'boolean', short: 'h' },
} as const;
function parse(argv: string[]) {
  const { values, positionals } = (() => {
    try {
      return parseArgs({ args: argv, options, allowPositionals: true, strict: true });
    } catch (error) {
      throw new CliError('usage', (error as Error).message);
    }
  })();
  if (values.help) return { help: true as const };
  const command = positionals[0];
  if (positionals.length !== 1 || (command !== 'check' && command !== 'create-reference'))
    throw new CliError('usage', 'Expected one command: "check" or "create-reference".');
  if (command === 'create-reference' && (values.output || values.json !== undefined))
    throw new CliError('usage', '--output and --json are only available for check.');
  const one = (name: 'manifest' | 'pdf' | 'output') => {
    const list = values[name] ?? [];
    if (list.length !== 1 || !list[0])
      throw new CliError('usage', `Provide --${name} exactly once with a non-empty value.`);
    return resolve(list[0]);
  };
  const inputs = {
    help: false as const,
    manifest: one('manifest'),
    pdf: one('pdf'),
  };
  return command === 'check'
    ? ({ ...inputs, command, output: one('output'), json: !!values.json } as const)
    : ({ ...inputs, command } as const);
}

const write = (stream: NodeJS.WriteStream, text: string) =>
  new Promise<void>((done) => {
    stream.write(text, () => done());
  });

export async function main(argv: string[]): Promise<number> {
  // PDF.js reports recoverable problems through console.log; keep stdout machine-readable.
  for (const method of ['log', 'info', 'debug'] as const)
    console[method] = (...args: unknown[]) => console.error(...args);
  for (const stream of [process.stdout, process.stderr]) stream.on('error', () => {});
  const controller = new AbortController();
  let creatingReference = false;
  const listeners = (['SIGINT', 'SIGTERM'] as const).map((name) => {
    const listener = () => {
      // A second signal means the user does not want to wait for cleanup.
      if (controller.signal.aborted) process.exit(128 + osConstants.signals[name]);
      controller.abort(new Interrupted(name));
    };
    process.on(name, listener);
    return [name, listener] as const;
  });
  try {
    const args = parse(argv);
    if (args.help) {
      await write(process.stdout, usage);
      return exitCodes.passed;
    }
    creatingReference = args.command === 'create-reference';
    if (args.command === 'check') await assertOutputFree(args.output);
    const manifest = readManifest(
      await readInput(args.manifest, maxJsonBytes, 'Manifest'),
      args.manifest,
    );
    if (args.command === 'create-reference') {
      if (!manifest.visual)
        throw new CliError(
          'manifest-invalid',
          'create-reference requires a visual expectation in the manifest.',
        );
      await createReference(args.manifest, args.pdf, manifest.visual, controller.signal);
      return exitCodes.passed;
    }
    if (manifest.visual) await assertOutputFree(args.output, [reportFiles.visualDiff]);
    const pdf = await readInput(args.pdf, maxPdfBytes, 'PDF');
    controller.signal.throwIfAborted();
    const analyzePdf = await loadAnalyzer();
    const reference = manifest.visual
      ? await interruptible(controller.signal, readReference(args.manifest, manifest.visual))
      : undefined;
    controller.signal.throwIfAborted();
    const { index, images, visual } = await interruptible(
      controller.signal,
      analyzePdf(pdf, { visual: manifest.visual, bookmarks: manifest.bookmarks }),
    );
    let visualReport: ReturnType<typeof compareVisualRegion> | undefined;
    if (reference) {
      try {
        visualReport = compareVisualRegion(
          reference,
          visual ?? { error: 'The PDF render did not return the visual region.' },
          reportFiles.visualDiff,
        );
      } catch (error) {
        throw new CliError(
          'output-failed',
          `Could not create the visual diff PNG (${(error as Error).message}).`,
        );
      }
    }
    const report = compare(
      manifest,
      index,
      { name: basename(args.pdf).slice(0, 500), sha256: sha256(pdf) },
      visualReport?.result,
    );
    controller.signal.throwIfAborted();
    const json = `${JSON.stringify(report, null, 2)}\n`;
    const diff = visualReport?.diff;
    await writeOutputs(args.output, {
      ...(diff && { [reportFiles.visualDiff]: diff }),
      [reportFiles.json]: json,
      [reportFiles.html]: reportHtml(report, images, undefined, diff),
    });
    const code = exitFor(report.status);
    const text = summary(report, args.output, code);
    if (args.json) {
      await write(process.stderr, text);
      await write(process.stdout, json);
    } else await write(process.stdout, text);
    return code;
  } catch (error) {
    if (error instanceof Interrupted) {
      const detail = creatingReference
        ? 'No reference PNG was written.'
        : 'No reports were written.';
      await write(process.stderr, `printwitness: ${error.message} ${detail}\n`);
      return 128 + osConstants.signals[error.signal];
    }
    const failure =
      error instanceof CliError
        ? error
        : new CliError('internal-error', error instanceof Error ? error.message : String(error));
    await write(
      process.stderr,
      `printwitness: error[${failure.code}]: ${failure.message}\n${failure.code === 'usage' ? `\n${usage}` : ''}`,
    );
    return exitCodes.error;
  } finally {
    for (const [name, listener] of listeners) process.off(name, listener);
  }
}

// Compare real paths: Node resolves symlinks in import.meta.url, so a symlinked checkout or
// temporary directory would otherwise skip main() and exit 0 without checking anything.
const entry = process.argv[1] && realpathSync(resolve(process.argv[1]));
if (entry && entry === realpathSync(fileURLToPath(import.meta.url)))
  process.exit(await main(process.argv.slice(2)));
