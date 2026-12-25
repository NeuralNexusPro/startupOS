// The browser parses into inert template contents, never into a live document.
// Rebuild a small HTML subset. No supplied node, URL-bearing attribute or raw stylesheet is mounted.
const tags = new Set((
  'article aside header footer main section address div span p h1 h2 h3 h4 h5 h6 hr br wbr ' +
  'strong b i em s small mark sub sup u abbr time blockquote pre code samp kbd q cite ' +
  'table caption thead tbody tfoot tr th td col colgroup ul ol li dl dt dd figure figcaption'
).split(' '));
const properties = /^(?:color|background(?:-color)?|font(?:-size|-weight|-style|-family)?|line-height|letter-spacing|text-(?:align|decoration|transform)|white-space|word-break|overflow-wrap|vertical-align|display|gap|flex(?:-wrap|-direction)?|align-items|justify-content|(?:min-|max-)?(?:width|height)|(?:margin|padding)(?:-(?:top|bottom|left|right))?|border(?:-(?:bottom|top|left|right|color|style|width|radius|collapse|spacing))?|box-sizing|list-style-type)$/i;

// Simple declarations only. No escapes, comments, at-rules, variables, strings or resource functions.
function declarations(css: string): string {
  const result: string[] = [];
  for (const rule of css.split(';')) {
    const index = rule.indexOf(':');
    if (index < 1) { continue; }
    const property = rule.slice(0, index).trim();
    const value = rule.slice(index + 1).trim();
    if (properties.test(property) && (/^[\w#%,. -]+$/.test(value) || /^(?:rgb|hsl)a?\([\d., %]+\)$/i.test(value))) {
      result.push(`${property}:${value}`);
    }
  }
  return result.join(';');
}

function stylesheet(css: string): string {
  const result: string[] = [];
  for (const block of css.split('}')) {
    const index = block.indexOf('{');
    const selector = block.slice(0, index).trim();
    if (index < 1 || !/^[\w.#*, >-]{1,256}$/.test(selector)) { continue; }
    const rules = declarations(block.slice(index + 1));
    if (rules) { result.push(`${selector}{${rules}}`); }
  }
  return result.join('\n');
}

const policy = "default-src 'none'; script-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; object-src 'none'";

function copyAttributes(element: Element, clean: HTMLElement): void {
  for (const name of ['class', 'id', 'colspan', 'rowspan', 'scope', 'dir', 'lang']) {
    const value = element.getAttribute(name);
    if (value && /^[\w -]{1,256}$/.test(value)) { clean.setAttribute(name, value); }
  }
  const style = declarations(element.getAttribute('style') ?? '');
  if (style) { clean.setAttribute('style', style); }
}

export function staticReport(source: string): string | undefined {
  if (!/^(?:<!doctype\s+html\b|<html\b)/i.test(source.trimStart())) { return; }
  const input = document.createElement('template');
  input.innerHTML = source;
  const output = document.createElement('template');
  const inert = output.content.ownerDocument;
  const styles: string[] = [];
  let remaining = 30_000;
  function copy(from: Node, to: Node, depth: number): void {
    if (--remaining < 0 || depth > 100) { throw new Error('页面结构过于复杂'); }
    if (from.nodeType === Node.TEXT_NODE) {
      to.appendChild(inert.createTextNode(from.textContent ?? ''));
      return;
    }
    if (from.nodeType !== Node.ELEMENT_NODE) { return; }
    const element = from as Element;
    if (element.namespaceURI !== 'http://www.w3.org/1999/xhtml') { return; }
    const tag = element.localName;
    if (tag === 'style') {
      styles.push(stylesheet(element.textContent ?? ''));
      return;
    }
    if (tags.has(tag)) {
      const clean = inert.createElement(tag);
      copyAttributes(element, clean);
      to.appendChild(clean);
      to = clean;
    } else if (!['a', 'html', 'head', 'body'].includes(tag)) { return; }
    for (const child of from.childNodes) { copy(child, to, depth + 1); }
  }
  for (const node of input.content.childNodes) { copy(node, output.content, 0); }
  if (!output.content.textContent?.trim()) { return; }
  return `<!doctype html><html><head><meta http-equiv="Content-Security-Policy" content="${policy}">
    <meta name="referrer" content="no-referrer"><meta name="viewport" content="width=device-width,initial-scale=1">
    <style>body{overflow-wrap:anywhere}pre{white-space:pre-wrap}${styles.join('\n')}</style></head>
    <body>${output.innerHTML}</body></html>`;
}
