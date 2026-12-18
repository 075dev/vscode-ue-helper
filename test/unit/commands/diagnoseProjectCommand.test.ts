/**
 * diagnoseProjectCommand.test.ts —— clangd 项目诊断命令接线测试
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import * as vscode from 'vscode';
import * as path from 'node:path';
import type { Logger } from '@core/logger';
import type { DetectionHandles } from '@detection';
import { executeDiagnoseProject } from '@commands/diagnoseProject';
import { activateCommands } from '@commands/index';
import type { Config } from '@core/config';
import type { WorkspaceState } from '@core/workspace';
import type { ClangdHandles } from '@clangd';
import type { ClangdVersionInfo } from '@clangd/locator/clangdLocator';

const mockPickProject = vi.fn<
  [{ readonly path: string }[]],
  Promise<
    { readonly path: string; readonly name: string; readonly engineVersion: string } | undefined
  >
>();

vi.mock('@ui/quickPicks', () => ({
  pickProject: (projects: { readonly path: string }[]) => mockPickProject(projects),
}));

// [clangd 实际版本] 命令层会 spawn `clangd --version` —— 单测里打桩，保持零子进程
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

function createLoggerMock(): Logger {
  return {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
    show: vi.fn(),
  } as unknown as Logger;
}

/**
 * [Phase 6 批次4] workspace 改为必填；这里给出与「未注入时的 dirname 回退」
 * 完全相同的 clangdConfigPath，保证断言与改前一致。
 */
function createWorkspaceMock(
  projectPath: string,
  engineVersion: string | null = null,
): WorkspaceState {
  return {
    clangdConfigPath: path.join(path.dirname(projectPath), '.clangd'),
    engineVersion,
    // 与改前「未注入 workspace」等价：选择解析继续走 detection.workspaceContext 的 legacy 分支
    resolveSelectedProject: () => undefined,
  } as unknown as WorkspaceState;
}

function createDetectionMock(
  projectPath: string,
  overrides: { projects?: { path: string; name: string }[] } = {},
): DetectionHandles {
  return {
    scanner: {
      scan: vi
        .fn()
        .mockResolvedValue([{ path: projectPath, name: 'MyGame', engineVersion: '5.4' }]),
    },
    workspaceContext: {
      getSelectedProject: vi.fn().mockReturnValue(projectPath),
    },
    // [P0 fix] executeDiagnoseProject 现在消费 detection.ready,扫描器 + workspaceContext 不够。
    ready: Promise.resolve({
      projects: overrides.projects ?? [{ path: projectPath, name: 'MyGame' }],
      engines: [],
      workspaceFile: projectPath.replace(/\.uproject$/i, '.code-workspace'),
      workspaceRoot: projectPath.replace(/[\\/][^\\/]+\.uproject$/i, ''),
      workspaceFolders: [],
      projectFolder: null,
      engineFolder: null,
    }),
  } as unknown as DetectionHandles;
}

