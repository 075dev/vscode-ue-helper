/**
 * `where` 探测超时 —— `findClangToolchain` / `isClangdAvailable` 必须带
 * 5s 超时，超时（PATH 里有网络盘 / PATHEXT 查找卡死）按「未找到」降级。
 *
 * Mock 说明：源码用 `promisify(execFile)`，Node 对 execFile 定义了
 * `promisify.custom`（resolve `{ stdout, stderr }`）。所以 mock 上也挂同样的
 * symbol，否则 promisify 会退化成「resolve 单个 stdout 字符串」的通用形态，
 * 破坏 `const { stdout } = await ...` 的解构语义。
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import * as path from 'node:path';

interface ExecFileOpts {
  timeout?: number;
  windowsHide?: boolean;
}

type ProbeError = Error & { killed?: boolean; signal?: string };

interface ProbeState {
  err: ProbeError | null;
  stdout: string;
  stderr: string;
  opts?: ExecFileOpts;
}

const { execFileMock, state } = vi.hoisted(() => {
  const innerState: ProbeState = { err: null, stdout: '', stderr: '' };
  const fn = vi.fn();
  (fn as unknown as Record<symbol, unknown>)[Symbol.for('nodejs.util.promisify.custom')] = (
    _file: string,
    _args: string[],
    opts: ExecFileOpts,
  ) => {
    innerState.opts = opts;
    if (innerState.err) {
      return Promise.reject(innerState.err);
    }
    return Promise.resolve({ stdout: innerState.stdout, stderr: innerState.stderr });
  };
  return { execFileMock: fn, state: innerState };
});

vi.mock('node:child_process', () => ({ execFile: execFileMock }));

import { findClangToolchain, isClangdAvailable } from '@clangd/compileCommands/task';

function stubExecFile(err: ProbeError | null, stdout = ''): void {
  state.err = err;
  state.stdout = stdout;
  state.stderr = '';
  state.opts = undefined;
}

/** 与 Node 在 timeout 触发 kill 后回调的 error 形态保持一致 */
function timeoutError(cmd: string): ProbeError {
  return Object.assign(new Error(`Command failed: ${cmd}`), {
    killed: true,
    signal: 'SIGTERM',
  });
}

describe('where 探测超时（5s）', () => {
  beforeEach(() => {
    state.err = null;
    state.stdout = '';
    state.stderr = '';
    state.opts = undefined;
  });

  it('findClangToolchain 探测带 timeout 选项', async () => {
    stubExecFile(null, '');

    await findClangToolchain();

    expect(state.opts).toMatchObject({ timeout: 5_000, windowsHide: true });
  });

  it('isClangdAvailable 探测带 timeout 选项', async () => {
    stubExecFile(null, '');

    await expect(isClangdAvailable()).resolves.toBe(false);
    expect(state.opts).toMatchObject({ timeout: 5_000 });
  });

  it('where clang 超时 → 降级为 undefined（不抛错）', async () => {
    stubExecFile(timeoutError('where clang'));

    await expect(findClangToolchain()).resolves.toBeUndefined();
  });

  it('where clangd 超时 → 降级为 false', async () => {
    stubExecFile(timeoutError('where clangd'));

    await expect(isClangdAvailable()).resolves.toBe(false);
  });

  it('正常输出时行为不变：where clang → LLVM 根目录', async () => {
    const llvmRoot = process.platform === 'win32' ? 'C:\\LLVM' : '/opt/LLVM';
    const clangExe = path.join(llvmRoot, 'bin', 'clang.exe');
    stubExecFile(null, `${clangExe}\r\n`);

    await expect(findClangToolchain()).resolves.toBe(llvmRoot);
  });
});
