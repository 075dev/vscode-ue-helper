<!-- Parent: ../AGENTS.md -->
# clangd/proxy —— 独立 LSP 代理 CLI 进程

> 治理参考：`.qiling/planning/context/constitution.md`。Proxy 子进程必须满足宪法 §III（Localized, Observable, Resource-Safe UX）：**`stdout` 只承载 LSP 协议帧**，所有诊断 / 日志 / 通知走独立通道（stderr / OutputChannel / 文件 tail）；还必须满足宪法 C5（技术栈红线：平台 win32）+ §V（Minimal, Traceable, Reversible Evolution）：本 bundle 严禁引入 `vscode` 依赖，避免与宿主耦合。

**特殊形态**：本目录**不由本插件主进程加载**。它是一个**独立 Node 子进程**，通过 `clangd.vscode` 扩展（用户另装）以 `clangd.path` 指向我们生成的 launcher 启动。

## 入口与构建产物

| 产物                              | 来源                                     | 用途                                                |
| --------------------------------- | ---------------------------------------- | --------------------------------------------------- |
| `out/clangdProxy.js`              | esbuild 三个 bundle 中的 proxy bundle（`cli.ts` 入口，构建顺序第二个） | 实际 Node 脚本                                      |
| `out/launcher/proxy-launcher.bat` | esbuild 自动生成                         | Windows 启动器（设置 `useScriptAsExecutable=true`）；Node 运行时按 `VSCODE_UE_HELPER_NODE` → `Code.exe` → PATH `node` 三级解析 |

> Unix 的 `proxy-launcher.sh` 已随 Windows-only 收敛删除（esbuild 只写 `.bat`）。

**禁止**：

- 给本目录加 `index.ts` —— 外部 clangd 扩展直接调 `cli.ts` bundle，barrel 无意义。
- 引入 `vscode` 模块依赖（本 bundle 在 esbuild 中 `external: []`，zero-deps on vscode）—— 违反宪法 C5（依赖纪律）与 §III（lifecycle ownership）。
- i18n 入口放这里 —— stdio 进程不应依赖 `vscode.OutputChannel`；走 `proxyLogTailer.ts` + 文件 log + stderr 三通道。

## 核心组件

| 文件                                       | 职责                                                                                   |
| ------------------------------------------ | -------------------------------------------------------------------------------------- |
| `cli.ts`                                   | 进程入口，解析 argv，构造 `LspBridge` + `ProcessBridge`。参数 warning 写 stderr 后继续运行 |
| `cliArgs.ts`                               | `--project-dir` / `--engine-root` / `--ubt-path` / `--build-target` 等参数。**未知参数降级为 warning 并忽略**，不致命退出      |
| `bridge.ts`                                | `LspBridge`：上层 LSP 客户端消息到真实 clangd 子进程的转发。**stdout 仅 LSP 协议帧**   |
| `processBridge.ts`                         | `ProcessBridge`：`ServerTransport` 实现，spawn 真实 clangd 二进制                      |
| `framing.ts`                               | LSP `Content-Length` 帧解析（HTTP-like 头 + JSON body）                                |
| `messages.ts`                              | JSON-RPC 消息分类（`initialize` / `textDocument` / `publishDiagnostics`）+ `RequestCorrelation` 关联表（client / server 命名空间） |
| `keepalive.ts`                             | `didClose` 状态机（避免 off-doc 时 hover 死锁）                                        |
| `localization.ts`                          | UE 词典汉化（completion / signature / inlay 类型名）。**当前未生效（3 处 TODO 占位）** |
| `genericTranslator.ts`                     | 通用翻译器，文档查找兜底                                                               |
| `ueDocLookup.ts`                           | UE 文档注释查找（依赖 `scripts/extract-ue-docs.ts` 输出）                              |
| `ueDiagnosticWatcher.ts`                   | [Phase 8 D-05/D-06] 拦截 clangd 诊断，被动触发 UBT 重建                                |
| `generatedHeaderWatcher.ts`                | 监听 `.generated.h`，通知 clangd re-parse                                              |
| `settingsReader.ts` / `settingsManager.ts` | 读 `.vscode/settings.json` + 备份恢复 `clangd.path` 防被代理覆盖                       |
| `realClangdResolver.ts`                    | 找真实 clangd 二进制（排除我们自己的 launcher）                                        |
| `status.ts`                                | `ClangdProxyStatus` 状态机 + `buildStatus()`                                           |
| `cliRuntime.ts`                            | 进程运行时辅助（信号处理、退出码）                                                     |

