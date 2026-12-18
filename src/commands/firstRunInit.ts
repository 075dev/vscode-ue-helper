/**
 * firstRunInit —— 首次打开插件时执行一次性初始化编排
 *
 * ## 设计原则
 *
 * 1. **触发前提**：仅当 `WorkspaceState.project` 非空时（即检测到 UE 工程）才提示。
 *    空工作区或非 UE 工程直接跳过，不弹窗。
 *
 * 2. **持久化方式**：标记写在 `.code-workspace` 文件的 `settings` 字段
 *    （key = `vscodeUEHelper.initialized`）。**不**用 `context.globalState`。
 *    文件丢失即视为未初始化，符合"换机拷贝 / .code-workspace 损坏 / 删除工程都自动重跑"的语义。
 *
 * 3. **失败语义**：任一步骤失败 → 弹错误信息，**不**写 initialized 标记，**不**重启窗口，
 *    下次启动再次提示（用户可手动重试）。
 *
 * 4. **跳过语义**：用户点 "Later" / 关闭弹窗 → **不**写标记，**不**执行任何动作，
 *    下次启动再次提示。
 *
 * 5. **并发安全**：标记写入走 temp + rename 原子操作。同一进程内多窗口触发是各自独立的
 *    workspaceFile，不会冲突。
 *
 * ## 模块划分（第 7 步拆分）
 *
 * - `firstRunInitJsonc.ts`：`.code-workspace` 的 JSONC 文本级定点编辑（纯函数，无 IO）
 * - `firstRunInitWorkspaceFile.ts`：标记探测 + 原子写入（fs + json5 校验）
 * - `firstRunInitReport.ts`：失败上报（OutputChannel + 弹窗 + 重试入口）
 * - 本文件：依赖装配、弹出选择、串行编排、reload 触发
 *
 * 对外导出保持不变（`runFirstTimeInit` / `FirstRunInitDeps` / `FirstRunInitResult`
 * 以及从本文件 re-export 的两个 workspaceFile API）。
 */

import * as vscode from 'vscode';
import type { Logger } from '@core/logger';
import type { Config } from '@core/config';
import type { WorkspaceState } from '@core/workspace';
import { okEnvelope, errEnvelope, EC_INTERNAL_ERROR, type Envelope } from '@core/envelope';
import type { ClangdHandles } from '@clangd';
import type { ClangdOps } from '@clangd/clangdOps';
import type { DetectionHandles } from '@detection';
import { executeCreateProject } from '@commands/createProject';
import { executeEnableClangdProxy } from '@commands/enableClangdProxy';
import { t } from '@i18n';
import { reportInitFailure } from './firstRunInitReport';
import { isFirstRunVscodeWorkspace, markInitializedInWorkspace } from './firstRunInitWorkspaceFile';

// 对外 API 保持原样：老调用方 / 测试仍可 `from '@commands/firstRunInit'` 取得
export { isFirstRunVscodeWorkspace, markInitializedInWorkspace } from './firstRunInitWorkspaceFile';

/**
 * runFirstTimeInit 的依赖项。
 *
 * 与 `extension.ts` 中传入的对象结构对应。所有字段必填。
 */
export interface FirstRunInitDeps {
  /** VS Code 扩展上下文（用于透传给子流程；编排器本身不写 globalState） */
  context: vscode.ExtensionContext;
  /** 已初始化的 Config 实例 */
  config: Config;
  /** Logger 实例 */
  logger: Logger;
  /** detection 句柄（含 ready Promise） */
  detection: DetectionHandles;
  /** clangd 句柄（含 proxyManager，用于 enableClangdProxy） */
  clangd: ClangdHandles;
  /** workspace 状态（含 project / workspaceFile 等单一真相源） */
  workspace: WorkspaceState;
  /** ClangdOps（注入 executeCreateProject 等需写 .clangd 的命令） */
  clangdOps?: ClangdOps;
}

/**
 * 编排结果分类：
 *   - 'init'：用户点了 Initialize，两步均成功，已写标记，已触发 reload
 *   - 'skip'：非工程 / 空工作区 / 已初始化 → 不弹窗
 *   - 'later'：用户点了 Later 或关闭弹窗 → 不执行任何动作
 *   - 'fail'：用户点了 Initialize，但任一步骤失败
 */
export type FirstRunInitResult = 'init' | 'skip' | 'later' | 'fail';

