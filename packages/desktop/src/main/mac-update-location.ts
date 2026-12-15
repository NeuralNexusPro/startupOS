import { app, dialog } from 'electron';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { accessSync, constants, existsSync } from 'node:fs';
import { posix as path } from 'node:path';

const openApplication = promisify(execFile);

export const MAC_UPDATE_LOCATION_HELP = '当前位置为只读，无法更新。请退出 OriginOS CE，从「应用程序」重新打开后检查更新。若尚未安装，请先在 Finder 中将它拖入「应用程序」。';

/** Check the running bundle, not another copy that happens to be installed. */
export function getMacUpdateBlockReason(
  executablePath = process.execPath,
  platform: NodeJS.Platform = process.platform,
  isPackaged = app.isPackaged,
): string | undefined {
  if (platform !== 'darwin' || !isPackaged) return undefined;
  if (executablePath.split(path.sep).includes('AppTranslocation')) return MAC_UPDATE_LOCATION_HELP;

  // Probe the directory containing the .app. macOS can deny write access to
  // protected bundles with EPERM even on a writable volume.
  const parentDirectory = path.resolve(path.dirname(executablePath), '../../..');
  try {
    accessSync(parentDirectory, constants.W_OK);
  } catch (error: unknown) {
    // EPERM/EACCES can be directory protection. They do not prove a read-only volume.
    if ((error as NodeJS.ErrnoException).code === 'EROFS') return MAC_UPDATE_LOCATION_HELP;
  }
  return undefined;
}

/** Returns true when startup should stop because another installed copy is opening. */
export async function guideMacInstallation(platform: NodeJS.Platform = process.platform): Promise<boolean> {
  if (!getMacUpdateBlockReason(process.execPath, platform)) return false;

  const installedPath = [
    '/Applications/OriginOS CE.app',
    path.join(app.getPath('home'), 'Applications/OriginOS CE.app'),
  ].find(candidate => !process.execPath.startsWith(`${candidate}/`) &&
    existsSync(path.join(candidate, 'Contents/MacOS/OriginOS CE')));
  const { response } = await dialog.showMessageBox({
    type: 'info',
    title: installedPath ? 'OriginOS CE 已安装' : '安装 OriginOS CE',
    message: installedPath ? '打开已安装的 OriginOS CE？' : '将 OriginOS CE 移到「应用程序」？',
    detail: installedPath
      ? '当前打开的是只读副本。打开「应用程序」中的版本后，即可正常安装更新。'
      : '当前正从只读位置运行。移到「应用程序」后，即可正常安装更新。你的项目和设置会保留。',
    buttons: [installedPath ? '打开已安装的版本' : '移到应用程序并打开', '稍后处理'],
    defaultId: 0,
    cancelId: 1,
  });
  if (response !== 0) return false;

  try {
    if (installedPath) {
      // A launched copy must be able to acquire the shared userData instance lock.
      app.releaseSingleInstanceLock();
      // Force a new process: opening by bundle ID can refocus this read-only copy.
      await openApplication('/usr/bin/open', ['-n', installedPath]);
      app.quit();
      return true;
    }

    // An app may have appeared after the prompt. Never silently replace that copy.
    const moved = app.moveToApplicationsFolder({ conflictHandler: () => false });
    if (moved) return true;
  } catch (error: unknown) {
    console.error('[mac-installation] Could not open or install the application', error);
    if (installedPath && !app.requestSingleInstanceLock()) {
      app.quit();
      return true;
    }
  }

  await dialog.showMessageBox({
    type: 'warning',
    title: '请从「应用程序」打开',
    message: '暂未完成安装',
    detail: '你可以继续使用当前副本。需要更新时，请先退出应用，再在 Finder 中将 OriginOS CE 拖入「应用程序」并重新打开。已有安装请直接从「应用程序」打开。',
    buttons: ['继续使用'],
  });
  return false;
}