## stdio 协议

```
[VS Code clangd ext]  stdio  [proxy]  stdio  [clangd]
              ↑                              ↓
              └──────── LSP JSON-RPC ────────┘
```

- `Content-Length` 帧：`Content-Length: 1234\r\n\r\n{"jsonrpc":"2.0",...}` —— 不是 HTTP，是 LSP 规范。
- 消息路由：`bridge.ts` 透传大多数消息，仅在需要增强（汉化 / UE 宏补全 / 被动重建）时拦截。
- **硬约束**：proxy 进程的 `stdout` 上**只**写 LSP 协议帧（`encodeMessage` → `process.stdout.write`）；所有调试 / 诊断 / 通知 / 日志必须走 `process.stderr` 或独立文件 log（满足宪法 §III）。

## 参数解析与请求关联

### 未知参数不致命（`cliArgs.ts` → `parseArgs`）

- `parseArgs` 返回 `{ options, errors, warnings }` 三段：**只有 `errors` 非空才致命退出**；未知参数进 `warnings` —— 记一条警告后**忽略并继续运行**。
- launcher 由三段组成：`"%VSCODE_UE_HELPER_NODE%" "%PROXY_JS%" %*`（主路径，扩展宿主把 `process.execPath` 注入该环境变量并设 `ELECTRON_RUN_AS_NODE=1`，用户无需装 Node）→ 标准安装位置的 `Code.exe`（宿主未注入时兜底）→ `node "%PROXY_JS%" %*`（旧行为，PATH 里有 Node 的非 VS Code 宿主）。参数始终原样过 `cmd.exe` —— 含空格的路径（`C:\Program Files\LLVM\bin\clangd.exe`、`D:\Program Files\Epic Games\UE_5.4\...`）会被 cmd 拆成两段，后一段就成了「未知参数」。把它当致命错误 → 代理 `exit(2)` → clangd 扩展拿不到语言服务器 → 整个工程没有 IntelliSense，且 `clangd.restartAfterCrash` 默认开 → 无限重启循环。
- warning 写 **stderr**（`[clangd-proxy] WARNING: ...`），**不写 stdout** —— stdout 是 LSP 帧流，污染它会打断协议解析。

### 请求关联按方向命名空间隔离（`messages.ts` → `RequestCorrelation`）

- LSP 的 request id 在两个方向上**各自独立编号**：客户端请求（hover / definition）与服务端请求（`workspace/configuration` / `client/registerCapability` / `window/workDoneProgress/create`）都可能用 id=1。
- 关联表的 key 改为 `${namespace}:${id}`，命名空间取 `'client'` / `'server'`；`record` / `lookup` / `remove` 都接受命名空间参数（默认 `'client'`）→ 同号请求不再互相覆盖。
- `bridge.ts` 判定响应与请求的依据是**有没有 `method` 字段**：**有 `method` 的是请求**（服务端请求），**没有 `method` 的才是响应**。只有响应才查关联表并消费关联 —— 否则服务端请求会把客户端待响应的关联删掉，导致真正的响应到达时找不到原 method，汉化被静默丢弃。

## stdout / stderr 分工

