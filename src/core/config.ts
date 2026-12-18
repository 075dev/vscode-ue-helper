/**
 * Config —— 对 `vscode.workspace.getConfiguration('vscodeUEHelper')` 的强类型封装
 *
 * ## 设计动机
 *
 * VS Code 配置 API 是字符串键访问,直接用
 *   vscode.workspace.getConfiguration('vscodeUEHelper').get<T>(...)
 * 又丑又容易拼错。集中到一个类里:
 *
 *   const config = new Config();
 *   const cfg = config.configuration;        // 'Development' | 'DebugGame' | ...
 *   const target = config.target;            // 'Editor' | 'Game' | ...
 *
 * 每个 getter 都有默认值 —— 配置缺失也不会崩。
 *
 * ## 设计来源
 *
 * 镜像自 engine-link 的 `src/config/Settings.ts`：一个类管一个 namespace，强类型。
 *
 * ## 持久化
 *
 * `update(key, value, target=Workspace)` 调用 `vscode.workspace.getConfiguration().update()`。
 * 默认写到 workspace 级别（不污染全局设置）—— UE 项目通常是单 repo 工作区。
 *
 * ## 监听变化
 *
 * `onDidChange(listener)` 返回一个 disposable，listener 只在配置实际变化时触发。
 * 用法：
 *
 * ```ts
 * context.subscriptions.push(config.onDidChange((e) => {
 *   if (e.affectsConfiguration('vscodeUEHelper.completionMode')) {
 *     // 重新渲染状态栏等
 *   }
 * }));
 * ```
 */

import * as vscode from 'vscode';

// ===== 类型定义（与 package.json 的 enum 严格对应） =====

/** UE 构建配置 */
export type BuildConfiguration = 'Debug' | 'DebugGame' | 'Development' | 'Shipping' | 'Test';
/** UE Target 类型。注意：这是抽象类型，不是 UBT 期望的实际 target 名。
 *  实际名字是 `<ProjectName>Editor` 这种，由 `src/build/ubt.ts:resolveUBTTarget` 转换 */
export type BuildTarget = 'Editor' | 'Game' | 'Server' | 'Client';
/** 目标平台 */
export type BuildPlatform = 'Win64' | 'Mac' | 'Linux';
// 注：CompletionMode 类型 alias 已删除（T2.1/H4-B）。
//   - package.json 不再暴露 vscodeUEHelper.completionMode 设置。
//   - getter 永远返回字面量 'slow'（见下）。
//   - 历史值 'fast' 不再被接受（设置键不存在），所有 'fast' 引用已收束。
/** MCP 服务器模式：auto = 仅在 Cursor/Claude Code 启用，always = 总是，never = 不启用 */
export type MCPMode = 'auto' | 'always' | 'never';

/** Clangd Proxy 本地化模式：append = 追加到 clangd 输出，zh-only = 仅中文替换 */
export type ClangdProxyLocalizationMode = 'append' | 'zh-only';

/** Clangd Proxy keepaliveMax 安全默认值 */
const DEFAULT_KEEPALIVE_MAX = 20;
/** Clangd Proxy keepaliveTtlSec 安全默认值 */
const DEFAULT_KEEPALIVE_TTL_SEC = 900;
export class Config {
  /** 底层 VS Code 配置对象。每次 update 后必须重新 getConfiguration(),
   *  否则本进程已拿到的 this.root 仍持有旧的 in-memory 快照，
   *  紧接着的 getter 会读到过期值（VS Code 不主动通知同进程内的对象失效）。 */
  private root: vscode.WorkspaceConfiguration;

  constructor() {
    // 这里的 'vscodeUEHelper' 必须和 package.json 里 contributes.configuration.title 对应
    this.root = vscode.workspace.getConfiguration('vscodeUEHelper');
  }

  /** 重新抓取最新 WorkspaceConfiguration —— 每次写盘后调用，让本进程 getter 拿到新值。 */
  private refreshRoot(): void {
    this.root = vscode.workspace.getConfiguration('vscodeUEHelper');
  }

