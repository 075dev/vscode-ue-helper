/**
 * launcherRuntime —— 为 clangd 代理 launcher 指定 Node 运行时
 *
 * ## 背景
 *
 * `out/launcher/proxy-launcher.bat` 由 clangd 扩展通过 `clangd.path` 拉起，**不在**扩展宿主
 * 进程内运行，因此拿不到 `process.execPath`。旧实现直接写 `node "...\clangdProxy.js" %*`，
 * 要求用户机器 PATH 里有 Node —— 没装 Node（或 PATH 未含 Node）的 UE 开发者会直接启动失败。
 *
 * ## 方案
 *
 * 把扩展宿主自己的 Electron 可执行文件写进**进程环境变量** `VSCODE_UE_HELPER_NODE`：
 * clangd 由同一扩展宿主里的 clangd 扩展 spawn，会继承该环境变量，launcher 因此能读到并以
 * `ELECTRON_RUN_AS_NODE=1` 当 Node 使用（与 `src/mcp/provider.ts` 启动 MCP server 的方式一致）。
 *
 * launcher 侧保留回退（见 `esbuild.config.mjs` 生成的 `.bat`）：
 *   1. `VSCODE_UE_HELPER_NODE`（本模块注入，主路径，无需系统 Node）
 *   2. 标准 VS Code 安装位置的 `Code.exe`（宿主未注入环境变量时，例如代理被其它进程拉起）
 *   3. PATH 里的 `node`（用户自装 Node / 非 VS Code 宿主，旧行为）
 *
 * 只写环境变量，不改 launcher 路径、启动参数与 stdout 语义。
 */

/** 传给 launcher 的运行时环境变量名（launcher 与测试共用，避免魔法字符串漂移） */
export const LAUNCHER_NODE_ENV = 'VSCODE_UE_HELPER_NODE';

/**
 * 把扩展宿主的可执行文件写入 launcher 运行时环境变量。
 *
 * @param env 目标环境对象，默认 `process.env`（会随子进程 spawn 继承）
 * @param execPath 扩展宿主可执行文件，默认 `process.execPath`（VS Code 下即 Electron 的 Code.exe）
 * @returns 是否写入成功（已有显式值或 execPath 为空时返回 false，且不覆盖）
 */
export function setLauncherNodeRuntime(
  env: NodeJS.ProcessEnv = process.env,
  execPath: string = process.execPath,
): boolean {
  // 已有值视为显式覆盖（用户 / 宿主自定义），不覆盖
  if (env[LAUNCHER_NODE_ENV]) {
    return false;
  }
  if (!execPath) {
    return false;
  }
  env[LAUNCHER_NODE_ENV] = execPath;
  return true;
}
