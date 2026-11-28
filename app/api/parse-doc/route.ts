/**
 * POST /api/parse-doc —— 旧版 Word (.doc) 解析端点（doc/file-intake.md §8）
 *
 * 服务端只做校验与委托（AGENTS.md §2）：word-extractor 解析后返回纯文本，
 * 不落盘、不打正文日志。错误码与错误体形态对齐 /api/ocr 风格。
 *
 * MOCK_PARSE_DOC=1 时不碰解析库，直接返回占位文本——零依赖验证接线。
 */
import { apiError, parseJsonBody, unexpectedError } from '@/lib/api/http';
import { logAccess } from '@/lib/log/access-log';
import { readClientId } from '@/lib/sse';
import { ParseDocError, parseDocBuffer, parseDocDataUrl } from '@/lib/parse/doc';

export async function POST(request: Request) {
  logAccess({ route: '/api/parse-doc', action: 'parse-doc', clientId: readClientId(request) });
  const parsedBody = await parseJsonBody(request);
  if (!parsedBody.ok) return parsedBody.response;
  const body = parsedBody.body;

  const fields =
    body && typeof body === 'object' && !Array.isArray(body)
      ? (body as Record<string, unknown>)
      : {};
  const { dataUrl, name } = fields;
  if (typeof dataUrl !== 'string' || !dataUrl) {
    return apiError(400, 'invalid_request', 'dataUrl 必须是 base64 编码的 dataUrl 字符串');
  }

  if (process.env.MOCK_PARSE_DOC === '1') {
    return Response.json({
      text: `[MOCK]doc 解析占位（MOCK_PARSE_DOC=1，未调用解析库）${typeof name === 'string' ? `：${name}` : ''}`,
    });
  }

  let buffer: Buffer;
  try {
    buffer = parseDocDataUrl(dataUrl);
  } catch (err) {
    if (err instanceof ParseDocError) {
      const status = err.code === 'too_large' ? 413 : 400;
      return apiError(status, err.code, err.message);
    }
    return apiError(400, 'invalid_request', 'dataUrl 解码失败');
  }

  try {
    const text = await parseDocBuffer(buffer);
    return Response.json({ text });
  } catch (err) {
    if (err instanceof ParseDocError) {
      return apiError(500, err.code, err.message);
    }
    // 防御分支：库内错误都已映射，走到这里说明有未预期异常
    return unexpectedError('parse-doc', err, 'parse_error', '文档解析发生未预期错误');
  }
}