  /**
   * 调试辅助：返回 clangdProxy.enabled 在所有 scope 下的解析结果。
   * 帮助排查 "Workspace 写了但读到 false" 这类静默失败。
   */
  inspectProxyEnabled(): { key: string; value: unknown; defaultValue: unknown } {
    const inspected = this.root.inspect<boolean>('clangdProxy.enabled');
    return {
      key: 'clangdProxy.enabled',
      value:
        inspected?.globalValue ??
        inspected?.workspaceValue ??
        inspected?.workspaceFolderValue ??
        inspected?.defaultValue ??
        undefined,
      defaultValue: inspected?.defaultValue,
    };
  }

  // ===== Getters（每个对应 package.json 里的一个设置） =====

  /** 首选 UE 版本号（如 '5.4'），空字符串 = 自动检测最新 */
  get ueVersion(): string | undefined {
    const v = this.root.get<string>('ueVersion');
    // 空字符串视同未设置，返回 undefined
    return v && v.length > 0 ? v : undefined;
  }

  /** 当前构建配置，默认 Development */
  get configuration(): BuildConfiguration {
    return this.root.get<BuildConfiguration>('configuration') ?? 'Development';
  }

  /** 当前 Target 类型，默认 Editor。注意：传给 UBT 时要用 resolveUBTTarget 转 */
  get target(): BuildTarget {
    return this.root.get<BuildTarget>('target') ?? 'Editor';
  }

  /** 目标平台，默认 Win64 */
  get platform(): BuildPlatform {
    return this.root.get<BuildPlatform>('platform') ?? 'Win64';
  }

  /**
   * 追加到 UBT 命令行末尾的额外参数（高级设置，默认空数组）。
   *
   * 每个元素就是**一个参数** —— 不按空格拆分（`['-ExecCmds=stat fps']` 仍是一个
   * 参数，含空格时的引号由命令层在拼 cmd.exe 命令行时补）。配置是用户可手改的
   * JSON，因此这里做类型过滤 + trim + 丢空串，避免把非字符串带进 spawn。
   *
   * MCP 工具**不暴露**该入口（避免 agent 注入任意 UBT 参数）。
   */
  get buildExtraArgs(): readonly string[] {
    return this.readStringList('build.extraArgs');
  }

  /** 启动 Unreal Editor 时追加的额外参数（高级设置），语义同 buildExtraArgs。 */
  get launchEditorExtraArgs(): readonly string[] {
    return this.readStringList('launchEditor.extraArgs');
  }

  /**
   * 读取「字符串数组」设置：非数组 → 空数组；非字符串项丢弃；逐项 trim 后丢空串。
   */
  private readStringList(key: string): string[] {
    const raw = this.root.get<unknown>(key);
    if (!Array.isArray(raw)) {
      return [];
    }
    return raw
      .filter((v): v is string => typeof v === 'string')
      .map((v) => v.trim())
      .filter((v) => v.length > 0);
  }

  /** clangd.exe 完整路径。空 = 自动检测（PATH / 默认 LLVM 路径） */
  get clangdPath(): string | undefined {
    const v = this.root.get<string>('clangdPath');
    return v && v.length > 0 ? v : undefined;
  }

  /**
   * 仅保留 slow 一种模式（fast 已废弃合并）。
   *
   * T2.1 / H4-B：package.json 不再暴露 vscodeUEHelper.completionMode 设置。
   * 历史值 'fast' 由归一化层吸收，getter 现在硬返回 'slow' 字面量。
   * 保留 getter 是为了不破坏 UI / 状态栏 / 日志中所有 `config.completionMode`
   * 读取点（详见 src/ui/controlPanel.ts、src/commands/createProject.ts、
   * src/commands/showProjectInfo.ts 等）。
   */
  public get completionMode(): 'slow' {
    return 'slow';
  }

  /** 是否自动备份 .code-workspace 防止 UBT 刷新覆盖，默认 true */
  get autoBackupWorkspace(): boolean {
    return this.root.get<boolean>('autoBackupWorkspace') ?? true;
  }

