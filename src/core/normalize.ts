// Preserve case, punctuation and numbers. Compatibility normalization handles PDF ligatures.
export function normalize(text: string): string {
  return text
    .normalize('NFKC')
    .replace(/[\u00ad\u200b\ufeff]/gu, '')
    .replace(/\s+/gu, ' ')
    .trim();
}

// Keep level boundaries even when a title contains the report's path separator.
export const bookmarkKey = (path: string[]) => JSON.stringify(path.map(normalize));
