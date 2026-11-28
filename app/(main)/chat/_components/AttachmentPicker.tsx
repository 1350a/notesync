'use client';

/**
 * 附件三选入口（自 ChatInput.tsx 拆出，doc/file-intake.md §9）：
 * 三个隐藏 input + 附件按钮 + 触屏就地展开的「文件/相册/拍照」列表。
 * 三个 input 的 accept 互不共用：文件项不含 image/*（避免系统来源选择层），
 * 相册/拍照项均为 image/*，后者加 capture 直调相机。input 置于 Button 外层
 * （input 嵌在 button 内属无效嵌套）。
 */
import { useRef, useState } from 'react';

import { Button } from '@/components/ui/button';
import { FILE_ACCEPT, FILE_ACCEPT_NO_IMAGE } from '@/lib/intake/detect';

interface AttachmentPickerProps {
  disabled: boolean;
  /** 触屏：点按钮就地展开三选列表；桌面：点按钮直开文件选择 */
  isCoarsePointer: boolean;
  onFiles: (files: File[]) => void;
}

export default function AttachmentPicker({ disabled, isCoarsePointer, onFiles }: AttachmentPickerProps) {
  /** 三个入口共用：同步取走 FileList 后清空 input.value，保证同一文件可再次选择触发 onChange */
  const handleInput = (e: React.ChangeEvent<HTMLInputElement>) => {
    const picked = e.target.files ? Array.from(e.target.files) : [];
    e.target.value = '';
    onFiles(picked);
  };
  const fileInputRef = useRef<HTMLInputElement>(null);
  /** 移动端相册选图入口（accept=image/* 无 capture，直进照片选择器） */
  const galleryInputRef = useRef<HTMLInputElement>(null);
  /** 移动端快速拍照入口（capture 属性直调系统相机） */
  const cameraInputRef = useRef<HTMLInputElement>(null);
  const [pickerOpen, setPickerOpen] = useState(false);

  /** 附件入口：桌面直开文件选择；触屏展开列表式三选项（file-intake.md §9） */
  const openPicker = () => {
    if (isCoarsePointer) setPickerOpen((v) => !v);
    else fileInputRef.current?.click();
  };

  return (
    <div className="relative">
      <input
        type="file"
        accept={isCoarsePointer ? FILE_ACCEPT_NO_IMAGE : FILE_ACCEPT}
        multiple
        className="hidden"
        ref={fileInputRef}
        onChange={handleInput}
      />
      <input type="file" accept="image/*" multiple className="hidden" ref={galleryInputRef} onChange={handleInput} />
      <input
        type="file"
        accept="image/*"
        capture="environment"
        className="hidden"
        ref={cameraInputRef}
        onChange={handleInput}
      />
      <Button
        variant="ghost"
        size="icon"
        className="rounded-full h-8 w-8 text-muted-foreground hover:bg-muted touch:h-11 touch:w-11"
        onClick={openPicker}
        disabled={disabled}
        aria-expanded={pickerOpen}
        title="上传图片、PDF、文本或 Office 文档"
      >
        <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
          <path
            strokeLinecap="round"
            strokeLinejoin="round"
            strokeWidth={2}
            d="M15.172 7l-6.586 6.586a2 2 0 102.828 2.828l6.414-6.586a4 4 0 00-5.656-5.656l-6.415 6.585a6 6 0 108.486 8.486L20.5 13"
          />
        </svg>
      </Button>
      {pickerOpen && (
        <>
          {/* 透明点击层：点列表外任意处收起（无遮罩变暗，保持就地展开观感） */}
          <div className="fixed inset-0 z-0" onClick={() => setPickerOpen(false)} />
          <div
            role="menu"
            aria-label="选择上传方式"
            className="absolute bottom-full left-0 z-10 mb-2 w-44 overflow-hidden rounded-xl border border-border bg-background py-1 shadow-lg"
          >
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                setPickerOpen(false);
                fileInputRef.current?.click();
              }}
              className="flex w-full items-center gap-2 px-3 py-2.5 text-sm text-foreground hover:bg-muted touch:py-3"
            >
              <span aria-hidden>📄</span> 选择文件
            </button>
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                setPickerOpen(false);
                galleryInputRef.current?.click();
              }}
              className="flex w-full items-center gap-2 px-3 py-2.5 text-sm text-foreground hover:bg-muted touch:py-3"
            >
              <span aria-hidden>🖼️</span> 从相册选择
            </button>
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                setPickerOpen(false);
                cameraInputRef.current?.click();
              }}
              className="flex w-full items-center gap-2 px-3 py-2.5 text-sm text-foreground hover:bg-muted touch:py-3"
            >
              <span aria-hidden>📷</span> 拍照
            </button>
          </div>
        </>
      )}
    </div>
  );
}