  /**
   * 编辑器感知构建（模式借鉴 engine-link / UE Build Bridge），默认 true。
   * 构建（build 模式）前检测 Unreal Editor 是否运行：运行中全量构建会撞
   * DLL 锁定，此时建议改走 Live Coding。MCP/silent 调用不受此开关影响
   * （silent 路径在命令层直接跳过检测，避免阻塞 AI 代理）。
   */
  get editorAwareBuild(): boolean {
    return this.root.get<boolean>('editorAwareBuild') ?? true;
  }

  /**
   * 新增 C++ 文件时自动后台重建 compile_commands.json（add-004 / 决策 D9），默认 true。
   * false = 回到手动提示模式（10 分钟节流弹窗，用户点"更新"才重建）。
   * 自动模式节流 2 分钟 + inFlight 防重入，见 compileCommandsHint.ts。
   */
  get compileCommandsAutoRefresh(): boolean {
    return this.root.get<boolean>('compileCommandsAutoRefresh') ?? true;
  }

  /**
   * 任务进度的显示位置，默认 'window'（状态栏 spinner，任务结束自动消失、不弹窗）。
   * 'notification' = 右下角通知弹窗（旧行为）。
   * VS Code 没有"通知进度自动折叠"的 API，想要不打扰就切状态栏位置。
   */
  get progressLocation(): 'window' | 'notification' {
    const raw = this.root.get<string>('progressLocation');
    return raw === 'notification' ? 'notification' : 'window';
  }

  /**
   * createProject 时生成基础 .clang-format（已存在不覆盖），默认 true。
   * 模式借鉴 boocs/unreal-clangd 的 scaffold 步骤。
   */
  get scaffoldClangFormat(): boolean {
    return this.root.get<boolean>('scaffold.clangFormat') ?? true;
  }

  /**
   * createProject 时生成基础 .clang-tidy（已存在不覆盖），默认 false。
   * UE 项目默认不开 tidy —— Lyra 等大型项目在部分检查下会让 clang-tidy 崩溃。
   */
  get scaffoldClangTidy(): boolean {
    return this.root.get<boolean>('scaffold.clangTidy') ?? false;
  }

  /** MCP 服务器模式，默认 auto（仅 AI 工具中启用） */
  get useMCP(): MCPMode {
    return this.root.get<MCPMode>('useMCP') ?? 'auto';
  }

  /** 日志详细级别，默认 info */
  get lspLoggingLevel(): 'error' | 'warn' | 'info' | 'debug' {
    return this.root.get<'error' | 'warn' | 'info' | 'debug'>('lspLoggingLevel') ?? 'info';
  }

  // ===== Clangd Proxy 配置 =====

  /** 是否启用 clangd LSP Proxy，默认 false */
  get clangdProxyEnabled(): boolean {
    return this.root.get<boolean>('clangdProxy.enabled') ?? false;
  }

  /**
   * clangd Proxy 最大 keepalive 条目数。
   *
   * `0` 是**合法值**：表示关闭保活（每次 didClose 立即转发给 clangd，不驻留 AST）。
   * 这是 UE 大 PCH 项目下控制 clangd 内存的主要手段 —— 旧实现把 0 当无效值
   * clamp 回 20，用户无法关闭保活（bugfix-007）。
   *
   * 无效值（负数 / 非数值 / null / undefined）才回退到默认 20。
   */
  get clangdProxyKeepaliveMax(): number {
    const raw = this.root.get<unknown>('clangdProxy.keepaliveMax');
    if (typeof raw === 'number' && Number.isFinite(raw) && raw >= 0) {
      return Math.floor(raw);
    }
    return DEFAULT_KEEPALIVE_MAX;
  }

  /**
   * clangd Proxy keepalive TTL（秒）。
   *
   * `0` 是**合法值**：表示条目在下一次检查时立即过期（配合 keepaliveMax=0 使用，
   * 或单独用于"关掉延迟关闭"）。语义与 `cliArgs.ts` 的 `--keepalive-ttl-sec`
   * 解析保持一致（`>= 0`），旧实现此处用 `> 0` 造成两处不一致（bugfix-007）。
   *
   * 无效值（负数 / 非数值 / null / undefined）才回退到默认 900。
   */
  get clangdProxyKeepaliveTtlSec(): number {
    const raw = this.root.get<unknown>('clangdProxy.keepaliveTtlSec');
    if (typeof raw === 'number' && Number.isFinite(raw) && raw >= 0) {
      return Math.floor(raw);
    }
    return DEFAULT_KEEPALIVE_TTL_SEC;
  }

