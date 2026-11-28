'use client';

/**
 * 文件行状态域（自 UploadArea.tsx 拆出）：行数据结构、加入/提取、标签增删、移除。
 * UI 渲染见同目录 file-row.tsx；提取契约见 lib/diagnose/extract.ts。
 */
import { useState } from 'react';
import { appendCategoryTag, removeCategoryTag } from '@/lib/diagnose/category-tags';
import { detectFile } from '@/lib/diagnose/detect';
import { extractAttachment } from '@/lib/diagnose/extract';
import type { DiagnoseKind, ReviseCategory } from '@/lib/diagnose/types';
import type { OcrEngine } from '@/lib/settings/types';
import { generateId } from '@/lib/client-id';

/** 四类上传标签，顺序与组装锚点一致 */
export const CATEGORIES: { id: ReviseCategory; label: string; color: string }[] = [
  { id: 'origin', label: '错题原题', color: 'bg-blue-100 text-blue-700 border-blue-200 dark:bg-blue-500/20 dark:text-blue-300 dark:border-blue-500/40' },
  { id: 'wrong', label: '错误答案', color: 'bg-red-100 text-red-700 border-red-200 dark:bg-red-500/20 dark:text-red-300 dark:border-red-500/40' },
  { id: 'correct', label: '正确答案', color: 'bg-green-100 text-green-700 border-green-200 dark:bg-green-500/20 dark:text-green-300 dark:border-green-500/40' },
  { id: 'analysis', label: '标准解析', color: 'bg-purple-100 text-purple-700 border-purple-200 dark:bg-purple-500/20 dark:text-purple-300 dark:border-purple-500/40' },
];

export type RowStatus = 'extracting' | 'ready' | 'failed';

/** 一行 = 一个用户选中的文件，内容在选中后立刻提取，提交时直接用提取结果 */
export interface Row {
  id: string;
  name: string;
  /**
   * 该文件的全部标签（2026-11-15 起多值）：顺序即用户添加顺序，
   * 首项为「主标签」，决定服务端组装落在哪个分块；其余标签只写进文件描述行。
   * 允许为空——服务端 parseAttachments 会兜底为 ['origin']，前端不因此阻断提交。
   */
  categories: ReviseCategory[];
  kind: DiagnoseKind;
  /** detect 判定是否接得住；false 时不允许提交 */
  supported: boolean;
  status: RowStatus;
  dataUrl?: string;
  text?: string;
  /** 降级/拒收原因，直接展示给用户 */
  warning?: string;
  /** 提交时对图片行做过 OCR 转写的引擎；上行供服务端组装标签区分口径 */
  ocrEngine?: OcrEngine;
}

export function useFileRows() {
  const [rows, setRows] = useState<Row[]>([]);
  /** 正在展开「添加标签」气泡的行 id；null 表示全部收起（一次只开一个） */
  const [tagPickerRowId, setTagPickerRowId] = useState<string | null>(null);

  /** 加入文件：先判定类型（魔数嗅探，异步），再把可支持的文件送去提取内容 */
  const addFiles = async (incoming: File[]) => {
    const drafts = await Promise.all(
      incoming.map(async (file) => {
        const detected = await detectFile(file);
        const row: Row = {
          // generateId 带非 secure context 降级：裸调 crypto.randomUUID 在局域网 http 下
          // 抛 TypeError，且 addFiles 的 rejection 被 handleFileSelect 静默吞掉（2026-11-14）
          id: generateId(),
          name: file.name,
          categories: [],
          kind: detected.kind,
          supported: detected.supported,
          status: detected.supported ? 'extracting' : 'failed',
          warning: detected.reason,
        };
        return { file, detected, row };
      })
    );

    setRows((prev) => [...prev, ...drafts.map((d) => d.row)]);

    for (const { file, detected, row } of drafts) {
      if (!detected.supported) continue;
      const attachment = await extractAttachment(
        file,
        row.categories[0] ?? 'origin',
        detected.kind,
        detected.format
      );
      const ready = Boolean(attachment.dataUrl || attachment.text);
      setRows((prev) =>
        prev.map((item) =>
          item.id === row.id
            ? {
                ...item,
                dataUrl: attachment.dataUrl,
                text: attachment.text,
                warning: attachment.warning,
                status: ready ? 'ready' : 'failed',
              }
            : item
        )
      );
    }
  };

  /**
   * 追加一个标签（多值，不可重复）：
   * 判重与上限都由 appendCategoryTag 负责，且放在状态更新回调里拿最新数组，
   * 避免连点或与移除交错时写入重复项。
   */
  const addCategory = (id: string, category: ReviseCategory) => {
    setRows((prev) =>
      prev.map((row) =>
        row.id === id ? { ...row, categories: appendCategoryTag(row.categories, category) } : row
      )
    );
    setTagPickerRowId(null);
  };

  /** 移除一个标签：只删该项，剩余标签保持原顺序（首项被删则下一项递补为主标签） */
  const removeCategory = (id: string, category: ReviseCategory) => {
    setRows((prev) =>
      prev.map((row) =>
        row.id === id ? { ...row, categories: removeCategoryTag(row.categories, category) } : row
      )
    );
  };

  const removeRow = (id: string) => {
    setRows((prev) => prev.filter((row) => row.id !== id));
  };

  const readyRows = rows.filter((row) => row.supported && (row.dataUrl || row.text));
  const blockedCount = rows.length - readyRows.length;

  return {
    rows,
    readyRows,
    blockedCount,
    addFiles,
    addCategory,
    removeCategory,
    removeRow,
    tagPickerRowId,
    setTagPickerRowId,
  };
}
