'use client';

/**
 * 条件式吸底（doc/mobile-ux.md §3）：用户操作优先，仅「未打断 ∧ 贴近底部」才跟随。
 * 自 chat/page.tsx 拆出的路由私有 hook（单路由专用，不进全局 hooks/）；
 * 高频状态放 ref 避免每次 chunk 触发渲染，仅按钮可见性走 state。
 */
import { useEffect, useRef, useState } from 'react';
import type { SendOptions } from '@/hooks/useChat';
import type { ChatTextFile } from '@/lib/chat/messages';
import { useChatStore } from '@/store/useChatStore';

/** 距底 ≤ 80px 视为"在底部"，跟随新内容 */
const FOLLOW_BOTTOM_THRESHOLD = 80;
/** 距底 ≤ 16px 视为回到底部，复位用户打断状态 */
const NEAR_BOTTOM_THRESHOLD = 16;
/** 滚动位置较上次向上移动超过此差值即判为用户操作（滚轮/滚动条/键盘/触摸全覆盖） */
const SCROLL_UP_EPSILON = 4;

type SendMessage = (
  text: string,
  images: string[],
  files?: ChatTextFile[],
  ocrTexts?: string[],
  options?: SendOptions
) => Promise<void>;

export function useFollowScroll(sendMessage: SendMessage, messages: unknown, loading: boolean) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const followState = useRef({ interrupted: false, atBottom: true, lastTop: 0 });
  const [showBackToBottom, setShowBackToBottom] = useState(false);

  /** scroll 事件统一入口：维护距底/打断状态并同步按钮可见性 */
  const syncFollowUi = () => {
    const el = scrollRef.current;
    if (!el) return;
    const state = followState.current;
    // 方向增量法：程序吸底只向下，向上位移必是用户操作
    if (el.scrollTop < state.lastTop - SCROLL_UP_EPSILON) state.interrupted = true;
    state.lastTop = el.scrollTop;
    const distance = el.scrollHeight - el.scrollTop - el.clientHeight;
    state.atBottom = distance <= FOLLOW_BOTTOM_THRESHOLD;
    if (distance <= NEAR_BOTTOM_THRESHOLD) state.interrupted = false;
    setShowBackToBottom(state.interrupted && distance > NEAR_BOTTOM_THRESHOLD);
  };

  const currentSessionId = useChatStore((s) => s.currentSessionId);

  // 会话切换复位跟随态：上一会话的打断态不带入新会话，
  // 否则重新打开会话后下一次吸底会失灵，落在顶部而不是最新消息
  const seenSessionRef = useRef(currentSessionId);
  useEffect(() => {
    if (seenSessionRef.current === currentSessionId) return;
    seenSessionRef.current = currentSessionId;
    followState.current = { interrupted: false, atBottom: true, lastTop: 0 };
  }, [currentSessionId]);

  // 跟随新内容：流式即时贴底（不用 smooth，连续动画观感发飘）。
  // 依赖与原实现一致：仅消息/生成态变化才驱动吸底
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const state = followState.current;
    if (state.interrupted || !state.atBottom) return;
    el.scrollTop = el.scrollHeight;
    state.lastTop = el.scrollTop;
  }, [messages, loading]);

  const handleBackToBottom = () => {
    const el = scrollRef.current;
    if (!el) return;
    followState.current.interrupted = false;
    el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
    setShowBackToBottom(false);
  };

  /**
   * 发送例外（doc/mobile-ux.md §3 表格「发送例外」）：发送即明确表示"要看新内容"，
   * 无论当前是否被判定为打断、是否贴近底部，都无条件吸底一次并复位打断态，
   * 否则用户上翻后按发送，新回答会从屏幕外开始流式，观感像没有响应。
   * 吸底用 auto（与流式一致）：此处是纠偏而非导航，动画反而让人等。
   */
  const handleSend: SendMessage = (...args) => {
    const el = scrollRef.current;
    if (el) {
      const state = followState.current;
      state.interrupted = false;
      state.atBottom = true;
      el.scrollTo({ top: el.scrollHeight, behavior: 'auto' });
      state.lastTop = el.scrollTop;
      setShowBackToBottom(false);
    }
    return sendMessage(...args);
  };

  return { scrollRef, syncFollowUi, showBackToBottom, handleBackToBottom, handleSend };
}
