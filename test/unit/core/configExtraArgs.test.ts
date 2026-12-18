/**
 * configExtraArgs.test.ts —— build.extraArgs / launchEditor.extraArgs 的读取与过滤
 *
 * 这两个「高级」设置是用户手改的 JSON，脏值不能让它们流到 spawn：
 *   - 不是数组 → 空数组（等价未配置）
 *   - 非字符串项丢弃
 *   - 逐项 trim 后丢弃空串
 *   - **不按空格拆分**：一个元素就是一个参数（`-ExecCmds=stat fps` 仍是一个）
 */

import { describe, it, expect, vi } from 'vitest';
import * as vscode from 'vscode';
import { Config } from '@core/config';

/** 让 Config 读到给定键值（未给出的键返回默认值） */
function stubConfig(values: Record<string, unknown>): void {
  vi.mocked(vscode.workspace.getConfiguration).mockReturnValue({
    get: <T>(key: string, def?: T): T | undefined => (key in values ? (values[key] as T) : def),
    update: vi.fn(),
  } as unknown as vscode.WorkspaceConfiguration);
}

describe('Config.extraArgs 读取过滤', () => {
  it('未配置 → 两个 getter 都返回空数组', () => {
    stubConfig({});
    const config = new Config();
    expect(config.buildExtraArgs).toEqual([]);
    expect(config.launchEditorExtraArgs).toEqual([]);
  });

  it('丢弃非字符串项，trim 后丢弃空串（不按空格拆分）', () => {
    stubConfig({
      'build.extraArgs': ['-NoHotReload', 42, '', '   ', ' -Progress ', null, 'stat fps'],
    });
    expect(new Config().buildExtraArgs).toEqual(['-NoHotReload', '-Progress', 'stat fps']);
  });

  it('配置值不是数组 → 空数组（不抛）', () => {
    stubConfig({ 'build.extraArgs': '-NoHotReload' });
    expect(new Config().buildExtraArgs).toEqual([]);
  });

  it('launchEditor.extraArgs 走同一套过滤：保留含空格的单个参数', () => {
    stubConfig({
      'launchEditor.extraArgs': ['-game', 7, '  ', ' -windowed ', '-ExecCmds=stat fps'],
    });
    expect(new Config().launchEditorExtraArgs).toEqual([
      '-game',
      '-windowed',
      '-ExecCmds=stat fps',
    ]);
  });

  it('两个键互不影响（各自独立读取）', () => {
    stubConfig({
      'build.extraArgs': ['-Progress'],
      'launchEditor.extraArgs': ['-game'],
    });
    const config = new Config();
    expect(config.buildExtraArgs).toEqual(['-Progress']);
    expect(config.launchEditorExtraArgs).toEqual(['-game']);
  });
});
