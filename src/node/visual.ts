import { createRequire } from 'node:module';
import { crc32, inflateSync } from 'node:zlib';
import type { Box } from '../core/types.ts';
import type { VisualComparison } from '../core/visual.ts';
import type { VisualRender } from './pdf.ts';

const pngSignature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const criticalChunks = new Set(['IHDR', 'PLTE', 'IDAT', 'IEND']);
const pngFormats = new Map([
  [0, { channels: 1, depths: [1, 2, 4, 8, 16] }], // grayscale
  [2, { channels: 3, depths: [8, 16] }], // RGB
  [3, { channels: 1, depths: [1, 2, 4, 8] }], // palette index
  [4, { channels: 2, depths: [8, 16] }], // grayscale and alpha
  [6, { channels: 4, depths: [8, 16] }], // RGBA
]);
const adam7 = [
  [0, 0, 8, 8],
  [4, 0, 8, 8],
  [0, 4, 4, 8],
  [2, 0, 4, 4],
  [0, 2, 2, 4],
  [1, 0, 2, 2],
  [0, 1, 1, 2],
];

// Resolve the same installed canvas package that PDF.js uses for rendering.
function nodeCanvas(): typeof import('@napi-rs/canvas') {
  return createRequire(import.meta.resolve('pdfjs-dist/legacy/build/pdf.mjs'))('@napi-rs/canvas');
}

function paeth(left: number, above: number, diagonal: number) {
  const estimate = left + above - diagonal;
  const leftError = Math.abs(estimate - left);
  const aboveError = Math.abs(estimate - above);
  const diagonalError = Math.abs(estimate - diagonal);
  if (leftError <= aboveError && leftError <= diagonalError) return left;
  return aboveError <= diagonalError ? above : diagonal;
}

// PNG filters use one byte as the left-pixel distance for packed palette indices.
function unfilterPaletteRow(row: Buffer, previous: Buffer | undefined, filter: number) {
  if (filter === 0) return;
  for (let i = 0; i < row.length; i++) {
    const left = i ? row[i - 1] : 0;
    const above = previous?.[i] ?? 0;
    switch (filter) {
      case 1:
        row[i] += left;
        break;
      case 2:
        row[i] += above;
        break;
      case 3:
        row[i] += Math.floor((left + above) / 2);
        break;
      case 4:
        row[i] += paeth(left, above, i ? (previous?.[i - 1] ?? 0) : 0);
        break;
    }
  }
}

// Some damaged PNGs produce a bitmap in the canvas decoder. Validate the complete
// compressed stream against the scanline sizes before handing pixel decoding to canvas.
function validateScanlines(
  bytes: Buffer,
  width: number,
  height: number,
  header: Buffer,
  paletteEntries: number,
) {
  const [depth, color, compression, filter, interlace] = header;
  const format = pngFormats.get(color);
  if (!format?.depths.includes(depth) || compression !== 0 || filter !== 0 || interlace > 1)
    throw new Error('Invalid PNG image header.');
  const passes = (interlace === 1 ? adam7 : [[0, 0, 1, 1]])
    .map(([x, y, dx, dy]) => ({
      columns: Math.ceil((width - x) / dx),
      rows: Math.ceil((height - y) / dy),
    }))
    .filter(({ columns, rows }) => columns > 0 && rows > 0)
    .map(({ columns, rows }) => ({
      columns,
      rows,
      stride: 1 + Math.ceil((columns * format.channels * depth) / 8),
    }));
  const expectedSize = passes.reduce((size, { rows, stride }) => size + rows * stride, 0);
  let scanlines: Buffer;
  try {
    scanlines = inflateSync(bytes, { maxOutputLength: expectedSize });
  } catch {
    throw new Error('Invalid PNG compressed image data.');
  }
  if (scanlines.length !== expectedSize) throw new Error('Incomplete PNG image data.');
  const mask = (1 << depth) - 1;
  const checkPalette = color === 3 && paletteEntries <= mask;
  let offset = 0;
  for (const { columns, rows, stride } of passes) {
    let previous: Buffer | undefined;
    for (let y = 0; y < rows; y++, offset += stride) {
      const filter = scanlines[offset];
      if (filter > 4) throw new Error('Invalid PNG scanline filter.');
      if (!checkPalette) continue;
      const row = scanlines.subarray(offset + 1, offset + stride);
      unfilterPaletteRow(row, previous, filter);
      for (let bit = 0; bit < columns * depth; bit += depth) {
        const index = (row[bit >> 3] >> (8 - depth - (bit & 7))) & mask;
        if (index >= paletteEntries) throw new Error('PNG pixel index is outside the palette.');
      }
      previous = row;
    }
  }
}

