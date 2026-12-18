/**
 * bridgeProtocol —— MCP named-pipe bridge 的协议常量与请求校验（纯函数）
 *
 * [第 7 步拆分] 从 `bridge.ts` 抽出：管道名前缀、消息体积上限、请求形状判定、
 * 逐会话 token 比对。本模块不做 IO、不持有 socket、不打日志，
 * 校验失败只返回「原因字符串」，由 `bridge.ts` 决定 destroy + 日志。
 *
 * 失败原因字符串与拆分前逐字一致（客户端测试依赖其语义分类）。
 */

import { timingSafeEqual } from 'node:crypto';

/** 单条消息（含未消费缓冲）的字节上限 */
export const MAX_MESSAGE_BYTES = 1024 * 1024;

/** Windows named-pipe 前缀；后面拼随机 UUID 保证逐会话隔离 */
export const PIPE_PREFIX = '\\\\.\\pipe\\vscode-ue-helper-mcp-';

/** bridge 请求体（客户端 → 扩展宿主） */
export interface BridgeRequest {
  id: string;
  token: string;
  name: string;
  args: Record<string, unknown>;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * 请求解析结果：
 *   - ok=true → 已通过 JSON / 形状 / 必填字段校验
 *   - ok=false → reason 为要传给 `socket.destroy(Error)` 的文案；
 *     parseError 仅在 JSON.parse 抛错时出现，供调用方补一条日志
 */
export type BridgeRequestParse =
  | { readonly ok: true; readonly request: BridgeRequest }
  | { readonly ok: false; readonly reason: string; readonly parseError?: unknown };

/** 解析一行请求文本并做形状/字段校验（不含 token 鉴权） */
export function parseBridgeRequest(line: string): BridgeRequestParse {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line) as unknown;
  } catch (error) {
    return { ok: false, reason: 'Invalid MCP bridge request', parseError: error };
  }

  if (!isRecord(parsed)) {
    return { ok: false, reason: 'Invalid MCP bridge request shape' };
  }
  const request = parsed as Partial<BridgeRequest>;
  if (
    typeof request.id !== 'string' ||
    typeof request.token !== 'string' ||
    typeof request.name !== 'string' ||
    !isRecord(request.args)
  ) {
    return { ok: false, reason: 'Invalid MCP bridge request fields' };
  }

  return {
    ok: true,
    request: {
      id: request.id,
      token: request.token,
      name: request.name,
      args: request.args,
    },
  };
}

/** 定长比较 token，避免长度差异导致的 timing 侧信道 */
export function isBridgeTokenValid(expectedToken: string, providedToken: string): boolean {
  const expected = Buffer.from(expectedToken, 'utf8');
  const provided = Buffer.from(providedToken, 'utf8');
  return expected.length === provided.length && timingSafeEqual(expected, provided);
}
