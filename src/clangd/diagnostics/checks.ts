/**
 * diagnostics/checks —— clangd 诊断的单项检查函数
 *
 * 每个函数返回一个 DiagnosticCheck，纯函数/异步纯函数，无副作用。
 * 从 diagnoseProject.ts 拆分。
 */

import * as path from 'node:path';
import {
  type DiagnosticCheck,
  type ParsedClangd,
  REQUIRED_SYSTEM_PREFIXES,
  REQUIRED_FORCED_INCLUDE_SUFFIXES,
} from './types';
import { stripQuotes, normalizePath, pathExists } from './io';
import { buildUeCapabilityReport, type UeCapabilityReport } from '@core/ueCapabilities';
// 仅类型引用（编译期擦除）：本目录不 spawn 子进程，实际版本由调用方传入。
import type { ClangdVersionInfo } from '../locator/clangdLocator';

// ---- 状态计算 ----

export function computeOverallStatus(
  checks: readonly DiagnosticCheck[],
): 'ok' | 'warning' | 'error' {
  if (checks.some((check) => check.status === 'fail' && check.severity === 'error')) {
    return 'error';
  }
  if (checks.some((check) => check.status === 'fail' || check.status === 'warn')) {
    return 'warning';
  }
  return 'ok';
}

// ---- /FI 路径提取 ----

function extractForcedIncludePath(flag: string): string | undefined {
  const clean = stripQuotes(flag.trim());
  if (!clean.startsWith('/FI')) {
    return undefined;
  }
  const rawPath = clean.slice('/FI'.length).trim();
  return rawPath.length > 0 ? stripQuotes(rawPath) : undefined;
}

// ---- 单项检查 ----

export async function checkForcedIncludes(
  projectDir: string,
  clangdFile: string,
  addFlags: readonly string[],
): Promise<DiagnosticCheck> {
  const fiPaths = addFlags
    .map(extractForcedIncludePath)
    .filter((item): item is string => typeof item === 'string' && item.length > 0);
  const normalized = fiPaths.map(normalizePath);
  const missingNames = REQUIRED_FORCED_INCLUDE_SUFFIXES.filter(
    (suffix) => !normalized.some((item) => item.endsWith(suffix)),
  );
  const missingFiles: string[] = [];
  for (const fiPath of fiPaths) {
    const resolvedPath = path.isAbsolute(fiPath) ? fiPath : path.resolve(projectDir, fiPath);
    if (!(await pathExists(resolvedPath))) {
      missingFiles.push(fiPath);
    }
  }
  if (fiPaths.length === 0 || missingNames.length > 0 || missingFiles.length > 0) {
    return {
      name: 'forcedIncludes',
      status: 'fail',
      severity: 'error',
      message: 'forced include 配置不完整',
      detail: `缺少引用: ${missingNames.join(', ') || '(无)'}; 缺少文件: ${missingFiles.join(', ') || '(无)'}`,
      path: clangdFile,
    };
  }
  return {
    name: 'forcedIncludes',
    status: 'pass',
    severity: 'info',
    message: `forced include 文件存在 (${fiPaths.length} 个)`,
    detail: fiPaths.join(', '),
    path: clangdFile,
  };
}

export function checkSystemIncludeFlags(addFlags: readonly string[]): DiagnosticCheck {
  const missing = REQUIRED_SYSTEM_PREFIXES.filter(
    (prefix) => !addFlags.some((flag) => stripQuotes(flag).startsWith(prefix)),
  );
  if (missing.length > 0) {
    return {
      name: 'systemIncludeFlags',
      status: 'fail',
      severity: 'warning',
      message: '系统 include flags 缺失',
      detail: `缺少: ${missing.join(', ')}`,
    };
  }
  return {
    name: 'systemIncludeFlags',
    status: 'pass',
    severity: 'info',
    message: '系统 include flags 已配置 (/X + /imsvc)',
  };
}

export function checkDiagnostics(parsed: ParsedClangd): readonly DiagnosticCheck[] {
  return [
    parsed.missingIncludes === 'None'
      ? {
          name: 'missingIncludes',
          status: 'pass',
          severity: 'info',
          message: 'MissingIncludes 已设为 None',
        }
      : {
          name: 'missingIncludes',
          status: 'fail',
          severity: 'warning',
          message: `MissingIncludes 未设为 None (当前: ${parsed.missingIncludes ?? '未设置'})`,
        },
    parsed.unusedIncludes === 'None'
      ? {
          name: 'unusedIncludes',
          status: 'pass',
          severity: 'info',
          message: 'UnusedIncludes 已设为 None',
        }
      : {
          name: 'unusedIncludes',
          status: 'warn',
          severity: 'warning',
          message: `UnusedIncludes 未设为 None (当前: ${parsed.unusedIncludes ?? '未设置'})`,
        },
  ];
}

export function checkPreparsePlaceholders(addFlags: readonly string[]): DiagnosticCheck {
  const unresolved = addFlags.filter((flag) => flag.includes('$(EngineRoot)'));
  if (unresolved.length > 0) {
    return {
      name: 'preparsePlaceholders',
      status: 'fail',
      severity: 'error',
      message: 'preparse header 存在未解析 EngineRoot 占位符',
      detail: unresolved.join(', '),
    };
  }
  return {
    name: 'preparsePlaceholders',
    status: 'pass',
    severity: 'info',
    message: 'preparse headers 无未解析占位符',
  };
}

