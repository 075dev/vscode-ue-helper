/**
 * tools.test.ts —— MCP tools 单测
 *
 * Phase 11 SSoT 包 4 红测 → 绿测:
 * - MCP_TOOLS 列表正确(6 个,不含已废弃的 ue_toggle_completion_mode)
 * - 未设 context 时 callTool 同步返回 ok=false 错误
 * - 6 个 case 各自 dispatch 到对应 executeXxx 并传 silent=true
 *
 * 测试通过 vi.mock 把 6 个 @commands/* 模块打桩——
 * 这样 callTool switch 各分支都能验证,不需要真跑命令(命令路径覆盖
 * 由 test/unit/commands/ 单独负责)。
 */

import { describe, it, expect, vi, beforeEach, afterEach, type Mock } from 'vitest';

// ============================================================
// 顶部 mock —— vitest 自动 hoist vi.mock,但 mock factory 里的回调函数
// 必须在 hoist 阶段可枚举,因此抽到顶层 const。
// ============================================================

type MockedExecute = Mock<unknown[], Promise<unknown>>;

const mockExecuteBuild = vi.fn<unknown[], Promise<unknown>>();
const mockExecuteLaunchEditor = vi.fn<unknown[], Promise<unknown>>();
const mockExecuteLiveCoding = vi.fn<unknown[], Promise<unknown>>();
const mockExecuteGenerateCompileCommands = vi.fn<unknown[], Promise<unknown>>();
const mockExecuteSetSystemIncludes = vi.fn<unknown[], Promise<unknown>>();
const mockShowProjectInfo = vi.fn<unknown[], Promise<unknown>>();

vi.mock('@commands/build', () => ({
  executeBuild: (...args: unknown[]) => mockExecuteBuild(...args),
}));
vi.mock('@commands/launchEditor', () => ({
  executeLaunchEditor: (...args: unknown[]) => mockExecuteLaunchEditor(...args),
}));
vi.mock('@commands/liveCoding', () => ({
  executeLiveCoding: (...args: unknown[]) => mockExecuteLiveCoding(...args),
}));
vi.mock('@commands/generateCompileCommands', () => ({
  executeGenerateCompileCommands: (...args: unknown[]) =>
    mockExecuteGenerateCompileCommands(...args),
}));
vi.mock('@commands/setSystemIncludes', () => ({
  executeSetSystemIncludes: (...args: unknown[]) => mockExecuteSetSystemIncludes(...args),
}));
vi.mock('@commands/showProjectInfo', () => ({
  showProjectInfo: (...args: unknown[]) => mockShowProjectInfo(...args),
}));

// [clangd 实际版本] `callToolResultAsync('ue_status')` 会先 probe 一次预热缓存 ——
// 单测里打桩，保持零子进程（真实探测/缓存语义由 locator 自己的测试覆盖）。
const { mockResolveClangdVersion } = vi.hoisted(() => ({
  mockResolveClangdVersion: vi.fn<
    [configuredPath?: string, logger?: Logger],
    Promise<ClangdVersionInfo | null>
  >(),
}));

vi.mock('@clangd/locator/clangdLocator', async (importOriginal) => {
  const actual: unknown = await importOriginal();
  return {
    ...(actual as Record<string, unknown>),
    resolveClangdVersion: (configuredPath?: string, logger?: Logger) =>
      mockResolveClangdVersion(configuredPath, logger),
  };
});

// ============================================================
// 测试主体 import (hoist 之后)
// ============================================================

import { MCP_TOOLS, callTool, callToolResultAsync, setMCPContext, getMCPContext } from '@mcp/tools';
import {
  rememberBuildSnapshot,
  resetLastBuildSnapshot,
  markBuildInProgress,
} from '@build/lastBuild';
import type { Config } from '@core/config';
import type { Logger } from '@core/logger';
import type { DetectionHandles } from '@detection';
import type { WorkspaceState } from '@core/workspace';
import type { ClangdOps } from '@clangd/clangdOps';
import {
  clearClangdVersionCache,
  readClangdVersion,
  type ClangdVersionInfo,
} from '@clangd/locator/clangdLocator';

// ============================================================
// fake handles —— 任何 callTool 调用都基于这套 inputs
// ============================================================

const fakeConfig = {
  useMCP: 'auto',
  platform: 'Win64',
  configuration: 'Development',
  target: 'Editor',
  clangdPath: '',
  userAddFlags: [],
} as unknown as Config;

