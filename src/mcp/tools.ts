/**
 * mcp/tools —— Model Context Protocol 服务器的工具定义
 *
 * 每个工具对应我们的一个命令,但由 AI 代理通过 MCP 调用(不是用户从命令面板)。
 *
 * ## Phase 11 SSoT 包 4 变更
 *
 * - 删除 Phase 5 的 hardcoded stub。callTool 现在 dispatch 到真正的 executeXxx,
 *   silent = true 跳过 auto-pick / picker 避免阻塞 AI agent。
 * - 删除 ue_toggle_completion_mode (Plan / H4-B 决议:fast/slow 已合并)。
 * - 新增 ue_set_system_includes (Windows MSVC + Win SDK 配置)。
 *
 * ## MCP runtime context
 *
 * `setMCPContext()` 在 `registerMCPProvider()` 中调用,注入扩展宿主的
 * config/logger/detection/workspace/clangdOps。独立 stdio 子进程通过本地命名管道
 * 把工具调用转发回这里,因此命令仍可使用 VS Code API 和当前工作区状态。
 *
 * ## 同步签名 / fire-and-forget dispatch
 *
 * `callTool` 保留同步签名供旧调用方兼容；VS Code 管理的 MCP 服务器使用
 * `callToolResultAsync` 等待命令完成并返回真实执行结果。
 */

import type { Config } from '@core/config';
import type { Logger } from '@core/logger';
import type { ToolAnnotations } from '@modelcontextprotocol/sdk/types.js';
import type { DetectionHandles } from '@detection';
import type { WorkspaceState } from '@core/workspace';
import type { ClangdOps } from '@clangd/clangdOps';
import {
  errEnvelope,
  EC_INTERNAL_ERROR,
  EC_MCP_CONTEXT_NOT_INITIALIZED,
  EC_UNKNOWN_TOOL,
} from '@core/envelope';
import { buildUeCapabilityReport } from '@core/ueCapabilities';
import { resolveClangdVersion, getCachedClangdVersion } from '@clangd/locator/clangdLocator';
import { executeBuild } from '@commands/build';
import { executeLaunchEditor } from '@commands/launchEditor';
import { executeLiveCoding } from '@commands/liveCoding';
import { executeGenerateCompileCommands } from '@commands/generateCompileCommands';
import { executeSetSystemIncludes } from '@commands/setSystemIncludes';
import { showProjectInfo } from '@commands/showProjectInfo';
import {
  getLastBuildSnapshot,
  getInProgressBuildId,
  summarizeBuildErrorsForAgent,
} from '@build/lastBuild';

export interface MCPTool {
  name: string;
  description: string;
  inputSchema: {
    type: 'object';
    properties: Record<string, unknown>;
    required?: string[];
  };
  /**
   * [MCP annotations] 供客户端判断"能不能调 / 该不该先问用户"的语义提示。
   * 仅写语义确定的 hint（readOnly / destructive / idempotent），不确定的一律省略。
   */
  annotations?: ToolAnnotations;
  /**
   * [MCP outputSchema] 结构化输出契约。仅同步读工具（ue_status / ue_get_build_errors）
   * 声明：它们的返回由本模块同步构造，形状可控；命令型工具返回的是 Envelope，
   * 形状随命令实现变化，不在此处硬编码。
   */
  outputSchema?: {
    type: 'object';
    properties: Record<string, unknown>;
    required?: string[];
  };
}

