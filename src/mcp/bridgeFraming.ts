/**
 * bridgeFraming —— named-pipe socket 的按行分帧与体积保护
 *
 * [第 7 步拆分] 从 `bridge.ts` 抽出 data 事件处理：
 *   1. 累积 utf8 文本缓冲；
 *   2. 每次追加后按**字节数**检查上限（超限直接 destroy，不再解析剩余缓冲）；
 *   3. 按 `\n` 切分并逐行回调，行内不保留换行符。
 *
 * 行为与拆分前一致（包含"先检查体积、再切行"的顺序）。
 */

import type { Socket } from 'node:net';
import { MAX_MESSAGE_BYTES } from './bridgeProtocol';

/**
 * 把 socket 的数据流切成以 `\n` 结尾的消息行，逐行交给 onLine。
 *
 * 超过 MAX_MESSAGE_BYTES 时销毁 socket（错误文案由本模块给出，与拆分前一致）。
 */
export function attachLineProtocol(socket: Socket, onLine: (line: string) => void): void {
  let buffer = '';
  socket.on('data', (chunk: string) => {
    buffer += chunk;
    if (Buffer.byteLength(buffer, 'utf8') > MAX_MESSAGE_BYTES) {
      socket.destroy(new Error('MCP bridge message exceeds the size limit'));
      return;
    }
    let newline = buffer.indexOf('\n');
    while (newline >= 0) {
      const line = buffer.slice(0, newline);
      buffer = buffer.slice(newline + 1);
      onLine(line);
      newline = buffer.indexOf('\n');
    }
  });
}
