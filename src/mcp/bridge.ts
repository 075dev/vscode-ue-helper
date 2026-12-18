/**
 * bridge —— 扩展宿主侧的 MCP named-pipe 服务端
 *
 * ## 职责边界（第 7 步拆分）
 *
 * - `bridgeProtocol.ts`：协议常量、请求形状/字段校验、token 比对（纯函数）
 * - `bridgeFraming.ts`：socket 按行分帧 + 体积上限保护
 * - `bridgeResponse.ts`：成功/失败回写帧的序列化
 * - 本文件：管道与 token 的逐会话生成、监听生命周期、逐请求派发与断连语义
 *
 * 对外导出保持不变：`MCPBridgeServer`（`src/mcp/index.ts` 与测试均从这里取）。
 */

import { randomBytes, randomUUID } from 'node:crypto';
import { createServer, type Server, type Socket } from 'node:net';
import type * as vscode from 'vscode';
import { callToolResultAsync } from './tools';
import { attachLineProtocol } from './bridgeFraming';
import { isBridgeTokenValid, parseBridgeRequest, PIPE_PREFIX } from './bridgeProtocol';
import { buildFailurePayload, buildSuccessPayload } from './bridgeResponse';

export class MCPBridgeServer implements vscode.Disposable {
  readonly pipeName = `${PIPE_PREFIX}${randomUUID()}`;
  readonly token = randomBytes(32).toString('hex');
  private readonly server: Server;
  private readonly sockets = new Set<Socket>();

  constructor(private readonly logger: { error(message: string, ...args: unknown[]): void }) {
    this.server = createServer((socket) => this.accept(socket));
  }

  get environment(): Record<string, string> {
    return {
      VSCODE_UE_HELPER_MCP_PIPE: this.pipeName,
      VSCODE_UE_HELPER_MCP_TOKEN: this.token,
    };
  }

  start(): Promise<void> {
    return new Promise((resolve, reject) => {
      const onError = (error: Error): void => {
        this.server.removeListener('listening', onListening);
        reject(error);
      };
      const onListening = (): void => {
        this.server.removeListener('error', onError);
        resolve();
      };
      this.server.once('error', onError);
      this.server.once('listening', onListening);
      this.server.listen(this.pipeName);
    });
  }

  private accept(socket: Socket): void {
    this.sockets.add(socket);
    socket.setEncoding('utf8');
    attachLineProtocol(socket, (line) => this.handleLine(socket, line));
    socket.on('error', (error) => this.logger.error('[mcp] bridge socket error:', error));
    socket.on('close', () => this.sockets.delete(socket));
  }

  private handleLine(socket: Socket, line: string): void {
    const parsed = parseBridgeRequest(line);
    if (!parsed.ok) {
      // JSON.parse 抛错时才补这条日志（形状/字段错误原本就不打日志）
      if ('parseError' in parsed) {
        this.logger.error('[mcp] invalid bridge request JSON:', parsed.parseError);
      }
      socket.destroy(new Error(parsed.reason));
      return;
    }
    const request = parsed.request;

    if (!isBridgeTokenValid(this.token, request.token)) {
      socket.destroy(new Error('Unauthorized MCP bridge request'));
      return;
    }

    void callToolResultAsync(request.name, request.args).then(
      (result) => {
        if (!socket.destroyed) {
          socket.write(buildSuccessPayload(request.id, result));
        }
      },
      (error: unknown) => {
        this.logger.error(`[mcp] tool ${request.name} failed:`, error);
        if (!socket.destroyed) {
          socket.write(buildFailurePayload(request.id, error));
        }
      },
    );
  }

  dispose(): void {
    for (const socket of this.sockets) {
      socket.destroy();
    }
    this.sockets.clear();
    if (this.server.listening) {
      this.server.close((error) => {
        if (error) {
          this.logger.error('[mcp] failed to close bridge:', error);
        }
      });
    }
  }
}
