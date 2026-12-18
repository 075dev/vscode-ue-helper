/**
 * firstRunInitReport —— 首次初始化失败时的用户可见上报
 *
 * [第 7 步拆分] 从 `firstRunInit.ts` 抽出「失败上报」职责（日志 + 弹窗 + 重试入口）。
 * 行为与抽取前一致：整段 stack 写 OutputChannel，弹窗提供 View Log / Retry / Dismiss，
 * message 里附 `.code-workspace` 绝对路径。
 */

import * as vscode from 'vscode';
import type { Logger } from '@core/logger';
import { t } from '@i18n';

/**
 * 失败时给用户一个可点击的错误弹窗,把整段失败栈写到 OutputChannel,并暴露
 * "查看日志" + "重试" 两个按钮,workspaceFile 路径也附在 message 里。
 *
 * 历史问题:用户报告"已经初始化的项目依旧提示我进行初始化"。根因不是
 * settings.vscodeUEHelper 形态异常,而是 initialize 流程在 createProject /
 * enableClangdProxy / markInitialized 某一步抛错 → return 'fail' → 不写标 →
 * 下次启动再次提示。之前错误弹窗是一闪而过的 showErrorMessage,用户没感知
 * 重试入口,所以永远卡在未初始化循环。本次修复:
 *   1. 整段错误打到 OutputChannel(用户随时可查);
 *   2. 弹窗带 "View Log" / "Retry" / "Dismiss" 三个动作;
 *   3. message 里把 workspaceFile 绝对路径附上,方便用户自查文件问题。
 */
export async function reportInitFailure(
  logger: Logger,
  step: 'createProject' | 'enableProxy' | 'markWorkspace',
  rawMessage: string,
  err: unknown,
  workspaceFile: string,
): Promise<void> {
  const i18nKey =
    step === 'createProject'
      ? 'init.fail.createProject'
      : step === 'enableProxy'
        ? 'init.fail.enableProxy'
        : 'init.fail.markWorkspace';
  const baseMessage = t(i18nKey, { '0': rawMessage });
  const fullMessage = t('init.fail.withWorkspaceFile', {
    message: baseMessage,
    path: workspaceFile,
  });
  // 整段 stack 写到 OutputChannel——重试前后用户可对照检查
  logger.error(
    `[firstRunInit] ${step} failed. workspaceFile=${workspaceFile}. message=${rawMessage}`,
  );
  if (err instanceof Error && err.stack) {
    logger.error(`[firstRunInit] ${step} stack:`, err.stack);
  } else {
    logger.error(`[firstRunInit] ${step} raw error:`, err);
  }
  logger.show();
  const choice = await vscode.window.showErrorMessage(
    fullMessage,
    t('init.fail.btn.viewLog'),
    t('init.fail.btn.retry'),
    t('init.fail.btn.dismiss'),
  );
  if (choice === t('init.fail.btn.viewLog')) {
    logger.show();
  } else if (choice === t('init.fail.btn.retry')) {
    // 触发新一轮初始化(走完整编排,所有 deps 已 ready)
    void vscode.commands.executeCommand('vscodeUEHelper.retryFirstTimeInit');
  }
}
