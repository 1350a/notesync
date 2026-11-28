/**
 * 清洗原语（截断、对象判型、字符串列表）：无任何领域知识的叶子模块。
 * history 消息清洗与 diagnose 结果清洗共用；领域常量随各自的清洗函数走。
 */

/** 截断超长正文；非字符串一律按空串处理 */
export function sanitizeText(raw: unknown, limit: number): string {
  if (typeof raw !== 'string') return '';
  return raw.length > limit ? raw.slice(0, limit) : raw;
}

/** 取自有字段对象（排除 null 与数组） */
export function asRecord(raw: unknown): Record<string, unknown> | null {
  return raw && typeof raw === 'object' && !Array.isArray(raw)
    ? (raw as Record<string, unknown>)
    : null;
}

/** 清洗字符串数组：非字符串/空白项丢弃，超量截断 */
export function sanitizeStringList(raw: unknown, maxItems: number, limit: number): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const item of raw.slice(0, maxItems)) {
    const text = sanitizeText(item, limit).trim();
    if (text) out.push(text);
  }
  return out;
}

/** 短标签（策略卡 id / 问题选项 label 等）的统一上限 */
export const MAX_LABEL_CHARS = 40;
