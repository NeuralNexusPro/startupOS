import { beforeEach, describe, expect, it, vi } from 'vitest';
import { getMacUpdateBlockReason, guideMacInstallation } from '../mac-update-location';

const mocks = vi.hoisted(() => ({
  access: vi.fn(),
  exists: vi.fn(),
  open: vi.fn(),
  move: vi.fn(),
  prompt: vi.fn(),
  quit: vi.fn(),
  release: vi.fn(),
  lock: vi.fn(),
}));
vi.mock('node:fs', () => ({ accessSync: mocks.access, existsSync: mocks.exists, constants: { W_OK: 2 } }));
vi.mock('node:child_process', () => ({ execFile: mocks.open }));
vi.mock('electron', () => ({
  app: {
    isPackaged: true,
    getPath: () => '/Users/test',
    moveToApplicationsFolder: mocks.move,
    requestSingleInstanceLock: mocks.lock,
    releaseSingleInstanceLock: mocks.release,
    quit: mocks.quit,
  },
  dialog: { showMessageBox: mocks.prompt },
}));

function readOnly() {
  mocks.access.mockImplementation(() => { throw Object.assign(new Error(), { code: 'EROFS' }); });
}

const executable = '/OriginOS CE.app/Contents/MacOS/OriginOS CE';

describe('macOS update location', () => {
  it('blocks a translocated process without consulting a different installed copy', () => {
    const exe = `/private/var/folders/some/T/AppTranslocation/uuid/d${executable}`;
    expect(getMacUpdateBlockReason(exe, 'darwin')).toContain('应用程序');
    expect(getMacUpdateBlockReason(exe, 'darwin', false)).toBeUndefined();
    expect(getMacUpdateBlockReason(exe, 'win32')).toBeUndefined();
    expect(mocks.access).not.toHaveBeenCalled();
  });

  it('checks the parent volume, not bundle permissions or the /Volumes prefix', () => {
    readOnly();
    expect(getMacUpdateBlockReason(`/Volumes/OriginOS CE${executable}`, 'darwin')).toContain('只读');
    expect(mocks.access).toHaveBeenCalledWith('/Volumes/OriginOS CE', 2);
    mocks.access.mockReset();
    expect(getMacUpdateBlockReason(`/Volumes/External${executable}`, 'darwin')).toBeUndefined();
    mocks.access.mockImplementation(() => { throw Object.assign(new Error(), { code: 'EPERM' }); });
    expect(getMacUpdateBlockReason(`/Applications${executable}`, 'darwin')).toBeUndefined();
  });

  it('does not prompt for ordinary installed copies', async () => {
    expect(await guideMacInstallation('darwin')).toBe(false);
    expect(mocks.prompt).not.toHaveBeenCalled();
  });
});

describe('startup from a read-only volume', () => {
  beforeEach(() => {
    readOnly();
    mocks.prompt.mockResolvedValue({ response: 0 });
  });

  it('allows later without touching the lock or installation', async () => {
    mocks.prompt.mockResolvedValueOnce({ response: 1 });
    expect(await guideMacInstallation('darwin')).toBe(false);
    expect(mocks.move).not.toHaveBeenCalled();
    expect(mocks.release).not.toHaveBeenCalled();
    expect(mocks.quit).not.toHaveBeenCalled();
  });

  it('lets Electron move and relaunch only after consent', async () => {
    mocks.move.mockReturnValue(true);
    expect(await guideMacInstallation('darwin')).toBe(true);
    expect(mocks.prompt.mock.invocationCallOrder[0]).toBeLessThan(mocks.move.mock.invocationCallOrder[0] ?? 0);
    expect(mocks.open).not.toHaveBeenCalled();
  });

  it('declines newly discovered conflicts and lets the user continue after a failed move', async () => {
    mocks.move.mockImplementation(({ conflictHandler }) => conflictHandler('exists'));
    expect(await guideMacInstallation('darwin')).toBe(false);
    expect(mocks.prompt).toHaveBeenLastCalledWith(expect.objectContaining({ type: 'warning' }));
    expect(mocks.quit).not.toHaveBeenCalled();
  });

  it.each(['/Applications', '/Users/test/Applications'])('hands off the lock to an existing copy in %s', async dir => {
    mocks.exists.mockImplementation(file => file === dir + executable);
    mocks.open.mockImplementation((_command, _args, done) => done(null));
    expect(await guideMacInstallation('darwin')).toBe(true);
    expect(mocks.release.mock.invocationCallOrder[0]).toBeLessThan(mocks.open.mock.invocationCallOrder[0] ?? 0);
    expect(mocks.open).toHaveBeenCalledWith('/usr/bin/open', ['-n', `${dir}/OriginOS CE.app`], expect.any(Function));
    expect(mocks.open.mock.invocationCallOrder[0]).toBeLessThan(mocks.quit.mock.invocationCallOrder[0] ?? 0);
    expect(mocks.move).not.toHaveBeenCalled();
  });

  it.each([true, false])('resumes after open failure only if lock reacquired: %s', async locked => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    mocks.exists.mockReturnValue(true);
    mocks.open.mockImplementation((_command, _args, done) => done(new Error('open failed')));
    mocks.lock.mockReturnValue(locked);
    expect(await guideMacInstallation('darwin')).toBe(!locked);
    expect(mocks.lock).toHaveBeenCalledOnce();
    expect(mocks.quit).toHaveBeenCalledTimes(locked ? 0 : 1);
    if (locked) expect(mocks.prompt).toHaveBeenLastCalledWith(expect.objectContaining({ type: 'warning' }));
  });
});
