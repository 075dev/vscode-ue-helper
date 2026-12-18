/**
 * diagnoseProject —— VS Code 命令入口
 *
 * 只读运行 clangd 项目诊断，把结构化报告写入 Output 面板并显示摘要弹窗。
 */

import * as vscode from 'vscode';
import type { Logger } from '@core/logger';
import type { Config } from '@core/config';
import {
  okEnvelope,
  errEnvelope,
  EC_PROJECT_NOT_DETECTED,
  EC_INTERNAL_ERROR,
  type Envelope,
} from '@core/envelope';
import type { DetectionHandles } from '@detection';
import type { WorkspaceState } from '@core/workspace';
import type { ClangdOps } from '@clangd/clangdOps';
import { diagnoseProject, formatDiagnosticReport } from '@clangd/diagnoseProject';
import { resolveClangdVersion } from '@clangd/locator/clangdLocator';
import { t } from '@i18n';
import { withProgress } from '@ui/notifications';
import { resolveProjectOrPick } from '@commands/_resolve';

export async function executeDiagnoseProject(
  config: Config,
  logger: Logger,
  detection: DetectionHandles,
  // [Phase 6 批次4 收敛] 必填：命令层由 activateCommands 注入 workspace，
  // 下游 clangd/diagnoseProject 同步收紧；项目未检测到由 resolveProjectOrPick 判空覆盖。
  workspace: WorkspaceState,
  // [Phase 9 SSoT 收尾] 可选——为老调用方/test 留 fallback；生产 index.ts 必传，让 .clangd 读取走 ClangdOps 单一入口
  clangdOps?: ClangdOps,
): Promise<Envelope> {
  logger.info('[diagnoseProject] invoked');

  try {
    // [Phase 11 SSoT] 选目标逻辑收敛到 @commands/_resolve（仅解析不持久化）
    const project = await resolveProjectOrPick({
      detection,
      workspace,
      warningKey: 'diagnoseProject.noProject',
    });
    if (!project) {
      // [契约对齐] 无项目 → PROJECT_NOT_DETECTED(契约 404);warning 弹窗由 _resolve 保持原样
      return errEnvelope(EC_PROJECT_NOT_DETECTED, t('diagnoseProject.noProject'));
    }

    // 扫描可能较慢：套 withProgress，避免面板 toast「正在执行…」之外无任何反馈
    const report = await withProgress(t('diagnoseProject.running'), async (reportProgress) => {
      reportProgress('Scanning .clangd / compile_commands / helper files...');
      // [clangd 实际版本 vs UE 推荐版本] advisory 检查需要实际版本：仅在已检测到
      // 引擎版本时才探测（版本未知时该检查 skip，探测没有意义）。
      const clangdVersion = workspace.engineVersion
        ? await resolveClangdVersion(config.clangdPath, logger)
        : null;
      return diagnoseProject(project.path, workspace, clangdOps, clangdVersion);
    });
    const formatted = formatDiagnosticReport(report);
    logger.info(formatted);
    logger.show();

    const message =
      report.overallStatus === 'ok'
        ? t('diagnoseProject.summary.ok')
        : t('diagnoseProject.summary.failed', {
            count: String(report.checks.filter((check) => check.status === 'fail').length),
          });
    void vscode.window.showInformationMessage(message, t('showInfo.openOutput'));
    // [契约对齐] 诊断执行成功即 ok(检查失败项属于 data,不是命令失败)
    return okEnvelope(report, message);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    logger.error('[diagnoseProject] failed:', msg);
    return errEnvelope(EC_INTERNAL_ERROR, msg);
  }
}
