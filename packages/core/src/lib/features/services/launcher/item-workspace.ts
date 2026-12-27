import { createHash } from 'node:crypto';
import { constants, promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { CHAT_FILE_LIMITS, composeChatAttachments, parseChatFiles, type ChatFileReference } from '../../../../types/chat-image';
import { getAgentsDataDir, getDataRoot } from '../../../paths';

/** Bytes from an already-authorized host snapshot. No source pathname, URL or directory grant. */
export interface ItemSessionAttachment {
  readonly name: string;
  readonly bytes: number;
  readonly digest: string;
  readonly mimeType?: string;
  read(): AsyncIterable<Uint8Array>;
}

const documents = ['Agent.md', 'Tool.md', 'Role.md', 'Taste.md', 'Memory.md', 'Knowledge.md', 'Patterns.md'];
const directories = ['knowledge', 'skills'];
const reserved = new Set([...documents, ...directories, 'runtime', 'output', '.skills'].map(name => name.toLowerCase()));

async function copyDefinition(source: string, target: string): Promise<void> {
  const stat = await fs.lstat(source);
  if (stat.isDirectory()) {
    await fs.mkdir(target, { mode: 0o700 });
    for (const entry of await fs.readdir(source)) {
      if (entry.startsWith('.')) continue;
      await copyDefinition(path.join(source, entry), path.join(target, entry));
    }
  } else if (stat.isFile() && stat.nlink === 1) {
    await fs.copyFile(source, target, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE);
    await fs.chmod(target, stat.mode & 0o555);
  } else {
    throw new Error('Invalid Agent definition link');
  }
}

// Node loads the trusted entry and its dependencies from definitionDir. Only subprocesses
// launched from the item directory need a local module tree. Never mirror a runtime install.
const excludedRuntimeDirectories = new Set([
  'data', 'output', 'node_modules', 'tasks', 'history', 'scripts', 'examples', 'tests', '__pycache__',
]);

async function copyWorkerRuntime(source: string, target: string, inPackage = false): Promise<void> {
  if (!(await fs.lstat(source)).isDirectory()) throw new Error('Invalid Agent definition link');
  if (inPackage) {
    const init = await fs.lstat(path.join(source, '__init__.py')).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return undefined;
      throw error;
    });
    if (!init?.isFile()) return;
  }
  await fs.mkdir(target, { mode: 0o700 });
  for (const entry of await fs.readdir(source, { withFileTypes: true })) {
    const name = entry.name;
    if (name.startsWith('.') || entry.isSymbolicLink()) continue;
    const from = path.join(source, name);
    const to = path.join(target, name);
    if (entry.isDirectory() && !excludedRuntimeDirectories.has(name.toLowerCase())) {
      await copyWorkerRuntime(from, to, true);
    } else if (entry.isFile() && (name.endsWith('.py') || name.endsWith('.md')
      || (inPackage && name.endsWith('.json')))) {
      await copyDefinition(from, to);
    }
  }
}

