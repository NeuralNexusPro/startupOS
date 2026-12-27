const indexToken = '${index}';

/** Invalid expressions must not fall back to an ordinary file, even on frozen plans. */
export function usesCollectionSyntax(path: string): boolean {
  return path.includes('${') || path.includes('*') || path.endsWith('/');
}

/** The file APIs must never accept a template or a private receipt directory. */
export function isDeliveryArtifactPath(relative: string): boolean {
  return !usesCollectionSyntax(relative) && !/[\\:?#\p{Cc}]/u.test(relative)
    && !/^(?:\.items|\.batch|evidence)(?:\/|$)/i.test(relative)
    && !relative.split('/').some(part => !part || part !== part.trim() || part.endsWith('.'));
}

/** A directory denotes a single group unless its path also contains a number. */
export function isPathCollection(value?: string): boolean {
  if (!value || (!value.endsWith('/') && !value.includes(indexToken))) { return false; }
  const path = value.endsWith('/') ? value.slice(0, -1) : value;
  // Replace exactly once. Any remaining expression fails the ordinary file check.
  return isDeliveryArtifactPath(path.replace(indexToken, '0'));
}

/** Match the item itself, including a directory's final slash. Preserve leading zeroes. */
export function matchDeliveryPath(template: string, relative: string): string | undefined {
  if (!isPathCollection(template)) { return; }
  const start = template.indexOf(indexToken);
  if (start < 0) { return template === relative ? '0' : undefined; }
  const suffix = template.slice(start + indexToken.length);
  if (!relative.startsWith(template.slice(0, start)) || !relative.endsWith(suffix)) { return; }
  const digits = relative.slice(start, relative.length - suffix.length);
  return /^[0-9]+$/.test(digits) ? digits : undefined;
}
