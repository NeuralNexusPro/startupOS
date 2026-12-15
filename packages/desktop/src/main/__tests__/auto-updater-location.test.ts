import { EventEmitter } from 'node:events';
import { app, dialog } from 'electron';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AutoUpdaterManager } from '../auto-updater';
import { getMacUpdateBlockReason, MAC_UPDATE_LOCATION_HELP } from '../mac-update-location';

vi.mock('electron', () => ({
  app: { isPackaged: true, getVersion: () => '0.6.1' },
  BrowserWindow: { getAllWindows: () => [] },
  dialog: { showMessageBox: vi.fn() },
  ipcMain: { removeHandler: vi.fn(), handle: vi.fn() },
}));
vi.mock('../mac-update-location', async (importOriginal) => ({
  ...await importOriginal<typeof import('../mac-update-location')>(),
  getMacUpdateBlockReason: vi.fn(),
}));

function setup(platform: NodeJS.Platform = 'darwin') {
  const manager = new AutoUpdaterManager(undefined, platform);
  const updater = Object.assign(new EventEmitter(), {
    autoInstallOnAppQuit: true,
    checkForUpdates: vi.fn(),
    downloadUpdate: vi.fn(),
    quitAndInstall: vi.fn(),
  });
  const loadOptionalModule = vi.fn(async (name: string) => name === 'electron-updater' ? { autoUpdater: updater } : null);
  Object.assign(manager, { loadOptionalModule });
  return { manager, updater, loadOptionalModule };
}

const blocked = { status: 'unsupported', available: false, error: MAC_UPDATE_LOCATION_HELP };
const nativeError = new Error('Cannot update while running on a read-only volume.');

afterEach(() => {
  vi.useRealTimers();
  Object.assign(app, { isPackaged: true });
});

describe('macOS updater location protection', () => {
  it('keeps startup and manual checks idle until the user relaunches from Applications', async () => {
    vi.useFakeTimers();
    vi.mocked(getMacUpdateBlockReason).mockReturnValue(MAC_UPDATE_LOCATION_HELP);
    const { manager, loadOptionalModule } = setup();
    await manager.initialize();
    const check = vi.spyOn(manager, 'checkForUpdates');
    manager.scheduleAutoCheck();
    await vi.advanceTimersByTimeAsync(31000);
    expect(check).not.toHaveBeenCalled();
    expect(loadOptionalModule).not.toHaveBeenCalled();
    expect(manager.getState()).toMatchObject(blocked);
    expect(await manager.checkForUpdates({ manual: true })).toMatchObject(blocked);
    expect(await manager.downloadUpdate({ manual: true })).toMatchObject(blocked);
    expect(manager.installDownloadedUpdate()).toMatchObject(blocked);
  });

  it.each(['download', 'install'])('checks location again before %s', async (action) => {
    const { manager, updater } = setup();
    await manager.initialize();
    await manager.checkForUpdates({ manual: true });
    updater.emit('update-available', { version: '0.6.2' });
    if (action === 'install') {
      await manager.downloadUpdate({ manual: true });
      updater.emit('update-downloaded');
    }
    vi.mocked(getMacUpdateBlockReason).mockReturnValue(MAC_UPDATE_LOCATION_HELP);
    if (action === 'download') await manager.downloadUpdate({ manual: true });
    else manager.installDownloadedUpdate();
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(manager.getState()).toMatchObject(blocked);
    expect(updater.downloadUpdate).toHaveBeenCalledTimes(action === 'download' ? 0 : 1);
    expect(updater.autoInstallOnAppQuit).toBe(false);
    expect(updater.quitAndInstall).not.toHaveBeenCalled();
  });

  it.each(['check', 'download', 'event'])('translates native %s errors and ignores late success events', async (source) => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const { manager, updater } = setup();
    await manager.initialize();
    if (source === 'check') updater.checkForUpdates.mockRejectedValue(nativeError);
    await manager.checkForUpdates({ manual: true });
    if (source === 'download') {
      updater.emit('update-available', { version: '0.6.2' });
      updater.downloadUpdate.mockImplementation(async () => {
        updater.emit('update-downloaded');
        throw nativeError;
      });
      await manager.downloadUpdate();
    }
    if (source === 'event') updater.emit('error', nativeError);
    updater.emit('download-progress', { percent: 100 });
    updater.emit('update-downloaded');
    expect(manager.getState()).toMatchObject(blocked);
    expect(manager.getState().error).toContain('应用程序');
    expect(manager.getState().error).not.toContain('read-only volume');
    expect(dialog.showMessageBox).not.toHaveBeenCalled();
    expect(updater.autoInstallOnAppQuit).toBe(false);
  });

  it('allows a normal installed copy to check, download and restart', async () => {
    const { manager, updater } = setup();
    await manager.initialize();
    await manager.checkForUpdates({ manual: true });
    updater.emit('update-available', { version: '0.6.2' });
    await manager.downloadUpdate({ manual: true });
    updater.emit('update-downloaded');
    manager.installDownloadedUpdate();
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(updater.checkForUpdates).toHaveBeenCalledOnce();
    expect(updater.downloadUpdate).toHaveBeenCalledOnce();
    expect(updater.quitAndInstall).toHaveBeenCalledOnce();
  });

  it('skips the macOS probe on Windows and in development', async () => {
    const { manager, updater } = setup('win32');
    await manager.initialize();
    await manager.checkForUpdates();
    expect(updater.checkForUpdates).toHaveBeenCalledOnce();
    Object.assign(app, { isPackaged: false });
    const dev = setup();
    await dev.manager.initialize();
    expect(dev.loadOptionalModule).not.toHaveBeenCalled();
    expect(getMacUpdateBlockReason).not.toHaveBeenCalled();
  });
});