export const MCP_TOOLS: MCPTool[] = [
  {
    name: 'ue_build',
    description: 'Build / Rebuild / Clean via UBT. Supports optional single-module filtering.',
    inputSchema: {
      type: 'object',
      properties: {
        mode: {
          type: 'string',
          enum: ['build', 'rebuild', 'clean'],
          description: 'Build mode. Default: build.',
        },
        module: {
          type: 'string',
          description:
            '[add-002] Single-module compile filter (UBT -Module=). Only used with mode=build; ' +
            'ignored for rebuild/clean. Compiles the module to object files only — no link, no DLL ' +
            'output, so use it to verify compilation errors quickly. Unknown module names fail the ' +
            'build; read the error via ue_get_build_errors.',
        },
      },
    },
    // [MCP annotations] 写操作：跑 UBT 实际编译/链接，不改源码；每次都要真实执行 → 不标幂等。
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  },
  {
    // [借鉴 engine-link / UE Build Bridge] 独立的 rebuild / clean 工具名 ——
    // AI 代理按意图命名工具发现时命中率更高；dispatch 到同一个 executeBuild。
    name: 'ue_rebuild',
    description: 'Rebuild the UE project (Clean + Build via UBT -Rebuild).',
    inputSchema: { type: 'object', properties: {} },
    // [MCP annotations] 破坏性：先删 Intermediate/Binaries 再全量重建。
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
  },
  {
    name: 'ue_clean',
    description: 'Clean UE project intermediates via UBT -Clean.',
    inputSchema: { type: 'object', properties: {} },
    // [MCP annotations] 破坏性：删除构建中间产物。
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
  },
  {
    // [借鉴 engine-link / UE Build Bridge 的 get_build_errors] AI 闭环的读取端：
    // 触发 ue_build 之后调本工具拿结构化诊断（文件/行/列/错误码/消息）再改代码。
    name: 'ue_get_build_errors',
    description:
      'Get the last build result: structured MSVC/UBT diagnostics (file, line, code, message), ' +
      'error/warning totals, and files with errors. Returns hasResult=false if no build has run yet.',
    inputSchema: { type: 'object', properties: {} },
    // [MCP annotations] 只读：读进程内构建快照，无副作用；重复调用结果稳定。
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    // [MCP outputSchema] 三个互斥分支：build-in-progress / no-build / 真实结果。
    outputSchema: {
      type: 'object',
      properties: {
        ok: { type: 'boolean', description: 'Tool-call level success flag (always true here).' },
        hasResult: { type: 'boolean', description: 'false when no finished build is available.' },
        buildId: {
          type: 'string',
          description: 'Build id this response refers to (also inside build.buildId).',
        },
        reason: {
          type: 'string',
          enum: ['build-in-progress', 'no-build'],
          description: 'Present only when hasResult=false.',
        },
        note: { type: 'string', description: 'Human-readable hint for the agent.' },
        build: {
          type: 'object',
          description: 'Present only when hasResult=true.',
          properties: {
            buildId: { type: 'string' },
            startedAtIso: { type: 'string' },
            mode: { type: 'string', enum: ['build', 'rebuild', 'clean'] },
            module: { type: 'string' },
            ok: { type: 'boolean', description: 'Whether the build itself succeeded.' },
            cancelled: { type: 'boolean' },
            exitCode: { type: ['integer', 'null'] },
            durationMs: { type: 'number' },
            finishedAtIso: { type: 'string' },
            error: { type: 'string' },
            totals: {
              type: 'object',
              properties: {
                errors: { type: 'integer' },
                warnings: { type: 'integer' },
                notes: { type: 'integer' },
              },
              required: ['errors', 'warnings', 'notes'],
            },
            errorCount: { type: 'integer' },
            warningCount: { type: 'integer' },
            filesWithErrors: { type: 'array', items: { type: 'string' } },
            diagnostics: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  file: { type: 'string' },
                  line: { type: 'integer' },
                  column: { type: 'integer' },
                  severity: { type: 'string', enum: ['error', 'warning', 'note'] },
                  code: { type: 'string' },
                  message: { type: 'string' },
                  raw: { type: 'string' },
                },
                required: ['file', 'line', 'severity', 'code', 'message'],
              },
            },
            diagnosticsTruncated: { type: 'boolean' },
          },
          required: ['buildId', 'ok', 'totals', 'errorCount', 'warningCount', 'filesWithErrors'],
        },
      },
      required: ['ok', 'hasResult'],
    },
  },
  {
    name: 'ue_launch_editor',
    description: 'Launch the Unreal Editor for the selected .uproject.',
    inputSchema: { type: 'object', properties: {} },
    // [MCP annotations] 写操作：启动外部编辑器进程，不改源码。
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  },
  {
    name: 'ue_live_coding',
    description: 'Trigger Live Coding hot-reload (Windows only).',
    inputSchema: { type: 'object', properties: {} },
    // [MCP annotations] 写操作：编译并热重载模块，不改源码。
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  },
  {
    name: 'ue_generate_compile_commands',
    description: 'Generate compile_commands.json via UBT -ProjectFiles.',
    inputSchema: { type: 'object', properties: {} },
    // [MCP annotations] 写操作：重生成编译数据库并刷新补全辅助文件，不改源码。
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  },
  {
    name: 'ue_show_project_info',
    description: 'Show detected project / engine info.',
    inputSchema: { type: 'object', properties: {} },
    // [MCP annotations] 只读：仅把检测结果写日志/输出面板，不改工作区状态。
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  {
    name: 'ue_set_system_includes',
    description: 'Set system includes for Windows MSVC + Windows SDK.',
    inputSchema: { type: 'object', properties: {} },
    // [MCP annotations] 写操作：重写 .clangd 的 Add flags；同参数重复执行收敛到同一状态。
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  {
    // [借鉴 unreal-engine-mcp 的 ue_status] 工具名沿用社区事实标准,AI 代理按名字
    // 发现时命中率更高。返回引擎版本 + 版本能力矩阵 + 当前构建配置,
    // 让代理在动手前先知道「这个 UE 版本能做什么 / 该配哪个 clangd」。
    name: 'ue_status',
    description:
      'Report the detected Unreal Engine version, the active build configuration/target/platform, ' +
      'the actual clangd toolchain version, and the UE-version capability matrix (minimum supported ' +
      'version, recommended clangd/LLVM toolchain, response-file compile commands, UHT generated ' +
      'headers). Call this before generating compile commands so the toolchain choice matches the ' +
      'engine version.',
    inputSchema: { type: 'object', properties: {} },
    // [MCP annotations] 只读：全部取自进程内已注入的 detection/workspace/config。
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    // [MCP outputSchema] 与 callTool('ue_status') 同步构造的返回一致。
    outputSchema: {
      type: 'object',
      properties: {
        ok: { type: 'boolean', description: 'Tool-call level success flag.' },
        project: {
          type: ['object', 'null'],
          description: 'null when no .uproject is selected/detected.',
          properties: {
            name: { type: 'string' },
            path: { type: 'string' },
          },
          required: ['name', 'path'],
        },
        engine: {
          type: ['object', 'null'],
          description: 'null when no Unreal Engine installation is detected.',
          properties: {
            version: { type: 'string' },
            path: { type: 'string' },
          },
          required: ['version', 'path'],
        },
        build: {
          type: 'object',
          properties: {
            configuration: { type: 'string' },
            target: { type: 'string' },
            platform: { type: 'string' },
          },
          required: ['configuration', 'target', 'platform'],
        },
        capabilities: {
          type: 'object',
          description: 'UE-version capability matrix (buildUeCapabilityReport).',
          properties: {
            version: { type: ['string', 'null'] },
            major: { type: ['integer', 'null'] },
            minor: { type: ['integer', 'null'] },
            minimumSupported: { type: 'string' },
            supported: { type: 'boolean' },
            recommendedClangd: { type: ['string', 'null'] },
            capabilities: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  id: { type: 'string' },
                  title: { type: 'string' },
                  supported: { type: 'boolean' },
                  since: { type: 'string' },
                  detail: { type: 'string' },
                },
                required: ['id', 'title', 'supported', 'since', 'detail'],
              },
            },
          },
          required: [
            'version',
            'major',
            'minor',
            'minimumSupported',
            'supported',
            'recommendedClangd',
            'capabilities',
          ],
        },
        toolchain: {
          type: 'object',
          description:
            'clangd executable actually used. clangdVersion is null until a probe has succeeded.',
          properties: {
            clangdPath: { type: ['string', 'null'] },
            clangdVersion: {
              type: ['object', 'null'],
              description:
                'null when clangd is not installed or `clangd --version` was unparseable.',
              properties: {
                raw: { type: 'string' },
                major: { type: 'integer' },
                minor: { type: 'integer' },
                patch: { type: 'integer' },
              },
              required: ['raw', 'major', 'minor', 'patch'],
            },
          },
          required: ['clangdPath', 'clangdVersion'],
        },
      },
      required: ['ok', 'project', 'engine', 'build', 'capabilities', 'toolchain'],
    },
  },
];

