export interface MemorySection {
  title: string;
  entries: string[];
}

function normalizeMarkdownText(value: string): string {
  return value
    .replace(/^\s{0,3}#{1,6}\s+/u, '')
    .replace(/^\s*(?:[-*+]\s+|\d+[.)]\s+)/u, '')
    .replace(/!\[([^\]]*)\]\([^)]*\)/gu, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/gu, '$1')
    .replace(/[`*_~]/gu, '')
    .replace(/\s+/gu, ' ')
    .trim();
}

/**
 * Snapshots are deliberately plain Markdown so agents can consume them in a
 * prompt. The home surface is for people, so it projects that source into
 * headings and readable entries rather than exposing Markdown punctuation.
 */
export function structureMemoryMarkdown(content: string, fallbackTitle: string): MemorySection[] {
  const sections: MemorySection[] = [];
  let current: MemorySection = { title: fallbackTitle, entries: [] };
  let paragraph: string[] = [];

  const flushParagraph = (): void => {
    const entry = normalizeMarkdownText(paragraph.join(' '));
    if (entry) current.entries.push(entry);
    paragraph = [];
  };
  const flushSection = (): void => {
    flushParagraph();
    if (current.entries.length > 0) sections.push(current);
  };

  for (const rawLine of content.split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (!line || /^---+$/u.test(line) || /^```/u.test(line)) {
      flushParagraph();
      continue;
    }

    const heading = line.match(/^#{1,6}\s+(.+)$/u);
    if (heading) {
      flushSection();
      current = { title: normalizeMarkdownText(heading[1]), entries: [] };
      continue;
    }

    if (/^(?:[-*+]\s+|\d+[.)]\s+)/u.test(line)) {
      flushParagraph();
      const entry = normalizeMarkdownText(line);
      if (entry) current.entries.push(entry);
      continue;
    }

    paragraph.push(line);
  }
  flushSection();
  return sections;
}