/**
 * 主编排器：首次打开插件时执行一次性初始化流程。
 *
 * ## 流程（严格按 plan Step 1）
 *
 * 1. await detection.ready（避免 project 为 null 的 race condition）
 * 2. workspace.project 为空 → 'skip'（AC-7：非工程跳过）
 * 3. workspace.workspaceFile 为空 → 'skip'（AC-7：空工作区）
 * 4. isFirstRunVscodeWorkspace === false → 'skip'（已初始化）
 * 5. 弹窗让用户选择 Initialize / Later；选择非 Initialize → 'later'（AC-2）
 * 6. executeCreateProject 失败 → 弹错误信息 + 'fail'（AC-4）
 * 7. executeEnableClangdProxy 失败 → 弹错误信息 + 'fail'（AC-5）
 * 8. markInitializedInWorkspace 失败 → 仅 warn（不阻断 reload）
 * 9. 触发 reload window
 * 10. 返回 okEnvelope(data='init')
 *
 * [Wave2 契约对齐] 返回契约 envelope(决策 D5):init/skip/later → okEnvelope
 * (data 保留 FirstRunInitResult 分类);fail → errEnvelope(INTERNAL_ERROR,
 * details.step 标注失败步骤)。UI 行为(弹窗/日志/重试入口)保持原样。
 *
 * @returns Envelope,data 为编排结果分类（见 FirstRunInitResult）;
 *          fail 时 ok=false + error.code=INTERNAL_ERROR + error.details.step
 */
export async function runFirstTimeInit(
  deps: FirstRunInitDeps,
  _context: vscode.ExtensionContext,
): Promise<Envelope<FirstRunInitResult>> {
  const { config, logger, detection, clangd, workspace } = deps;

  // 等待 detection 完成注入（避免 race condition：project 可能为 null）
  await detection.ready;

  // 非 UE 工程 → 直接跳过（AC-7）
  if (!workspace.project) {
    return okEnvelope('skip', '未检测到 UE 工程,跳过首次初始化');
  }

  // 无 .code-workspace 文件 → 跳过（AC-7）
  const wsFile = workspace.workspaceFile;
  if (!wsFile) {
    return okEnvelope('skip', '无 .code-workspace 文件,跳过首次初始化');
  }

  // 已初始化 → 跳过（AC-3 末态）
  if (!(await isFirstRunVscodeWorkspace(wsFile))) {
    return okEnvelope('skip', '首次初始化已完成,无需重复执行');
  }

  // 弹窗：Initialize / Later（AC-1）
  const choice = await vscode.window.showInformationMessage(
    t('init.prompt'),
    t('init.btn.initialize'),
    t('init.btn.later'),
  );

  // 用户选择 Later 或关闭弹窗 → 'later'（AC-2,非失败路径 → ok envelope）
  if (choice !== t('init.btn.initialize')) {
    return okEnvelope('later', '用户选择稍后初始化');
  }

  // 第一步：Create Unreal Clangd Project（AC-4）
  try {
    await executeCreateProject(config, logger, detection, workspace, deps.clangdOps);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    await reportInitFailure(logger, 'createProject', msg, err, wsFile);
    return errEnvelope(EC_INTERNAL_ERROR, msg, { step: 'createProject', result: 'fail' });
  }

  // 第二步：Enable Clangd Proxy（AC-5）
  // suppressReloadPrompt: true —— 禁止 enableClangdProxy 内部弹 reload 弹窗。
  // 否则用户点 Reload Window 时 reload 立即触发，但 markInitializedInWorkspace
  // 还没执行，.code-workspace 没标记 → 重新激活后再次提示未初始化（双 reload 时序 bug）。
  // 真正的 reload 由本编排器在 markInitializedInWorkspace 之后统一触发。
  try {
    await executeEnableClangdProxy(config, logger, clangd, { suppressReloadPrompt: true });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    await reportInitFailure(logger, 'enableProxy', msg, err, wsFile);
    return errEnvelope(EC_INTERNAL_ERROR, msg, { step: 'enableProxy', result: 'fail' });
  }

  // 写标记。失败 → 弹错并返回 fail,不触发 reload(与文件头设计原则 3 一致:
  // 任一步骤失败 → 弹错误信息、不重启窗口,下次启动再次提示)。
  try {
    await markInitializedInWorkspace(wsFile);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    await reportInitFailure(logger, 'markWorkspace', msg, err, wsFile);
    return errEnvelope(EC_INTERNAL_ERROR, msg, { step: 'markWorkspace', result: 'fail' });
  }

  // 触发窗口 reload（AC-3）。失败仅 warn，不影响 init 返回值
  try {
    await vscode.commands.executeCommand('workbench.action.reloadWindow');
  } catch (err) {
    logger.warn('[firstRunInit] reloadWindow failed:', err);
  }

  return okEnvelope('init', '首次初始化完成,窗口即将重新加载');
}
