/**
 * REST 路由（/api/ocr、/api/parse-doc、/api/tts）共用样板。
 *
 * 此前三处各手写一份「错误响应 helper + request.json() 容错 + 未预期异常兜底」，
 * 逐字重复且字段序与 SSE 侧（lib/sse.ts）相反——REST 是 {error: code, message}，
 * SSE 是 {code, error}；本模块只收口 REST 侧的重复，不改动两条口径的字段名。
 */
/** 统一错误响应体：{ error: code, message }（code 与各路由的 doc 错误码表对齐） */
export function apiError(status: number, code: string, message: string): Response {
  return Response.json({ error: code, message }, { status });
}

/**
 * 读请求体 JSON，失败返回可直接 return 的 400 invalid_request 响应（不抛错）。
 * 只做 JSON 解析，不做对象形态校验——各路由的形状检查保留在自己的字段校验里
 * （文案与状态码对各自的错误码表负责）。
 */
export async function parseJsonBody(
  request: Request
): Promise<{ ok: true; body: unknown } | { ok: false; response: Response }> {
  try {
    return { ok: true, body: await request.json() };
  } catch {
    return { ok: false, response: apiError(400, 'invalid_request', '请求体不是合法 JSON') };
  }
}

/**
 * 未预期异常的防御分支：库内错误都已映射，走到这里说明有未预期异常——
 * 原样摘要进服务端日志（脱敏截断口径与 lib/safety/redact 一致靠调用方保证），
 * 响应给固定文案，不透出异常原文（审查项 S2）。
 */
export function unexpectedError(route: string, err: unknown, code: string, fallbackMessage: string): Response {
  const reason = err instanceof Error ? err.message : String(err);
  console.error(`[${route}] unexpected: ${reason}`);
  return apiError(500, code, fallbackMessage);
}