  /** 真实 clangd 二进制路径，空字符串 = 自动检测 */
  get clangdProxyRealClangdPath(): string | undefined {
    const v = this.root.get<string>('clangdProxy.realClangdPath');
    return v && v.length > 0 ? v : undefined;
  }

  /** clangd Proxy 日志文件路径，空字符串 = 不输出日志文件 */
  get clangdProxyLogPath(): string | undefined {
    const v = this.root.get<string>('clangdProxy.logPath');
    return v && v.length > 0 ? v : undefined;
  }

  /** 是否启用 clangd Proxy 本地化支持，默认 false */
  get clangdProxyLocalizationEnabled(): boolean {
    return this.root.get<boolean>('clangdProxy.localization.enabled') ?? false;
  }

  /** clangd Proxy 本地化模式，默认 append（追加到 clangd 输出） */
  get clangdProxyLocalizationMode(): ClangdProxyLocalizationMode {
    const raw = this.root.get<string>('clangdProxy.localization.mode');
    if (raw === 'override') {
      return 'zh-only';
    }
    return (raw as ClangdProxyLocalizationMode) ?? 'append';
  }

  /** UE 文档词典 JSON 路径 */
  get clangdProxyDictionaryPath(): string | undefined {
    const v = this.root.get<string>('clangdProxy.dictionaryPath');
    return v && v.length > 0 ? v : undefined;
  }

  // ===== Phase 7 性能面板配置 =====

  /**
   * 是否在状态栏显示 clangd 性能三段（生成耗时 / PI 命中率 / 增量延迟）。
   *
   * 默认 false：用户优先，不在状态栏占三段空间。perfLog 仍照常记录到 Output。
   * 如需开启，在设置中把 `vscodeUEHelper.showPerfInStatusBar` 改为 true。
   */
  get showPerfInStatusBar(): boolean {
    return this.root.get<boolean>('showPerfInStatusBar') ?? false;
  }

  // ===== Plan Add 收束：自定义 Add Flags（控制面板勾选）=====

  /**
   * 用户在控制面板「自定义 Add Flags」tab 中勾选的 flag id 列表。
   *
   * - 写入 .clangd 的 `CompileFlags.Add` 由 flagGlossary.resolveFlags + ClangdOps.applyAddFlags 完成。
   * - 默认空数组 —— 「系统零默认注入」。defaultClangdConfig 永远输出 `Add: []`。
   * - 该值与 setSystemIncludes 命令共享：命令运行后会自动加入 `system-include-windows` id（用户决策"总是同步"）。
   *
   * ⚠️ MSVC warning flag **不**通过此列表控制 —— 也不再有 baseline。
   *   用户需要可在面板里手动选 / 或在 UI 范围外的源码里以 raw 字面注入。
   */
  get userAddFlags(): readonly string[] {
    const raw = this.root.get<string[]>('clangd.userAddFlags');
    if (!Array.isArray(raw)) {
      return [];
    }
    return raw.filter((v): v is string => typeof v === 'string');
  }

  // ===== [D5] 系统头路径持久化 =====

  /**
   * 用户选定的 MSVC 版本根目录（如 `...\VC\Tools\MSVC\14.39.33519`）。
   *
   * 由 `setSystemIncludes` 命令在用户选定版本后写入；`clangdFlagRenderer`
   * 用它 + `clangdSdkRoot` 重建 `system-include-windows` 的 flag 组。
   *
   * 未配置（用户没跑过该命令）→ undefined → 系统头 flag 组为空。
   */
  get clangdMsvcRoot(): string | undefined {
    const v = this.root.get<string>('clangd.msvcRoot');
    return v && v.length > 0 ? v : undefined;
  }

  /**
   * 用户选定的 Windows SDK Include 根目录（如 `...\Windows Kits\10\Include\10.0.22621.0`）。
   *
   * @see clangdMsvcRoot
   */
  get clangdSdkRoot(): string | undefined {
    const v = this.root.get<string>('clangd.sdkRoot');
    return v && v.length > 0 ? v : undefined;
  }

