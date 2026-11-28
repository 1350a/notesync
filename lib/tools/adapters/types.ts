/**
 * 工具适配器接口
 *
 * 屏蔽 native（原生 tools 协议）与 text（系统提示词+围栏解析）的差异，
 * 让 loop.ts 可以完全模式无关地运行。
 */
import type { CompleteOptions, ProviderMessage, StreamDelta, ThinkingEffort } from '@/lib/provider/types.ts';
import type {
  ExtractedToolCall,
  ExtractedToolCalls,
  ToolDefinition,
  ToolInvocation,
  ToolLoopEvent,
} from '../types.ts';

export interface ToolAdapter {
  /**
   * 构建补全请求。
   * native: 注入 tools 字段；text: 将工具说明追加到 system prompt。
   * user 为上游终端用户标识（可选，safety-protocol.md §6）；
   * thinking 为思考强度档位（可选，doc/user-settings.md §2.1）。
   */
  buildRequest(
    model: string,
    messages: ProviderMessage[],
    tools: ToolDefinition[],
    user?: string,
    thinking?: ThinkingEffort
  ): CompleteOptions;

  /**
   * 消费流式响应（AsyncGenerator 契约）：
   * 逐段 yield content / reasoning 事件（loop 直接转发给调用方），
   * 流结束时 return 统一解析结果（ExtractedToolCalls）——loop 以
   * `const calls = yield* adapter.processStream(stream)` 同时拿到事件与结果，
   * 无需回调→队列→Promise 的桥接层。
   */
  processStream(
    stream: AsyncGenerator<StreamDelta>
  ): AsyncGenerator<ToolLoopEvent, ExtractedToolCalls>;

  /**
   * 将本轮发起的工具调用与执行结果拼回历史消息。
   *
   * assistantText 为本轮 assistant 已产出的正文（即同一轮内流式下发给用户的文本）。
   * 需要保留正文的适配器（native）必须把它随 tool_calls 一并回填，否则下一轮模型
   * 看不到自己写过什么，会重新生成一份内容，前端同一气泡内出现两份重复正文。
   * assistantReasoning 为本轮思考过程全文：native 必须随正文一并挂到 reasoning_content
   * （DeepSeek 思考模式 + tools 硬校验，doc/tool-protocol.md §4.3）。
   * 两参数都只影响服务端拼装的历史，不参与任何下发，不会导致正文/思考二次显示。
   * 不传/空串时行为与旧版一致（content 置空、不挂 reasoning_content）。
   */
  appendResults(
    messages: ProviderMessage[],
    calls: ExtractedToolCall[],
    results: ToolInvocation[],
    assistantText?: string,
    assistantReasoning?: string
  ): void;

  /**
   * 历史清洗：将上一轮中断的 ask_user 痕迹转换为普通文本，
   * 避免违反 OpenAI 协议（有 tool_calls 必须有 tool 结果）。
   */
  preprocessMessages(messages: ProviderMessage[]): ProviderMessage[];
}
