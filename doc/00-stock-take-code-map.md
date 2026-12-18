# 存量改造 · 第一步：只读梳理报告

> 产出人：架构师　｜　日期：2026-12-17　｜　性质：只读梳理，未修改任何业务代码、配置或源文件
> 基线提交：`f595132`（`chore(release): v0.2.1`）；当前检出分支 `trae/agent-7bb1a2f87c674e9d`（非 `main`，工作树干净）
> 新增文件仅本报告：`doc/00-stock-take-code-map.md`

---

## 0. 基线与验证边界（先看这一节）

### 0.1 本沙箱实测到的基线

| 检查 | 命令 | 结果 |
| --- | --- | --- |
| 类型检查 | `npm run typecheck` | ✅ 通过（`tsc --noEmit` 无输出） |
| Lint | `npm run lint` | ❌ **5 个 error**，全部集中在 [proxyLogTailer.test.ts](file:///workspace/vscode-ue-helper-rah98ldw/test/unit/clangd/proxyLogTailer.test.ts#L220-L228)（`no-unnecessary-type-assertion` / `no-unsafe-member-access` / `no-unsafe-assignment` / `no-unsafe-call` / `no-unsafe-return`）；其余 55 条为 warning |
| 单测 | `npx vitest run` | ⚠️ 1556 例中 **14~16 例失败**，分布在 7 个文件（见 0.3） |
| 覆盖率产物 | `npx vitest run --coverage` | 未生成 `coverage/` 目录与报表（阈值/报告器未落盘），**本次无法给出覆盖率数字** |
| CI 配置 | `ls .github` | ❌ **仓库内不存在 `.github`**，"typecheck → lint → test:unit 门禁"目前只是 `package.json#scripts` 的约定，没有自动化执行点 |

### 0.2 覆盖率阈值与团队口径不一致（实测值）

[vitest.config.ts](file:///workspace/vscode-ue-helper-rah98ldw/vitest.config.ts#L18-L24) 实际阈值是 **lines 75 / functions 70 / branches 70 / statements 75**；团队口径记录为 80/80/75/80。口径与配置不一致会导致"以为达标其实没有"的误判，已列入债务清单（D-5）。

### 0.3 失败测试的归类（重要：不能直接当功能缺陷）

7 个失败文件全部是 **Windows 语义假设**在 Linux 上不成立：

| 失败文件 | 失败原因（实测断言） | 归类 |
| --- | --- | --- |
| [clangd/compileCommands/symlink.test.ts](file:///workspace/vscode-ue-helper-rah98ldw/test/unit/clangd/compileCommands/symlink.test.ts) | 期望 `C:\fake\MyProject\.vscode\...`，实际得到 `.vscode/vscodeuehelper/...`（posix 分隔符） | 平台假设 |
| [detection/workspaceEngines.test.ts](file:///workspace/vscode-ue-helper-rah98ldw/test/unit/detection/workspaceEngines.test.ts) | `path.resolve` 把 `D:\Program Files\...` 拼到临时目录下 | 平台假设 |
| [clangd/preparseIncludes.test.ts](file:///workspace/vscode-ue-helper-rah98ldw/test/unit/clangd/preparseIncludes.test.ts) | 期望 `-include`，实际按平台分支产出 `/FI`（或反之） | 平台假设 |
| [build/taskProvider.test.ts](file:///workspace/vscode-ue-helper-rah98ldw/test/unit/build/taskProvider.test.ts) | Windows `.bat` 引号形态断言 | 平台假设 |
| [commands/setSystemIncludes.test.ts](file:///workspace/vscode-ue-helper-rah98ldw/test/unit/commands/setSystemIncludes.test.ts) | Windows 路径 / MSVC 版本断言 | 平台假设 |
| [clangd/fingerprint.test.ts](file:///workspace/vscode-ue-helper-rah98ldw/test/unit/clangd/fingerprint.test.ts) | `.uplugin` 变更未改变指纹（glob 大小写/分隔符） | 平台假设（**需在 Windows 复核**，不排除真缺陷） |
| [clangd/perfLog.test.ts](file:///workspace/vscode-ue-helper-rah98ldw/test/unit/clangd/perfLog.test.ts) | `record` 开销 `< 1ms` 断言 | **计时类易抖测试**，与平台无关 |

> 结论：**这些失败本身不构成"功能坏了"的证据**，但**构成"门禁在 Linux/CI 上不可用"的证据**。

### 0.4 本沙箱无法验证的部分（如实声明）

- UBT 构建 / rebuild / clean、Live Coding、Editor 启动：需要 Windows 10/11 + UE 5.2+ + MSVC + Windows SDK，只做了静态链路阅读。
- clangd LSP 代理真实链路（`clangd.path` 改写 → launcher.bat → `out/clangdProxy.js` → 真实 clangd → UeDiagnosticWatcher 反向触发 UBT）：**未运行验证**。
- VS Code `McpServerDefinitionProvider` 与 Copilot Chat 的实际握手：**未运行验证**。
- 所有覆盖率数字：本次未产出（见 0.1）。

---

## 1. 代码地图

### 1.1 模块划分（实测规模）

| 模块 | 路径 | .ts 文件 | 行数 | 职责一句话 |
| --- | --- | --- | --- | --- |
| clangd | `src/clangd` | 65 | 16537 | `.clangd` 生成、compile_commands 生成/维护、补全头、诊断、LSP 代理（含 `proxy/`） |
| commands | `src/commands` | 27 | 4733 | 28 个命令处理器 + 首次初始化编排 |
| ui | `src/ui` | 13 | 3312 | 状态栏、QuickPick、Problems、Output、控制面板 Webview、项目树 |
| core | `src/core` | 11 | 2023 | `WorkspaceState`（SSoT）、`Config`、`Logger`、`ClangdOps`、子进程注册表、错误/信封 |
| build | `src/build` | 10 | 1097 | UBT 命令构造与执行、锁、构建快照、TaskProvider、Editor 启动、Live Coding |
| mcp | `src/mcp` | 6 | 1039 | MCP provider + stdio 子进程 + 命名管道 bridge + 10 个 `ue_*` 工具 |
| detection | `src/detection` | 6 | 812 | `.code-workspace` → 项目/引擎事实采集 |
| parsers | `src/parsers` | 3 | 212 | MSVC / UBT / 链接器纯函数解析 |
| rules | `src/rules` | 2 | 58 | AI Agent 规则文件模板 |
| i18n | `src/i18n` | 1 | 62 | `t()` 查表（`locales/en.json` / `zh.json` 各 282 键，**实测键集完全一致**） |
| 入口 | `src/extension.ts` | 1 | 159 | 唯一激活入口 |

合计 **145 个 .ts / 30044 行**（`find src -name '*.ts' -exec wc -l +`）。

### 1.2 激活入口与硬顺序

[extension.ts](file:///workspace/vscode-ue-helper-rah98ldw/src/extension.ts#L29-L153) 的顺序是刻意约束的（`src/AGENTS.md` 有同款声明），实测一致：

```
initI18n()                                  :30
→ new Config()                              :32
→ logger.setLevel(config.lspLoggingLevel)   :34  （并订阅热更新 :36-42）
→ activateDetection(context, config, logger):47  → src/detection/index.ts:69
→ new WorkspaceState({detection, workspaceContext}) :54 → src/core/workspace.ts:96
→ new ClangdOps({workspace, logger})        :62  → src/clangd/clangdOps.ts
→ activateBuild(..., workspace)             :67  → src/build/index.ts
→ activateClangd(..., workspace, clangdOps) :69  → src/clangd/index.ts:181
→ activateUI(..., workspace)                :71  → src/ui/index.ts:63
→ activateCommands(...)                     :73  → src/commands/index.ts:41（最后，依赖全部 handles）
→ runFirstTimeInit(...)  fire-and-forget    :87  → src/commands/firstRunInit.ts:647
→ registerMCPProvider({...})                :92  → src/mcp/provider.ts:109
→ push workspace / clangdOps / sharedSubprocessRegistry :101-106（倒序 dispose，子进程最先杀）
→ ControlPanelProvider.register(...)        :108
```

要点：
- `WorkspaceState` 在构造时就订阅 `detection.ready`（[workspace.ts:134-136](file:///workspace/vscode-ue-helper-rah98ldw/src/core/workspace.ts#L134-L136)），所以各模块可以同步读 getter；`ready` 之前 getter 返回 `null` 且**不**触发告警（`_injected` 守卫，[workspace.ts:404-408](file:///workspace/vscode-ue-helper-rah98ldw/src/core/workspace.ts#L404-L408)）。
- `deactivate()` 只打日志（[extension.ts:155-159](file:///workspace/vscode-ue-helper-rah98ldw/src/extension.ts#L155-L159)），资源释放全走 `context.subscriptions`。
- 命令三处一致性**实测全绿**：`package.json#contributes.commands` 28 条 / `activationEvents` 的 `onCommand:` 28 条 / `src/commands/index.ts` 的 `track(...)` 28 处，**无缺漏、无多余**。

### 1.3 关键调用链

**A. 构建链（命令 → UBT）**
```
commands/index.ts:63-71  track('build'|'rebuild'|'clean')
→ commands/build.ts:115 executeBuild(mode,…)
   ├─ build/lock.tryLockBuild()                      :143  并发守卫（与 Live Coding 共用）
   ├─ build/lastBuild.markBuildInProgress(buildId)   :160
   ├─ commands/_resolve.resolveProjectOrPick/EngineOrPick   :236/247
   ├─ build/editorDetect.isUnrealEditorRunning       :266  编辑器感知，转发 Live Coding :280
   ├─ build/ubt.buildUBTCommand + resolveUBTPath/Target      :312-320
   ├─ clangd/workspaceBackup.WorkspaceBackup.snapshot/restore :380/533
   ├─ build/buildRunner.runBuild (spawn + AbortSignal)        :421
   ├─ parsers/msvcParser（经 buildRunner） → ui/problemsPanel.pushDiagnostics :435
   ├─ ui/statusBar.showBuilding / showBuildResult            :389/486
   └─ build/lastBuild.rememberBuildSnapshot                  :461（MCP 数据源）
→ core/envelope.okEnvelope/errEnvelope 作为统一返回
```

**B. compile_commands 链**
```
commands/generateCompileCommands.ts:172-188
→ clangd/compileCommands.generateCompileCommands → compileCommands/task.ts（跑 UBT）
→ locateCompileCommands（候选：项目本地副本 → helper 目录 → 引擎根）  compileCommands.ts:427-457
→ compileCommands/symlink.linkToWorkspaceRoot（symlink 失败回退 copyFile）symlink.ts:96-120
→ compileCommands/fillMissing.computeMissingEntries + completionFiles.buildCompletionHelperEntry（只算不写）
→ compileCommands/dbFile.resolveCompileCommandsWriteTarget（符号链接解析）dbFile.ts:93-112
→ compileCommands/dbFile.writeCompileCommandsAtomic（temp + rename 原子写）dbFile.ts:116-127
```

**C. `.clangd` 重写链（唯一入口）**
```
config.onDidChange  → clangd/index.ts:279-296
→ clangdFlagRenderer.shouldRewriteClangd（键清单 CLANGD_REWRITE_CONFIG_KEYS）
→ clangd/completionMode.CompletionModeController.rewriteClangd
→ clangdFlagRenderer.writeClangdAddFlags
   ├─ collectClangdFlagContext（ctx 五项）
   └─ renderClangdAddFlags（flagGlossary.resolveFlags）
→ clangdOps.ClangdOps.applyAddFlags → clangdYaml（多文档安全）→ fs 原子写 (.clangd)
```

**D. clangd 代理链（跨进程）**
```
commands/enableClangdProxy.ts:70-129
→ clangd/proxyManager.ClangdProxyManager.enable()      proxyManager.ts:201
   ├─ locator/clangdLocator.resolveRealClangd（候选链）
   ├─ buildProxyArgs → --real-clangd/--keepalive-*/--log-path/--project-dir/--engine-root/--ubt-path/--build-target
   └─ proxy/settingsManager（备份并改写 clangd.path/arguments）
→ clangd 扩展据此 spawn  out/launcher/proxy-launcher.bat（esbuild.config.mjs:116-126）
→ out/clangdProxy.js（entry = src/clangd/proxy/cli.ts:82-210）
   ├─ proxy/framing（Content-Length 分帧，UTF-8 字节数）
   ├─ proxy/processBridge（spawn 真实 clangd）
   ├─ proxy/keepalive（didClose 延迟 + LRU + TTL）
   └─ proxy/ueDiagnosticWatcher（按需反向跑 UBT，dispose 杀进程树，见 :441/:446）
```

**E. MCP 链（扩展宿主 ↔ stdio 子进程）**
```
package.json#activationEvents onMcpServerDefinitionProvider:vscode-ue-helper.mcp
→ mcp/provider.ts:45 provideMcpServerDefinitions（useMCP 判定 :48-52；单例 bridge :34-43）
→ 生成 out/mcpServer.js 定义（await ensureBridge 注入 pipe/token env）:65-78
→ mcp/stdioServer.ts:37-70（子进程，stdout 只走 MCP 帧；启动时关闭 console）
→ mcp/bridgeClient.ts:40-163（带 token 请求，30 分钟超时）
→ mcp/bridge.ts:20-149（扩展侧 pipe server，校验 token + 消息大小）→ tools.callToolResultAsync
   → 复用 commands 的 executeBuild / executeGenerateCompileCommands / showProjectInfo 等
```

**F. UI 链**
```
activateUI → StatusBarManager（8 按钮）+ ProjectExplorerProvider + TreeView
           → renderFull（:117，await detection.ready 后 update）
           → config.onDidChange → renderConfigOnly（:178，同步更新，避免 microtask 滞后）
           → workspace.onDidChangeSelection → renderFull（:203）
ControlPanel：ui/controlPanel.ts（首屏先 await 标题再赋 HTML）→ ui/controlPanelMessages.ts（命令白名单 null 原型 + validateConfigValue）→ 命令/配置写入
```

**G. 首次初始化链**
```
runFirstTimeInit（firstRunInit.ts:647）
→ detection.ready → workspace.project / workspaceFile 守卫 :654-665
→ isFirstRunVscodeWorkspace :668 → 弹窗 :673 → executeCreateProject :686
→ executeEnableClangdProxy({suppressReloadPrompt:true}) :699
→ markInitializedInWorkspace :709（JSONC 文本定点改写 :596-622）
→ workbench.action.reloadWindow :718
```

---

## 2. 风险与技术债清单（按优先级）

> 每条格式：**位置 → 问题 → 影响面 → 证据**。已尽量排除"正常设计被误判"的情况，存疑项统一放 2.3。

### 2.1 P0（阻断性：先修这些，否则后续改造无法验证）

**D-1 质量门禁在非 Windows / 无人值守环境下不可信**
- 位置：`test/unit/**`（7 个文件）、`.eslintrc.json`、根目录（无 `.github`）
- 问题：`npm run lint` 现状即失败（5 error，全在 [proxyLogTailer.test.ts:220-228](file:///workspace/vscode-ue-helper-rah98ldw/test/unit/clangd/proxyLogTailer.test.ts#L220-L228)）；单测有 7 个文件依赖 Windows 路径/平台语义，在 Linux 上必红；仓库**没有任何 CI 配置**，门禁只存在于 `package.json#scripts` 的约定里。
- 影响面：所有后续"小步改造"都没有可信的回归基线；新人本地跑 `npm run lint` 会直接看到红。
- 证据：0.1 表（实测输出）；`ls .github` → 目录不存在；[package.json](file:///workspace/vscode-ue-helper-rah98ldw/package.json#L258-L270) 的 scripts 只有 `typecheck`/`lint`/`test:unit` 定义。

**D-2 首次初始化可能覆盖掉用户的 `.code-workspace`（数据丢失）**
- 位置：[firstRunInit.ts:605-621](file:///workspace/vscode-ue-helper-rah98ldw/src/commands/firstRunInit.ts#L605-L621) + [defaultInitializedJson :184-186](file:///workspace/vscode-ue-helper-rah98ldw/src/commands/firstRunInit.ts#L184-L186)
- 问题：定点改写后若 `json5.parse` 校验失败，兜底逻辑**不是中止，而是整写最小结构** `{settings:{vscodeUEHelper:{initialized:true}}}`，然后 `rename` 覆盖原文件 —— 用户的 `folders[]`、`settings`、`launch` 全部丢失。
- 影响面：首次初始化 / 重试初始化（用户点 "Retry" 也会走这条路径，[firstRunInit.ts:224-227](file:///workspace/vscode-ue-helper-rah98ldw/src/commands/firstRunInit.ts#L224-L227)）；一旦命中，UE 工作区配置需要用户手工重建。
- 证据：`:611-615` 的 catch 分支把 `serialized` 换成 `defaultInitializedJson()`；`:619-621` 原子写覆盖 `workspaceFile`；该函数**不使用** `clangd/workspaceBackup`。
- 补充：正文约 370 行是手写 JSONC 扫描器（`findStringEnd` / `matchBrace` / `findKeyInRange` / `setBooleanKeyInObject` / `purgeVscodeUEHelperOutsideTarget`，[firstRunInit.ts:230-596](file:///workspace/vscode-ue-helper-rah98ldw/src/commands/firstRunInit.ts#L230-L596)），维护成本与出错面都很高。

### 2.2 P1（结构性债务：会持续放大改造成本）

**D-3 SSoT 仍处"双轨期"，`workspace` 参数是可选的**
- 位置：31 个文件声明 `workspace?: WorkspaceState`（含 `src/commands/*`、`src/clangd/*`、`src/ui/*`、`src/mcp/tools.ts`），生产入口 [extension.ts:67-83](file:///workspace/vscode-ue-helper-rah98ldw/src/extension.ts#L67-L83) 已全量注入。
- 问题：每个下游都写 `workspace?.x ?? legacy 分支`，同一事实存在两条取值路径；新增代码无法通过类型系统强制走 SSoT。
- 影响面：命令层 24 个文件、clangd 子模块 8 个文件；改造时极易漏改一条分支。
- 证据：`grep -rln "workspace?: WorkspaceState" src` 命中 31 个文件；`grep -rn "?? path.join" src` 命中 6 处回退派生。

**D-4 路径派生规则在 `WorkspaceState` 之外被重复实现**
- 位置与实测命中（均为生产代码，排除 `core/workspace.ts` 自身）：
  | 派生路径 | 重复实现点 |
  | --- | --- |
  | `.clangd` | [uninstall.ts:97](file:///workspace/vscode-ue-helper-rah98ldw/src/commands/uninstall.ts#L97)、[diagnoseProject.ts:54](file:///workspace/vscode-ue-helper-rah98ldw/src/clangd/diagnoseProject.ts#L54) |
  | helper 目录 `.vscode/vscodeuehelper` | [uninstall.ts:136](file:///workspace/vscode-ue-helper-rah98ldw/src/commands/uninstall.ts#L136)、[createProject.ts:137](file:///workspace/vscode-ue-helper-rah98ldw/src/commands/createProject.ts#L137)、[createProject.ts:293](file:///workspace/vscode-ue-helper-rah98ldw/src/commands/createProject.ts#L293)、[symlink.ts:43](file:///workspace/vscode-ue-helper-rah98ldw/src/clangd/compileCommands/symlink.ts#L43)、[compileCommands.ts:430](file:///workspace/vscode-ue-helper-rah98ldw/src/clangd/compileCommands.ts#L430) |
  | 项目本地 `compile_commands.json` | [compileCommands.ts:427](file:///workspace/vscode-ue-helper-rah98ldw/src/clangd/compileCommands.ts#L427)（常量 `FILE_NAME_COMPILE_COMMANDS`）、[modifyRspFiles.ts:137](file:///workspace/vscode-ue-helper-rah98ldw/src/clangd/modifyRspFiles.ts#L137)（字符串字面量） |
  | perf 缓存目录 | [compileCommandsCache.ts:49](file:///workspace/vscode-ue-helper-rah98ldw/src/clangd/compileCommandsCache.ts#L49)、[perfLog.ts:333](file:///workspace/vscode-ue-helper-rah98ldw/src/clangd/perfLog.ts#L333) |
- 问题：`WorkspaceState` **没有** `projectCompileCommandsPath` getter，因此"项目本地 DB"这条派生规则只能各写各的（一处用常量、一处用字面量）。
- 影响面：改动 helper 目录布局或新增路径时，需要人工搜全仓；漏改会静默失效（`src/clangd/AGENTS.md` 已记录过"clangd 读到旧 DB 且无报错"的历史事故）。
- 证据：`workspace.ts:320-394` 的 Level2/Level3 getter 清单中确实没有项目本地 DB 路径。

**D-5 文档/治理与代码漂移（多处"引用了不存在的东西"）**
| 漂移点 | 文档声明 | 代码事实 |
| --- | --- | --- |
| 根 `AGENTS.md` | `src/AGENTS.md` 及各子目录反复引用"根 `AGENTS.md`" | 仓库根**不存在** `AGENTS.md` |
| `.specify/memory/constitution.md` | 每个模块 `AGENTS.md` 首行都写"治理参考" | 仓库**不存在** `.specify/`（`.vscodeignore:31` 也排除了它） |
| 路径别名 `@parsers` / `@rules` | `src/AGENTS.md` 别名表列出 | [tsconfig.json:33-51](file:///workspace/vscode-ue-helper-rah98ldw/tsconfig.json#L33-L51)、`esbuild.config.mjs:28-38`、`vitest.config.ts:29-39` **都没有**；实际写法是相对导入：[buildRunner.ts:19-20](file:///workspace/vscode-ue-helper-rah98ldw/src/build/buildRunner.ts#L19-L20)、[installRules.ts:25](file:///workspace/vscode-ue-helper-rah98ldw/src/commands/installRules.ts#L25) |
| "相对导入被 ESLint 拦下" | `src/AGENTS.md` 明确声明 | [.eslintrc.json:57-67](file:///workspace/vscode-ue-helper-rah98ldw/.eslintrc.json#L57-L67) 的 `no-restricted-imports` **只**禁 `clangdConfig`，没有相对导入规则 |
| `src/mcp/lifecycle.ts` | `src/mcp/AGENTS.md` 组件表列出 | 文件不存在（实际为 `bridge.ts`/`bridgeClient.ts`/`stdioServer.ts`/`tools.ts`/`provider.ts`） |
| "双 bundle 设计" | `doc/01-architecture.md` 表格只列 2 个产物 | `esbuild.config.mjs` 实际构建 **3 个**：`extension.js`、`clangdProxy.js`、`mcpServer.js` |
| 覆盖率阈值 | 团队口径 80/80/75/80 | 实测 75/70/70/75（`vitest.config.ts:18-24`） |
- 影响面：新人按文档找文件/找规则会空转；"规则已锁"的错觉会让人跳过人工检查。
- 证据：上表逐行可核对。

**D-6 Task Provider 绕过统一构建管线（无锁、无快照）**
- 位置：[build/taskProvider.ts](file:///workspace/vscode-ue-helper-rah98ldw/src/build/taskProvider.ts)（218 行）
- 问题：`Ctrl+Shift+B` 的任务直接 spawn UBT，不经过 `commands/build.ts#executeBuild`，因此**不参与 `build/lock` 互斥锁**，也**不写 `build/lastBuild` 快照**。
- 影响面：MCP `ue_get_build_errors` 读不到 Task 构建结果；Task 构建与命令构建并发时仍可能撞 `Intermediate/Build/**/*.generated.h` 交叉写（这正是 `lock.ts` 存在的理由）。
- 证据：`src/build/AGENTS.md` 自己把这条写作"已知边界（勿当缺陷）"，但影响面随 MCP 使用增长而放大；`build/lock.ts` 仅被 `commands/build.ts` 与 `commands/liveCoding.ts` 引用。

**D-7 系统包含路径探测的 `spawn` 没有超时**
- 位置：[windowsSdk.ts:48-60](file:///workspace/vscode-ue-helper-rah98ldw/src/clangd/windowsSdk.ts#L48-L60)（`runWithEofStdin`）、[windowsSdk.ts:388-408](file:///workspace/vscode-ue-helper-rah98ldw/src/clangd/windowsSdk.ts#L388-L408)（`cl.exe` banner）
- 问题：只监听 `close`/`error`，没有 `setTimeout` 兜底；子进程挂住（例如 clang 在异常环境中等待、`cl.exe` 被杀软拦停）时 Promise 永不 resolve。
- 影响面：`setSystemIncludes` 命令（命令面板 / 控制面板 / MCP `ue_set_system_includes`）与 `.clangd` 重写链路（`collectClangdFlagContext` 依赖持久化路径，探测只是前置步骤）会表现为"点了没反应"。
- 证据：上述两个函数内无 timeout / `AbortSignal`；对比 `launchEditor.ts:69-76` 是有 500ms settle 的。

**D-8 代理 launcher 依赖 PATH 里的裸 `node`**
- 位置：[esbuild.config.mjs:122](file:///workspace/vscode-ue-helper-rah98ldw/esbuild.config.mjs#L122) `node "%PROXY_DIR%\clangdProxy.js" %*`
- 问题：launcher 由 **clangd 扩展** spawn，不在扩展宿主进程里；它执行 `node` 时的 PATH 取决于用户环境，而不是 VS Code 自带的运行时。
- 影响面：启用了代理但用户机器无全局 Node 时，clangd 启动失败 → IntelliSense 全断，且失败发生在扩展之外，日志只能从 proxy 侧看到。
- 证据：对比 [mcp/provider.ts:68-70](file:///workspace/vscode-ue-helper-rah98ldw/src/mcp/provider.ts#L68-L70) 用的是 `process.execPath` + `ELECTRON_RUN_AS_NODE=1`（更稳），两条子进程启动路径策略不一致。

**D-9 MCP 的上下文是模块级可变单例**
- 位置：[mcp/tools.ts:142-185](file:///workspace/vscode-ue-helper-rah98ldw/src/mcp/tools.ts#L142-L185)（`setMCPContext` / `getMCPContext`）、[provider.ts:111](file:///workspace/vscode-ue-helper-rah98ldw/src/mcp/provider.ts#L111)
- 问题：`config/detection/workspace/clangdOps` 通过模块级变量注入与读取；provider dispose 时 `setMCPContext(null)`。
- 影响面：测试隔离需要手工重置；多窗口/重载时序下存在"读到上一个实例"的可能。当前实现有单例保护（`bridge` 复用，[provider.ts:20-43](file:///workspace/vscode-ue-helper-rah98ldw/src/mcp/provider.ts#L20-L43)）与 dispose 清理，**尚未发现确定的越权访问**，因此定级 P1 而非 P0。
- 证据：上述行号。

### 2.3 P2（清理项：低风险，顺手做）

| 编号 | 位置 | 问题 | 证据 |
| --- | --- | --- | --- |
| D-10 | `src/clangd` 内部 | **UBT 路径双实现**：`clangd/ueHelpers.getUbtPath(uri)`（基于 `vscode.workspace.fs`）与 `build/ubt.resolveUBTPath(engineRoot)`（基于 `fs`） | 两函数定义：[ueHelpers.ts:60](file:///workspace/vscode-ue-helper-rah98ldw/src/clangd/ueHelpers.ts#L60)、[ubt.ts:76](file:///workspace/vscode-ue-helper-rah98ldw/src/build/ubt.ts#L76)；`proxyManager.ts:294-307` 注释记录了"旧实现用 ueHelpers 在部分环境返回 null"的踩坑 |
| D-11 | `src/clangd/proxyManager.ts` vs `clangd/ueHelpers.ts` | **Build Target 双实现**：`resolveBuildTarget`（`fs.readdirSync`，[proxyManager.ts:315-340](file:///workspace/vscode-ue-helper-rah98ldw/src/clangd/proxyManager.ts#L315-L340)）与 `getBuildTargetNames`（[ueHelpers.ts:80](file:///workspace/vscode-ue-helper-rah98ldw/src/clangd/ueHelpers.ts#L80)） | 两者都把"Editor 优先"各写一遍 |
| D-12 | `src/clangd/perfProxy.ts`（279 行） | 生产零调用：仅 [test/unit/clangd/perfProxy.test.ts](file:///workspace/vscode-ue-helper-rah98ldw/test/unit/clangd/perfProxy.test.ts) 引用（`scripts/measure-proxy-overhead.mjs` 也未 import 它） | `grep -rn perfProxy src test scripts` 仅命中自身与测试 |
| D-13 | `src/clangd/windowsSdk.ts` | `detectSystemIncludesWithEngineRecommendation` 零调用（`src/clangd/AGENTS.md` 已标注"勿直接接线"） | 全仓仅 1 处命中 = 定义处 |
| D-14 | [clangd/index.ts:246](file:///workspace/vscode-ue-helper-rah98ldw/src/clangd/index.ts#L246) | `void workspace;` 是残留语句 —— 该参数在 `:213` 已被实际使用 | 同一函数内 `if (workspace)` 已有分支 |
| D-15 | [ui/index.ts:73](file:///workspace/vscode-ue-helper-rah98ldw/src/ui/index.ts#L73) | `workspace ?? ({} as WorkspaceState)` 用类型断言伪造对象；一旦走到该分支，`projectExplorer` 访问 getter 会抛错 | 生产路径必传 workspace，风险仅在测试/legacy 调用 |
| D-16 | 大文件 / 职责混合 | `clangd/proxy/bridge.ts` 820 行、`ui/controlPanel.ts` 787 + `ui/controlPanel.html.ts` 773（HTML 内嵌 TS）、`commands/firstRunInit.ts` 724、`clangd/proxy/ueDiagnosticWatcher.ts` 703、`clangd/compileCommandsFallback.ts` 686 | `wc -l` 实测排序 |
| D-17 | [.vscodeignore:42-43](file:///workspace/vscode-ue-helper-rah98ldw/.vscodeignore#L42-L43) | `".github/**       # PR 模板等开发协作文件不应进 .vsix"` —— 行内注释不是合法 pattern 语法，该行会被当作**含注释文字的字面模式**，实际不生效 | 相邻 `.github` 单行已单独生效，故影响有限 |
| D-18 | `.vscodeignore:21` | 排除了 `.mcp.json`，而 `features.json` 把 `.mcp.json` 列为 mcp 功能组成部分；当前仓库内 `.mcp.json` **不存在** | `ls .mcp.json` → 不存在 |

### 2.4 存疑项（**不**判定为缺陷，需后续核实或按设计保留）

| 编号 | 内容 | 为什么不判缺陷 |
| --- | --- | --- |
| Q-1 | Linux 下 14~16 例单测失败 | 已逐条核对为 Windows 路径/平台语义（0.3）；**在 Windows 上很可能是绿的**，需在 Windows 复核后才能定性。`fingerprint.test.ts` 与 `perfLog.test.ts` 两例需额外关注（前者不排除真缺陷，后者是计时抖） |
| Q-2 | 代理子进程未登记 `sharedSubprocessRegistry` | 代理由 **clangd 扩展** spawn，扩展宿主无法直接持有句柄；`proxyManager.dispose()`（[proxyManager.ts:388-399](file:///workspace/vscode-ue-helper-rah98ldw/src/clangd/proxyManager.ts#L388-L399)）的做法是恢复 `clangd.path` 让 clangd 自行结束进程 —— 属设计 |
| Q-3 | `ueDiagnosticWatcher` 内部 spawn UBT 未走 registry | 它有独立 dispose 路径（杀进程树 + 清 30s 定时器，[ueDiagnosticWatcher.ts:209-222](file:///workspace/vscode-ue-helper-rah98ldw/src/clangd/proxy/ueDiagnosticWatcher.ts#L209-L222)、`:441-446`），且单测覆盖 dispose（`ueDiagnosticWatcher.test.ts` 17 例全绿） |
| Q-4 | `launchEditor` 的 500ms settle 定时器不 clear | 定时器回调内有 `settled` 守卫，属无害实现 |
| Q-5 | `CompletionModeController` 仍接受被忽略的 `mode` 参数；`BuildPlatform` 仍含 `'Mac' \\| 'Linux'` | `src/clangd/AGENTS.md` / `src/build/AGENTS.md` 明示为历史保留（宪法 §V 禁投机分支），已删除的是状态栏按钮与 `toggleCompletionMode` 命令，命令/配置三处一致性实测无残留 |
| Q-6 | MCP bridge 超时 30 分钟（`bridgeClient.ts`） | 需覆盖长构建，属合理取值；但"构建 30 分钟以上"时会直接超时断连，建议未来与 UBT 超时策略对齐（不构成当前缺陷） |
| Q-7 | `mcp/AGENTS.md` 说 MCP "仅 Cursor/Claude Code 启动"，`provider.ts` 实为 `useMCP=auto` 时在 VS Code 内也提供 | 属**文档与实现口径不一致**（已并入 D-5），实现侧有 `isVSCode` 判定，不算功能缺陷 |

---

## 3. 建议的第一批改造点（小步、可回滚、按顺序）

排序原则：**先让门禁可信 → 再修不可逆风险 → 再做低成本收口 → 最后动大文件**。前 3 项都不碰业务主链路，可独立回滚。

### 改造 1｜恢复门禁可信（只动测试与规则）
- 内容：
  1. 修 [proxyLogTailer.test.ts:220-228](file:///workspace/vscode-ue-helper-rah98ldw/test/unit/clangd/proxyLogTailer.test.ts#L220-L228) 的 5 个 lint error（去掉多余类型断言、给 mock 补类型）。
  2. 把 6 个 Windows 语义测试文件用 `describe.skipIf(process.platform !== 'win32')` 显式收敛，并在文件头注释写明"需 Windows 验证"；`perfLog` 的 `<1ms` 断言放宽为可复现量级（如中位数多次采样）。
  3. 门禁口径写进脚本：新增 `npm run verify` = `typecheck && lint && test:unit`，避免只跑其中一步。
- 影响范围：仅 `test/**` 与 `package.json#scripts`，零业务代码。
- 验证方式：Linux 沙箱内 `npm run verify` 全绿；Windows 上单独跑 `vitest run test/unit/clangd/compileCommands/symlink.test.ts` 确认原本是绿的。
- 回滚：单文件级 revert，无副作用。
- 风险：把测试标 skip 会短期损失覆盖，**必须**同时登记"Windows 必跑清单"，否则等于把问题藏起来。

### 改造 2｜修掉 `.code-workspace` 破坏性兜底（D-2）
- 内容：把 [firstRunInit.ts:611-615](file:///workspace/vscode-ue-helper-rah98ldw/src/commands/firstRunInit.ts#L611-L615) 的"校验失败 → 整写最小结构"改为"校验失败 → 不写盘 + 走 `reportInitFailure('markWorkspace')`"；并在 `markInitializedInWorkspace` 入口复用 `clangd/workspaceBackup.WorkspaceBackup` 做一次快照（失败可恢复）。
- 影响范围：`src/commands/firstRunInit.ts` 一个函数 + 复用现有 backup 模块；不改调用方。
- 验证方式：新增单测三例——①编辑后为合法 JSON5 → 只改 `initialized`、其余字节保持；②编辑后非法 → **不写盘**且返回 fail envelope；③文件缺失 → 允许整写。Windows 上手工验证一次真实 `.code-workspace` 初始化。
- 回滚：`git revert` 单提交；无数据迁移。
- 风险：低（当前行为是"可能丢数据"，改后是"失败即停"）。

### 改造 3｜文档/治理对齐（D-5，纯文档）
- 内容：①创建根 `AGENTS.md`，或把各子目录里的"根 `AGENTS.md`/`.specify/memory/constitution.md`"引用统一改为指向 `doc/01-architecture.md` 与 `doc/04-developer-guide.md`；②修正 `src/AGENTS.md` 别名表（删 `@parsers`/`@rules`，或真的在三处配置里补上）；③删掉 `src/mcp/AGENTS.md` 的 `lifecycle.ts` 行；④`doc/01-architecture.md` 改为"三 bundle"；⑤覆盖率阈值统一为实测值（或把 `vitest.config.ts` 提到口径值，二选一并写清）。
- 影响范围：`*.md` 与文档；若选择"补别名"，则同时改 `tsconfig.json`/`esbuild.config.mjs`/`vitest.config.ts`（3 处一行改动）。
- 验证方式：文档内链接逐个可打开（`ls` 校验）；若补别名则 `npm run typecheck && npm run build` 通过。
- 回滚：纯文本 revert。
- 风险：极低。**建议别名二选一时选"补配置"**，因为代码里已经在用相对导入，补上别名才与文档一致。

### 改造 4｜补齐 `WorkspaceState` 缺失 getter 并替换重复派生（D-4）
- 内容：新增 `projectCompileCommandsPath`（`projectDir/compile_commands.json`）getter；替换 [compileCommands.ts:427](file:///workspace/vscode-ue-helper-rah98ldw/src/clangd/compileCommands.ts#L427) 与 [modifyRspFiles.ts:137](file:///workspace/vscode-ue-helper-rah98ldw/src/clangd/modifyRspFiles.ts#L137) 两处；再把 `?? path.join(...)` 的 6 处回退收敛为"workspace 缺失时直接返回 null + 一条日志"。
- 影响范围：`src/core/workspace.ts`（+1 getter）+ 4~6 个调用点，不动公开命令签名。
- 验证方式：`test/unit/core/workspace.test.ts` 补 getter 用例；`test/unit/clangd/compileCommands/*`、`modifyRspFiles` 相关测试保持绿；`npm run typecheck`。
- 回滚：getter 先加后用（两个提交），任一可独立回滚。
- 风险：低。注意 `symlink.ts:43` 等文件仍有 helper 目录回退，**本批先不动**，避免一次改太多。

### 改造 5｜给系统包含探测加超时（D-7）
- 内容：`runWithEofStdin` 与 `readMsvcVersion` 的 spawn 加 10s 超时（超时即 `kill()` + resolve null + `logger.warn`），超时值走常量便于单测。
- 影响范围：`src/clangd/windowsSdk.ts` 两个函数；调用方 `commands/setSystemIncludes.ts` 无需改（已有 null 分支）。
- 验证方式：单测用 fake timer + 不 resolve 的 mock child 断言超时后返回 null 且 child.kill 被调用。
- 回滚：单文件 revert。
- 风险：低（超时值取保守 10s，远大于真实 clang/cl 探测耗时）。

### 改造 6｜收敛第一批可选 `workspace` 参数（D-3，分批）
- 内容：先挑 5 个高频命令（`build` / `generateCompileCommands` / `diagnoseProject` / `setSystemIncludes` / `showProjectInfo`），把 `workspace?: WorkspaceState` 改为必传，legacy 分支删掉；同时加一条 ESLint `no-restricted-syntax`：**禁止新增** `?? path.join(` 形式的路径回退（先 `warn`，下一批改 `error`）。
- 影响范围：`src/commands/*`（5 个文件）+ `src/commands/index.ts`（调用点已传）+ `src/mcp/tools.ts`（传入处）+ `.eslintrc.json`。
- 验证方式：`npm run typecheck`（类型系统会把漏改的调用点全部报出来，这是最可靠的验证）+ 现有命令单测；`npm run lint` 不新增 error。
- 回滚：按命令逐个提交，单命令可回滚。
- 风险：中。**必须逐命令提交**，不要一次性 31 个文件；类型错误是安全网，但 `mcp/tools.ts` 与测试的 mock 需要同步。

### 改造 7｜（最后）拆 `firstRunInit` 与 `proxy/bridge.ts`（D-16）
- 内容：把 370 行 JSONC 扫描器抽成 `src/commands/workspaceJsonc.ts`（纯函数 + 独立单测：注释保留、尾逗号、嵌套 settings、重复 key、损坏输入）；`proxy/bridge.ts` 按"分帧 / 路由 / 会话状态"拆 2~3 个文件。
- 影响范围：`src/commands/firstRunInit.ts`、`src/clangd/proxy/bridge.ts` 及其测试。
- 验证方式：抽出的纯函数用现有 `firstRunInit` 测试（若存在）与新增损坏场景用例覆盖；bridge 拆分后 `test/unit/clangd/proxy/bridge.test.ts`（23 例）+ `bridgeLocalization.test.ts`（16 例）必须全绿。
- 回滚：先"抽文件不改逻辑"（纯移动，review 只看 diff 搬运），再"改逻辑"单独提交。
- 风险：中。建议在改造 1~6 都合入、门禁稳定后再动。

### 明确"暂不做"的事（避免范围失控）
- 不重写 `WorkspaceState` / 不引入新的抽象层（`src/core/AGENTS.md` 明确"无 `index.ts` 是设计如此"）。
- 不改 `build/taskProvider.ts` 为 `CustomExecution`（D-6）—— 这是架构级改动，需先有"Task 构建也要进快照"的产品结论，另排期。
- 不动代理子进程的 spawn 归属（Q-2），不动 MCP 30 分钟超时（Q-6）。
- 不为了对齐文档而批量改相对导入（改造 3 选择"补别名"后保持现状即可）。

---

## 4. 一句话结论

代码骨架（SSoT + 命令三层 + 资源登记）已经立住，**28 个命令的三处一致性、i18n 282 键双语对齐、`.clangd`/`compile_commands` 的写入收敛**都是实测过关的；真正的短板是**门禁不可信（D-1）**与**首次初始化可能覆盖用户工作区（D-2）**，以及**SSoT 双轨期留下的路径派生重复（D-3/D-4）**。建议严格按上面 1→7 的顺序推进，每步单独可回滚，并在具备 Windows + UE 环境时补齐 UBT / 代理链路 / MCP 握手的真机验证。
