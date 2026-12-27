// @vitest-environment node
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { FileCollaborationMutationLock } from '../contract-execution-lock';
import { CollaborationMutationConflictError } from '../contract-execution-shared';

const key = 'run-1';
let root: string;
let lockPath: string;

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(tmpdir(), 'collaboration-lock-'));
  lockPath = path.join(root, '.collaboration-locks', `${key}.lock`);
});

afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

type Resume = (action: 'finish' | 'fail') => Promise<void>;

async function withSlowWriter(test: (resume: Resume) => Promise<void>): Promise<void> {
  const child = fork(path.join(__dirname, 'contract-execution-lock-worker.ts'), {
    execArgv: ['--import', 'tsx'],
    cwd: path.resolve(__dirname, '../../../../..'),
  });
  const send = async (command: object | string): Promise<unknown> => {
    const reply = once(child, 'message', { signal: AbortSignal.timeout(8000) });
    child.send(command);
    return (await reply)[0];
  };
  try {
    expect(await send({ root, key })).toBe('writing');
    await test(async (action) => {
      expect(await send(action)).toEqual(
        action === 'finish' ? 'released' : { error: 'Error: write failed' }
      );
    });
  } finally {
    child.kill();
  }
}

async function expectConflict(timeoutMs = 0): Promise<void> {
  const operation = vi.fn(async () => undefined);
  const contender = new FileCollaborationMutationLock(root, timeoutMs, 5);
  await expect(contender.withLock(key, operation)).rejects.toBeInstanceOf(
    CollaborationMutationConflictError
  );
  expect(operation).not.toHaveBeenCalled();
}

async function replaceOwner(): Promise<void> {
  await fs.rename(lockPath, path.join(root, 'retired.lock'));
  await fs.mkdir(lockPath);
  await fs.writeFile(path.join(lockPath, 'successor.json'), JSON.stringify({ pid: process.pid }));
}

describe('FileCollaborationMutationLock', () => {
  it('跨进程慢写超过等待时限，争用方只报告冲突，持有者写完才可接手', async () => {
    const ledger = path.join(root, 'ledger.json');
    const next = new FileCollaborationMutationLock(root, 0);
    await withSlowWriter(async (resume) => {
      await expectConflict(125);
      await expectConflict();
      await expect(next.withLock('run-2', async () => 'independent')).resolves.toBe('independent');
      expect(await fs.readFile(ledger, 'utf8')).toBe('{"revision":');
      await resume('finish');
    });
    await expect(next.withLock(key, () => fs.readFile(ledger, 'utf8'))).resolves.toBe(
      '{"revision":1}'
    );
  });

  it('外部切换持有者后，旧进程正常退出不能释放继任者的锁', async () => {
    await withSlowWriter(async (resume) => {
      await fs.rename(lockPath, path.join(root, 'retired.lock'));
      await new FileCollaborationMutationLock(root, 0).withLock(key, async () => {
        const { ino } = await fs.lstat(lockPath);
        await resume('finish');
        expect((await fs.lstat(lockPath)).ino).toBe(ino);
        await expectConflict();
      });
    });
    await expect(fs.stat(lockPath)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('跨进程写入异常后释放锁，下一次申请可以立即成功', async () => {
    await withSlowWriter((resume) => resume('fail'));
    await expect(
      new FileCollaborationMutationLock(root, 0).withLock(key, async () => 1)
    ).resolves.toBe(1);
  });

  it('初始化尚未完成时其他实例不能进入，释放后等待者只进入一次', async () => {
    const ready = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const writeFile = fs.writeFile;
    vi.spyOn(fs, 'writeFile').mockImplementationOnce(
      async (...args: Parameters<typeof writeFile>) => {
        ready.resolve();
        await resume.promise;
        await writeFile(...args);
      }
    );
    const entered: string[] = [];
    const first = new FileCollaborationMutationLock(root).withLock(key, async () =>
      entered.push('A')
    );
    await ready.promise;
    try {
      await expectConflict();
      expect(entered).toEqual([]);
    } finally {
      resume.resolve();
    }
    const second = new FileCollaborationMutationLock(root).withLock(key, async () =>
      entered.push('B')
    );
    await Promise.all([first, second]);
    expect(entered).toEqual(['A', 'B']);
  });

  it.each([false, true])(
    '初始化写入失败时回收本次锁，不调用业务操作（已部分写入 %s）',
    async (partial) => {
      const writeFile = fs.writeFile;
      const error = Object.assign(new Error('no space'), { code: 'ENOSPC' });
      vi.spyOn(fs, 'writeFile').mockImplementationOnce(async (file) => {
        if (partial) {
          await writeFile(file, '{');
        }
        throw error;
      });
      const lock = new FileCollaborationMutationLock(root, 0);
      const operation = vi.fn(async () => 1);
      await expect(lock.withLock(key, operation)).rejects.toBe(error);
      expect(operation).not.toHaveBeenCalled();
      await expect(lock.withLock(key, operation)).resolves.toBe(1);
      expect(operation).toHaveBeenCalledOnce();
    }
  );

  it('初始化期间目录被替换时拒绝进入，不清理继任者的标记', async () => {
    const writeFile = fs.writeFile;
    vi.spyOn(fs, 'writeFile').mockImplementationOnce(
      async (...args: Parameters<typeof writeFile>) => {
        await replaceOwner();
        await writeFile(...args);
      }
    );
    await expectConflict();
    expect(await fs.readdir(lockPath)).toEqual(['successor.json']);
  });

  it('删除自身标记后即使路径被替换，也保留同进程继任者的标记', async () => {
    const rmdir = fs.rmdir;
    vi.spyOn(fs, 'rmdir').mockImplementationOnce(async (target) => {
      await replaceOwner();
      await rmdir(target);
    });
    await new FileCollaborationMutationLock(root).withLock(key, async () => undefined);
    await expectConflict();
    expect(await fs.readdir(lockPath)).toEqual(['successor.json']);
  });

  it.each(['', '{', JSON.stringify({ pid: process.pid, createdAt: new Date(0) })])(
    '不清理无法确认持有者死亡的旧锁 %j',
    async (content) => {
      await fs.mkdir(path.dirname(lockPath));
      await fs.writeFile(lockPath, content);
      await fs.utimes(lockPath, new Date(0), new Date(0));
      await expectConflict();
      expect(await fs.readFile(lockPath, 'utf8')).toBe(content);
    }
  );
});