/**
 * 实际 clangd 版本 vs UE 推荐版本 —— **仅提示**（advisory）。
 *
 * [参考 boocs/unreal-clangd 的「不同 UE 版本要求不同 LLVM 版本」排障建议]
 * Epic 为每个 UE 版本锁定不同的 LLVM/clangd；主版本不匹配是「一堆看不懂的假诊断」
 * 的常见根因。这里只比较**主版本**：同一主版本内的补丁差异不产生噪音。
 *
 * 三种结果：
 * - `pass`：实际主版本与推荐版本一致；
 * - `warn`：主版本不一致（不 fail、不自动安装 / 不切换 clangd）；
 * - `skip`：实际版本未知、引擎版本未知、或该 UE 版本没有可靠推荐值（5.5+）—— 不误报。
 */
function checkClangdVersionMatch(
  report: UeCapabilityReport,
  actual: ClangdVersionInfo | null,
): DiagnosticCheck {
  const name = 'clangdVersion';

  if (actual === null) {
    return {
      name,
      status: 'skip',
      severity: 'info',
      message: '未读取到实际 clangd 版本，跳过版本对比',
    };
  }

  if (report.major === null || report.recommendedClangd === null) {
    return {
      name,
      status: 'skip',
      severity: 'info',
      message: '该 UE 版本没有可靠的推荐 clangd 版本，跳过对比',
      detail: `实际 clangd ${actual.raw}`,
    };
  }

  const recommendedMajor = Number.parseInt(report.recommendedClangd, 10);
  if (!Number.isFinite(recommendedMajor)) {
    return {
      name,
      status: 'skip',
      severity: 'info',
      message: '推荐 clangd 版本串无法解析出主版本，跳过对比',
      detail: `实际 clangd ${actual.raw}; 建议 ${report.recommendedClangd}`,
    };
  }

  const versionText = `UE ${report.major}.${report.minor}`;
  if (actual.major === recommendedMajor) {
    return {
      name,
      status: 'pass',
      severity: 'info',
      message: `实际 clangd ${actual.raw} 与 ${versionText} 建议的 clangd ${report.recommendedClangd} 主版本一致`,
    };
  }

  return {
    name,
    status: 'warn',
    severity: 'warning',
    message: `实际 clangd ${actual.raw} 与 ${versionText} 建议的 clangd ${report.recommendedClangd} 主版本不一致`,
    detail:
      '仅提示，不影响构建：Epic 为每个 UE 版本锁定不同的 LLVM/clangd，' +
      '主版本不匹配时可能出现大量假诊断。可安装对应 LLVM 版本，' +
      '或设置 vscodeUEHelper.clangdPath 指向匹配的 clangd。',
  };
}

/**
 * UE 版本 + 能力矩阵检查
 *
 * [借鉴 unreal-engine-mcp 的 ue_status / 版本兼容表、boocs/unreal-clangd 的
 *  「不同 UE 版本要求不同 LLVM 版本」说明]
 *
 * 产出三项检查:
 * - `ueVersion`:引擎版本是否满足最低支持要求 + 推荐的 clangd 版本
 * - `ueCapabilities`:该版本下本插件依赖的能力可用情况
 * - `clangdVersion`:实际 clangd 主版本 vs 推荐版本（advisory，warn / skip）
 *
 * 版本未知时返回 skip(不是 fail)—— 没检测到引擎不等于引擎版本不兼容。
 *
 * @param clangdVersion 调用方探测到的实际 clangd 版本；null / 未传 = 未知（skip）
 */
export function checkUeVersionAndCapabilities(
  engineVersion: string | null | undefined,
  clangdVersion?: ClangdVersionInfo | null,
): readonly DiagnosticCheck[] {
  const report = buildUeCapabilityReport(engineVersion);
  const clangdCheck = checkClangdVersionMatch(report, clangdVersion ?? null);

  if (report.major === null || report.minor === null) {
    return [
      {
        name: 'ueVersion',
        status: 'skip',
        severity: 'info',
        message: '未检测到 UE 引擎版本，跳过版本能力检查',
      },
      {
        name: 'ueCapabilities',
        status: 'skip',
        severity: 'info',
        message: 'UE 引擎版本未知，无法判定能力可用性',
      },
      clangdCheck,
    ];
  }

  const versionText = `UE ${report.major}.${report.minor}`;
  const clangdText =
    report.recommendedClangd === null
      ? 'clangd 版本请查 Epic 官方 Hardware and Software Specifications 页面'
      : `建议 clangd ${report.recommendedClangd}`;

  const versionCheck: DiagnosticCheck = report.supported
    ? {
        name: 'ueVersion',
        status: 'pass',
        severity: 'info',
        message: `${versionText} 满足最低支持版本 ${report.minimumSupported}`,
        detail: clangdText,
      }
    : {
        name: 'ueVersion',
        status: 'fail',
        severity: 'warning',
        message: `${versionText} 低于本插件最低支持版本 ${report.minimumSupported}`,
        detail: clangdText,
      };

  const unsupported = report.capabilities.filter((cap) => !cap.supported);
  const capabilityCheck: DiagnosticCheck =
    unsupported.length === 0
      ? {
          name: 'ueCapabilities',
          status: 'pass',
          severity: 'info',
          message: `${versionText} 下 ${report.capabilities.length} 项依赖能力全部可用`,
        }
      : {
          name: 'ueCapabilities',
          status: 'warn',
          severity: 'warning',
          message: `${versionText} 下有 ${unsupported.length} 项依赖能力不可用`,
          detail: unsupported.map((cap) => `${cap.title} (自 UE ${cap.since} 起支持)`).join('; '),
        };

  return [versionCheck, capabilityCheck, clangdCheck];
}
