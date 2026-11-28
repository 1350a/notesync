'use client';

/**
 * 单个文件行渲染（自 UploadArea.tsx 拆出）：文件名 + 标签气泡 + 添加标签弹出层 + 移除。
 * 标签状态域见同目录 use-file-rows.ts。
 */
import { CATEGORIES, type Row } from './use-file-rows';
import type { ReviseCategory } from '@/lib/diagnose/types';
import type { ImageSendMode } from '@/lib/ocr/image-handling';
import type { OcrEngine } from '@/lib/settings/types';

interface FileRowProps {
  row: Row;
  imageMode: ImageSendMode;
  ocrEngine: OcrEngine;
  /** 「添加标签」气泡是否展开（父级一次只开一行） */
  tagPickerOpen: boolean;
  onToggleTagPicker: () => void;
  onAddCategory: (category: ReviseCategory) => void;
  onRemoveCategory: (category: ReviseCategory) => void;
  onRemove: () => void;
}

export default function FileRow({
  row,
  imageMode,
  ocrEngine,
  tagPickerOpen,
  onToggleTagPicker,
  onAddCategory,
  onRemoveCategory,
  onRemove,
}: FileRowProps) {
  // 已选标签按用户添加顺序展示；首项为主标签（决定服务端分块）
  const selectedTags = row.categories
    .map((id) => CATEGORIES.find((item) => item.id === id))
    .filter((item): item is (typeof CATEGORIES)[number] => Boolean(item));
  // 气泡只列未选类别，天然避免重复添加
  const remainingTags = CATEGORIES.filter((item) => !row.categories.includes(item.id));
  const statusText: string | null =
    row.status === 'extracting'
      ? '正在提取内容…'
      : row.status === 'ready'
        ? row.dataUrl
          ? imageMode === 'ocr-text'
            ? `图片已就绪（提交时${ocrEngine === 'cloud' ? '云端OCR' : '本地OCR'}转文字）`
            : '图片已就绪（原图直传）'
          : `文字已提取（${row.text?.length ?? 0} 字符）`
        : null;

  return (
    <div
      className={`p-3 rounded-xl border ${
        row.status === 'failed' ? 'bg-destructive/10 border-destructive/30' : 'bg-muted border-border'
      }`}
    >
      <div className="flex items-center justify-between gap-3">
        <div className="flex items-center gap-3 truncate">
          <span className="text-xl">📄</span>
          <span className="text-sm text-foreground truncate max-w-50">{row.name}</span>
        </div>
        <div className="flex items-center gap-2">
          {/* 标签全是中文短词：CJK 可逐字断行，flex 收缩会把整组压成一字宽竖排
              （窄屏曾渲染成标签竖排列，2026-11-15）， nowrap 让最小宽度=整词宽 */}
          <div className="flex flex-wrap items-center justify-end gap-1.5">
            {selectedTags.map((tag) => (
              <span
                key={tag.id}
                className={`inline-flex items-center gap-1 whitespace-nowrap text-xs px-2 py-1 rounded-lg border font-medium ${tag.color}`}
              >
                {tag.label}
                <button
                  type="button"
                  onClick={() => onRemoveCategory(tag.id)}
                  className="opacity-60 hover:opacity-100 transition-opacity"
                  title={`移除「${tag.label}」标签`}
                  aria-label={`移除「${tag.label}」标签`}
                >
                  ✕
                </button>
              </span>
            ))}
            {remainingTags.length > 0 && (
              <div className="relative">
                <button
                  type="button"
                  onClick={onToggleTagPicker}
                  className="whitespace-nowrap text-xs px-2 py-1 rounded-lg border border-dashed border-border text-muted-foreground hover:text-foreground hover:border-foreground/40 transition-colors"
                  title="给这个文件再加一个标签"
                  aria-expanded={tagPickerOpen}
                >
                  + 添加标签
                </button>
                {tagPickerOpen && (
                  <>
                    {/* 透明点击层：点气泡外任意处收起，避免一直叠压在开始诊断按钮上
                        （与上传方式菜单同一手法） */}
                    <div className="fixed inset-0 z-10" onClick={onToggleTagPicker} />
                    <div className="absolute right-0 top-full mt-1 z-20 flex flex-col gap-1 p-1 rounded-lg border border-border bg-background shadow-lg">
                      {remainingTags.map((item) => (
                        <button
                          key={item.id}
                          type="button"
                          onClick={() => onAddCategory(item.id)}
                          className={`whitespace-nowrap text-xs px-2 py-1 rounded-md border text-left font-medium ${item.color}`}
                        >
                          {item.label}
                        </button>
                      ))}
                    </div>
                  </>
                )}
              </div>
            )}
          </div>
          <button
            onClick={onRemove}
            className="text-muted-foreground/70 hover:text-destructive transition-colors p-2"
            title="移除文件"
          >
            ✕
          </button>
        </div>
      </div>
      {statusText && <p className="mt-2 text-xs text-muted-foreground pl-9">{statusText}</p>}
      {row.warning && <p className="mt-2 text-xs text-destructive pl-9">{row.warning}</p>}
    </div>
  );
}