/**
 * MCP runtime context —— registerMCPProvider 在扩展宿主调用 setMCPContext 注入。
 */
export interface MCPContext {
  config: Config;
  logger: Logger;
  detection: DetectionHandles;
  // [Phase 6 批次5 收敛] 必填：registerMCPProvider 只在 extension.ts 激活流程内调用，
  // 那里 workspace 已无条件构造；可选会让 5 条 MCP 命令（build/launchEditor/liveCoding/
  // generateCompileCommands/setSystemIncludes）无法收紧为必填。
  workspace: WorkspaceState;
  clangdOps?: ClangdOps;
}

let _ctx: MCPContext | null = null;

/**
 * [D8] 判断一个 resolve 值是否为契约错误信封（envelope.ok === false）。
 *
 * 命令层按契约返回 Envelope（决策 D5）：失败时 ok=false 且带 error 对象。
 * MCP 的 dispatch 是 fire-and-forget —— resolve 出来的错误信封必须被识别出来
 * 并记日志，否则失败在 MCP 侧完全静默。
 */
function isErrEnvelope(
  value: unknown,
): value is { ok: false; error: { code: string; message: string } } {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const candidate = value as { ok?: unknown; error?: unknown };
  if (candidate.ok !== false) {
    return false;
  }
  const error = candidate.error;
  if (typeof error !== 'object' || error === null) {
    return false;
  }
  const detail = error as { code?: unknown; message?: unknown };
  return typeof detail.code === 'string' && typeof detail.message === 'string';
}

