'use client';

/**
 * OCR 回显确认面板（自 ChatInput.tsx 拆出，diagnosis-model.md §1.3）：
 * 识别文本先经学生确认/修正才上行，低置信项标红强制核对；触屏可编辑（touch 16px）。
 * 标题随引擎切换：云端引擎下图片已出设备，不得保留"未离开设备"陈述（doc/cloud-ocr.md §3）。
 */
import { Button } from '@/components/ui/button';
import type { OcrEngine } from '@/lib/settings/types';

/** OCR 低置信线（0~100，tesseract 口径；A 级假设实测可调）：低于此值确认面板强制标红 */
const OCR_LOW_CONFIDENCE = 60;

/** OCR 回显确认草稿：识别文本可编辑，确认后才随消息上行 */
export interface OcrDraft {
  texts: string[];
  confidences: (number | null)[];
}

interface OcrConfirmPanelProps {
  draft: OcrDraft;
  engine: OcrEngine;
  loading: boolean;
  onChangeText: (index: number, text: string) => void;
  onCancel: () => void;
  onConfirm: (texts: string[]) => void;
}

export default function OcrConfirmPanel({
  draft,
  engine,
  loading,
  onChangeText,
  onCancel,
  onConfirm,
}: OcrConfirmPanelProps) {
  return (
    <div className="mx-1 rounded-xl border border-border bg-muted/30 p-3">
      <p className="mb-1 text-xs font-medium text-foreground">
        {engine === 'cloud' ? '请核对云端识别结果（图片已发送至智谱 OCR）' : '请核对本地识别结果（图片未离开设备）'}
      </p>
      <p className="mb-2 text-[11px] text-muted-foreground">
        识别可能有误{engine === 'cloud' ? '' : '，低置信已标红'}；可直接改正后发送。
      </p>
      {draft.texts.map((text, i) => {
        const conf = draft.confidences[i];
        const low = conf !== null && conf < OCR_LOW_CONFIDENCE;
        return (
          <div key={i} className="mb-2">
            <p
              className={`mb-1 text-[11px] ${low ? 'font-medium text-red-500' : 'text-muted-foreground'}`}
            >
              第 {i + 1} 张
              {conf !== null ? `（置信度 ${Math.round(conf)}%）` : ''}
              {low ? ' · 低置信，请重点核对' : ''}
            </p>
            <textarea
              value={text}
              onChange={(e) => onChangeText(i, e.target.value)}
              rows={Math.min(6, Math.max(2, Math.ceil(text.length / 40)))}
              className="w-full resize-y rounded-md border border-border bg-background px-2 py-1.5 text-sm outline-none touch:text-base"
            />
          </div>
        );
      })}
      <div className="flex justify-end gap-2">
        <Button variant="ghost" onClick={onCancel} disabled={loading} className="h-8 px-3 text-xs touch:h-11 touch:px-4">
          取消
        </Button>
        <Button
          onClick={() => onConfirm(draft.texts)}
          disabled={loading}
          className="h-8 px-4 text-xs touch:h-11 touch:px-5 bg-foreground text-background hover:bg-foreground/90"
        >
          确认发送
        </Button>
      </div>
    </div>
  );
}