/** Never clone the Agent directory: it can also contain uploads, outputs and live task state. */
export async function createItemWorkspace(agentId: string) {
  const definitionDir = path.join(getAgentsDataDir(), agentId);
  const root = await fs.realpath(getDataRoot());
  const source = await fs.realpath(definitionDir);
  if (source !== path.join(root, 'agents', agentId)) throw new Error('Invalid Agent definition');
  const dataRoot = await fs.mkdtemp(path.join(await fs.realpath(tmpdir()), 'originos-item-'));
  const agentBaseDir = path.join(dataRoot, 'agents', agentId);
  const remove = () => fs.rm(dataRoot, { recursive: true, force: true });
  try {
    await fs.mkdir(agentBaseDir, { recursive: true, mode: 0o700 });
    const entries = new Set(await fs.readdir(source));
    for (const name of [...documents, ...directories]) {
      if (entries.has(name)) await copyDefinition(path.join(source, name), path.join(agentBaseDir, name));
    }
    if (entries.has('runtime')) {
      await copyWorkerRuntime(path.join(source, 'runtime'), path.join(agentBaseDir, 'runtime'));
    }
    // Role Agents install links to data/skills/<code>. Materialize the trusted target, never an outbound link.
    if (entries.has('.skills')) {
      const installed = path.join(source, '.skills');
      if (await fs.realpath(installed) !== installed) throw new Error('Invalid installed skills directory');
      await fs.mkdir(path.join(agentBaseDir, '.skills'));
      for (const code of await fs.readdir(installed)) {
        const entry = path.join(installed, code);
        const skill = await fs.realpath(entry);
        if (skill !== entry && skill !== path.join(root, 'skills', code)) throw new Error('Invalid installed skill');
        const target = path.join(agentBaseDir, '.skills', code);
        await fs.mkdir(target);
        // Installed skills can also be run standalone. Do not import uploads or generated files from those runs.
        const names = new Set(await fs.readdir(skill));
        for (const name of ['SKILL.md', 'references', 'scripts', 'assets']) {
          if (names.has(name)) await copyDefinition(path.join(skill, name), path.join(target, name));
        }
      }
    }
    return { dataRoot, agentBaseDir, definitionDir, remove };
  } catch (error) {
    await remove();
    throw error;
  }
}

/** Flatten only the authorized display names. Keep the primary and every unambiguous name,
 * including later names which already have a numeric prefix. Never overwrite a sibling. */
function itemFiles(attachments: readonly ItemSessionAttachment[]): ChatFileReference[] {
  if (!attachments.length || attachments.length > CHAT_FILE_LIMITS.maxCount) throw new Error('Invalid item attachment count');
  const key = (name: string) => name.normalize('NFKC').toLowerCase();
  const original = new Set(attachments.map(file => key(file.name)));
  const used = new Set<string>();
  return attachments.map(({ name, bytes, mimeType, digest }) => {
    if (reserved.has(key(name)) || !/^[a-f0-9]{64}$/.test(digest)) throw new Error('Invalid item attachment');
    let local = name;
    if (used.has(key(name))) {
      let n = 2;
      do { local = `${n++}-${name}`; }
      while (used.has(key(local)) || original.has(key(local)));
    }
    used.add(key(local));
    return { name: local, path: local, size: bytes, mimeType };
  });
}

export async function stageItemAttachments(
  directory: string, attachments: readonly ItemSessionAttachment[], text: string,
) {
  const versions: Array<() => Promise<void>> = [];
  const files = itemFiles(attachments);
  const message = composeChatAttachments(text, files);
  parseChatFiles(files, message.content, message.images);
  // Preserve the display order, but put the primary file last on disk for latest-upload fallback.
  for (let i = files.length - 1; i >= 0; i--) {
    const { name, size } = files[i]!;
    const snapshot = attachments[i]!;
    const digest = snapshot.digest;
    if (await fs.realpath(directory) !== directory) throw new Error('Invalid item attachment');
    const file = path.join(directory, name);
    const handle = await fs.open(file, 'wx', 0o400);
    try {
      const hash = createHash('sha256');
      let length = 0;
      for await (const part of snapshot.read()) {
        if (!(part instanceof Uint8Array) || length + part.byteLength > size) throw new Error('Invalid item bytes');
        length += part.byteLength;
        hash.update(part);
        await handle.writeFile(part);
      }
      const stat = await handle.stat({ bigint: true });
      if (length !== size || stat.size !== BigInt(size) || hash.digest('hex') !== digest) {
        throw new Error('Item attachment changed');
      }
      versions.push(async () => {
        const current = await fs.lstat(file, { bigint: true });
        if (!current.isFile() || current.nlink !== 1n || current.ino !== stat.ino || current.dev !== stat.dev
          || current.ctimeNs !== stat.ctimeNs || current.mtimeNs !== stat.mtimeNs || current.size !== stat.size
          || await fs.realpath(file) !== file) throw new Error('Item attachment changed');
      });
    } finally {
      await handle.close();
    }
  }
  return {
    ...message,
    async verify() {
      for (const check of versions) await check();
    },
  };
}
