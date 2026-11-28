/**
 * 客户端上行请求体组装（自 hooks/useChat.ts 的 sendMessage 内联段下沉）：
 * localOnly/已中止/被拦消息的整形规则只有这一份实现，hook 与未来的重发路径共用。
 */
import { BLOCKED_USER_PLACEHOLDER } from '@/lib/safety/messages';
import type { ThinkingEffort } from '@/lib/settings/types';
import { getUserId } from '@/lib/client-id';
import type { ChatMsg, ChatRequestBody, RagContext } from '@/lib/chat/messages';
import { stripAbortedSuffix } from '@/lib/chat/messages';

export interface BuildChatRequestBodyInput {
  model: string;
  /** 已含本次 user 消息的完整内存历史 */
  history: ChatMsg[];
  /** 本地检索命中片段（可能为 undefined：开关关闭/引擎未就绪/未命中） */
  ragContexts?: RagContext[];
  /** 诊断负载（可能为 undefined：无会话且未开诊断模式即普通聊天） */
  diagnose?: Record<string, unknown>;
  thinkingEffort?: ThinkingEffort;
  maxTokens?: number;
}

/** 组装 POST /api/chat 的请求体（未序列化；fetch 侧自行 JSON.stringify） */
export function buildChatRequestBody(input: BuildChatRequestBodyInput): ChatRequestBody {
  return {
    model: input.model,
    // 图片与文本文件随所属消息上行，由服务端组装（图片转多模态、文本拼进正文）；
    // OCR 模式消息只上行 imageTexts，图片本体不再出浏览器（省带宽且符合隐私语义）
    messages: input.history
      .filter((m) => !m.localOnly && !(m.blocked && m.role === 'assistant'))
      .map((m) => {
        // 被拦的 user 消息：保留角色交替但正文换占位、附件不上行。
        // 直接过滤会让上游看到「assistant 有回答却无对应提问」的断裂历史
        if (m.blocked) {
          return { role: m.role, content: BLOCKED_USER_PLACEHOLDER };
        }
        return {
          role: m.role,
          // 中止标记是纯展示态：剥掉后再上行，标记文本不进模型上下文（§8.3）
          content: stripAbortedSuffix(m.content).text,
          // 思考过程随历史上行（落库已有该值）：DeepSeek 思考模式 + tools 要求完整回传
          // reasoning_content，缺失会被上游 400（doc/tool-protocol.md §4.3）；
          // 旧会话/思考关闭的轮次没有该值，缺省即不上行
          reasoning: m.role === 'assistant' && m.reasoning?.trim() ? m.reasoning : undefined,
          // 【legacy 分支保留】旧混合档消息（imageSendMode==='mixed'）重发时原图仍随行，
          // 不丢历史内容；新发送不再产出该形态。全本地：仅 imageTexts（图片仅本地展示）；
          // 直传：仅原图（doc/browser-local-ocr.md §6.2）
          images: m.imageSendMode === 'mixed' ? m.images : m.ocrTexts?.length ? undefined : m.images,
          imageTexts: m.ocrTexts,
          files: m.files,
        };
      }),
    // 本地检索命中片段（可能为 undefined：开关关闭/引擎未就绪/未命中）
    ragContexts: input.ragContexts,
    // 诊断负载（可能为 undefined：无会话且未开诊断模式即普通聊天）
    diagnose: input.diagnose,
    // 上游终端用户标识（纯随机 UUID，doc/user-settings.md §4.1）
    user: getUserId() || undefined,
    // 思考强度档位（可能为 undefined：跟随 provider 默认）
    thinkingEffort: input.thinkingEffort,
    // 思考/输出预算上限（可能为 undefined：跟随 provider 默认；custom 侧不下发）
    maxTokens: input.maxTokens,
  };
}
