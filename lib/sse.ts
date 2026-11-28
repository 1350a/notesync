/**
 * 两条流式路由（/api/chat、/api/diagnose-paper）共用的 SSE 封装。
 *
 * 为什么抽公共件（此前两处各写一份）：
 * - 响应头必须一致，少一个 X-Accel-Buffering 就会在反代后整段缓冲；
 * - 请求体解析的容错口径必须一致：裸 request.json() 抛异常会退化成框架 500，
 *   而前端按 SSE 解析，收不到任何结构化 error 事件，等于错误码体系最外层漏一手；
 * - clientId 只用于日志追踪，取值口径同样不该两处各写一份。
 */

export const encoder = new TextEncoder();

/**
 * SSE 响应头。
 *
 * X-Accel-Buffering: no —— 禁止 Nginx 等反代缓冲响应。缺该头时增量会被攒到最后
 * 一次性吐出，本地直连无感、上线经反代必现。不认该头的中间件会直接忽略，故可
 * 无条件下发，本地与生产行为一致。
 */
export const SSE_HEADERS = {
  'Content-Type': 'text/event-stream; charset=utf-8',
  'Cache-Control': 'no-cache',
  Connection: 'keep-alive',
  'X-Accel-Buffering': 'no',
} as const;

/**
 * error 事件的 code 取值（前端据此区分提示口径：content_blocked / input_blocked
 * 走专属分支，其余统一按 data.error 正文提示，因此新增 code 不会破坏前端解析）。
 *
 * invalid_request：请求体本身不是合法 JSON。此前该场景直接抛异常变成框架 500，
 * 前端拿到空流、无 error 事件，与其余错误路径的口径不一致。
 * content_blocked：上游拦截（响应形态归一，见 lib/safety/block-detect.ts）。
 * input_blocked：服务端输入兜底拦截（结构/指令形态判定，带 signal/category/reason）。
 * parse_error：工具调用解析兜底失败（lib/tools/loop.ts 内标注，doc/tool-protocol.md §5.3），
 * 此前 union 漏列导致该 code 只在注释里存在、无类型约束。
 * no_text_material：整卷诊断取材为空（模型不收图片本体且 OCR 未转写，/api/diagnose-paper）。
 */
export type SseErrorCode =
  | 'invalid_request'
  | 'invalid_model'
  | 'unconfigured'
  | 'provider_error'
  | 'no_model'
  | 'no_content'
  | 'no_text_material'
  | 'parse_error'
  | 'content_blocked'
  | 'input_blocked';

/** 封装一条 SSE 事件为字节流 */
export function sse(event: string, data: unknown): string {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

/** 直接返回单条 error 事件的流（用于请求前校验失败） */
export function errorStream(data: {
  code: SseErrorCode;
  error: string;
  model?: string;
  provider?: string;
  available?: string[];
  /**
   * 拦截来源（§3 证据字段）：input_guard = 服务端输入兜底；finish_reason / content = 上游；
   * upstream_400 = 上游输入未过审 400（DeepSeek safety_check，§3.2）
   */
  signal?: 'input_guard' | 'finish_reason' | 'content' | 'upstream_400';
  /** 输入拦截命中类别（structure / injection / hardRisk），供前端打标与日志归因 */
  category?: string;
  reason?: string;
  /** 上游拒答说明（DeepSeek delta.refusal / message.refusal，图片被拦时指出位置，§3.2） */
  refusal?: string;
}): Response {
  return new Response(sse('error', data), { headers: SSE_HEADERS });
}

/** clientId 仅用于日志追踪，不参与路由与存储 */
export function readClientId(request: Request): string {
  return request.headers.get('x-client-id') ?? 'anonymous';
}

/**
 * 读请求体并解析 JSON。
 *
 * 解析失败不抛异常，而是返回「可直接 return 的 errorStream 响应」，保证前端在任何
 * 情况下都收到结构化 error 事件，而不是框架兜底的空 500。
 */
export async function readJsonBody<T>(
  request: Request,
  errorText = '请求体不是合法 JSON，请检查请求后重试。',
): Promise<{ ok: true; body: T } | { ok: false; response: Response }> {
  try {
    return { ok: true, body: (await request.json()) as T };
  } catch {
    return { ok: false, response: errorStream({ code: 'invalid_request', error: errorText }) };
  }
}

/**
 * SSE 分帧解析（服务端事件与客户端消费共用一份实现）：
 * 空行分帧，event:/data: 行解析，多行 data 按 \n 聚合（SSE 规范行为）。
 * 此前客户端在 useChat 与 UploadArea 各写一份且行为已漂移（后者只取首行 data）。
 * JSON 不合法的帧静默丢弃——与服务端 readJsonBody「不让脏帧炸掉整条流」的口径一致。
 */
export function parseSseChunk(chunk: string): { event: string; data: unknown } | null {
  let event = 'message';
  const dataLines: string[] = [];
  for (const line of chunk.split('\n')) {
    if (line.startsWith('event:')) event = line.slice(6).trim();
    else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
  }
  if (dataLines.length === 0) return null;
  try {
    return { event, data: JSON.parse(dataLines.join('\n')) };
  } catch {
    return null;
  }
}

/**
 * 逐事件消费 SSE 响应流，直到流关闭。网络断流等读取异常向上抛出，
 * 由调用方按 AbortError / 网络异常分型处理；单帧解析失败不中断消费。
 */
export async function consumeSse(
  body: ReadableStream<Uint8Array>,
  onEvent: (event: string, data: unknown) => void,
): Promise<void> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const chunks = buffer.split('\n\n');
    buffer = chunks.pop() ?? '';
    for (const chunk of chunks) {
      const parsed = parseSseChunk(chunk);
      if (parsed) onEvent(parsed.event, parsed.data);
    }
  }
}
