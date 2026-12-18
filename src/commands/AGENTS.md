<!-- Parent: ../AGENTS.md -->
# commands 模块知识库

> 治理参考：`.qiling/planning/context/constitution.md`。Command 层是宪法 §II 的“编排面”：**只做参数收集 → 调用下层 → 结果展示**；业务逻辑一律交给 `@build` / `@clangd` / `@detection` / `@core/workspace`，禁止命令层重新实现或重复派生路径。Command handler 同时是 VS Code 的 `commands.*` 注册入口与 MCP `callTool` 的 dispatch 目标（宪法 §IV：单一真相源）。

## 模块概述

**28 个 VS Code 命令处理器**（`package.json#contributes.commands` 中实际暴露的命令数；`src/commands/index.ts` 的 `track` 计数器以单点数字报告），用户交互的主入口点。所有命令绑定到 `vscodeUEHelper.*` 命名空间。

## 命令列表

| 命令 ID                   | 实现文件                     | 功能                                                 |
| ------------------------- | ---------------------------- | ---------------------------------------------------- |
| `showProjectInfo`         | `showProjectInfo.ts`         | 显示项目 / 引擎检测结果                              |
| `build`                   | `build.ts`                   | UBT 构建（`executeBuild('build', ...)`）             |
| `rebuild`                 | `build.ts`                   | 清理 + 构建（`executeBuild('rebuild', ...)`）        |
| `clean`                   | `build.ts`                   | 清理构建产物（`executeBuild('clean', ...)`）         |
| `launchEditor`            | `launchEditor.ts`            | 启动 Unreal Editor（Windows only）                   |
| `liveCoding`              | `liveCoding.ts`              | Live Coding 热重载（Windows only）                   |
| `generateCompileCommands` | `generateCompileCommands.ts` | 生成 `compile_commands.json`                         |
| `createProject`           | `createProject.ts`           | 创建 UE Clangd 项目脚手架                            |
| `diagnoseProject`         | `diagnoseProject.ts`         | 诊断 Clangd 项目（输出报告）                         |
| `installRules`            | `installRules.ts`            | 安装 AI Agent 规则                                   |
| `uninstall`               | `uninstall.ts`               | 清理所有生成文件                                     |
| `setSystemIncludes`       | `setSystemIncludes.ts`       | 设置 MSVC + Windows SDK 系统包含路径（Windows only） |
| `openWorkspaceFile`       | `openWorkspaceFile.ts`       | 打开 `.code-workspace`                               |
| `openTerminalInNewWindow`  | `openTerminalInNewWindow.ts` | 在独立 OS 窗口打开终端（cwd 取右键目录）              |
| `selectConfig`            | `selectConfig.ts`            | 选择构建配置                                         |
| `selectTarget`            | `selectTarget.ts`            | 选择构建目标                                         |
| `enableClangdProxy`       | `enableClangdProxy.ts`       | 启用 Clangd LSP 代理                                 |
| `disableClangdProxy`      | `disableClangdProxy.ts`      | 禁用 Clangd LSP 代理                                 |
| `showClangdProxyStatus`   | `showClangdProxyStatus.ts`   | 显示 Clangd 代理状态                                 |
| `showControlPanel`        | `showControlPanel.ts`        | 打开控制面板 webview                                 |
| `refreshProjectExplorer`  | `refreshProjectExplorer.ts`  | 手动刷新项目目录树                                   |
| `openProjectExplorerFile` | `openProjectExplorerFile.ts` | 项目目录树触发的文件打开                             |

> **`toggleCompletionMode` 已删除**（Phase 9 / H4-B / Plan B 收束）：fast/slow 已统一为 slow，`src/commands/index.ts` 中不注册此命令，`package.json#contributes.commands` 也不再有此定义。补全重写改为 `CompletionModeController.rewriteClangd()` 单入口，详见 `src/clangd/AGENTS.md`。

## 支持文件（非命令）

| 文件              | 职责                                                                                                                                                                                                                                                                                                     |
| ----------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `_resolve.ts`     | 命令链选择项目 / 引擎的公共 helper（Phase 11 包 1 引入） —— 收敛 `resolveProjectOrPick` / `resolveEngineOrPick` / `persistSelection`，消除原本散落在 6 个命令文件里的"读 selection → auto-pick → picker fallback → showWarning"重复模式。`silent` 参数专为 MCP `callTool` 路径设计，命令面板默认 `false` |
| `firstRunInit.ts` | 首次打开插件的一次性初始化编排（`.code-workspace#settings.vscodeUEHelper.initialized` 标记）                                                                                                                                                                                                             |
| `firstRunInitJsonc.ts` | [第 7 步拆分] `.code-workspace` 的 JSONC 文本级定点编辑（`setInitializedInJsonc` / `defaultInitializedJson` 及扫描/purge 辅助函数），纯函数、零 IO |
| `firstRunInitWorkspaceFile.ts` | [第 7 步拆分] 标记探测与原子写入（`isFirstRunVscodeWorkspace` / `markInitializedInWorkspace`，temp + rename + json5 兜底校验） |
| `firstRunInitReport.ts` | [第 7 步拆分] 首次初始化失败上报（OutputChannel 全栈 + View Log / Retry / Dismiss 弹窗） |

## 实现模式

### 标准命令函数签名

```typescript
export async function executeXxx(
  config: Config, // 全局配置
  logger: Logger, // 日志器（命令层也用 [commands] 前缀区分）
  detection: DetectionHandles, // 检测层句柄（兼容老调用点）
  workspace: WorkspaceState, // [Phase 6 批次1–6] 必填：activateCommands 恒注入（MCP 侧 MCPContext.workspace 同为必填）
  clangdOps?: ClangdOps, // [Phase 8] 需要写 .clangd 的命令必须传
  silent?: boolean, // [Phase 11] MCP 路径用，跳过 UI 交互
): Promise<void>;
```

