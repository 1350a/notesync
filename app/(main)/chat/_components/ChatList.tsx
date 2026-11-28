'use client';

/**
 * 消息列表壳：空态、逐条 MessageItem、生成中指示。
 * 单条消息的渲染细节见同目录 MessageItem.tsx；就地编辑的下标状态留在这里（一次只允许一条）。
 */
import { useState } from 'react';
import MessageItem from './MessageItem';
import type { ChatMsg } from '@/lib/chat/messages';
import type { DiagnoseRequestEvent } from '@/lib/diagnose/types';

export default function ChatList({
  messages,
  loading,
  onDiagnoseAction,
  onRegenerate,
  onEditResend,
}: {
  messages: ChatMsg[];
  loading: boolean;
  /** 掌握度回路回调（明白了/还不懂/继续），由页面层接 useChat；缺省不渲染回路按钮 */
  onDiagnoseAction?: (event: DiagnoseRequestEvent, label: string) => void;
  /** 重新生成最后一条回答 */
  onRegenerate?: () => void;
  /** 编辑某条 user 消息并重发 */
  onEditResend?: (index: number, text: string) => void;
}) {
  // 就地编辑的目标下标：null = 不在编辑态。只允许一条同时编辑，切走即放弃草稿
  const [editingIndex, setEditingIndex] = useState<number | null>(null);
  // 滚动跟随收口在页面层（app/chat/page.tsx）：用户操作优先的条件式吸底（doc/mobile-ux.md §3）
  return (
    <div className="mx-auto flex max-w-3xl flex-col gap-4 pb-4">
      {messages.length === 0 && (
        <div className="flex flex-col items-center justify-center gap-2 py-20 text-center">
          <span className="text-4xl">💬</span>
          <h2 className="text-lg font-medium" style={{ color: 'var(--text-secondary)' }}>
            开始对话
          </h2>
          <p className="max-w-md text-sm" style={{ color: 'var(--text-muted)' }}>
            输入问题并发送，模型回复会显示在这里。
          </p>
        </div>
      )}

      {messages.map((m, i) => (
        <MessageItem
          key={i}
          m={m}
          index={i}
          loading={loading}
          editing={editingIndex === i}
          onStartEdit={() => setEditingIndex(i)}
          onCancelEdit={() => setEditingIndex(null)}
          onEditResend={onEditResend}
          onDiagnoseAction={onDiagnoseAction}
          onRegenerate={onRegenerate}
          isLast={i === messages.length - 1}
        />
      ))}

      {loading && (
        <div className="flex justify-start">
          {/* 与消息同一套扁平口径：加载态去掉边框与卡片底色，只留脉动点 + 文案 */}
          <div
            className="flex items-center gap-2 py-1 text-sm"
            style={{ color: 'var(--text-secondary)' }}
          >
            <span
              className="inline-block h-2 w-2 animate-pulse rounded-full"
              style={{ backgroundColor: 'var(--primary)' }}
            />
            <span
              className="inline-block h-2 w-2 animate-pulse rounded-full"
              style={{ backgroundColor: 'var(--primary)' }}
            />
            <span className="ml-1">模型思考中…</span>
          </div>
        </div>
      )}
    </div>
  );
}
