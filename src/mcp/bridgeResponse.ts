/**
 * bridgeResponse —— bridge 回写帧的构造（成功 / 失败两种形状）
 *
 * [第 7 步拆分] 从 `bridge.ts` 抽出响应序列化：
 *   - 成功：`{ id, result }`
 *   - 失败：`{ id, result: { text: JSON.stringify(失败信封), isError: true } }`
 *
 * 形状与拆分前逐字段一致（`bridgeClient` / 测试按此解析）。
 */

import type { ToolResult } from './tools';

/** 成功帧：`result` 是工具层构造的 ToolResult */
export function buildSuccessPayload(id: string, result: ToolResult): string {
  return `${JSON.stringify({ id, result })}\n`;
}

/**
 * 失败帧：把异常包装成 MCP 工具级错误信封（code=INTERNAL_ERROR）。
 *
 * 注意：这里不是协议级断连 —— 调用方仍在连接上收到一条 isError=true 的结果。
 */
export function buildFailurePayload(id: string, error: unknown): string {
  return `${JSON.stringify({
    id,
    result: {
      text: JSON.stringify({
        ok: false,
        error: {
          code: 'INTERNAL_ERROR',
          message: error instanceof Error ? error.message : String(error),
        },
        isError: true,
      }),
      isError: true,
    },
  })}\n`;
}
