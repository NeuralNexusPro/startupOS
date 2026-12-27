import { describe, expect, it, vi } from 'vitest';
import { createFlowBatchInputs } from '../local-batch-inputs';
import type { StandaloneBatchScope } from '@originos/core/modules/collaboration-runtime/facade';

// Exercise the desktop authorization path with Node's Windows semantics on every CI host.
vi.mock('node:path', async original => ({ default: (await original<typeof import('node:path')>()).win32 }));
vi.mock('node:os', () => ({ homedir: () => 'C:\\Users\\Owner' }));
vi.mock('@originos/core/lib/features/agent-collaboration', () => ({}));
vi.mock('node:fs', async original => ({
  ...await original<typeof import('node:fs')>(),
  promises: {
    realpath: async (file: string) => file === 'C:\\junction' ? 'D:\\other' : file.replace(/^[a-z]:/, s => s.toUpperCase()),
    async lstat(file: string) {
      if (file.includes('.collaboration-batch-inputs')) throw Object.assign(new Error(), { code: 'ENOENT' });
      return { isDirectory: () => true, dev: 1n, ino: 2n, birthtimeNs: 3n };
    },
  },
}));
vi.mock('../local-batch-inputs-flow', () => ({
  createFlowBatchReader: () => undefined,
  resolveFlowBatchSource: async () => ({
    binding: { scope: { definitionId: 'flow' }, definitionVersion: 1 },
    message: request, itemAgentIds: ['worker'], dispatchScope: scope, dispatchDeliveryId: 'dispatch',
  }),
}));

let request: string;
const scope: StandaloneBatchScope = {
  userId: 'default', runId: 'run', workItemId: 'run:dispatch', assignedAgentId: 'dispatcher',
  attemptId: 'attempt', claimOperationId: 'claim', sessionId: 'session', toolName: 'manifest', toolCallId: 'call',
};
const signal = new AbortController().signal;
const confirmDirectory = vi.fn<[], Promise<boolean>>();
function authorize(message: string) {
  request = message;
  confirmDirectory.mockResolvedValue(false);
  return createFlowBatchInputs({
    root: 'C:\\OriginOS\\data', sessionTool: 'session', dispatchTool: scope.toolName, confirmDirectory,
    storage: {
      isAsyncEncryptionAvailable: async () => true, getSelectedStorageBackend: () => 'gnome_libsecret',
      encryptStringAsync: async text => Buffer.from(text),
      decryptStringAsync: async data => ({ result: data.toString(), shouldReEncrypt: false }),
    },
  }).authorizeBatch(scope, signal);
}

describe('Windows 本机批量输入目录', () => {
  const dwg = 'C:\\OS15-12cc5646\\kit\\DWG';
  const long = 'D:\\' + 'drawings\\'.repeat(30) + '图纸';
  it.each([
    [dwg, dwg], ['图纸目录：“c:/OS15-12cc5646/kit\\DWG/”', dwg],
    ['开始处理\r\n目录：D:/共享 图纸/设计', 'D:\\共享 图纸\\设计'], [long, long],
  ])('只在列举前确认解析后的本机目录 %s', async (message, directory) => {
    const grant = await authorize(message);
    expect(grant?.input.kind).toBe('directory');
    expect(confirmDirectory).not.toHaveBeenCalled();
    await expect(grant!.listInputs(signal)).rejects.toThrow('未获准');
    expect(confirmDirectory).toHaveBeenCalledWith(directory, expect.objectContaining({ definitionId: 'flow' }));
  });

  it.each([
    'C:\\', 'D:/', 'C:DWG', '\\DWG', '/DWG', '\\\\server\\share\\DWG', '//server/share/DWG',
    '\\\\?\\C:\\DWG', '\\\\.\\C:\\DWG', 'C:\\NUL\\DWG', 'C:/COM1.txt/DWG', 'C:/DWG:stream',
    'C:\\input\\..\\DWG', 'C:/input/../DWG', 'C:\\private-key\\DWG', 'C:\\.hidden\\DWG',
    'C:\\Users\\Owner', 'c:\\users\\owner', 'C:\\OriginOS', 'C:\\OriginOS\\data', 'C:/originos/DATA/agents',
    'C:\\junction', dwg + '\nD:\\other', dwg + '\nbm-0123456789abcdef01234567',
  ])('拒绝不安全或混合的输入 %s', async message => {
    expect(await authorize(message)).toBeNull();
    expect(confirmDirectory).not.toHaveBeenCalled();
  });
});