// 顶层 spy const —— 避免 unbound-method 误判 (vi.mocked(spy) 不引用 method extraction)
const fakeLogInfo = vi.fn<unknown[], void>();
const fakeLogWarn = vi.fn<unknown[], void>();
const fakeLogError = vi.fn<unknown[], void>();
const fakeLogDebug = vi.fn<unknown[], void>();

const fakeLogger = {
  info: fakeLogInfo,
  warn: fakeLogWarn,
  error: fakeLogError,
  debug: fakeLogDebug,
} as unknown as Logger;

const fakeDetection = {
  ready: Promise.resolve({
    projects: [],
    engines: [],
    workspaceFile: undefined,
    workspaceRoot: undefined,
    workspaceFolders: [],
    projectFolder: null,
    engineFolder: null,
  }),
  workspaceContext: {
    getSelectedProject: vi.fn<unknown[], string | undefined>(),
    getSelectedEngine: vi.fn<unknown[], string | undefined>(),
    setProject: vi.fn<unknown[], Promise<void>>(),
    setEngine: vi.fn<unknown[], Promise<void>>(),
  },
} as unknown as DetectionHandles;

const fakeWorkspace = {
  resolveSelectedProject: vi.fn<unknown[], undefined>(),
  resolveSelectedEngine: vi.fn<unknown[], undefined>(),
} as unknown as WorkspaceState;

const fakeClangdOps = {
  exists: vi.fn<unknown[], Promise<boolean>>(),
} as unknown as ClangdOps;

/**
 * 让 fire-and-forget 的 mock 触发完成。callTool 是同步签名,真实 executeXxx 是 async,
 * mock 触发在下一轮 microtask 队列。多次 await + setImmediate 等待,避开 require-await
 * 与 unbound-method 误报。
 */
async function flushMicrotasks(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await new Promise<void>((resolve) => {
    setImmediate(resolve);
  });
}

/** 通用 helper —— 调 callTool 后等 mock 触发再断言 */
async function expectDispatched(
  toolName: string,
  mockFn: MockedExecute,
  args: Record<string, unknown>,
  expectedMockArgs: readonly unknown[],
): Promise<void> {
  const parsed = JSON.parse(callTool(toolName, args)) as {
    ok: boolean;
    dispatched?: string;
    mode?: string;
    error?: string;
  };
  expect(parsed.ok).toBe(true);
  expect(parsed.dispatched).toBe(toolName);
  await flushMicrotasks();
  expect(mockFn).toHaveBeenCalledTimes(1);
  expect(mockFn).toHaveBeenCalledWith(...expectedMockArgs);
}

