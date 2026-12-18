/**
 * firstRunInitWorkspaceFile —— `.code-workspace` 的读写与 `initialized` 标记探测/写入
 *
 * [第 7 步拆分] 从 `firstRunInit.ts` 抽出「workspace 文件读写」职责：
 *   - 探测是否首次运行（文件缺失 / 解析失败 / 标记缺失 → 视为首次）；
 *   - 原子写入 `settings.vscodeUEHelper.initialized = true`（temp + rename）。
 *
 * 文本级改写委托给同目录 `firstRunInitJsonc.ts`（纯函数），本模块只负责 fs 与校验。
 * 行为与抽取前一致：失败抛错、原文件字节不变。
 */

import * as fs from 'node:fs/promises';
import json5 from 'json5';
import { defaultInitializedJson, setInitializedInJsonc } from './firstRunInitJsonc';

/**
 * 在已 json5.parse 过的对象中递归寻找 vscodeUEHelper.initialized === true。
 *
 * json5 对重复 key 取最后一个值，导致 setInitializedInJsonc 把标写进 settings、
 * 但旧版/模板写过"非对象形态 vscodeUEHelper"（数组/字符串等）时,深层
 * `settings.vscodeUEHelper` 被旧形态污染 → 取到错误值。这个兜底扫描:
 *   - 直接读 settings.vscodeUEHelper.initialized === true → true
 *   - 扫任意嵌套位置找到一个 vscodeUEHelper.initialized === true → true
 * 配套 setInitializedInJsonc 在写入时也会主动抹除非对象形态/重复 key,
 * 双重防护。
 */
function findInitializedTrueInTree(node: unknown): boolean {
  if (typeof node !== 'object' || node === null) {
    return false;
  }
  // 直接命中
  if (Array.isArray(node)) {
    for (const item of node) {
      if (findInitializedTrueInTree(item)) {
        return true;
      }
    }
    return false;
  }
  const obj = node as Record<string, unknown>;
  if (obj.vscodeUEHelper && typeof obj.vscodeUEHelper === 'object' && obj.vscodeUEHelper !== null) {
    const inner = obj.vscodeUEHelper as Record<string, unknown>;
    if (inner.initialized === true) {
      return true;
    }
  }
  for (const key of Object.keys(obj)) {
    if (findInitializedTrueInTree(obj[key])) {
      return true;
    }
  }
  return false;
}

/**
 * 探测：当前 `.code-workspace` 是否处于"尚未初始化"状态。
 *
 * 判定规则：
 *   - 文件不存在 → true（首次打开，符合用户意图）
 *   - 解析失败（JSON 损坏）→ true（"丢失即重跑"）
 *   - 缺 `settings.vscodeUEHelper.initialized` 字段 → true
 *   - `settings.vscodeUEHelper.initialized === true` → false（已初始化）
 *   - 任意嵌套位置 `*.vscodeUEHelper.initialized === true` → false（兜底：覆盖
 *     .code-workspace 形态异常的边角 case，例如顶层 vscodeUEHelper、json5 重复
 *     key 取最后值导致 settings 内 vscodeUEHelper 被旧形态污染等）
 *   - `initialized === false` 或其他值 → true（不等于 true 即视为未初始化）
 *
 * @param workspaceFile .code-workspace 文件绝对路径
 * @returns 是否需要弹窗提示
 */
