import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { openSentFile } from '../open-sent-file';

const invoke = vi.fn();
beforeEach(() => {
  invoke.mockClear();
  vi.stubGlobal('electron', { isElectron: true, ipcRenderer: { invoke } });
});
afterEach(() => { vi.unstubAllGlobals(); });

it.each([
  ['/Users/me/data/agents/a/', '零件 (1).STEP', '/Users/me/data/agents/a/零件 (1).STEP'],
  ['data/agents/engine-3d', '模型 (1).glb', 'agents/engine-3d/模型 (1).glb'],
  ['data/agents/engine-3d/', '场景.gltf', 'agents/engine-3d/场景.gltf'],
  ['C:\\data\\agents\\a\\', '图纸.dwg', 'C:/data/agents/a/图纸.dwg'],
  ['data\\agents\\a', '图纸.dxf', 'agents/a/图纸.dxf'],
  ['data/projects/p/', '需求说明.docx', 'projects/p/需求说明.docx'],
  ['agents/a', '记录.xlsx', 'agents/a/记录.xlsx'],
])('resolves %s and %s for FS_OPEN', async (directory, name, expected) => {
  await openSentFile(directory, name);
  expect(invoke).toHaveBeenCalledWith('fs:open', expected);
});

it.each([
  '', '.', '..', '../other.pdf', '..\\other.pdf', 'dir/file.pdf', '/tmp/file.pdf', 'C:\\tmp\\file.pdf',
  'file:other.pdf', 'NUL.pdf', 'a\0.pdf', 'a.pdf.', 'a.pdf ', 'a.pdf.exe', 'a.LNK', 'a.url',
  'a.command', 'a.bat', 'a.ps1', 'a.sh', 'a.desktop', 'a.js', 'a.app', 'a.html',
])('rejects unsafe or unrecognized upload names before IPC (%j)', async name => {
  await expect(openSentFile('data/agents/a', name)).rejects.toThrow();
  expect(invoke).not.toHaveBeenCalled();
});

it('does not fall back to the data root for a missing or invalid working directory', async () => {
  await expect(openSentFile(undefined, 'notes.pdf')).rejects.toThrow();
  await expect(openSentFile('data/agents/../other', 'notes.pdf')).rejects.toThrow();
  expect(invoke).not.toHaveBeenCalled();
});
