/**
 * windowsSdk 探测超时 —— 子进程卡死时必须 kill + 走既有降级路径。
 *
 * 覆盖点：
 *   - `runWithEofStdin`（clang++ `-v -E` 探测）：超时 reject、正常 close 行为不变
 *   - `readMsvcVersion`（cl.exe banner 探测）：超时 resolve(null)
 *   - `discoverSystemIncludes`：探测超时 → 返回 null（降级）而不是永久挂起
 *
 * 用假 child（EventEmitter）+ fake timers 模拟「永远不 close」的探测进程，
 * 不依赖真实 clang / cl.exe（Linux 沙箱也没有）。
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { EventEmitter } from 'node:events';
import * as path from 'node:path';
import type * as FsPromises from 'node:fs/promises';
import type { Logger } from '@core/logger';

const { spawnMock, accessMock, findClangdSharedMock, locateClangDriverFromMock } = vi.hoisted(
  () => ({
    spawnMock: vi.fn(),
    accessMock: vi.fn(),
    findClangdSharedMock: vi.fn(),
    locateClangDriverFromMock: vi.fn(),
  }),
);

vi.mock('node:child_process', () => ({ spawn: spawnMock }));

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof FsPromises>();
  return { ...actual, access: accessMock };
});

vi.mock('@clangd/locator/clangdLocator', () => ({
  findClangdShared: findClangdSharedMock,
  locateClangDriverFrom: locateClangDriverFromMock,
}));

import { runWithEofStdin, readMsvcVersion, discoverSystemIncludes } from '@clangd/windowsSdk';

interface FakeChild extends EventEmitter {
  stdout: EventEmitter;
  stderr: EventEmitter;
  stdin: { end: ReturnType<typeof vi.fn> };
  kill: ReturnType<typeof vi.fn>;
}

function makeFakeChild(): FakeChild {
  const child = new EventEmitter() as FakeChild;
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.stdin = { end: vi.fn() };
  child.kill = vi.fn();
  return child;
}

function makeLogger() {
  const warn = vi.fn();
  const logger = {
    info: vi.fn(),
    warn,
    error: vi.fn(),
    debug: vi.fn(),
  } as unknown as Logger;
  return { logger, warn };
}

const MSVC_ROOT = 'C:\\VS\\MSVC\\14.39.33519';
const CLANG_EXE = 'C:\\LLVM\\bin\\clang++.exe';

const STUB_INCLUDE_STDERR = [
  '#include <...> search starts here:',
  ' C:\\VS\\MSVC\\14.39.33519\\include',
  ' C:\\Program Files (x86)\\Windows Kits\\10\\Include\\10.0.22621.0\\ucrt',
  'End of search list.',
].join('\n');

describe('windowsSdk 探测超时', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    spawnMock.mockReset();
    accessMock.mockReset();
    findClangdSharedMock.mockReset();
    locateClangDriverFromMock.mockReset();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  describe('runWithEofStdin（clang -v -E 探测）', () => {
    it('超时后 kill 子进程并 reject', async () => {
      const child = makeFakeChild();
      spawnMock.mockReturnValue(child);

      const pending = runWithEofStdin(CLANG_EXE, ['-v', '-E', '-xc++', '-'], 20);
      const rejection = expect(pending).rejects.toThrow(/probe timed out after 20ms/);

      await vi.advanceTimersByTimeAsync(20);
      await rejection;

      expect(child.kill.mock.calls).toHaveLength(1);
    });

    it('正常 close 时行为不变：返回 stderr 且不 kill', async () => {
      const child = makeFakeChild();
      spawnMock.mockReturnValue(child);

      const pending = runWithEofStdin(CLANG_EXE, ['-v', '-E', '-xc++', '-'], 20);
      child.stderr.emit('data', Buffer.from(STUB_INCLUDE_STDERR));
      child.emit('close', 0);

      await expect(pending).resolves.toEqual({ stderr: STUB_INCLUDE_STDERR });
      expect(child.kill.mock.calls).toHaveLength(0);
      expect(child.stdin.end.mock.calls).toHaveLength(1);
    });
  });

  describe('readMsvcVersion（cl.exe banner 探测）', () => {
    it('超时后 kill 子进程并降级为 null', async () => {
      accessMock.mockResolvedValue(undefined);
      const child = makeFakeChild();
      spawnMock.mockReturnValue(child);
      const { logger, warn } = makeLogger();

      const pending = readMsvcVersion(MSVC_ROOT, logger);
      // 让 fs.access 的微任务先跑完 → spawn 已调用、计时器已挂上
      await vi.advanceTimersByTimeAsync(0);
      expect(spawnMock).toHaveBeenCalledTimes(1);

      const resolution = expect(pending).resolves.toBeNull();
      await vi.advanceTimersByTimeAsync(5_000);
      await resolution;

      expect(child.kill.mock.calls).toHaveLength(1);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('cl.exe probe timed out'));
    });

    it('正常输出时行为不变：解析 banner 版本', async () => {
      accessMock.mockResolvedValue(undefined);
      const child = makeFakeChild();
      spawnMock.mockReturnValue(child);

      const pending = readMsvcVersion(MSVC_ROOT);
      await vi.advanceTimersByTimeAsync(0);
      child.stdout.emit('data', Buffer.from('Microsoft (R) C/C++ ... 19.39.33519'));
      child.emit('close', 1); // cl.exe 无输入时会非零退出，banner 仍然可用

      await expect(pending).resolves.toBe('19.39.33519');
      expect(child.kill.mock.calls).toHaveLength(0);
    });
  });

  describe('discoverSystemIncludes 的降级路径', () => {
    it('clang 探测超时 → 返回 null（不无限等待）', async () => {
      findClangdSharedMock.mockResolvedValue({ path: 'C:\\LLVM\\bin\\clangd.exe', source: 'path' });
      locateClangDriverFromMock.mockResolvedValue(CLANG_EXE);
      const child = makeFakeChild(); // 永不 close：模拟卡死的 clang
      spawnMock.mockReturnValue(child);
      const { logger, warn } = makeLogger();

      const pending = discoverSystemIncludes(undefined, logger);
      await vi.advanceTimersByTimeAsync(5_000);
      await expect(pending).resolves.toBeNull();

      expect(child.kill.mock.calls).toHaveLength(1);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('probe timed out'));
    });

    it('正常输出时行为不变：解析出 MSVC / SDK root', async () => {
      findClangdSharedMock.mockResolvedValue({ path: 'C:\\LLVM\\bin\\clangd.exe', source: 'path' });
      locateClangDriverFromMock.mockResolvedValue(CLANG_EXE);
      accessMock.mockResolvedValue(undefined);

      // 第 1 次 spawn = clang 探测，第 2 次 = cl.exe banner
      const clangChild = makeFakeChild();
      const clChild = makeFakeChild();
      spawnMock.mockReturnValueOnce(clangChild).mockReturnValueOnce(clChild);

      const pending = discoverSystemIncludes(undefined, makeLogger().logger);
      await vi.advanceTimersByTimeAsync(0);
      clangChild.stderr.emit('data', Buffer.from(STUB_INCLUDE_STDERR));
      clangChild.emit('close', 0);
      await vi.advanceTimersByTimeAsync(0);
      clChild.stdout.emit('data', Buffer.from('19.39.33519'));
      clChild.emit('close', 1);

      // identifyRoots 用 path.sep 重组路径（Windows 为 `\`，POSIX 为 `/`），
      // 期望值必须按当前平台拼，否则断言的是测试自身的分隔符假设。
      await expect(pending).resolves.toEqual({
        msvcRoot: ['C:', 'VS', 'MSVC', '14.39.33519'].join(path.sep),
        sdkRoot: [
          'C:',
          'Program Files (x86)',
          'Windows Kits',
          '10',
          'Include',
          '10.0.22621.0',
        ].join(path.sep),
        fmsCompatibilityVersion: '19.39.33519',
      });
      expect(clangChild.kill.mock.calls).toHaveLength(0);
      expect(clChild.kill.mock.calls).toHaveLength(0);
    });
  });
});