function validatePng(bytes: Buffer, width: number, height: number) {
  if (
    bytes.length < 33 ||
    !bytes.subarray(0, 8).equals(pngSignature) ||
    bytes.readUInt32BE(8) !== 13 ||
    bytes.toString('latin1', 12, 16) !== 'IHDR'
  )
    throw new Error('Expected a PNG image.');
  const pngWidth = bytes.readUInt32BE(16);
  const pngHeight = bytes.readUInt32BE(20);
  if (pngWidth !== width || pngHeight !== height)
    throw new Error(
      `The PNG is ${pngWidth} × ${pngHeight} px and the rounded region needs ${width} × ${height} px.`,
    );

  const depth = bytes[24];
  const color = bytes[25];
  // The compressed stream is bounded by the input limit and the inflated size by the region.
  const imageData = Buffer.allocUnsafe(bytes.length);
  let imageSize = 0;
  let sawImageData = false;
  let imageDataEnded = false;
  let paletteEntries = 0;
  for (let offset = 8; offset + 12 <= bytes.length; ) {
    const size = bytes.readUInt32BE(offset);
    const end = offset + 8 + size;
    if (end + 4 > bytes.length) break;
    const type = bytes.toString('latin1', offset + 4, offset + 8);
    if (!/^[a-zA-Z]{4}$/.test(type) || (type === 'IHDR' && offset !== 8)) break;
    if (crc32(bytes.subarray(offset + 4, end)) !== bytes.readUInt32BE(end))
      throw new Error(`Invalid PNG checksum in the ${type} chunk.`);
    if (type.charCodeAt(0) <= 90 && !criticalChunks.has(type))
      throw new Error(`Unsupported critical PNG chunk ${type}.`);
    if (type === 'acTL') throw new Error('Expected a static PNG image.');
    if (type === 'IDAT') {
      if (imageDataEnded) break;
      sawImageData = true;
      imageSize += bytes.copy(imageData, imageSize, offset + 8, end);
    } else if (sawImageData) imageDataEnded = true;
    if (type === 'PLTE') {
      const entries = size / 3;
      if (
        paletteEntries ||
        sawImageData ||
        !Number.isInteger(entries) ||
        entries < 1 ||
        entries > 256 ||
        color === 0 ||
        color === 4 ||
        (color === 3 && entries > 2 ** depth)
      )
        throw new Error('Invalid PNG palette.');
      paletteEntries = entries;
    }
    if (type === 'IEND') {
      if (!size && imageSize && end + 4 === bytes.length) {
        if (color === 3 && !paletteEntries) throw new Error('Indexed PNG has no palette.');
        validateScanlines(
          imageData.subarray(0, imageSize),
          width,
          height,
          bytes.subarray(24, 29),
          paletteEntries,
        );
        return;
      }
      break;
    }
    offset = end + 4;
  }
  throw new Error('Incomplete or invalid PNG chunk structure.');
}

export async function decodeReferencePng(bytes: Buffer, { width, height }: Box) {
  validatePng(bytes, width, height);
  const { createCanvas, loadImage } = nodeCanvas();
  const image = await loadImage(bytes);
  if (image.naturalWidth !== width || image.naturalHeight !== height)
    throw new Error('The decoded PNG dimensions do not match the rounded region.');
  const context = createCanvas(width, height).getContext('2d');
  context.drawImage(image, 0, 0);
  return context.getImageData(0, 0, width, height);
}

export function encodeVisualPng({ data, width, height }: ImageData): Buffer {
  const { createCanvas, ImageData } = nodeCanvas();
  const canvas = createCanvas(width, height);
  canvas.getContext('2d').putImageData(new ImageData(data, width, height), 0, 0);
  return canvas.toBuffer('image/png');
}

export function compareVisualRegion(
  reference: Awaited<ReturnType<typeof decodeReferencePng>>,
  rendered: VisualRender,
  diffFile: string,
): { result: VisualComparison; diff?: Buffer } {
  if ('error' in rendered) return { result: { differingPixels: null, reason: rendered.error } };
  const actual = rendered.pixels;
  if (actual.width !== reference.width || actual.height !== reference.height)
    return {
      result: {
        differingPixels: null,
        reason: 'Rendered crop dimensions differ from the reference PNG.',
      },
    };

  const expected = reference.data;
  const pixels = actual.data;
  let differingPixels = 0;
  // Turn the crop into the diff mask while comparing the decoded RGBA values.
  for (let i = 0; i < pixels.length; i += 4) {
    const differs =
      pixels[i] !== expected[i] ||
      pixels[i + 1] !== expected[i + 1] ||
      pixels[i + 2] !== expected[i + 2] ||
      pixels[i + 3] !== expected[i + 3];
    if (differs) differingPixels++;
    pixels[i] = 255;
    pixels[i + 1] = pixels[i + 2] = differs ? 0 : 255;
    pixels[i + 3] = 255;
  }
  if (!differingPixels) return { result: { differingPixels } };

  return { result: { differingPixels, diffFile }, diff: encodeVisualPng(actual) };
}
