/**
 * POST /api/chat 的运行时编排（自 route.ts 下沉）。
 *
 * 与 lib/diagnose/runtime.ts 同一分层约定：route.ts 只做输入校验与委托，
 * 模型预检、消息组装、工具循环、SSE 事件转发与诊断后处理全部收在本文件。
 * 协议（SSE 事件与 error.code 口径）见 route.ts 头注。
 *
 * 模型预检经 lib/provider 的 resolveChatTarget（与 /api/diagnose-paper 共用），
 * 错误码由 ChatTarget 判别联合约束，不再两条路由各写一份。
 */
import {
  buildProviderMessages,
  explainProviderError,
  MAX_FILE_MESSAGES,
  MAX_IMAGE_MESSAGES,
  type ChatRequestBody,
} from '@/lib/chat/messages';
import { estimateCost, logCost } from '@/lib/chat/cost';
import { DEFAULT_TRIM_BUDGET_CHARS, trimMessages } from '@/lib/chat/trim';
import { assembleDiagnoseMessage } from '@/lib/diagnose/assemble';
import { parseAttachments } from '@/lib/diagnose/parse-attachments';
import { buildDiagnoseSystemPrompt } from '@/lib/diagnose/prompts';
import { buildVerifyEvidence, resolveDiagnoseSession } from '@/lib/diagnose/runtime';
import { finalizeDiagnosis, type LoopRunResult } from '@/lib/diagnose/finalize';
import { acceptsImagesFor, resolveChatTarget } from '@/lib/provider';
import type { ProviderMessage } from '@/lib/provider/types';
import { isThinkingEffort, normalizeMaxTokens } from '@/lib/settings/types';
import { isBlockedSignal } from '@/lib/safety/block-detect';
import { MAX_ERROR_LOG_CHARS, redactUpstreamText } from '@/lib/safety/redact';
import { CHAT_BASE_SYSTEM_PROMPT, CONTENT_BLOCKED_MESSAGE } from '@/lib/safety/messages';
import { createAdapter } from '@/lib/tools/adapters';
import { registerBuiltinTools } from '@/lib/tools/builtin';
import { createSubmissionStore, createSubmitDiagnosisTool } from '@/lib/tools/builtin/submit_diagnosis';
import { resolveToolMaxRounds, runToolLoop } from '@/lib/tools/loop';
import { getEnabledTools } from '@/lib/tools/registry';
import type { ToolMode } from '@/lib/tools/types';
import { encoder, errorStream, readClientId, sse, SSE_HEADERS } from '@/lib/sse';

// 确保内置工具注册（幂等，见 lib/tools/builtin/index.ts）
registerBuiltinTools();

/**
 * 取本轮用户直接输入的文字（服务端输入兜底的判定源）。
 *
 * 口径与 runChatStream 内 lastUserText（guard 判据用）一致：优先 body.content，
 * 其次 messages 里最后一条 role=user 的 content。两者都为空说明本轮只有附件，
 * 交给系统提示的边界条款。两处共用本函数，不再靠注释约定同步。
 */
export function collectUserInputText(body: ChatRequestBody): string {
  if (typeof body.content === 'string' && body.content.trim()) return body.content;
  const msgs = Array.isArray(body.messages) ? body.messages : [];
  for (let i = msgs.length - 1; i >= 0; i -= 1) {
    if (msgs[i].role === 'user') return msgs[i].content || '';
  }
  return '';
}

/** 裁剪预算标签（日志用；trim.ts 的 resolveTrimBudget 是运行时值，这里只做展示） */
function resolveTrimBudgetLabel(): string {
  const parsed = parseInt(process.env.TRIM_BUDGET_CHARS || '', 10);
  return Number.isFinite(parsed) && parsed >= 0 ? String(parsed) : `${DEFAULT_TRIM_BUDGET_CHARS}(默认)`;
}

