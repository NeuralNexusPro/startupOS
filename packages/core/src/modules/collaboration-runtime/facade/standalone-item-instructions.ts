import type { StandaloneBatch } from './standalone-work-item-plan';

// The desktop accepts a directory or a short batch reference on its own line. Other
// lines can still quote a private path, an old batch, or a different session.
const privateSource = /\\|file:|bm-[a-f0-9]{24}|acb-[a-f0-9]{32}/i;
const directoryLine = /^(?:[^/]*(?:目录|文件夹|路径)\s*:?\s*)?["“]?(\/[^/].*?)\/?["”]?$/;
const dateFormats = ['yyyy/mm/dd', 'dd/mm/yyyy', 'mm/dd/yyyy'];

function hasPath(line: string): boolean {
  if (!line.includes('/')) return false;
  // A bare separator, an inline pair (A/B, km/h, 元/件) or a date can be prose.
  // Keep path prefixes, filenames and directory chains out even within a sentence.
  const terms: string[] = line.replace(/\s\/\s/g, ' ').match(/[\p{L}\p{N}._$~/-]+/gu) ?? [];
  return terms.some(term => {
    if (!term.includes('/')) return false;
    if (/[$~]|\.\p{L}/u.test(term)) return true;
    const parts = term.split('/');
    if (parts.length === 2) return !/[a-z0-9]\/[\p{L}\p{N}]|\p{Script=Han}\/\p{Script=Han}/u.test(term);
    if (parts.length === 3 && (/\d\/\d+\/\d/.test(term) || dateFormats.some(format => term.includes(format)))) return false;
    return !parts.every(part => /^[a-z]$/.test(part));
  });
}

function comparable(value: string): string {
  return value.normalize('NFKC').toLowerCase();
}

/** Project instructions for one native session. Never rewrite the bound board request. */
export function itemBoardInstructions(message: string | undefined, batch: StandaloneBatch, itemId: string): string[] {
  if (!message) return [];
  const privateValues = [
    batch.source.input.ref, batch.batchId,
    ...batch.items.flatMap(item => [
      item.inputRef, item.sourceKey, item.itemId, ...(item.itemId === itemId ? [] : [item.displayName]),
    ]),
    ...batch.exclusions.flatMap(item => [item.displayName, item.sourceKey]),
  ].map(comparable);
  const lines = message.split(/\r?\n/).map(line => ({ line, text: comparable(line.trim()) }));
  // A repeated single-component directory can look like an inline pair in prose.
  for (const { text } of lines) {
    const directory = directoryLine.exec(text)?.[1];
    if (directory) privateValues.push(directory);
  }
  return lines.filter(({ text }) => !privateSource.test(text) && !hasPath(text)
    && !privateValues.some(value => text.includes(value))).map(({ line }) => line);
}
