/**
 * proxyLauncherRuntime.test.ts —— clangd 代理 launcher 的 Node 运行时解析
 *
 * 覆盖：
 * 1. 扩展宿主注入 `VSCODE_UE_HELPER_NODE` 的正 / 反分支（不覆盖用户显式值、空 execPath 不写）；
 * 2. launcher 模板的三级回退顺序（env > Code.exe > PATH node）与 stdout 纯净约束。
 */

import { describe, expect, it, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { LAUNCHER_NODE_ENV, setLauncherNodeRuntime } from '@clangd/proxy/launcherRuntime';

// vitest 的 root 即仓库根目录（package.json 所在处）
const launcherTemplateSource = fs.readFileSync(
  path.join(process.cwd(), 'esbuild.config.mjs'),
  'utf-8',
);

/** 从 esbuild 配置里截出 `const batContent = [...]` 片段（模板即 launcher 的唯一真相源） */
function extractBatTemplate(source: string): string {
  const start = source.indexOf('const batContent = [');
  const end = source.indexOf("].join('\\r\\n');", start);
  if (start === -1 || end === -1) {
    throw new Error('esbuild.config.mjs 中未找到 batContent 模板');
  }
  return source.slice(start, end);
}

const batTemplate = extractBatTemplate(launcherTemplateSource);

describe('setLauncherNodeRuntime', () => {
  const saved = process.env[LAUNCHER_NODE_ENV];

  afterEach(() => {
    // 恢复全局环境，避免污染同一 worker 内的其它用例
    if (saved === undefined) {
      delete process.env[LAUNCHER_NODE_ENV];
    } else {
      process.env[LAUNCHER_NODE_ENV] = saved;
    }
  });

  it('Given env 未设置 When 注入 Then 写入 execPath 且返回 true', () => {
    const env: NodeJS.ProcessEnv = {};

    const written = setLauncherNodeRuntime(env, 'C:\\Apps\\VSCode\\Code.exe');

    expect(written).toBe(true);
    expect(env[LAUNCHER_NODE_ENV]).toBe('C:\\Apps\\VSCode\\Code.exe');
  });

  it('Given 使用默认参数 When 注入 Then 写入 process.execPath', () => {
    delete process.env[LAUNCHER_NODE_ENV];

    const written = setLauncherNodeRuntime();

    expect(written).toBe(true);
    expect(process.env[LAUNCHER_NODE_ENV]).toBe(process.execPath);
  });

  it('Given 用户已显式设置 When 注入 Then 不覆盖且返回 false', () => {
    const env: NodeJS.ProcessEnv = { [LAUNCHER_NODE_ENV]: 'D:\\nodejs\\node.exe' };

    const written = setLauncherNodeRuntime(env, 'C:\\Apps\\VSCode\\Code.exe');

    expect(written).toBe(false);
    expect(env[LAUNCHER_NODE_ENV]).toBe('D:\\nodejs\\node.exe');
  });

  it('Given execPath 为空 When 注入 Then 不写入且返回 false（由 launcher 回退）', () => {
    const env: NodeJS.ProcessEnv = {};

    const written = setLauncherNodeRuntime(env, '');

    expect(written).toBe(false);
    expect(env[LAUNCHER_NODE_ENV]).toBeUndefined();
  });
});

describe('proxy-launcher.bat 模板', () => {
  it('Given 模板 When 检查主路径 Then 优先使用 VSCODE_UE_HELPER_NODE + ELECTRON_RUN_AS_NODE', () => {
    expect(batTemplate).toContain('if not defined VSCODE_UE_HELPER_NODE goto :detect_code_exe');
    // 环境变量指向不存在的文件时也要能回退，而不是直接启动失败
    expect(batTemplate).toContain('if not exist "%VSCODE_UE_HELPER_NODE%" goto :detect_code_exe');
    expect(batTemplate).toContain('set "ELECTRON_RUN_AS_NODE=1"');
    expect(batTemplate).toContain('"%VSCODE_UE_HELPER_NODE%" "%PROXY_JS%" %*');
  });

  it('Given 模板 When 检查回退顺序 Then env → Code.exe → PATH node → 明确报错', () => {
    const envIdx = batTemplate.indexOf('VSCODE_UE_HELPER_NODE');
    const codeIdx = batTemplate.indexOf(':detect_code_exe');
    const pathIdx = batTemplate.indexOf(':use_path_node');
    const noRuntimeIdx = batTemplate.indexOf(':no_runtime');

    expect(envIdx).toBeGreaterThan(-1);
    expect(envIdx).toBeLessThan(codeIdx);
    expect(codeIdx).toBeLessThan(pathIdx);
    expect(pathIdx).toBeLessThan(noRuntimeIdx);
  });

  it('Given 模板 When 检查 Code.exe 回退 Then 覆盖 stable 与 Insiders 的常见安装位置', () => {
    // 模板是 JS 源码，路径分隔符在源码里是双反斜杠
    expect(batTemplate).toContain('Microsoft VS Code\\\\Code.exe');
    expect(batTemplate).toContain('Microsoft VS Code Insiders\\\\Code - Insiders.exe');
  });

  it('Given 模板 When 检查 PATH 回退 Then 先用 where 探测，避免把代理崩溃误报成缺少 Node', () => {
    const whereIdx = batTemplate.indexOf('where node >nul 2>nul');
    const nodeIdx = batTemplate.lastIndexOf('node "%PROXY_JS%" %*');

    expect(whereIdx).toBeGreaterThan(-1);
    expect(whereIdx).toBeLessThan(nodeIdx);
    expect(batTemplate).toContain('if errorlevel 1 goto :no_runtime');
  });

  it('Given 模板 When 检查 stdout 纯净 Then 错误信息走 stderr 且每条运行分支都透传参数', () => {
    expect(batTemplate).toContain('1>&2');
    // 三条运行分支（env / Code.exe / PATH node）都必须原样透传 %*
    const passthroughCount = batTemplate.split('%*').length - 1;
    expect(passthroughCount).toBeGreaterThanOrEqual(3);
  });

  it('Given 模板 When 检查编码约束 Then bat 片段只含 ASCII（cmd 按 OEM 代码页解析）', () => {
    const nonAscii = [...batTemplate].filter((ch) => ch.charCodeAt(0) > 0x7f);
    expect(nonAscii).toEqual([]);
  });
});