describe('executeDiagnoseProject', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockResolveClangdVersion.mockResolvedValue(null);
  });

  it('Given 选中项目 When 执行诊断命令 Then 输出诊断报告并提示摘要', async () => {
    const logger = createLoggerMock();
    const projectPath = 'D:/Temp/Missing/MyGame.uproject';
    const detection = createDetectionMock(projectPath);

    const envelope = await executeDiagnoseProject(
      { clangdPath: undefined } as unknown as Config,
      logger,
      detection,
      createWorkspaceMock(projectPath),
    );

    const loggerMock = logger as unknown as {
      readonly info: ReturnType<typeof vi.fn>;
      readonly show: ReturnType<typeof vi.fn>;
    };
    expect(loggerMock.info).toHaveBeenCalledWith(
      expect.stringContaining('Clangd Project Diagnostic'),
    );
    expect(loggerMock.show).toHaveBeenCalledOnce();
    expect(vscode.window.showInformationMessage).toHaveBeenCalledWith(
      expect.stringContaining('failed'),
      'Open Output',
    );
    // [契约对齐] 诊断执行成功即 ok;检查结果(overallStatus)属于 data
    expect(envelope.ok).toBe(true);
    expect(envelope.error).toBeUndefined();
    const data = envelope.data as { overallStatus: string };
    expect(['warning', 'error']).toContain(data.overallStatus);
  });

  it('Given 无项目可选 When 执行诊断命令 Then 返回 PROJECT_NOT_DETECTED envelope', async () => {
    mockPickProject.mockResolvedValue(undefined);
    const logger = createLoggerMock();
    const detection = createDetectionMock('D:/Temp/Empty/None.uproject', { projects: [] });

    const envelope = await executeDiagnoseProject(
      { clangdPath: undefined } as unknown as Config,
      logger,
      detection,
      createWorkspaceMock('D:/Temp/Empty/None.uproject'),
    );

    expect(envelope.ok).toBe(false);
    expect(envelope.error?.code).toBe('PROJECT_NOT_DETECTED');
    // warning 弹窗语义保持原样(_resolve 内部触发)
    expect(vscode.window.showWarningMessage).toHaveBeenCalled();
  });

  it('Given 已知引擎版本 When 诊断 Then 探测实际 clangd 版本并进入报告的 advisory 检查', async () => {
    mockResolveClangdVersion.mockResolvedValue({
      raw: '16.0.6',
      major: 16,
      minor: 0,
      patch: 6,
    });
    const logger = createLoggerMock();
    const projectPath = 'D:/Temp/Missing/MyGame.uproject';
    const detection = createDetectionMock(projectPath);
    const config = { clangdPath: 'C:/llvm/bin/clangd.exe' } as unknown as Config;

    const envelope = await executeDiagnoseProject(
      config,
      logger,
      detection,
      createWorkspaceMock(projectPath, '5.4'),
    );

    expect(mockResolveClangdVersion).toHaveBeenCalledWith(config.clangdPath, logger);
    const data = envelope.data as {
      readonly checks: readonly { name: string; status: string; message: string }[];
    };
    const clangdCheck = data.checks.find((check) => check.name === 'clangdVersion');
    // UE 5.4 建议 clangd 17，实际 16 → warn（只提示，不 fail）
    expect(clangdCheck?.status).toBe('warn');
    expect(clangdCheck?.message).toContain('16.0.6');
    expect(clangdCheck?.message).toContain('17');
  });

  it('Given 引擎版本未知 When 诊断 Then 不探测 clangd 且该检查 skip', async () => {
    const logger = createLoggerMock();
    const projectPath = 'D:/Temp/Missing/MyGame.uproject';
    const detection = createDetectionMock(projectPath);

    const envelope = await executeDiagnoseProject(
      { clangdPath: undefined } as unknown as Config,
      logger,
      detection,
      createWorkspaceMock(projectPath),
    );

    expect(mockResolveClangdVersion).not.toHaveBeenCalled();
    const data = envelope.data as { readonly checks: readonly { name: string; status: string }[] };
    expect(data.checks.find((check) => check.name === 'clangdVersion')?.status).toBe('skip');
  });
});

describe('activateCommands diagnoseProject wiring', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('Given 命令激活 When 注册命令 Then 包含 vscodeUEHelper.diagnoseProject', () => {
    const context = { subscriptions: [] } as unknown as vscode.ExtensionContext;
    const logger = createLoggerMock();
    const detection = createDetectionMock('D:/Temp/MyGame.uproject');

    activateCommands(
      context,
      {} as Config,
      logger,
      detection,
      {} as ClangdHandles,
      {} as WorkspaceState,
    );

    expect(vscode.commands.registerCommand).toHaveBeenCalledWith(
      'vscodeUEHelper.diagnoseProject',
      expect.any(Function),
    );
  });

  it('package.json manifest 包含 diagnoseProject 命令和命令面板入口', async () => {
    const pkg = (await import('../../../package.json')) as unknown as {
      readonly contributes: {
        readonly commands: readonly { readonly command: string }[];
        readonly menus: { readonly commandPalette: readonly { readonly command: string }[] };
      };
    };
    const commandIds = pkg.contributes.commands.map((command) => command.command);
    const paletteIds = pkg.contributes.menus.commandPalette.map((entry) => entry.command);

    expect(commandIds).toContain('vscodeUEHelper.diagnoseProject');
    expect(paletteIds).toContain('vscodeUEHelper.diagnoseProject');
  });
});