/** 注入 MCP 运行时上下文 —— provider 注册/释放时调用。 */
export function setMCPContext(ctx: MCPContext | null): void {
  _ctx = ctx;
}

/** 测试 / 调试用 —— 读取当前注入的 context(返回值只用于断言,严禁业务依赖)。 */
export function getMCPContext(): MCPContext | null {
  return _ctx;
}

/**
 * 工具调用的统一结果 —— [D17]
 *
 * `text` 是放进 MCP `content[0].text` 的载荷 JSON 文本；
 * `isError` 是 MCP 协议标准字段（CallToolResult.isError），
 * 失败时置 true —— 旧实现从不置位，Cursor / Claude Code 的错误分支形同虚设。
 */
export interface ToolResult {
  /** 载荷 JSON 文本 */
  text: string;
  /** MCP 协议级错误标记；失败时 true */
  isError: boolean;
}

/**
 * [D17] 唯一的响应构造器。
 *
 * 旧实现里四种成功形状（dispatch 回执 / 空快照 / 有快照 / ue_status）
 * 与失败信封各自 `JSON.stringify({...})`，形状散落在 switch 的每个分支里。
 * 这里收敛为一个出口：
 *   - 载荷形状由调用方给（对外契约不变 —— 契约 openapi.yaml 已定义 required）
 *   - `isError` 由 `ok === false` 统一推导，不再逐个分支手写
 *   - 失败载荷额外带 `isError: true`，让只读文本的 agent 也能识别失败
 */
function makeResult(payload: object): ToolResult {
  const record = payload as Record<string, unknown>;
  const isError = record['ok'] === false;
  const finalPayload = isError ? { ...record, isError: true } : record;
  return { text: JSON.stringify(finalPayload), isError };
}
/**
 * Call a tool by name with the given args. Returns the JSON string the
 * MCP transport expects。
 *
 * 保持同步签名:executeXxx 是 async 真实命令,但 MCP 不阻塞 AI agent,
 * 所以 fire-and-forget dispatch 后立刻返回 `{ok: true, dispatched}`,
 * 真实进度通过 logger 输出。错误路径同步返回 `{ok: false, error: {code, message}}`
 * (契约 openapi.yaml Error + 决策 D5,错误码取自全局 9 项枚举)。
 *
 * [D17] 本函数保留"只返回字符串"的旧签名（测试与外部调用方兼容）；
 * 需要 MCP 协议级 `isError` 的调用方请用 `callToolResult`。
 */
export function callTool(name: string, args: Record<string, unknown>): string {
  return callToolResult(name, args).text;
}

