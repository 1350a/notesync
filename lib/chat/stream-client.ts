/**
 * 客户端 SSE 流消费（自 hooks/useChat.ts 的 sendMessage 读循环下沉）。
 *
 * 职责切分：本文件只做「分帧解析 → 事件分发 → trace 留痕」，消息数组怎么改
 * 由 handlers 回调（hook 侧）决定，两边都不越界。content_blocked 与
 * input_blocked 两个分支此前仅差文案与 TraceBlocked 字段，已合并为一条
 * onBlocked 通道。
 */
import type { DiagnoseContext, DiagnosisResult } from '@/lib/diagnose/types';
import { recordEvent, type Trace, type TraceBlocked } from '@/lib/chat/trace';
import type { TokenUsage } from '@/lib/provider/types';
import { CONTENT_BLOCKED_MESSAGE, HARD_BLOCK_MESSAGE } from '@/lib/safety/messages';
import { consumeSse } from '@/lib/sse';
import type { AskUserQuestion } from '@/lib/tools/types';

/** done.usage 的轻量校验：只收数字字段，缺失即整体丢弃（用量记账不能靠猜） */
function parseTraceUsage(raw: unknown): TokenUsage | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const record = raw as Record<string, unknown>;
  const pick = (key: string): number | undefined => {
    const value = record[key];
    return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
  };
  const promptTokens = pick('promptTokens');
  const completionTokens = pick('completionTokens');
  const totalTokens = pick('totalTokens');
  if (promptTokens === undefined && completionTokens === undefined && totalTokens === undefined) {
    return undefined;
  }
  return { promptTokens, completionTokens, totalTokens };
}

/** done.diagnose.context 的轻量校验：字段全对才收，脏数据一律丢弃（诊断态不可信客户端伪造，这里只防展示崩坏） */
function parseDiagnoseContext(raw: unknown): DiagnoseContext | null {
  if (!raw || typeof raw !== 'object') return null;
  const record = raw as Record<string, unknown>;
  if (record.subject !== 'math') return null;
  if (
    typeof record.state !== 'string' ||
    typeof record.clarifyUsed !== 'number' ||
    (record.hintLevel !== 1 && record.hintLevel !== 2 && record.hintLevel !== 3)
  ) {
    return null;
  }
  return {
    subject: 'math',
    state: record.state as DiagnoseContext['state'],
    clarifyUsed: record.clarifyUsed,
    hintLevel: record.hintLevel,
  };
}

/** diagnosis 事件的轻量校验：结构完整才挂上气泡，防脏数据渲染崩坏 */
function parseDiagnosisResult(raw: unknown): DiagnosisResult | null {
  if (!raw || typeof raw !== 'object') return null;
  const record = raw as Record<string, unknown>;
  if ((record.level !== 'L1' && record.level !== 'L2') || !Array.isArray(record.knowledgePoints)) return null;
  return record as unknown as DiagnosisResult;
}

/** 流式事件回调：只改消息状态，trace 留痕由 consumeChatStream 统一负责 */
export interface ChatStreamHandlers {
  onContent(delta: string): void;
  onReasoning(delta: string): void;
  onToolCall(call: { id: string; name: string; arguments: Record<string, unknown> }): void;
  onToolResult(result: { id: string; ok: boolean; summary: string; ms: number }): void;
  onAwaitingUser(questions: AskUserQuestion[]): void;
  onDiagnosis(result: DiagnosisResult): void;
  /** done：context 为服务端推进后的诊断态（普通聊天为 null）；usage 为上游精确用量（缺省未提供） */
  onDone(context: DiagnoseContext | null, usage: TokenUsage | undefined): void;
  /** content_blocked / input_blocked 统一通道：message 为应展示的固定话术 */
  onBlocked(blocked: TraceBlocked, message: string): void;
  /** 其余 error 事件：errorText 为脱敏后的错误正文 */
  onError(errorText: string): void;
}

/**
 * 消费 /api/chat 的 SSE 流至 done/error 终止。
 * 抛出的异常（网络断流等）由调用方按 AbortError / 网络异常分型处理。
 */
