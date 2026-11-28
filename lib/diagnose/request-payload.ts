/**
 * 诊断模式请求负载组装（自 hooks/useChat.ts 的 sendMessage 四分支内联段下沉）。
 * 优先级：显式回路事件 > ask_user 补气回填 > 开题开关 > 进行中会话续聊；
 * 会话已 done 时除显式事件外一律按普通聊天处理。
 */
import type { DiagnoseContext, DiagnoseRequestEvent } from '@/lib/diagnose/types';

export interface BuildDiagnosePayloadInput {
  diagnoseContext: DiagnoseContext | null;
  options?: {
    /** 诊断回路事件（明白了/还不懂/继续/结束），随本次消息一并上行 */
    diagnoseEvent?: DiagnoseRequestEvent;
    /** 开启诊断模式：无进行中会话时以 intake 重新开题（空 payload） */
    startDiagnosis?: boolean;
  };
  /** 上一条 assistant 挂着待回答的 ask_user 问题（本条消息即补问的回答） */
  answeredAskUser: boolean;
  /** 本条消息是否携带实质内容（正文/图片/文件任一非空） */
  hasContent: boolean;
}

/** 返回 undefined 即普通聊天，请求体不带 diagnose 字段 */
export function buildDiagnosePayload(input: BuildDiagnosePayloadInput): Record<string, unknown> | undefined {
  const { diagnoseContext, options } = input;
  if (options?.diagnoseEvent) {
    // 显式回路事件优先：即使会话已 done，事件连同上下文一并上行由服务端状态机裁决
    return { ...(diagnoseContext ? { context: diagnoseContext } : {}), event: options.diagnoseEvent };
  }
  if (input.answeredAskUser) {
    // 回答 ask_user 面板时必须带 clarify_done：ask_user 是中断语义，服务端无从从
    // 历史判断"这条消息是补问的回答"（toolCalls 不上行），缺了它状态机会卡死在 clarify。
    // 与显式事件同样不按 done 门控——补问答案可能落在会话刚推进完成的边缘
    return {
      ...(diagnoseContext ? { context: diagnoseContext } : {}),
      event: { type: 'clarify_done', hasAnswer: input.hasContent, refused: false },
    };
  }
  if (options?.startDiagnosis) {
    // 开题：无会话或已 done 时以空 payload 重新开题（服务端按 intake 态处理）
    return diagnoseContext && diagnoseContext.state !== 'done' ? { context: diagnoseContext } : {};
  }
  // 进行中会话续聊：继续携带上下文推进状态机；无会话或已 done 即普通聊天
  return diagnoseContext && diagnoseContext.state !== 'done' ? { context: diagnoseContext } : undefined;
}