/**
 * [D17] 调用工具并返回带 `isError` 的完整结果 —— 同步兼容入口。
 *
 * 与 `callTool` 同一套 dispatch 逻辑，区别只在返回值多一个协议级错误标记。
 */
export function callToolResult(name: string, args: Record<string, unknown>): ToolResult {
  if (!_ctx) {
    // 契约错误出口(openapi.yaml Error + 决策 D5):{ok: false, error: {code, message}},非裸字符串
    return makeResult(
      errEnvelope(
        EC_MCP_CONTEXT_NOT_INITIALIZED,
        'MCP context not initialized — the extension MCP provider is not active',
      ),
    );
  }
  const { config, logger, detection, workspace, clangdOps } = _ctx;

  // fire-and-forget:真实进度通过 logger 流到 OutputChannel + Problems 面板。
  // 这里仅记录 dispatch + 捕获未处理的 rejection。
  // 形参放宽为 Promise<unknown>:命令层已按契约返回 Envelope(骨架阶段),dispatch 只关心 rejection。
  //
  // [D8] resolve 出来的**错误信封**同样要记日志 —— 旧实现只 catch rejection,
  // 导致命令层的早退失败(没选到项目/引擎、并发守卫被拒)在整个 MCP 会话里完全静默:
  // agent 只看到 "{ok:true, dispatched}" 就以为构建已经在跑。
  const dispatch = (p: Promise<unknown>, label: string): void => {
    void p.then(
      (value) => {
        if (isErrEnvelope(value)) {
          logger.error(`[mcp] tool ${label} failed: ${value.error.code}: ${value.error.message}`);
        }
      },
      (err) => {
        logger.error(`[mcp] tool ${label} failed:`, err);
      },
    );
  };

  switch (name) {
    case 'ue_build': {
      const rawMode = typeof args.mode === 'string' ? args.mode : 'build';
      const mode: 'build' | 'rebuild' | 'clean' =
        rawMode === 'rebuild' || rawMode === 'clean' ? rawMode : 'build';
      // [add-002] module 仅 mode=build 生效;rebuild/clean 携带时忽略并在响应带
      // warning(契约 MCPDispatch.warning),不报错——与"非法 mode 静默回落"同一宽容风格
      // [评审 major] module 是首个 agent 可控且进入 verbatim cmd.exe 命令行的字符串
      // (buildRunner F1-1 整条命令原样拼接交 cmd 解析),含引号可闭合 -Module=" 引出
      // 命令注入 —— 白名单到 UE 模块名合法字符集,不匹配按未提供处理并返回 warning
      const trimmedModule = typeof args.module === 'string' ? args.module.trim() : '';
      const validModule = /^[\w.+-]+$/u.test(trimmedModule);
      const module = mode === 'build' && validModule ? trimmedModule : undefined;
      let warning: string | undefined;
      if (trimmedModule && mode !== 'build') {
        warning = 'module ignored for rebuild/clean; only mode=build supports module filtering';
      } else if (trimmedModule && !validModule) {
        warning = 'module ignored: contains characters outside [A-Za-z0-9_.+-]';
      }
      dispatch(
        executeBuild(mode, config, logger, detection, workspace, true, undefined, module),
        name,
      );
      return makeResult({
        ok: true,
        dispatched: name,
        mode,
        ...(warning ? { warning } : {}),
        note: 'fire-and-forget; see logger',
      });
    }
    case 'ue_rebuild':
      dispatch(executeBuild('rebuild', config, logger, detection, workspace, true), name);
      return makeResult({ ok: true, dispatched: name, note: 'fire-and-forget; see logger' });
    case 'ue_clean':
      dispatch(executeBuild('clean', config, logger, detection, workspace, true), name);
      return makeResult({ ok: true, dispatched: name, note: 'fire-and-forget; see logger' });
    case 'ue_get_build_errors': {
      // 同步读进程内快照（MCP server 与扩展宿主同进程，见 src/mcp/server.ts），
      // 不需要 fire-and-forget —— AI 代理拿到的就是确定性的最近构建结果。
      //
      // [D8] 构建进行中优先返回 build-in-progress：
      // MCP 是 fire-and-forget，agent 触发 ue_build 后立刻读错误是很常见的用法，
      // 此时构建通常还没跑完。若直接返回上一轮的快照，agent 会把旧结果当成本次
      // 构建的结果（"编译通过了"），从而做出错误的修复决策。
      const inProgress = getInProgressBuildId();
      if (inProgress) {
        return makeResult({
          ok: true,
          hasResult: false,
          buildId: inProgress,
          reason: 'build-in-progress',
          note: 'a build is currently running; call ue_get_build_errors again after it finishes',
        });
      }
      const snap = getLastBuildSnapshot();
      if (!snap) {
        return makeResult({
          ok: true,
          hasResult: false,
          reason: 'no-build',
          note: 'no build has run in this session; call ue_build first',
        });
      }
      // [Wave3 契约适配] summarizeBuildErrorsForAgent 把计数嵌在 totals 下
      // (src/build/lastBuild.ts,本任务边界外禁改),契约 BuildSummary(openapi.yaml
      // components.schemas.BuildSummary)要求顶层 errorCount/warningCount ——
      // 在此出口做薄适配:从 totals 映射出顶层计数,其余字段原样保留
      // (契约未禁止超集,totals/cancelled/durationMs 等继续随响应透出)。
      // ParsedDiagnostic 已含契约可选 column 字段(src/core/types/diagnostic.ts),
      // 诊断原样透传,无需在适配层补齐。
      const summary = summarizeBuildErrorsForAgent(snap);
      // 注意：summary 里也有 build 级别的 ok（构建是否成功），所以嵌套在 build 字段下，
      // 避免与工具调用级别的 ok 冲突。
      // [D8] 顶层 buildId 与 build.buildId 一致 —— agent 可用它判断读到的结果
      // 是否属于自己刚触发的那次构建（早退分支同样产生 buildId）。
      return makeResult({
        ok: true,
        hasResult: true,
        buildId: snap.buildId,
        build: {
          ...summary,
          errorCount: summary.totals.errors,
          warningCount: summary.totals.warnings,
        },
      });
    }
    case 'ue_launch_editor':
      dispatch(executeLaunchEditor(config, logger, detection, workspace, true), name);
      return makeResult({ ok: true, dispatched: name, note: 'fire-and-forget; see logger' });
    case 'ue_live_coding':
      dispatch(executeLiveCoding(config, logger, detection, workspace, true), name);
      return makeResult({ ok: true, dispatched: name, note: 'fire-and-forget; see logger' });
    case 'ue_generate_compile_commands':
      dispatch(executeGenerateCompileCommands(config, logger, detection, workspace, true), name);
      return makeResult({ ok: true, dispatched: name, note: 'fire-and-forget; see logger' });
    case 'ue_show_project_info':
      dispatch(showProjectInfo(config, logger, detection, workspace, true), name);
      return makeResult({ ok: true, dispatched: name, note: 'fire-and-forget; see logger' });
    case 'ue_set_system_includes':
      dispatch(
        executeSetSystemIncludes(config, logger, detection, workspace, clangdOps, true),
        name,
      );
      return makeResult({ ok: true, dispatched: name, note: 'fire-and-forget; see logger' });
    case 'ue_status': {
      // 同步读:全部来自进程内已注入的 detection/workspace/config,无需等待子进程。
      // [借鉴 unreal-engine-mcp 的 ue_status] 返回版本能力矩阵,而不是在能力缺失时
      // 抛一个代理看不懂的错误。
      // [Phase 6 批次6] MCPContext.workspace 已必填，去掉残留的 `?.`
      const engine = workspace.engine ?? null;
      const project = workspace.project ?? null;
      const capabilities = buildUeCapabilityReport(engine?.version ?? null);
      // [clangd 实际版本] callTool 是同步签名 —— 只读 `clangd --version` 的探测缓存；
      // callToolResultAsync（VS Code 托管的 MCP server 走这条）会先 await 一次探测预热。
      const cachedVersion = getCachedClangdVersion();
      const trimmedClangdPath = config.clangdPath?.trim() ?? '';
      const configuredClangdPath = trimmedClangdPath.length > 0 ? trimmedClangdPath : null;
      return makeResult({
        ok: true,
        project: project ? { name: project.name, path: project.path } : null,
        engine: engine ? { version: engine.version, path: engine.path } : null,
        build: {
          configuration: config.configuration,
          target: config.target,
          platform: config.platform,
        },
        capabilities,
        toolchain: {
          // 命中探测缓存时报告「实际使用的那个 clangd」，否则退回显式配置（可能为空 = 自动检测）
          clangdPath: cachedVersion?.path ?? configuredClangdPath ?? null,
          clangdVersion: cachedVersion ? { ...cachedVersion.version } : null,
        },
      });
    }
    default:
      // 契约错误出口(openapi.yaml Error + 决策 D5):{ok: false, error: {code, message}},非裸字符串
      return makeResult(errEnvelope(EC_UNKNOWN_TOOL, `Unknown tool: ${name}`));
  }
}

