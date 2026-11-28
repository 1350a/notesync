'use client';

import { useChat } from '@/hooks/useChat';
import { useModels } from '@/hooks/useModels';
import type { DiagnoseRequestEvent } from '@/lib/diagnose/types';
import { getHistoryStorage } from '@/lib/history/storage';
import { useChatStore } from '@/store/useChatStore';
import { useSettingsStore } from '@/store/useSettingsStore';
import { useEffect, useMemo, useRef, useState } from 'react';
import AskUserPanel from './_components/AskUserPanel';
import ChatInput from './_components/ChatInput';
import ChatList from './_components/ChatList';
import { useFollowScroll } from './_hooks/use-follow-scroll';

export default function ChatPage() {
  const { models, providers, loading: modelsLoading, message, error, reload } = useModels();
  const [pickedModel, setPickedModel] = useState('');
  // 默认模型记忆：设置里保存的偏好，模型变更时回写（doc/user-settings.md §5）
  const defaultModel = useSettingsStore((s) => s.settings.defaultModel);
  const updateSettings = useSettingsStore((s) => s.update);

  // 选中模型为派生值：用户手选的仍有效则沿用；否则用设置里的默认模型（也须在列表中）；
  // 再回落到后端推荐的第一个。列表为空即空（不保留过期模型名，避免带着失效模型发请求）
  const selectedModel = useMemo(() => {
    if (models.length === 0) return '';
    if (pickedModel && models.some((m) => m.name === pickedModel)) return pickedModel;
    if (defaultModel && models.some((m) => m.name === defaultModel)) return defaultModel;
    return models[0].name;
  }, [models, pickedModel, defaultModel]);

  /** 用户手动换模型即视为新的默认偏好；失效模型不回写（保持派生回落逻辑兜底） */
  const handleModelChange = (model: string) => {
    setPickedModel(model);
    updateSettings({ defaultModel: model });
  };

  const {
    messages,
    loading,
    sendMessage,
    stopGeneration,
    clearMessages,
    diagnoseContext,
    regenerate,
    editAndResend,
  } = useChat(selectedModel);

  // --- 条件式吸底（doc/mobile-ux.md §3）：用户操作优先，仅"未打断 ∧ 贴近底部"才跟随 ---
  // 滚动跟随逻辑整体收口在路由私有 hook（本目录 _hooks/），页面只留消费
  const { scrollRef, syncFollowUi, showBackToBottom, handleBackToBottom, handleSend } =
    useFollowScroll(sendMessage, messages, loading);

  const currentSessionId = useChatStore((s) => s.currentSessionId);
  const openSession = useChatStore((s) => s.openSession);

  // —— 地址栏会话定位（doc/chat-history.md §7.6）——
  // 挂载读一次 ?s=：记录存在才走打开信号链路载入；不存在（已删/他处粘贴/脏值）抹掉参数
  // 回 /chat，不摆空壳。不引入 useSearchParams（免 Suspense 约束），Next 16 支持原生
  // history API 与 Router 同步（node_modules/next/dist/docs single-page-applications.md）
  useEffect(() => {
    const target = new URLSearchParams(window.location.search).get('s');
    if (!target) return;
    void (async () => {
      const sessions = await getHistoryStorage().listSessions();
      if (sessions.some((meta) => meta.id === target)) openSession(target);
      else window.history.replaceState(null, '', '/chat');
    })();
  }, [openSession]);

  // currentSessionId 变化即同步地址栏。首帧只记录不写入：挂载读取 effect 已按 ?s= 处理过，
  // 且新建对话首帧的 null 不能把待恢复的参数抢先抹掉；replaceState 不产生历史栈条目
  const seenUrlSessionRef = useRef<string | null | undefined>(undefined);
  useEffect(() => {
    if (seenUrlSessionRef.current === undefined) {
      seenUrlSessionRef.current = currentSessionId;
      // 重入态对齐：store 已有当前会话但地址栏无参（从其他页点开"已是当前"的会话跳回、
      // SPA 返回聊天页）——此场景 loadSession 目标即当前会话，id 不变化、永远等不到变化
      // 写入，须按 store 补齐。地址栏已有 ?s= 时不写：读取 effect 正在按参数恢复，不能抢跑
      if (currentSessionId && !new URLSearchParams(window.location.search).get('s')) {
        window.history.replaceState(null, '', `/chat?s=${encodeURIComponent(currentSessionId)}`);
      }
      return;
    }
    if (seenUrlSessionRef.current === currentSessionId) return;
    seenUrlSessionRef.current = currentSessionId;
    window.history.replaceState(
      null,
      '',
      currentSessionId ? `/chat?s=${encodeURIComponent(currentSessionId)}` : '/chat'
    );
  }, [currentSessionId]);

  /** 掌握度回路（明白了/还不懂/继续）：作为带事件的诊断消息发送，按钮文案即用户气泡内容 */
  const handleDiagnoseAction = (event: DiagnoseRequestEvent, label: string) => {
    void handleSend(label, [], [], undefined, { diagnoseEvent: event });
  };
  // OCR 转写引擎（设置页「图片处理」行）：交由 ChatInput 派生图片路径与转写引擎
  const ocrEngine = useSettingsStore((s) => s.settings.ocr.engine);

  // 顶栏「新建对话」：信号递增即清空当前会话（首帧不触发）
  const newChatSignal = useChatStore((s) => s.newChatSignal);
  const seenSignal = useRef(newChatSignal);
  useEffect(() => {
    if (newChatSignal === seenSignal.current) return;
    seenSignal.current = newChatSignal;
    clearMessages();
  }, [newChatSignal, clearMessages]);

  const notice = error ?? message;

  // ask_user 待回答的问题挂在最后一条 assistant 消息上（useChat 写入）：
  // 存在且不在流式生成中时，输入区切换为问题面板，回答即发送一条普通消息
  const pendingAskQuestions = useMemo(() => {
    if (loading) return null;
    const last = messages[messages.length - 1];
    return last?.role === 'assistant' && last.awaitingQuestions?.length
      ? last.awaitingQuestions
      : null;
  }, [messages, loading]);

  return (
    <div className="flex flex-col h-full">
      <div ref={scrollRef} onScroll={syncFollowUi} className="flex-1 overflow-y-auto px-4 py-6">
        <ChatList
          // key 绑会话身份：切会话/新建时整列表重挂载，消息无稳定 id（key={i}）导致
          // 的实例复用问题（TTS 卸载清理不触发、ThinkingBlock 展开态串会话）在此收口。
          // key 只在发送起点从 'new' 翻转为新 id（useChat 发送时上报），流式中途不变化
          key={currentSessionId ?? 'new'}
          messages={messages}
          loading={loading}
          onDiagnoseAction={handleDiagnoseAction}
          onRegenerate={() => void regenerate()}
          onEditResend={(index, text) => void editAndResend(index, text)}
        />
      </div>

      {notice && (
        <div className="mx-auto w-full max-w-3xl px-4">
          <div className="flex items-start gap-2 rounded-lg border border-border bg-muted/40 px-3 py-2 text-xs text-muted-foreground">
            <span className="flex-1">{notice}</span>
            <button
              onClick={() => void reload()}
              className="shrink-0 font-medium text-foreground underline underline-offset-2 hover:opacity-80"
            >
              重新检测
            </button>
          </div>
        </div>
      )}

      <div className="px-4 py-4 border-t border-border bg-background">
        {showBackToBottom && (
          <div className="flex justify-center pb-2">
            <button
              onClick={handleBackToBottom}
              className="rounded-full border border-border bg-background/90 px-3 py-1.5 text-xs shadow-md backdrop-blur hover:bg-muted touch:px-4 touch:py-2.5"
            >
              ↓ 回到底部
            </button>
          </div>
        )}
        {pendingAskQuestions ? (
          <AskUserPanel
            questions={pendingAskQuestions}
            onSubmit={(text) => void handleSend(text, [], [])}
          />
        ) : (
          <ChatInput
            onSend={handleSend}
            onStop={stopGeneration}
            loading={loading}
            models={models}
            selectedModel={selectedModel}
            onModelChange={handleModelChange}
            providers={providers}
            modelsLoading={modelsLoading}
            modelsMessage={notice}
            ocrEngine={ocrEngine}
            diagnosisActive={diagnoseContext !== null && diagnoseContext.state !== 'done'}
          />
        )}
      </div>
    </div>
  );
}