  /**
   * MSVC 编译器版本（用于 `-fms-compatibility-version=`）。
   *
   * 与 msvcRoot / sdkRoot 一起持久化，避免每次重写 `.clangd` 都重新跑一次
   * `cl.exe` 去探测版本。
   */
  get clangdFmsCompatibilityVersion(): string | undefined {
    const v = this.root.get<string>('clangd.fmsCompatibilityVersion');
    return v && v.length > 0 ? v : undefined;
  }
  // ===== 写入 / 监听 =====

  /**
   * 写入一个配置项。
   *
   * @param key 配置键名（不带 'vscodeUEHelper.' 前缀）
   * @param value 新值（类型应该匹配 package.json 里定义的 schema）
   * @param target 写入目标，默认 Workspace（写到当前工作区的 settings.json）
   *               也可以选 Global（写到全局用户设置）或 WorkspaceFolder
   *
   * 返回 Promise，等待 VS Code 持久化完成
   */
  async update(
    key: string,
    value: unknown,
    target: vscode.ConfigurationTarget = vscode.ConfigurationTarget.Workspace,
  ): Promise<void> {
    await this.root.update(key, value, target);
    // VS Code 不主动通知同进程内的 WorkspaceConfiguration 实例失效——
    // 必须重新 getConfiguration 才能读到刚写入的值。
    // 否则调用方常见的 "await config.update(); 立刻读 config.xxx" 会拿到旧值。
    this.refreshRoot();
    // 调试：确认刷新后能读到新值；典型误用包括 target=Workspace 但 workspaceState
    // 未初始化（多 folder / 无 focus 文件夹 / 受限 workspace）时 update 静默失败。
    const inspected = this.root.inspect(key as never);
    if (inspected) {
      const resolvedAfter =
        inspected.workspaceFolderValue ??
        inspected.workspaceValue ??
        inspected.globalValue ??
        inspected.defaultValue;
      // [D19] 值比较 —— 原来的引用比较（!==）对数组/对象**永远成立**：
      // VS Code 返回的是它自己内部的对象，与调用方传进去的不是同一引用。
      // 结果是每次写数组（比如 setSystemIncludes 写 clangd.userAddFlags）
      // 都往控制台扔一条 "Possible causes: target scope mismatch, no folder
      // focused, or workspace state not initialized" 的误导性告警，
      // 而写入其实完全成功。数组/对象用序列化比较，标量用 ===。
      const sameValue =
        typeof resolvedAfter === 'object' || typeof value === 'object'
          ? JSON.stringify(resolvedAfter) === JSON.stringify(value)
          : resolvedAfter === value;
      if (!sameValue) {
        // 不抛错 —— 上层调用方已经 await 通了；但提示一下避免再踩坑。
        // eslint-disable-next-line no-console
        console.warn(
          `[Config.update] After update('${key}', ${JSON.stringify(value)}, ${target}), ` +
            `inspect says resolved value is ${JSON.stringify(resolvedAfter)}. ` +
            `Possible causes: target scope mismatch, no folder focused, or workspace state not initialized.`,
        );
      }
    }
  }

  /**
   * 监听 'vscodeUEHelper' 命名空间下的任何配置变化。
   *
   * @param listener 变化回调。参数是 ConfigurationChangeEvent，可以用
   *                 `e.affectsConfiguration('vscodeUEHelper.x')` 过滤具体配置项
   * @returns Disposable，调用方需要 push 到 context.subscriptions
   *
   * 注意：listener 只在 'vscodeUEHelper.*' 变化时触发，其他 namespace 的
   * 配置变化会被过滤掉，避免不必要的回调。
   */
  onDidChange(listener: (e: vscode.ConfigurationChangeEvent) => void): vscode.Disposable {
    return vscode.workspace.onDidChangeConfiguration((e) => {
      // affectsConfiguration 检查给定 section 是否受变化影响
      // 注意只过滤 vscodeUEHelper 开头，避免收到无关配置变化
      if (e.affectsConfiguration('vscodeUEHelper')) {
        listener(e);
      }
    });
  }
}
