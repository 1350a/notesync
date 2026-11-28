'use client';

/** 聊天文件 chip 的字数展示（千位缩写 k），ChatInput 与 ChatList 共用一份 */
export function formatCharCount(len: number): string {
  return len >= 1000 ? `${(len / 1000).toFixed(1)}k` : String(len);
}

interface FileChipProps {
  name: string;
  /** 全文字符数（title 里展示精确值，正文展示缩写） */
  chars: number;
  /** input：输入框附件条样式（含移除按钮）；bubble：聊天气泡内只读样式 */
  variant: 'input' | 'bubble';
  onRemove?: () => void;
}

/**
 * 文本文件 chip（此前 ChatInput 与 ChatList 各写一份近似结构、k 缩写逐字重复，收敛于此）。
 * 两种视觉变体对应两处原样式，不做视觉合并。
 */
export default function FileChip({ name, chars, variant, onRemove }: FileChipProps) {
  if (variant === 'bubble') {
    return (
      <span
        className="flex items-center gap-1 rounded-md px-2 py-1 text-[11px]"
        style={{
          border: '1px solid var(--border)',
          backgroundColor: 'var(--bg-deep)',
          color: 'var(--text-secondary)',
        }}
        title={`${name}（${chars} 字符）`}
      >
        <span className="max-w-[160px] truncate">{name}</span>
        <span style={{ color: 'var(--text-muted)' }}>{formatCharCount(chars)} 字符</span>
      </span>
    );
  }
  return (
    <div
      className="relative group flex items-center gap-1.5 rounded-lg border border-border bg-muted/40 px-2 py-1.5 text-xs"
      title={`${name}（${chars} 字符）`}
    >
      <svg className="w-3.5 h-3.5 shrink-0 text-muted-foreground" fill="none" stroke="currentColor" viewBox="0 0 24 24">
        <path
          strokeLinecap="round"
          strokeLinejoin="round"
          strokeWidth={2}
          d="M9 12h6m-6 4h6m2 5H7a2 2 0 01-2-2V5a2 2 0 012-2h5l5 5v11a2 2 0 01-2 2z"
        />
      </svg>
      <span className="max-w-[140px] truncate">{name}</span>
      <span className="shrink-0 text-[10px] text-muted-foreground">{formatCharCount(chars)} 字符</span>
      <button
        onClick={onRemove}
        className="text-muted-foreground hover:text-red-500 transition-colors"
        aria-label={`移除 ${name}`}
      >
        ✕
      </button>
    </div>
  );
}