export async function isFirstRunVscodeWorkspace(workspaceFile: string): Promise<boolean> {
  // 文件不存在 → 视为首次运行
  try {
    await fs.access(workspaceFile);
  } catch {
    return true;
  }

  // 读取并解析（json5 支持注释，兼容 VS Code 的 JSONC 工作区文件）
  let data: unknown;
  try {
    const raw = await fs.readFile(workspaceFile, 'utf-8');
    data = json5.parse(raw);
  } catch {
    // 解析失败 → 视为首次运行
    return true;
  }

  // 主判定：settings.vscodeUEHelper.initialized === true
  if (typeof data === 'object' && data !== null) {
    const settings = (data as { settings?: unknown }).settings;
    if (typeof settings === 'object' && settings !== null) {
      const vuh = (settings as { vscodeUEHelper?: unknown }).vscodeUEHelper;
      if (typeof vuh === 'object' && vuh !== null && !Array.isArray(vuh)) {
        if ((vuh as { initialized?: unknown }).initialized === true) {
          return false;
        }
      }
    }
  }

  // 兜底扫描：任意嵌套位置出现 vscodeUEHelper.initialized === true 都视为已初始化
  // 覆盖以下真实场景:
  //   (a) 用户把 vscodeUEHelper 手编到顶层 settings 之外
  //   (b) 同 key 重复出现,新形态被旧形态(string/array/数字)盖过,导致 settings 内读不到
  if (findInitializedTrueInTree(data)) {
    return false;
  }

  return true;
}

/**
 * 原子写入：在 `.code-workspace` 的 `settings.vscodeUEHelper.initialized` 字段标记 `true`。
 *
 * 写入策略：
 *   - re-read 现有内容（保留用户其他设置与 JSONC 注释）
 *   - [F2-20/§8.9] 定点改写 `settings.vscodeUEHelper.initialized = true`（其他字段不动,
 *     注释/尾逗号保留）
 *   - 文件缺失 / 内容为空时才整写最小结构（没有用户内容可保护）
 *   - [P0] 定点手术的产物必须通过 json5 校验 **且** 能读到
 *     `settings.vscodeUEHelper.initialized === true`；任一不满足 → 抛错、
 *     原文件字节不变。**绝不**用最小 JSON 整体覆盖用户文件（那会丢掉
 *     folders / settings / 注释，且没有备份）。
 *   - 序列化 → 写临时文件 `.tmp` → rename（原子）
 *
 * 失败抛错，调用方决定是否继续 reload。
 *
 * @param workspaceFile .code-workspace 文件绝对路径
 */
export async function markInitializedInWorkspace(workspaceFile: string): Promise<void> {
  // 读取现有内容（文件不存在 → 直接写全新文件）
  let raw: string;
  try {
    raw = await fs.readFile(workspaceFile, 'utf-8');
  } catch {
    raw = '';
  }

  let serialized: string;
  if (raw.trim() === '') {
    // 文件不存在 / 空文件：无用户内容可保护
    serialized = defaultInitializedJson();
  } else {
    serialized = setInitializedInJsonc(raw);
    // 兜底校验：定点手术可能因扫描器边界改坏内容，或用户文件本身就不是合法
    // JSONC。两种情况都拒绝写入 —— 保留用户原文件，由调用方按「标记写入失败」
    // 上报（下次启动重新提示初始化），而不是用最小 JSON 覆盖掉用户数据。
    if (!parsedAsInitialized(serialized)) {
      throw new Error(
        `[firstRunInit] refuse to overwrite ${workspaceFile}: ` +
          'rewritten content failed JSONC validation; original file left untouched.',
      );
    }
  }

  // 原子写入：先写临时文件，再 rename
  const tempFile = workspaceFile + '.tmp';
  await fs.writeFile(tempFile, serialized, 'utf-8');
  await fs.rename(tempFile, workspaceFile);
}

/**
 * 校验「改写后的内容」确实可解析，且目标标记已就位。
 *
 * 只做解析 + 结构判定，不抛错：任何异常都视为校验失败。
 */
function parsedAsInitialized(text: string): boolean {
  let data: unknown;
  try {
    data = json5.parse(text);
  } catch {
    return false;
  }
  if (typeof data !== 'object' || data === null) {
    return false;
  }
  const settings = (data as { settings?: unknown }).settings;
  if (typeof settings !== 'object' || settings === null) {
    return false;
  }
  const vuh = (settings as { vscodeUEHelper?: unknown }).vscodeUEHelper;
  if (typeof vuh !== 'object' || vuh === null || Array.isArray(vuh)) {
    return false;
  }
  return (vuh as { initialized?: unknown }).initialized === true;
}
