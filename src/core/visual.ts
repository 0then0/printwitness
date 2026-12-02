import type { Box, Finding, VisualExpectation, VisualFinding } from './types.ts';

export const maxVisualDimension = 4096;
export const maxVisualRegionPixels = 2_000_000;
export const visualCliOnlyReason = 'Use the CLI check command to verify this visual region.';

/** Enclose the scale-1 viewport region in whole pixels, without resampling. */
export function rasterBounds({ x, y, width, height }: Box): Box {
  const left = Math.floor(x);
  const top = Math.floor(y);
  return {
    x: left,
    y: top,
    width: Math.ceil(x + width) - left,
    height: Math.ceil(y + height) - top,
  };
}

export type VisualComparison =
  | { differingPixels: number; diffFile?: string }
  | { differingPixels: null; reason: string };

export function visualFinding(
  { page, region }: VisualExpectation,
  findings: Finding[],
  result: VisualComparison = {
    differingPixels: null,
    reason: visualCliOnlyReason,
  },
): VisualFinding {
  const ids = new Set(findings.flatMap(({ id, sectionId }) => [id, sectionId]));
  let sectionId = 'visual';
  for (let suffix = 2; ids.has(sectionId) || ids.has(`${sectionId}-region`); suffix++)
    sectionId = `visual-${suffix}`;
  const { x, y, width, height } = region;
  return {
    kind: 'visual-region',
    id: `${sectionId}-region`,
    sectionId,
    section: 'Visual',
    expected: `Page ${page}, region x=${x}, y=${y}, width=${width}, height=${height}`,
    page,
    region,
    differingPixels: result.differingPixels,
    diffFile: 'diffFile' in result ? result.diffFile : undefined,
    evidence: result.differingPixels === null ? [] : [{ page, box: region, text: '' }],
    status:
      result.differingPixels === null
        ? 'unverifiable'
        : result.differingPixels === 0
          ? 'found'
          : 'mismatch',
    reason:
      result.differingPixels === null
        ? result.reason
        : result.differingPixels === 0
          ? 'The PDF region matches the reference PNG.'
          : `The PDF region differs from the reference PNG (${result.differingPixels} different pixels).`,
  };
}
