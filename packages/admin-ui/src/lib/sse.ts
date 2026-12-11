/**
 * SSE 流解析（冷却推送 01）：EventSource 无法携带 x-admin-token 自定义头，
 * 管理端统一用 fetch + ReadableStream 自行解析 text/event-stream 帧格式。
 * 只关心 event/data 行；注释（`: ping`）、id/retry 字段忽略；兼容 \r\n。
 */

/** 一条已派发的 SSE 事件：event 字段（缺省 "message"）+ data 全文（多行拼接）。 */
export interface SseMessage {
  event: string;
  data: string;
}

/**
 * 增量解析 SSE 字节流：按行累积，空行派发一条消息。生成器随 abort 退出
 * （调用方 break/return 时 finally 释放 reader lock 并 cancel 流）。
 */
export async function* parseSseStream(
  body: ReadableStream<Uint8Array>,
  signal?: AbortSignal,
): AsyncGenerator<SseMessage> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  try {
    let buffer = "";
    let event = "";
    let data: string[] = [];
    for (;;) {
      if (signal?.aborted) break;
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      // 按行切；最后一段可能不完整，留在 buffer 等下一块。
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";
      for (const rawLine of lines) {
        const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
        if (line === "") {
          // 空行 = 消息边界；只有出现过 data 才派发（纯注释块不派发）。
          if (data.length > 0) {
            yield { event: event === "" ? "message" : event, data: data.join("\n") };
          }
          event = "";
          data = [];
          continue;
        }
        if (line.startsWith(":")) continue; // 注释帧（connected/心跳）
        if (line.startsWith("event:")) event = line.slice(6).trim();
        else if (line.startsWith("data:")) data.push(line.slice(5).replace(/^ /, ""));
        // id:/retry: 与未知字段忽略
      }
    }
  } finally {
    // abort 路径：显式 cancel 让服务端走流 cancel 清理（退订 + 清心跳定时器）。
    void reader.cancel().catch(() => undefined);
  }
}
