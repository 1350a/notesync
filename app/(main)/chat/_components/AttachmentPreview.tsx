'use client';

/**
 * 附件预览条（自 ChatInput.tsx 拆出）：图片缩略图 + 文本文件 chip。
 * chip 视觉见同目录 file-chip.tsx。
 */
import FileChip from './file-chip';
import type { ChatTextFile } from '@/lib/chat/messages';

interface AttachmentPreviewProps {
  images: string[];
  files: ChatTextFile[];
  onRemoveImage: (index: number) => void;
  onRemoveFile: (index: number) => void;
}

export default function AttachmentPreview({
  images,
  files,
  onRemoveImage,
  onRemoveFile,
}: AttachmentPreviewProps) {
  if (images.length === 0 && files.length === 0) return null;
  return (
    <div className="flex flex-wrap items-center gap-2 px-2">
      {images.map((img, idx) => (
        <div key={`img-${idx}`} className="relative group">
          {/* 预览图是 FileReader 读出的 data URL：next/image 的优化器只接可路由的 URL，
              data URL 属于内联 src，会被判为非法并报错；且缩略图固定 64px，无优化收益 */}
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img
            src={img}
            alt="preview"
            className="h-16 w-16 object-cover rounded-lg border border-border shadow-sm"
          />
          {/* 删除按钮常显：hover 驱动在触屏上永远不可见（doc/mobile-ux.md §4） */}
          <button
            onClick={() => onRemoveImage(idx)}
            className="absolute -top-2 -right-2 bg-red-500 text-white rounded-full w-5 h-5 flex items-center justify-center text-xs hover:bg-red-600 touch:h-6 touch:w-6 touch:text-sm transition-colors"
          >
            ✕
          </button>
        </div>
      ))}
      {files.map((file, idx) => (
        <FileChip
          key={`file-${idx}`}
          name={file.name}
          chars={file.text.length}
          variant="input"
          onRemove={() => onRemoveFile(idx)}
        />
      ))}
    </div>
  );
}