/**
 * Await command-backed tools for VS Code's managed MCP process so Copilot receives
 * the actual command result rather than an optimistic "dispatched" acknowledgement.
 */
export async function callToolResultAsync(
  name: string,
  args: Record<string, unknown>,
): Promise<ToolResult> {
  if (!_ctx) {
    return callToolResult(name, args);
  }
  const { config, logger, detection, workspace, clangdOps } = _ctx;

  const execute = async (operation: () => Promise<unknown>): Promise<ToolResult> => {
    try {
      const result = await operation();
      if (typeof result === 'object' && result !== null && !Array.isArray(result)) {
        return makeResult(result);
      }
      return makeResult({
        ok: false,
        error: {
          code: EC_INTERNAL_ERROR,
          message: `MCP tool ${name} returned an invalid result`,
        },
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      logger.error(`[mcp] tool ${name} failed:`, error);
      return makeResult(errEnvelope(EC_INTERNAL_ERROR, message));
    }
  };

  switch (name) {
    case 'ue_build': {
      const rawMode = typeof args.mode === 'string' ? args.mode : 'build';
      const mode: 'build' | 'rebuild' | 'clean' =
        rawMode === 'rebuild' || rawMode === 'clean' ? rawMode : 'build';
      const trimmedModule = typeof args.module === 'string' ? args.module.trim() : '';
      const validModule = /^[\w.+-]+$/u.test(trimmedModule);
      const module = mode === 'build' && validModule ? trimmedModule : undefined;
      let warning: string | undefined;
      if (trimmedModule && mode !== 'build') {
        warning = 'module ignored for rebuild/clean; only mode=build supports module filtering';
      } else if (trimmedModule && !validModule) {
        warning = 'module ignored: contains characters outside [A-Za-z0-9_.+-]';
      }
      return execute(async () => {
        const result = await executeBuild(
          mode,
          config,
          logger,
          detection,
          workspace,
          true,
          undefined,
          module,
        );
        if (!warning || typeof result !== 'object' || result === null || Array.isArray(result)) {
          return result;
        }
        return { ...result, warning };
      });
    }
    case 'ue_rebuild':
      return execute(() => executeBuild('rebuild', config, logger, detection, workspace, true));
    case 'ue_clean':
      return execute(() => executeBuild('clean', config, logger, detection, workspace, true));
    case 'ue_launch_editor':
      return execute(() => executeLaunchEditor(config, logger, detection, workspace, true));
    case 'ue_live_coding':
      return execute(() => executeLiveCoding(config, logger, detection, workspace, true));
    case 'ue_generate_compile_commands':
      return execute(() =>
        executeGenerateCompileCommands(config, logger, detection, workspace, true),
      );
    case 'ue_show_project_info':
      return execute(() => showProjectInfo(config, logger, detection, workspace, true));
    case 'ue_set_system_includes':
      return execute(() =>
        executeSetSystemIncludes(config, logger, detection, workspace, clangdOps, true),
      );
    case 'ue_status':
      // `callTool` 是同步签名，toolchain.clangdVersion 只能读缓存；这里先 probe 一次
      // （5s 超时、失败返回 null 不抛）把缓存预热，再走同步构造。
      await resolveClangdVersion(config.clangdPath, logger);
      return callToolResult(name, args);
    default:
      return callToolResult(name, args);
  }
}
