/**
 * contract-execution-lock — 协作执行账本的文件互斥锁实现（FileCollaborationMutationLock）。
 */

import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { setTimeout as delay } from 'node:timers/promises';

import { CollaborationMutationConflictError, identifier } from './contract-execution-shared';

import type { CollaborationMutationLockPort } from './contract-execution-types';

export class FileCollaborationMutationLock implements CollaborationMutationLockPort {
  constructor(
    private readonly dataRoot: string,
    private readonly timeoutMs = 5_000,
    private readonly retryMs = 10
  ) {}

  async withLock<T>(key: string, operation: () => Promise<T>): Promise<T> {
    identifier(key, 'lock key');
    const lockRoot = path.join(this.dataRoot, '.collaboration-locks');
    await fs.mkdir(lockRoot, { recursive: true });
    const lockPath = path.join(lockRoot, `${key}.lock`);
    const owner = `${randomUUID()}.json`;
    const ownerPath = path.join(lockPath, owner);
    await this.acquire(lockPath, key);
    let initialized = false;
    try {
      await fs.writeFile(
        ownerPath,
        JSON.stringify({
          pid: process.pid,
          createdAt: new Date().toISOString(),
        }),
        { flag: 'wx' }
      );
      initialized = true;
      // 若初始化期间目录已被外部替换，不得与新持有者一同进入临界区。
      const markers = await fs.readdir(lockPath);
      if (markers.length !== 1 || markers[0] !== owner) {
        throw new CollaborationMutationConflictError(`Lost mutation lock for ${key}`);
      }
      return await operation();
    } finally {
      await release(lockPath, ownerPath, initialized);
    }
  }

  private async acquire(lockPath: string, key: string): Promise<void> {
    const deadline = performance.now() + this.timeoutMs;
    do {
      try {
        // 同一路径上的旧版锁文件也会阻止 mkdir。等待时限不代表持有者的租期。
        await fs.mkdir(lockPath);
        return;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
          throw error;
        }
      }
      const remaining = deadline - performance.now();
      if (remaining <= 0) {
        break;
      }
      await delay(Math.min(this.retryMs, remaining));
    } while (performance.now() < deadline);
    throw new CollaborationMutationConflictError(`Timed out acquiring mutation lock for ${key}`);
  }
}

async function release(lockPath: string, ownerPath: string, initialized: boolean): Promise<void> {
  // 只删除本次持有的唯一标记，避免先检查再删除共享路径时误删继任者。
  try {
    await fs.unlink(ownerPath);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOTDIR' || (code === 'ENOENT' && initialized)) {
      return;
    }
    if (code !== 'ENOENT') {
      throw error;
    }
    // 初始化可能在创建标记前失败，仍需回收空目录。
  }
  try {
    await fs.rmdir(lockPath);
  } catch (error) {
    // 目录已被移走或已有新标记时，绝不递归清理。
    const code = (error as NodeJS.ErrnoException).code;
    if (!['ENOENT', 'ENOTDIR', 'ENOTEMPTY', 'EEXIST'].includes(code ?? '')) {
      throw error;
    }
  }
}