/** 跑完整的 chat 流式链路：预检、组装、工具循环、事件转发、诊断后处理。 */
export async function runChatStream(body: ChatRequestBody, request: Request): Promise<Response> {
  // 匿名客户端标识（无登录体系的 user_id 替代，doc/user-settings.md §4）：
  // 仅日志追溯用，不参与路由/存储，服务端保持逐请求无状态
  const clientId = readClientId(request);

  const target = await resolveChatTarget(body.model);
  if (!target.ok) {
    return errorStream({
      code: target.kind,
      error: target.message,
      ...(target.kind === 'invalid_model'
        ? { model: target.model, available: target.available }
        : {}),
      ...(target.kind === 'unconfigured'
        ? { model: target.model, provider: target.providerName }
        : {}),
    });
  }
  const { model, provider } = target;

  // 图片能力按所选模型判定；Provider 未实现按模型判定时回落 Provider 级 acceptsImages
  const allowImages = acceptsImagesFor(provider, model);

  // 组装发送给模型的消息：优先用显式 messages，否则用 content。
  // 纯文本模型时历史消息里的图片降级为文字占位，避免直传 image_url 被上游 400
  const { messages: builtMessages, droppedImageMessages, droppedFileMessages } =
    buildProviderMessages(body, { allowImages });
  if (droppedImageMessages > 0) {
    console.warn(
      `[chat] ${droppedImageMessages} 条较早消息的图片未随请求发送（超出 ${MAX_IMAGE_MESSAGES} 条上限，仅发送文字）`
    );
  }
  if (droppedFileMessages > 0) {
    console.warn(
      `[chat] ${droppedFileMessages} 条较早消息的文本文件未随请求发送（超出 ${MAX_FILE_MESSAGES} 条上限）`
    );
  }
  let providerMessages = builtMessages;

  // 诊断模式附件：组装成一条 user 消息追加在历史末尾；模型不吃图片时自动降级为文字占位
  const attachments = parseAttachments(body.attachments);
  if (attachments.length > 0) {
    const assembled = assembleDiagnoseMessage(attachments, {
      imageMode: allowImages ? 'multimodal' : 'text-only',
    });
    if (!assembled.message) {
      return errorStream({
        code: 'no_content',
        error: '上传的文件未提取到可用内容，请检查后重新上传。',
        model,
        provider: provider.name,
      });
    }
    providerMessages.push(assembled.message);
    for (const warning of assembled.warnings) {
      console.warn('[diagnose]', warning);
    }
  }

  // 诊断状态机会话：payload 解析 + 客户端事件应用（未携带 diagnose 字段则为普通聊天）
  const diagnose = resolveDiagnoseSession(body.diagnose, attachments);
  if (diagnose) {
    const verifyEvidence = buildVerifyEvidence(attachments);
    const systemPrompt = buildDiagnoseSystemPrompt({
      state: diagnose.context.state,
      ctx: diagnose.context,
      completeness: diagnose.completeness,
      verifyEvidence,
    });
    if (systemPrompt) {
      providerMessages.unshift({ role: 'system', content: systemPrompt });
    }
  } else if (providerMessages.length > 0) {
    // 普通聊天注入基础行为提示：软引导（§5.2）与关怀转介（§5.3）的模型侧承载；
    // 诊断模式不走此提示（离题由 reject 态处置，两套口径不叠加）
    providerMessages.unshift({ role: 'system', content: CHAT_BASE_SYSTEM_PROMPT });
  }

  // 工具配置判断
  const toolsEnabled = process.env.TOOLS_ENABLED !== 'false';
  const baseTools = toolsEnabled ? getEnabledTools() : [];
  const maxRounds = resolveToolMaxRounds();
  // submit_diagnosis 是逐请求工厂件（提交存储随请求走，避免并发覆盖），不走注册表单例
  const submissionStore = createSubmissionStore();
  const tools = diagnose ? [...baseTools, createSubmitDiagnosisTool(submissionStore)] : baseTools;

  // 决定适配器模式（默认 native；custom 可以强制降级 text）
  let mode: ToolMode = 'native';
  if (provider.name === 'custom' && process.env.CUSTOM_TOOL_MODE === 'text') {
    mode = 'text';
  }
  const adapter = createAdapter(mode);

  // 清洗历史（如将上轮的 ask_user 调用痕迹转为普通文本）
  providerMessages = adapter.preprocessMessages(providerMessages);

  // 长会话上下文裁剪（总账 §9.1：不设硬边界，超预算从最旧一侧收口，最新一条用户消息永不裁）
  const trimResult = trimMessages(providerMessages);
  if (trimResult.trimmed) {
    console.warn(`[chat] 会话超预算，裁剪 ${trimResult.dropped} 条早期消息（预算 ${resolveTrimBudgetLabel()} 字符）`);
    providerMessages = trimResult.messages;
  }

  // guard 判据的学生文字来源之一：本轮最新一条用户消息正文（作答也可能打在对话里）。
  // 与输入兜底判定同一来源，直接复用 collectUserInputText
  const lastUserText = collectUserInputText(body);

  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      /**
       * 跑一次工具循环并转发流：done 持有不发（诊断后处理可能追加 diagnosis 事件，
       * done 必须保持终止符语义），正文累计供 guard 引用判据比对。
       * silent=true 时正文/思考增量不转发（补交轮专用：正文已流过一次），其余事件照常转发。
       * totalCalls 累计全部 pump 的循环轮数（含 finalize 重试），供成本计量。
       */
      let totalCalls = 0;
      const pump = async (
        messages: ProviderMessage[],
        runOpts?: { silent?: boolean },
      ): Promise<LoopRunResult> => {
        let outputText = '';
        // 思考全文跨轮累积（与正文同源）：finalize 注入 assistant 上下文时挂 reasoning_content，
        // DeepSeek 思考模式 + tools 下缺失回传会被上游 400（doc/tool-protocol.md §4.3）
        let reasoningText = '';
        let done: LoopRunResult['done'] = null;
        let awaitingUser = false;
        let failed = false;

        const generator = runToolLoop({
          model: model!,
          provider,
          messages,
          adapter,
          tools,
          maxRounds,
          signal: request.signal,
          // 上游拦截判定（两条路径：finish_reason 异常值 / 拒绝性文本，§3）
          blockedDetector: isBlockedSignal,
          // 上游终端用户标识（随机 UUID；safety-protocol §6）
          user: typeof body.user === 'string' && body.user.length <= 64 ? body.user : undefined,
          // 思考强度档位（doc/user-settings.md §2.1）：枚举外取值一律按未设置处理
          thinking: isThinkingEffort(body.thinkingEffort) ? body.thinkingEffort : undefined,
          // 思考/输出预算上限（doc/user-settings.md §2.1）：非法值视作未设置；
          // provider 级分流（custom 不发送未知字段）在 lib/provider/openaiCompat.ts mapMaxTokens
          maxTokens: normalizeMaxTokens(body.maxTokens),
        });

        for await (const ev of generator) {
          // 防御：上游若仍下发空事件（undefined），直接跳过，避免取属性抛错导致整条 SSE 中断
          if (!ev) continue;
          if (ev.type === 'content') {
            outputText += ev.delta;
            if (!runOpts?.silent) {
              controller.enqueue(encoder.encode(sse('content', { delta: ev.delta })));
            }
          } else if (ev.type === 'reasoning') {
            reasoningText += ev.delta;
            if (!runOpts?.silent) {
              controller.enqueue(encoder.encode(sse('reasoning', { delta: ev.delta })));
            }
          } else if (ev.type === 'tool_call') {
            controller.enqueue(
              encoder.encode(
                sse('tool_call', { id: ev.id, name: ev.name, arguments: ev.arguments })
              )
            );
          } else if (ev.type === 'tool_result') {
            controller.enqueue(
              encoder.encode(
                sse('tool_result', { id: ev.id, ok: ev.ok, summary: ev.summary, ms: ev.ms })
              )
            );
          } else if (ev.type === 'awaiting_user') {
            awaitingUser = true;
            controller.enqueue(
              encoder.encode(
                sse('awaiting_user', { questions: ev.questions, toolCallId: ev.toolCallId })
              )
            );
          } else if (ev.type === 'done') {
            done = {
              usedRounds: ev.usedRounds,
              finishReason: ev.finishReason,
              ...(ev.usage ? { usage: ev.usage } : {}),
            };
            totalCalls += ev.usedRounds;
          } else if (ev.type === 'error') {
            failed = true;
            controller.enqueue(
              encoder.encode(
                sse('error', {
                  // loop 已标注 code（parse_error/provider_error）则透传；未标注按模型请求失败兜底
                  code: ev.code ?? 'provider_error',
                  // loop 的 message 可能夹带上游原文，这里统一过一遍脱敏（审查项 S2）
                  error: explainProviderError(redactUpstreamText(ev.message) || '模型请求失败'),
                  model,
                  provider: provider.name,
                })
              )
            );
          } else if (ev.type === 'blocked') {
            // 上游拦截：循环已丢弃本轮历史（§3.1），这里归一为 content_blocked 通知；
            // 客户端据此丢弃已流出片段并展示固定说明（不重试——重试只会再被拦一次，§2）
            failed = true;
            controller.enqueue(
              encoder.encode(
                sse('error', {
                  code: 'content_blocked',
                  error: CONTENT_BLOCKED_MESSAGE,
                  // 拦截归因（trace 观测面）：signal 区分「finish_reason 异常值」「拒绝性文本」
                  // 与「输入未过审 400」（§3.2），三者处置相同但根因不同，缺了它线上只能猜
                  signal: ev.signal,
                  ...(ev.finishReason ? { finishReason: ev.finishReason } : {}),
                  // 拒答说明属上游文本，与错误正文同口径过一遍脱敏再下发（审查项 S2）
                  ...(ev.refusal ? { refusal: redactUpstreamText(ev.refusal) } : {}),
                  model,
                  provider: provider.name,
                })
              )
            );
          }
        }
        return { outputText, reasoning: reasoningText, done, awaitingUser, failed };
      };

      try {
        const mainRun = await pump(providerMessages);

        // 诊断后处理：提交补交 / guard 重试由 finalize 编排（补交轮正文静默不转发、
        // guard 重试段照常流式转发），随后统一发 diagnosis 与 done；awaiting_user / 失败轮不做后处理
        if (diagnose && mainRun.done && !mainRun.awaitingUser && !mainRun.failed) {
          const fin = await finalizeDiagnosis({
            session: diagnose,
            baseMessages: providerMessages,
            mainRun,
            attachments,
            submissionStore,
            lastUserText,
            runLoop: pump,
          });
          diagnose.context = fin.context;
          if (fin.diagnosis) {
            controller.enqueue(encoder.encode(sse('diagnosis', { result: fin.diagnosis })));
          }
        }

        if (mainRun.done) {
          controller.enqueue(
            encoder.encode(
              sse('done', {
                model,
                provider: provider.name,
                usedRounds: mainRun.done.usedRounds,
                finishReason: mainRun.done.finishReason,
                // 精确用量（上游返回时）：客户端 trace 用它替代字符估算（总账 §9.1 偏差项）
                ...(mainRun.done.usage ? { usage: mainRun.done.usage } : {}),
                ...(diagnose ? { diagnose: { context: diagnose.context } } : {}),
              })
            )
          );
          // 成本计量（总账 §9.1）：调用次数精确（含 finalize 重试的循环轮数），token 走字符估算区间
          logCost(
            estimateCost({
              route: '/api/chat',
              clientId,
              calls: totalCalls,
              messages: providerMessages,
            }),
          );
        }
      } catch (err) {
        // 异常原文只进服务端日志，响应给脱敏摘要（审查项 S2）
        const rawError = err instanceof Error ? err.message : String(err ?? "");
        if (rawError) {
          console.error(`[chat] 模型请求失败：${rawError.slice(0, MAX_ERROR_LOG_CHARS)}`);
        }
        controller.enqueue(
          encoder.encode(
            sse("error", {
              code: "provider_error",
              error: explainProviderError(
                redactUpstreamText(rawError) || "模型请求失败"
              ),
              model,
              provider: provider.name,
            })
          )
        );
      } finally {
        controller.close();
      }
    },
  });

  return new Response(stream, { headers: SSE_HEADERS });
}
