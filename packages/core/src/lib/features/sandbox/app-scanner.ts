/**
 * Sandbox app scanner — discovers generated HTML apps under the data root.
 *
 * Apps can be created by a user skill or agent at the data-root level, or by
 * a project-scoped skill/agent. Keep the discovered id URL-safe and relative
 * to the data root so the renderer can pass it directly to the sandbox route.
 */

import { existsSync, readdirSync, statSync, type Dirent } from 'fs';
import path from 'path';
import { getDataRoot } from '../../paths';

const SCAN_ROOTS = ['skills', 'agents', 'projects'] as const;
const MAX_SCAN_DEPTH = 8;

export interface SandboxAppInfo {
  /** URL-safe path relative to the data root, for example projects/p1/skills/demo/viewer.html. */
  id: string;
  name: string;
  /** Human-readable data-root relative path, kept for existing clients. */
  path: string;
  updatedAt: number;
}

export interface SandboxAppScanOptions {
  /** Test and host override; defaults to the current OriginOS data root. */
  dataRoot?: string;
}

function toPosixPath(value: string): string {
  return value.split(path.sep).join('/');
}

function readEntries(directory: string): Dirent[] {
  try {
    return readdirSync(directory, { withFileTypes: true });
  } catch {
    return [];
  }
}

function getUpdatedAt(target: string): number | null {
  try {
    return statSync(target).mtimeMs;
  } catch {
    return null;
  }
}

/**
 * List generated frontend outputs that can safely be loaded by the code
 * sandbox. Both standalone HTML files and directories with an index.html are
 * supported, including project-scoped output folders.
 */
export function listSandboxApps(options: SandboxAppScanOptions = {}): SandboxAppInfo[] {
  const dataRoot = options.dataRoot ?? getDataRoot();
  const apps = new Map<string, SandboxAppInfo>();

  if (!existsSync(dataRoot)) return [];

  const relativeId = (target: string): string => toPosixPath(path.relative(dataRoot, target));
  const displayPath = (target: string): string => `data/${relativeId(target)}`;

  const addApp = (id: string, name: string, target: string) => {
    const updatedAt = getUpdatedAt(target);
    if (updatedAt === null || apps.has(id)) return;
    apps.set(id, { id, name, path: displayPath(target), updatedAt });
  };

  const scan = (directory: string, depth: number): void => {
    const entries = readEntries(directory);
    if (entries.length === 0) return;

    const hasIndex = entries.some((entry) => entry.isFile() && entry.name === 'index.html');
    if (hasIndex) {
      addApp(relativeId(directory), path.basename(directory), directory);
    }

    for (const entry of entries) {
      if (entry.isFile() && entry.name.endsWith('.html') && entry.name !== 'index.html') {
        const filePath = path.join(directory, entry.name);
        addApp(relativeId(filePath), entry.name.replace(/\.html$/i, ''), filePath);
      }
    }

    if (depth >= MAX_SCAN_DEPTH) return;

    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name.startsWith('.') || entry.name === 'node_modules') continue;
      scan(path.join(directory, entry.name), depth + 1);
    }
  };

  for (const root of SCAN_ROOTS) {
    const rootPath = path.join(dataRoot, root);
    if (existsSync(rootPath)) scan(rootPath, 0);
  }

  return [...apps.values()].sort(
    (left, right) => right.updatedAt - left.updatedAt || left.id.localeCompare(right.id),
  );
}