| 通道                                      | 允许写入                                                                                                 |
| ----------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| `stdout`                                  | `Content-Length: …` + LSP JSON-RPC 帧（仅此而已）                                                        |
| `stderr`                                  | 诊断 / 启动 / 关闭 / keepalive 状态机日志（带 `[proxy]` / `[proxy/bridge]` / `[proxy/diagnostic]` / `[clangd-proxy]` 前缀） |
| 独立文件 log（`proxyLogPath` 设置）       | 长寿命 perf / 诊断上下文，方便 `proxyLogTailer.ts` 在 UI 中展示                                          |
| `proxyLogChannel`（主进程 OutputChannel） | 由主进程通过文件 tail 收集，不在本子进程内 push                                                          |

任何把调试信息写到 `stdout` 的改动都是宪法 §III 违规，**必须改走 stderr / 文件 log**。也禁止用 `console.log`（默认 stdout）—— 统一走 `cliRuntime.ts` 的 logger helper。

## 资源清理与生命周期

- `cli.ts` 安装 SIGINT / SIGTERM handler，关闭 `GeneratedHeaderWatcher`、`UeDiagnosticWatcher` 与 bridge；新增长寿命句柄必须接入同一关闭路径（宪法 §III lifecycle ownership）。
- `generatedHeaderWatcher.ts` 与 `ueDiagnosticWatcher.ts` 已暴露 `dispose()`；新增 watcher 必须提供等价释放入口。
- `LspBridge` 的关闭路径由 CLI runtime 在信号处理时调用。

## Windows-only 约束

- `realClangdResolver` 在 Windows 上优先查找 `.exe` 后缀；非 Windows 路径保留但只作迁移期兼容（宪法 §V reversible evolution）。
- 文件路径统一使用 `path.join` / `path.resolve`，避免 Unix-only 写法。
- launcher 只有 Windows `.bat`（Unix `.sh` 已删除）；`clangd.path` 只指向 `out/launcher/proxy-launcher.bat`。

## 测试入口

`test/unit/clangd/proxy/*` —— 19 个测试文件，最大单测套件。

- `e2eHarness.test.ts`（807 行） + `e2eCliRestartLoop.test.ts` —— e2e flow 验证主战场。
- `cliStdio.test.ts`、`cliEntrypoint.test.ts` —— 进程入口测试。
- `bridgeIdNamespace.test.ts` —— 请求关联的 client / server 命名空间隔离。

### stdout / stderr 测试断言

测试组必须包含 stdout 纯净断言（宪法 §III）：

- 任何成功的 LSP 交互后 `stdout` 仍**只**包含 `Content-Length` 头和 JSON-RPC 帧；
- stderr / 文件 log 可包含调试内容，但不应泄漏到 `stdout`。
- 已有 `vi.mock('child_process', ...)` 处理子进程 mock；新增测试不要直接捕获 `console.log`。

## 当前已知问题（占位 / 未排期）

1. **3 个汉化 TODO 未落地**（`localization.ts × 3`） —— 后续实现是空头承诺，未排进任何 phase。规划时不要假设汉化已上线。
2. **`child_process` 未全局 mock** —— 测试用 `vi.mock('child_process', ...)` 测试侧处理。
3. e2e 测试依赖真实 clangd 二进制存在（`realClangdResolver` 路径），CI 环境需预安装。

## 跨模块约束（宪法 §II / §V）

- **Proxy 只做协议边界工作** —— LSP 转发、汉化、诊断观察、被动重建触发与 generated-header 通知都留在 proxy；扩展主进程负责 VS Code UI、设置和命令编排。
- **不在 proxy 内写 `.clangd`** —— `settingsManager.ts` 只对 `clangd.path` 做最小必要备份 / 恢复；`.clangd` 写入由扩展主进程走 `ClangdOps` / `clangdFlagRenderer.writeClangdAddFlags`（满足宪法 §III atomic writes）。
- **依赖最小化** —— 新增 npm 依赖要经过宪法 C5 评审（concrete use + tradeoff + explicit review）。当前 `framing` / `messages` / `keepalive` 全部手写，不引第三方 LSP 库。