describe('MCP tools', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetLastBuildSnapshot();
    clearClangdVersionCache();
    mockResolveClangdVersion.mockResolvedValue(null);
    const all: readonly MockedExecute[] = [
      mockExecuteBuild,
      mockExecuteLaunchEditor,
      mockExecuteLiveCoding,
      mockExecuteGenerateCompileCommands,
      mockExecuteSetSystemIncludes,
      mockShowProjectInfo,
    ];
    for (const m of all) {
      m.mockResolvedValue(undefined);
    }
    setMCPContext({
      config: fakeConfig,
      logger: fakeLogger,
      detection: fakeDetection,
      workspace: fakeWorkspace,
      clangdOps: fakeClangdOps,
    });
  });

  afterEach(() => {
    setMCPContext(null);
  });

  // ============================================================
  // 1. MCP_TOOLS schema
  // ============================================================

  it('MCP_TOOLS 含 10 个工具且不含已废弃的 ue_toggle_completion_mode', () => {
    expect(MCP_TOOLS).toHaveLength(10);
    const names = MCP_TOOLS.map((t) => t.name);
    expect(names).toEqual([
      'ue_build',
      'ue_rebuild',
      'ue_clean',
      'ue_get_build_errors',
      'ue_launch_editor',
      'ue_live_coding',
      'ue_generate_compile_commands',
      'ue_show_project_info',
      'ue_set_system_includes',
      'ue_status',
    ]);
    expect(MCP_TOOLS.find((t) => t.name === 'ue_toggle_completion_mode')).toBeUndefined();
  });

  it('ue_build schema 包含 mode enum 与 module 属性', () => {
    const tool = MCP_TOOLS.find((t) => t.name === 'ue_build');
    expect(tool).toBeDefined();
    const props = tool?.inputSchema.properties as Record<
      string,
      { enum?: string[]; type?: string; description?: string }
    >;
    expect(props.mode?.enum).toEqual(['build', 'rebuild', 'clean']);
    // [add-002] module 可选参数:schema 有描述,无 enum
    expect(props.module?.type).toBe('string');
    expect(props.module?.description).toContain('UBT -Module=');
    expect(props.module?.enum).toBeUndefined();
  });

  // ============================================================
  // [MCP annotations / outputSchema]
  // ============================================================

  it('工具名唯一', () => {
    const names = MCP_TOOLS.map((t) => t.name);
    expect(new Set(names).size).toBe(names.length);
  });

  it('只读工具标注 readOnlyHint=true 且 destructiveHint=false', () => {
    for (const name of ['ue_status', 'ue_get_build_errors', 'ue_show_project_info']) {
      const tool = MCP_TOOLS.find((t) => t.name === name);
      expect(tool?.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false });
    }
  });

  it('破坏性工具（clean / rebuild）标注 destructiveHint=true 且非只读', () => {
    for (const name of ['ue_clean', 'ue_rebuild']) {
      const tool = MCP_TOOLS.find((t) => t.name === name);
      expect(tool?.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true });
    }
  });

  it('写操作但不破坏源码的工具：readOnlyHint=false 且 destructiveHint=false', () => {
    for (const name of [
      'ue_build',
      'ue_launch_editor',
      'ue_live_coding',
      'ue_generate_compile_commands',
      'ue_set_system_includes',
    ]) {
      const tool = MCP_TOOLS.find((t) => t.name === name);
      expect(tool?.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: false });
    }
  });

  it('所有工具都声明 annotations；idempotentHint 只在语义确定处出现', () => {
    for (const tool of MCP_TOOLS) {
      expect(tool.annotations).toBeDefined();
    }
    // 只读工具与「同参数收敛到同一状态」的 set_system_includes 才标幂等
    const idempotent = MCP_TOOLS.filter((t) => t.annotations?.idempotentHint === true)
      .map((t) => t.name)
      .sort();
    expect(idempotent).toEqual([
      'ue_get_build_errors',
      'ue_set_system_includes',
      'ue_show_project_info',
      'ue_status',
    ]);
    // build / rebuild / clean 每次都真实执行 → 不写该 hint（不瞎标）
    for (const name of ['ue_build', 'ue_rebuild', 'ue_clean']) {
      expect(MCP_TOOLS.find((t) => t.name === name)?.annotations?.idempotentHint).toBeUndefined();
    }
  });

  it('只有同步读工具声明 outputSchema，且顶层为 object', () => {
    const withSchema = MCP_TOOLS.filter((t) => t.outputSchema !== undefined)
      .map((t) => t.name)
      .sort();
    expect(withSchema).toEqual(['ue_get_build_errors', 'ue_status']);
    for (const name of withSchema) {
      const tool = MCP_TOOLS.find((t) => t.name === name);
      expect(tool?.outputSchema?.type).toBe('object');
      expect(tool?.outputSchema?.properties ?? {}).toHaveProperty('ok');
    }
  });

  it('ue_status outputSchema 描述现有返回结构（project/engine 可为 null）', () => {
    const props = MCP_TOOLS.find((t) => t.name === 'ue_status')?.outputSchema?.properties as Record<
      string,
      { type?: unknown; properties?: Record<string, unknown>; required?: string[] }
    >;
    expect(Object.keys(props)).toEqual(
      expect.arrayContaining(['ok', 'project', 'engine', 'build', 'capabilities']),
    );
    expect(props.project?.type).toEqual(['object', 'null']);
    expect(props.project?.properties).toHaveProperty('path');
    expect(props.engine?.type).toEqual(['object', 'null']);
    expect(props.build?.required).toEqual(['configuration', 'target', 'platform']);
    const caps = props.capabilities?.properties as Record<string, unknown>;
    expect(Object.keys(caps)).toEqual(
      expect.arrayContaining(['version', 'supported', 'recommendedClangd', 'capabilities']),
    );
    // [clangd 实际版本] toolchain.clangdVersion 与返回结构同步
    const toolchain = props.toolchain?.properties as Record<string, unknown>;
    expect(toolchain).toHaveProperty('clangdPath');
    expect(toolchain).toHaveProperty('clangdVersion');
    expect(MCP_TOOLS.find((t) => t.name === 'ue_status')?.outputSchema?.required).toContain(
      'toolchain',
    );
  });

  it('ue_get_build_errors outputSchema 覆盖 hasResult 两分支', () => {
    const props = MCP_TOOLS.find((t) => t.name === 'ue_get_build_errors')?.outputSchema
      ?.properties as Record<string, { type?: unknown; properties?: Record<string, unknown> }>;
    expect(Object.keys(props)).toEqual(
      expect.arrayContaining(['ok', 'hasResult', 'buildId', 'reason', 'note', 'build']),
    );
    const build = props.build?.properties as Record<string, unknown>;
    expect(Object.keys(build)).toEqual(
      expect.arrayContaining([
        'buildId',
        'ok',
        'totals',
        'errorCount',
        'warningCount',
        'filesWithErrors',
        'diagnostics',
      ]),
    );
  });

  it('annotations / outputSchema 经 JSON 序列化后仍存在（provider → stdio 透传前提）', () => {
    const roundTripped = JSON.parse(JSON.stringify(MCP_TOOLS)) as typeof MCP_TOOLS;
    const status = roundTripped.find((t) => t.name === 'ue_status');
    expect(status?.annotations?.readOnlyHint).toBe(true);
    expect(status?.outputSchema?.type).toBe('object');
    const build = roundTripped.find((t) => t.name === 'ue_build');
    expect(build?.annotations?.destructiveHint).toBe(false);
  });

  it('异步 MCP 调用等待命令完成并返回真实命令结果', async () => {
    mockExecuteBuild.mockResolvedValue({
      ok: true,
      data: { buildId: 'build-123', succeeded: true },
    });

    const result = await callToolResultAsync('ue_build', {});

    expect(result.isError).toBe(false);
    expect(JSON.parse(result.text)).toEqual({
      ok: true,
      data: { buildId: 'build-123', succeeded: true },
    });
    expect(mockExecuteBuild).toHaveBeenCalledWith(
      'build',
      fakeConfig,
      fakeLogger,
      fakeDetection,
      fakeWorkspace,
      true,
      undefined,
      undefined,
    );
  });

  // ============================================================
  // 2. context 缺失 / 未知工具
  // ============================================================

  it('未设 context 时 callTool 同步返回 ok=false 契约错误(MCP_CONTEXT_NOT_INITIALIZED)', () => {
    setMCPContext(null);
    expect(getMCPContext()).toBeNull();
    const parsed = JSON.parse(callTool('ue_build', {})) as {
      ok: boolean;
      error: { code: string; message: string };
    };
    expect(parsed.ok).toBe(false);
    expect(parsed.error.code).toBe('MCP_CONTEXT_NOT_INITIALIZED');
    expect(parsed.error.message).toMatch(/MCP context not initialized/);
  });

  it('未知工具返回 ok=false 契约错误(UNKNOWN_TOOL)', () => {
    const parsed = JSON.parse(callTool('ue_unknown', {})) as {
      ok: boolean;
      error: { code: string; message: string };
    };
    expect(parsed.ok).toBe(false);
    expect(parsed.error.code).toBe('UNKNOWN_TOOL');
    expect(parsed.error.message).toContain('Unknown tool: ue_unknown');
  });

  // ============================================================
  // 3. 6 个 case dispatch + silent = true 透传
  // ============================================================

  // [add-002] ue_build dispatch 带 statusBar/module 占位(silent 后两个位置参数)
  it('ue_build dispatch 到 executeBuild(mode=rebuild, ..., silent=true)', async () => {
    await expectDispatched('ue_build', mockExecuteBuild, { mode: 'rebuild' }, [
      'rebuild',
      fakeConfig,
      fakeLogger,
      fakeDetection,
      fakeWorkspace,
      true,
      undefined,
      undefined,
    ]);
  });

  it('ue_build mode 缺省时默认 build', async () => {
    const parsed = JSON.parse(callTool('ue_build', {})) as { mode?: string };
    expect(parsed.mode).toBe('build');
    await flushMicrotasks();
    expect(mockExecuteBuild).toHaveBeenCalledWith(
      'build',
      fakeConfig,
      fakeLogger,
      fakeDetection,
      fakeWorkspace,
      true,
      undefined,
      undefined,
    );
  });

  it('ue_build 非法 mode 字符串 normalize 为 build', () => {
    const parsed = JSON.parse(callTool('ue_build', { mode: 'garbage' })) as { mode?: string };
    expect(parsed.mode).toBe('build');
  });

  // ============================================================
  // 3.2 [add-002] ue_build 单模块过滤(module 参数)
  // ============================================================

  it('ue_build 带 module 透传到 executeBuild 第 8 参', async () => {
    await expectDispatched('ue_build', mockExecuteBuild, { module: 'Foo' }, [
      'build',
      fakeConfig,
      fakeLogger,
      fakeDetection,
      fakeWorkspace,
      true,
      undefined,
      'Foo',
    ]);
    // dispatch 响应无 warning
    const parsed = JSON.parse(callTool('ue_build', { module: 'Foo' })) as { warning?: string };
    await flushMicrotasks();
    expect(parsed.warning).toBeUndefined();
  });

  it('ue_build mode=rebuild 携带 module → 忽略 module 并返回 warning', async () => {
    const parsed = JSON.parse(callTool('ue_build', { mode: 'rebuild', module: 'Foo' })) as {
      ok: boolean;
      mode?: string;
      warning?: string;
    };
    expect(parsed.ok).toBe(true);
    expect(parsed.mode).toBe('rebuild');
    expect(parsed.warning).toContain('module ignored');
    await flushMicrotasks();
    expect(mockExecuteBuild).toHaveBeenCalledWith(
      'rebuild',
      fakeConfig,
      fakeLogger,
      fakeDetection,
      fakeWorkspace,
      true,
      undefined,
      undefined,
    );
  });

  it('ue_build mode=clean 携带 module → 同样忽略并返回 warning', async () => {
    const parsed = JSON.parse(callTool('ue_build', { mode: 'clean', module: 'Foo' })) as {
      warning?: string;
    };
    expect(parsed.warning).toContain('module ignored');
    await flushMicrotasks();
    expect(mockExecuteBuild).toHaveBeenCalledWith(
      'clean',
      fakeConfig,
      fakeLogger,
      fakeDetection,
      fakeWorkspace,
      true,
      undefined,
      undefined,
    );
  });

  it('ue_build module 为空白字符串时视为未提供(不透传,无 warning)', async () => {
    const parsed = JSON.parse(callTool('ue_build', { module: '   ' })) as { warning?: string };
    expect(parsed.warning).toBeUndefined();
    await flushMicrotasks();
    expect(mockExecuteBuild).toHaveBeenCalledWith(
      'build',
      fakeConfig,
      fakeLogger,
      fakeDetection,
      fakeWorkspace,
      true,
      undefined,
      undefined,
    );
  });

  it('[评审 major] ue_build module 含 cmd 元字符时白名单拒绝(warning,不透传)', async () => {
    // 命令注入样本:引号提前闭合 -Module=" 引出 & calc
    const parsed = JSON.parse(callTool('ue_build', { module: 'x" & calc & "' })) as {
      ok: boolean;
      warning?: string;
    };
    expect(parsed.ok).toBe(true);
    expect(parsed.warning).toContain('ignored');
    await flushMicrotasks();
    expect(mockExecuteBuild).toHaveBeenCalledWith(
      'build',
      fakeConfig,
      fakeLogger,
      fakeDetection,
      fakeWorkspace,
      true,
      undefined,
      undefined,
    );
  });

  it('ue_launch_editor dispatch silent=true', async () => {
    await expectDispatched('ue_launch_editor', mockExecuteLaunchEditor, {}, [
      fakeConfig,
      fakeLogger,
      fakeDetection,
      fakeWorkspace,
      true,
    ]);
  });

  it('ue_live_coding dispatch silent=true', async () => {
    await expectDispatched('ue_live_coding', mockExecuteLiveCoding, {}, [
      fakeConfig,
      fakeLogger,
      fakeDetection,
      fakeWorkspace,
      true,
    ]);
  });

  it('ue_generate_compile_commands dispatch silent=true', async () => {
    await expectDispatched('ue_generate_compile_commands', mockExecuteGenerateCompileCommands, {}, [
      fakeConfig,
      fakeLogger,
      fakeDetection,
      fakeWorkspace,
      true,
    ]);
  });

  it('ue_show_project_info dispatch silent=true', async () => {
    await expectDispatched('ue_show_project_info', mockShowProjectInfo, {}, [
      fakeConfig,
      fakeLogger,
      fakeDetection,
      fakeWorkspace,
      true,
    ]);
  });

  it('ue_set_system_includes dispatch silent=true 并透传 clangdOps', async () => {
    await expectDispatched('ue_set_system_includes', mockExecuteSetSystemIncludes, {}, [
      fakeConfig,
      fakeLogger,
      fakeDetection,
      fakeWorkspace,
      fakeClangdOps,
      true,
    ]);
  });

  // ============================================================
  // 3.1 [借鉴 engine-link] ue_rebuild / ue_clean / ue_get_build_errors
  // ============================================================

  it('ue_rebuild dispatch 到 executeBuild(mode=rebuild, silent=true)', async () => {
    await expectDispatched('ue_rebuild', mockExecuteBuild, {}, [
      'rebuild',
      fakeConfig,
      fakeLogger,
      fakeDetection,
      fakeWorkspace,
      true,
    ]);
  });

  it('ue_clean dispatch 到 executeBuild(mode=clean, silent=true)', async () => {
    await expectDispatched('ue_clean', mockExecuteBuild, {}, [
      'clean',
      fakeConfig,
      fakeLogger,
      fakeDetection,
      fakeWorkspace,
      true,
    ]);
  });

  it('ue_get_build_errors 无快照时返回 hasResult=false(不 fire-and-forget)', () => {
    resetLastBuildSnapshot();
    const parsed = JSON.parse(callTool('ue_get_build_errors', {})) as {
      ok: boolean;
      hasResult: boolean;
    };
    expect(parsed.ok).toBe(true);
    expect(parsed.hasResult).toBe(false);
    expect(mockExecuteBuild).not.toHaveBeenCalled();
  });

  it('ue_get_build_errors 有快照时返回 build 摘要(计数/文件去重/诊断明细)', () => {
    rememberBuildSnapshot({
      buildId: 'b-tools-1',
      startedAtIso: '2026-09-12T00:00:00.000Z',
      mode: 'build',
      ok: false,
      cancelled: false,
      exitCode: 2,
      durationMs: 1234,
      finishedAtIso: '2026-09-12T00:00:00.000Z',
      diagnostics: [
        {
          file: 'C:/proj/Source/A.cpp',
          line: 10,
          severity: 'error',
          code: 'C2065',
          message: 'undeclared identifier',
          raw: 'raw',
        },
        {
          file: 'C:/proj/Source/A.cpp',
          line: 20,
          severity: 'warning',
          code: 'C4100',
          message: 'unreferenced',
          raw: 'raw',
        },
        {
          file: 'C:/proj/Source/B.cpp',
          line: 5,
          severity: 'error',
          code: 'C2039',
          message: 'not a member',
          raw: 'raw',
        },
      ],
    });

    const parsed = JSON.parse(callTool('ue_get_build_errors', {})) as {
      ok: boolean;
      hasResult: boolean;
      build: {
        ok: boolean;
        exitCode: number;
        totals: { errors: number; warnings: number; notes: number };
        filesWithErrors: string[];
        diagnostics: unknown[];
        diagnosticsTruncated: boolean;
      };
    };

    expect(parsed.ok).toBe(true);
    expect(parsed.hasResult).toBe(true);
    expect(parsed.build.exitCode).toBe(2);
    expect(parsed.build.totals).toEqual({ errors: 2, warnings: 1, notes: 0 });
    expect(parsed.build.filesWithErrors).toEqual(['C:/proj/Source/A.cpp', 'C:/proj/Source/B.cpp']);
    expect(parsed.build.diagnostics).toHaveLength(3);
    expect(parsed.build.diagnosticsTruncated).toBe(false);
  });

  it('[add-002] ue_get_build_errors 快照带 module 时 build.module 透出', () => {
    rememberBuildSnapshot({
      buildId: 'b-tools-2',
      startedAtIso: '2026-09-25T00:00:00.000Z',
      mode: 'build',
      module: 'XianDreamwalking',
      ok: true,
      cancelled: false,
      exitCode: 0,
      durationMs: 800,
      finishedAtIso: '2026-09-25T00:00:00.000Z',
      diagnostics: [],
    });

    const parsed = JSON.parse(callTool('ue_get_build_errors', {})) as {
      ok: boolean;
      hasResult: boolean;
      build: { module?: string; errorCount: number };
    };

    expect(parsed.ok).toBe(true);
    expect(parsed.hasResult).toBe(true);
    expect(parsed.build.module).toBe('XianDreamwalking');
  });

  it('[add-002] ue_get_build_errors 全量构建快照无 module 字段', () => {
    rememberBuildSnapshot({
      buildId: 'b-tools-3',
      startedAtIso: '2026-09-25T00:00:00.000Z',
      mode: 'build',
      ok: true,
      cancelled: false,
      exitCode: 0,
      durationMs: 800,
      finishedAtIso: '2026-09-25T00:00:00.000Z',
      diagnostics: [],
    });

    const parsed = JSON.parse(callTool('ue_get_build_errors', {})) as {
      build: { module?: string };
    };

    expect(parsed.build.module).toBeUndefined();
  });

  // ============================================================
  // 4. fire-and-forget 错误捕获
  // ============================================================

  it('executeXxx 抛错时 logger.error 收到(mcp fire-and-forget 不会让 MCP 死掉)', async () => {
    mockExecuteBuild.mockRejectedValueOnce(new Error('boom'));
    const parsed = JSON.parse(callTool('ue_build', {})) as { ok: boolean };
    expect(parsed.ok).toBe(true);
    await flushMicrotasks();
    expect(fakeLogError).toHaveBeenCalled();
    const errCall = fakeLogError.mock.calls[0];
    expect(String(errCall?.[0])).toContain('ue_build');
  });

  // ============================================================
  // 5. ue_status —— [借鉴 unreal-engine-mcp 的 ue_status]
  // ============================================================

  it('ue_status 返回引擎版本 + 构建配置 + 版本能力矩阵', () => {
    setMCPContext({
      config: fakeConfig,
      logger: fakeLogger,
      detection: fakeDetection,
      workspace: {
        engine: { version: '5.3.2', path: 'C:/UE_5.3' },
        project: { name: 'MyGame', path: 'D:/Proj/MyGame.uproject' },
      } as unknown as WorkspaceState,
    });

    const parsed = JSON.parse(callTool('ue_status', {})) as {
      ok: boolean;
      engine: { version: string; path: string } | null;
      project: { name: string; path: string } | null;
      build: { configuration: string; target: string; platform: string };
      capabilities: {
        supported: boolean;
        recommendedClangd: string | null;
        capabilities: { id: string; supported: boolean }[];
      };
    };

    expect(parsed.ok).toBe(true);
    expect(parsed.engine?.version).toBe('5.3.2');
    expect(parsed.project?.name).toBe('MyGame');
    expect(parsed.build).toEqual({
      configuration: 'Development',
      target: 'Editor',
      platform: 'Win64',
    });
    expect(parsed.capabilities.supported).toBe(true);
    expect(parsed.capabilities.recommendedClangd).toBe('16.0.6');
    expect(
      parsed.capabilities.capabilities.find((cap) => cap.id === 'responseFileCommands')?.supported,
    ).toBe(true);
  });

  it('ue_status 在未检测到引擎时返回 null 引擎并给出未知版本结论', () => {
    setMCPContext({
      config: fakeConfig,
      logger: fakeLogger,
      detection: fakeDetection,
      workspace: {} as unknown as WorkspaceState,
    });

    const parsed = JSON.parse(callTool('ue_status', {})) as {
      ok: boolean;
      engine: null;
      project: null;
      capabilities: { supported: boolean; major: number | null; recommendedClangd: null };
    };

    expect(parsed.ok).toBe(true);
    expect(parsed.engine).toBeNull();
    expect(parsed.project).toBeNull();
    expect(parsed.capabilities.major).toBeNull();
    expect(parsed.capabilities.supported).toBe(false);
    expect(parsed.capabilities.recommendedClangd).toBeNull();
  });

  it('ue_status 未探测过 clangd 版本时 toolchain.clangdVersion 为 null（不猜）', () => {
    setMCPContext({
      config: fakeConfig,
      logger: fakeLogger,
      detection: fakeDetection,
      workspace: {} as unknown as WorkspaceState,
    });

    const parsed = JSON.parse(callTool('ue_status', {})) as {
      toolchain: { clangdPath: string | null; clangdVersion: unknown };
    };

    // fakeConfig.clangdPath 是空串 → 归一为 null（自动检测）
    expect(parsed.toolchain).toEqual({ clangdPath: null, clangdVersion: null });
  });

  it('ue_status 探测成功后 toolchain 报告实际 clangd 路径与版本', async () => {
    const clangdPath = 'C:/llvm/bin/clangd.exe';
    await readClangdVersion(clangdPath, {
      execFile: () => Promise.resolve({ stdout: 'clangd version 16.0.6\n', stderr: '' }),
    });

    const parsed = JSON.parse(callTool('ue_status', {})) as {
      toolchain: { clangdPath: string; clangdVersion: { raw: string; major: number } };
    };

    expect(parsed.toolchain.clangdPath).toBe(clangdPath);
    expect(parsed.toolchain.clangdVersion).toEqual({
      raw: '16.0.6',
      major: 16,
      minor: 0,
      patch: 6,
    });
  });

  it('callToolResultAsync(ue_status) 先探测 clangd 版本再返回', async () => {
    mockResolveClangdVersion.mockResolvedValue(null);

    const result = await callToolResultAsync('ue_status', {});

    expect(mockResolveClangdVersion).toHaveBeenCalledWith(fakeConfig.clangdPath, fakeLogger);
    expect(JSON.parse(result.text)).toMatchObject({ ok: true, toolchain: { clangdVersion: null } });
  });

  // ============================================================
  // 6. [D8] 构建快照早退收口 + fire-and-forget 吞错修复
  // ============================================================

  it('[D8] 构建进行中:ue_get_build_errors 返回 hasResult=false + reason=build-in-progress', () => {
    // 先放一份旧快照(上一次成功构建),再标记新构建进行中
    rememberBuildSnapshot({
      buildId: 'b-old',
      startedAtIso: '2026-10-25T00:00:00.000Z',
      mode: 'build',
      ok: true,
      cancelled: false,
      exitCode: 0,
      durationMs: 10,
      finishedAtIso: '2026-10-25T00:00:00.000Z',
      diagnostics: [],
    });
    markBuildInProgress('b-running');

    const parsed = JSON.parse(callTool('ue_get_build_errors', {})) as {
      ok: boolean;
      hasResult: boolean;
      reason?: string;
      buildId?: string;
      build?: unknown;
    };

    expect(parsed.ok).toBe(true);
    expect(parsed.hasResult).toBe(false);
    expect(parsed.reason).toBe('build-in-progress');
    expect(parsed.buildId).toBe('b-running');
    // 关键:进行中时不回旧快照 —— 否则 agent 会把上次结果当本次结果
    expect(parsed.build).toBeUndefined();
  });

  it('[D8] 有快照时顶层 buildId 与 build.buildId 一致', () => {
    rememberBuildSnapshot({
      buildId: 'b-final',
      startedAtIso: '2026-10-25T00:00:00.000Z',
      mode: 'build',
      ok: false,
      cancelled: false,
      exitCode: 2,
      durationMs: 10,
      finishedAtIso: '2026-10-25T00:00:00.000Z',
      diagnostics: [],
    });

    const parsed = JSON.parse(callTool('ue_get_build_errors', {})) as {
      buildId?: string;
      build: { buildId?: string; startedAtIso?: string };
    };

    expect(parsed.buildId).toBe('b-final');
    expect(parsed.build.buildId).toBe('b-final');
    expect(parsed.build.startedAtIso).toBe('2026-10-25T00:00:00.000Z');
  });

  it('[D8] 空态返回 reason=no-build', () => {
    resetLastBuildSnapshot();
    const parsed = JSON.parse(callTool('ue_get_build_errors', {})) as {
      hasResult: boolean;
      reason?: string;
    };
    expect(parsed.hasResult).toBe(false);
    expect(parsed.reason).toBe('no-build');
  });

  it('[D8] dispatch resolve 出错误信封时也记日志(不只 catch rejection)', async () => {
    mockExecuteBuild.mockResolvedValueOnce({
      ok: false,
      error: { code: 'PROJECT_NOT_DETECTED', message: 'No .uproject selected.' },
    });
    const parsed = JSON.parse(callTool('ue_build', {})) as { ok: boolean };
    expect(parsed.ok).toBe(true);
    await flushMicrotasks();

    expect(fakeLogError).toHaveBeenCalled();
    const logged = fakeLogError.mock.calls.map((c) => String(c?.[0])).join('\n');
    expect(logged).toContain('ue_build');
    expect(logged).toContain('PROJECT_NOT_DETECTED');
  });
});
