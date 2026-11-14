/**
 * SSE 行解析器。
 *
 * 单独抽出来是因为这是最容易出错的地方：TCP 分片不按行切，
 * 一个 data: 可能被拆成两次到达，也可能一次到达包含多行。
 * 这里用"缓冲 + 按行切"的方式处理，测试覆盖分片场景。
 */
export interface SseFrame {
  event?: string;
  data: string;
  id?: string;
}

/** 把一个 SSE 文本流解析成一帧一帧。 */
export async function* parseSse(
  stream: ReadableStream<Uint8Array>,
): AsyncGenerator<SseFrame, void, void> {
  const decoder = new TextDecoder();
  let buffer = "";

  for await (const chunk of stream as unknown as AsyncIterable<Uint8Array>) {
    buffer += decoder.decode(chunk, { stream: true });

    // SSE 帧以空行分隔；兼容 \n\n 与 \r\n\r\n
    let boundary = buffer.search(/\r?\n\r?\n/);
    while (boundary !== -1) {
      const rawFrame = buffer.slice(0, boundary);
      buffer = buffer.slice(boundary + (buffer[boundary] === "\r" ? 4 : 2));

      const frame = parseFrame(rawFrame);
      if (frame) yield frame;

      boundary = buffer.search(/\r?\n\r?\n/);
    }
  }

  // 收尾：有的服务端最后不带空行
  const tail = parseFrame(buffer);
  if (tail) yield tail;
}

function parseFrame(raw: string): SseFrame | null {
  const lines = raw.split(/\r?\n/);
  let data = "";
  let event: string | undefined;
  let id: string | undefined;

  for (const line of lines) {
    if (line === "" || line.startsWith(":")) continue; // 注释/心跳
    const colon = line.indexOf(":");
    if (colon === -1) continue;
    const field = line.slice(0, colon);
    // 规范：冒号后若有一个空格则去掉
    const value = line.slice(colon + 1).replace(/^ /, "");

    if (field === "data") data += (data ? "\n" : "") + value;
    else if (field === "event") event = value;
    else if (field === "id") id = value;
  }

  if (!data) return null;
  return { data, ...(event ? { event } : {}), ...(id ? { id } : {}) };
}