### 注册模式（`src/commands/index.ts`）

```typescript
let commandCount = 0;
const track = (label: string, fn: (...args: unknown[]) => unknown): void => {
  commandCount += 1;
  registerCommand(context, label, fn);
};
track('vscodeUEHelper.build', () => executeBuild('build', config, logger, detection, workspace));
// ... 28 处 track(...) 调用
logger.info(`[commands] registered ${commandCount} commands`);
```

`track` 同时承担：① `vscode.commands.registerCommand`；② 推入 `context.subscriptions`；③ 日志打印实际注册数；满足宪法 §III 的 lifecycle ownership 与 observable logs。

## 关键约定

### 错误处理

```typescript
try {
  // 业务逻辑
} catch (err) {
  logger.error('[commands] operation failed:', err);
  vscode.window.showErrorMessage(t('key.error'));
}
```

日志必须带 `[commands]` 前缀；用户可见字符串一律 i18n 双语（宪法 C6）。

### 用户交互

- **成功**：`showInformationMessage` + 日志
- **警告**：`showWarningMessage` + 日志
- **错误**：`showErrorMessage` + 日志
- **选择**：`showQuickPick` 返回 `T | undefined`

### 依赖管理

- 每个命令只依赖它真正需要的模块。
- **禁止在命令层做复杂业务逻辑** —— 委托给对应模块（`@build` / `@clangd` / `@detection`）。
- 命令层只负责：参数收集 → 调用下层 → 结果展示。

### SSoT 规则

- 项目 / 引擎路径派生一律走 `workspace.selectedProject` / `workspace.selectedEngine`。
- `.clangd` 写入一律走 `clangdOps.writeFull` / `mutate`，不在命令层拼路径写文件。
- 命令 handler 与 MCP `callTool` 共用同一份 `executeXxx`（命令 handler 不再做自动选择快捷路径，唯一例外是 `silent` 参数短路 auto-pick / picker）。

### 构建命令的快照与并发语义

`executeBuild`（`build` / `rebuild` / `clean` 三条命令共用同一入口）每次尝试生成一个唯一 `buildId`（`newBuildId()`，`node:crypto` 的 `randomUUID`）与 `startedAtIso`，两者都写进构建快照。

- **早退也写快照**：没选到项目 / 没选到引擎 / 并发守卫拒绝 / 用户取消 / 「编辑器运行中 → 转发 Live Coding」这些路径都会补写一条失败快照（`ok: false` + `error` 说明原因）。不写的话 MCP 端 `ue_get_build_errors` 读到的是上一次的旧结果，agent 会误判「这次编译通过了」。
- **进行中标记**：加锁后 `markBuildInProgress(buildId)`；MCP 读错误时该标记非空就返回 `reason='build-in-progress'` 而不是旧快照。结束时 `clearBuildInProgress(buildId)` —— buildId 不匹配时不清（防止旧构建的收尾抹掉新构建的标记）。
- **并发锁**：`tryLockBuild()` / `unlockBuild()`（`@build/lock`），build 与 Live Coding 共用一把锁 —— 两条路径都是 spawn UBT，并发会交叉写 `Intermediate/Build/` 下的 `.generated.h`。抢锁失败 → 快速拒绝（`cmd.buildInFlight` + `EC_OPERATION_CANCELLED`），不排队。build 的「转发 Live Coding」路径用 `alreadyLocked=true` 复用外层已持有的锁。
- 快照写入点唯一：`src/commands/build.ts`；读取点：`ue_get_build_errors`（`src/mcp/tools.ts`）→ `getLastBuildSnapshot()` / `getInProgressBuildId()`。

## 新增命令步骤（5 步 + 1 铁律）

1. **`package.json#contributes.commands`**：添加命令定义（含 `title` / `title@zh` / `category`）。
2. **实现文件**：`src/commands/newCommand.ts` 写 `executeNewCommand(...，silent?: boolean)`。
3. **注册**：`src/commands/index.ts` 用 `track('vscodeUEHelper.newCommand', ...)`。
4. **国际化**：`src/i18n/locales/{en,zh}.json` 加用户可见字符串（**en 与 zh 同步**）。
5. **MCP 暴露（如需）**：`src/mcp/tools.ts` 在 `MCP_TOOLS` 增加 `{ name, description, inputSchema }` 并在 `callTool` 增加 dispatch（silent = true）。

**铁律** —— `package.json#activationEvents` **必须**同步追加 `onCommand:vscodeUEHelper.newCommand`。漏声明时命令被点击会显示 "Extension 'VSCodeUEHelper' is activating…" 提示并按需懒激活，体验降级。28 个命令的 `onCommand` 已在 2026-09-08 闭环补齐，新增命令必须沿用此模式（与"新增命令 5 步"等价的硬约束）。

第 5 步可选，但**新增命令默认应同时考虑 MCP 可达性**（宪法 §V：避免维护两套并行路径）。

## 资源清理与生命周期

- 命令注册统一用 `registerCommand`（`@core/command-registry`），自动 push 到 `context.subscriptions`；命令 handler **不要**自己持 long-lived 资源。
- 任何 watcher / StatusBarItem / `vscode.Progress` 资源必须由命令层创建并 push 订阅，或交给 `@ui` 持 lifecycle。
- windowsHide / detached / stdio 子进程由被调用模块负责，命令层 **不**直接 `spawn`（避免双重释放）。

## Windows-only 命令约束

`launchEditor` / `liveCoding` / `setSystemIncludes` 在非 Windows 上必须快速退出，输出双语提示，不抛未受控异常。详见 `src/build/AGENTS.md` 与 `src/clangd/AGENTS.md`。