export async function consumeChatStream(
  body: ReadableStream<Uint8Array>,
  trace: Trace,
  handlers: ChatStreamHandlers,
): Promise<void> {
  let finished = false;

  // 分帧/容错统一走 lib/sse 的 consumeSse；本函数只做语义分发与 trace 留痕
  await consumeSse(body, (event, rawData) => {
    if (finished) return;
    const parsed = { event, data: rawData };
    recordEvent(trace, parsed.event, parsed.data);
    const data = parsed.data as Record<string, unknown>;
      switch (parsed.event) {
        case 'content':
          handlers.onContent(typeof data.delta === 'string' ? data.delta : '');
          break;
        case 'reasoning':
          handlers.onReasoning(typeof data.delta === 'string' ? data.delta : '');
          break;
        case 'tool_call':
          handlers.onToolCall({
            id: data.id as string,
            name: data.name as string,
            // 非对象形态的参数按空参处理（ToolCallView.arguments 契约为键值对象）
            arguments:
              data.arguments && typeof data.arguments === 'object' && !Array.isArray(data.arguments)
                ? (data.arguments as Record<string, unknown>)
                : {},
          });
          break;
        case 'tool_result':
          handlers.onToolResult({
            id: data.id as string,
            ok: Boolean(data.ok),
            summary: data.summary as string,
            ms: data.ms as number,
          });
          break;
        case 'awaiting_user': {
          // 问题列表只挂在本条 assistant 消息上，供输入区问题面板消费；
          // content 保留模型前导文本，问答上下文由下一轮用户回答消息自带。
          // 服务端保证 questions 非空，这里仍窄化防御脏数据
          const questions = Array.isArray(data.questions) ? (data.questions as AskUserQuestion[]) : [];
          if (questions.length > 0) handlers.onAwaitingUser(questions);
          break;
        }
        case 'diagnosis': {
          // 诊断模式结构化结果：挂上本条 assistant 消息交 DiagnosisCard 渲染
          const result = parseDiagnosisResult(data.result);
          if (result) handlers.onDiagnosis(result);
          break;
        }
        case 'done': {
          // 服务端推进后的最新诊断上下文；无该字段（普通聊天）保持原状
          const diagnosePayload = data.diagnose as { context?: unknown } | undefined;
          handlers.onDone(parseDiagnoseContext(diagnosePayload?.context), parseTraceUsage(data.usage));
          finished = true;
          break;
        }
        case 'error': {
          if (data.code === 'content_blocked' || data.code === 'input_blocked') {
            // 拦截归因先入 trace（signal 区分 finish_reason / upstream_400 / 拒绝性文本），
            // 再交给调用方展示；先记录可保证归因不因流提前退出而丢失。
            const blocked: TraceBlocked =
              data.code === 'input_blocked'
                ? {
                    // 服务端输入兜底（doc/safety-design.md §3）：客户端漏判/被绕过时由服务端拦下。
                    // 处置与本地硬拦截一致（同一话术、同样打标），区别只是证据留在服务端
                    signal: 'input_guard',
                    code: 'input_blocked',
                    ...(typeof data.category === 'string' ? { category: data.category } : {}),
                  }
                : {
                    // signal 归一：结构化上游信号透传，其余（含缺省 content 路径）兜底为 'content'
                    signal:
                      data.signal === 'finish_reason' || data.signal === 'upstream_400'
                        ? data.signal
                        : 'content',
                    code: 'content_blocked',
                    ...(typeof data.finishReason === 'string' ? { finishReason: data.finishReason } : {}),
                    ...(typeof data.refusal === 'string' ? { refusal: data.refusal } : {}),
                  };
            trace.blocked = blocked;
            recordEvent(trace, 'blocked', blocked);
            handlers.onBlocked(
              blocked,
              data.code === 'input_blocked' ? HARD_BLOCK_MESSAGE : CONTENT_BLOCKED_MESSAGE,
            );
          } else {
            handlers.onError(typeof data.error === 'string' ? data.error : '');
          }
          finished = true;
          break;
        }
        default:
          break;
      }
    },
  );
}
