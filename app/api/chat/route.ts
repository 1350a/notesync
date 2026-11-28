/**
 * POST /api/chat
 * 工具调用版（SSE 流式）。
 *
 * 协议（SSE，text/event-stream）：
 *   event: reasoning     data: {"delta":"思考过程增量"}
 *   event: content       data: {"delta":"回复内容增量"}
 *   event: tool_call     data: {"id":"...","name":"...","arguments":{...}}
 *   event: tool_result   data: {"id":"...","ok":true,"summary":"...","ms":12}
 *   event: awaiting_user data: {"questions":[...],"toolCallId":"..."}
 *   event: diagnosis     data: {"result":{...DiagnosisResult}}（仅诊断模式，在 done 之前下发）
 *   event: done          data: {"model":"...","provider":"...","usedRounds":1,"finishReason":"stop",
 *                            "diagnose":{"context":{...DiagnoseContext}}}（diagnose 仅诊断模式携带）
 *   event: error         data: {"code":"...","error":"..."}
 *
 * error.code 取值（前端据此区分提示口径，error 事件必有 code）：
 *   no_model        未配置任何可用模型
 *   invalid_model   请求的模型名不属于任何已配置 Provider（不再静默回落）
 *   unconfigured    归属 Provider 的 API_KEY / BASE_URL 缺失
 *   no_content      上传的附件全部提取失败，没有可发送的内容
 *   provider_error  上游返回错误（含 401 鉴权失败、模型不存在等；loop 未标注 code 时也兜底为此值）
 *   input_blocked   服务端输入兜底拦截（结构/指令形态判定，见 doc/safety-design.md §4；
 *                   带 signal=input_guard、category、reason，前端据此展示拒答话术并打标）
 *   invalid_request 请求体不是合法 JSON（此前抛异常退化成框架 500，前端收不到 error 事件）
 *   parse_error     工具调用解析兜底失败（loop 内标注，见 doc/tool-protocol.md §5.3）
 *
 * 诊断模式附件：请求体可带 attachments（结构见 lib/diagnose/types.ts），
 * 服务端用 assembleDiagnoseMessage 组装成单条 user 消息追加在 messages 末尾；
 * 所选模型不支持图片（按模型判定）时，附件与聊天历史里的图片一并自动降级为文字占位，不做静默丢弃。
 * MOCK_MODEL=1 时不调用任何上游，只回显组装结构，用于零 token 验证发送数据。
 *
 * 诊断状态机：请求体可带 diagnose { context, event }（DiagnoseRequestPayload）。
 * 服务端按状态注入分阶段 system prompt（lib/diagnose/prompts.ts）并挂 submit_diagnosis 工具；
 * 响应后由 lib/diagnose/runtime.ts finalizeDiagnosis 做提交校验、guard 引用判据（重试一次）
 * 与状态推进，结果经 diagnosis 事件下发，最新上下文经 done.diagnose.context 回传客户端持久。
 * 缺省该字段即普通聊天，行为不变。
 *
 * 实现：本路由只做请求体校验（JSON 解析 + 服务端输入兜底）与 MOCK 分发，
 * 模型预检、消息组装、工具循环与诊断后处理全部委托 lib/chat/runtime.ts 的
 * runChatStream（分层约定与 lib/diagnose/runtime.ts 一致）。
 */
import type { ChatRequestBody } from '@/lib/chat/messages';
import { parseAttachments } from '@/lib/diagnose/parse-attachments';
import { mockStream } from '@/lib/mock/chat';
import { HARD_BLOCK_MESSAGE } from '@/lib/safety/messages';
import { checkInputSafety } from '@/lib/safety/wordlist';
import { collectUserInputText, runChatStream } from '@/lib/chat/runtime';
import { logAccess } from '@/lib/log/access-log';
import { errorStream, readClientId, readJsonBody } from '@/lib/sse';

export async function POST(request: Request) {
  // 匿名客户端标识（无登录体系的 user_id 替代，doc/user-settings.md §4）：
  // 仅日志追溯用，不参与路由/存储，服务端保持逐请求无状态
  const clientId = readClientId(request);
  logAccess({ route: '/api/chat', action: 'chat', clientId });
  console.log(`[chat] client=${clientId}`);

  // messages 元素可带 images（聊天界面上传的图片 dataUrl，组装成多模态内容）、
  // imageTexts（本地 OCR 转文字产物，非空时忽略 images 本体，任何模型可安全消费，
  // 见 doc/browser-local-ocr.md §6.2）与 files（聊天界面上传的纯文本文件，
  // 按 [文件 名字] 锚点拼进正文，纯文本模型同样可用）
  const parsedBody = await readJsonBody<ChatRequestBody>(request);
  if (!parsedBody.ok) return parsedBody.response;
  const body = parsedBody.body;

  // 服务端输入兜底（§4 / doc/safety-design.md §4）：客户端那层可被绕过——改包、旧版本前端
  // 缓存、直接打接口都不经过 hooks/useChat.ts 的 checkInputSafety。这里用同一个纯函数
  // 独立再判一次，判据只有结构与指令形态（超长/乱码/刷屏/提示注入句式），不依赖任何词表。
  // 放在 MOCK_MODEL 分支之前：本地链路验证同样要走这道闸，便于零 token 回归。
  // 心理困扰级别不在此硬拦（关怀优先，§5.3）：话术由 CHAT_BASE_SYSTEM_PROMPT 承载。
  // 判定范围是本轮用户直接输入的文字；附件/图片里的字符按「材料而非指令」处理，
  // 由系统提示的边界条款约束（见 lib/diagnose/prompts.ts SCOPE_BOUNDARY_LINE）。
  const inputGuard = checkInputSafety(collectUserInputText(body));
  if (inputGuard.level === 'hard') {
    console.warn(
      `[chat] 服务端输入拦截 client=${clientId} category=${inputGuard.category ?? 'structure'} reason=${inputGuard.reason ?? '-'}`,
    );
    return errorStream({
      code: 'input_blocked',
      error: HARD_BLOCK_MESSAGE,
      signal: 'input_guard',
      category: inputGuard.category ?? 'structure',
      reason: inputGuard.reason,
    });
  }

  // 本地链路验证开关：置 1 后不碰任何上游，只回显组装结构，便于零 token 校验发送数据
  if (process.env.MOCK_MODEL === '1') {
    return mockStream(parseAttachments(body.attachments), body);
  }

  return runChatStream(body, request);
}
