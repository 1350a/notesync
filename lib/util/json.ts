/**
 * 宽松 JSON 解析（模型输出常带 markdown 围栏或前后缀文字）。
 * 自 lib/diagnose/paper.ts 迁出的通用工具，不再绑定切题场景。
 */

/** 剥 markdown 围栏、截取首尾花括号/方括号后 JSON.parse；无结构化内容返回 null */
export function parseJsonLoose(raw: string): unknown | null {
  const stripped = raw.replace(/```(?:json)?/gi, '').trim();
  const start = stripped.search(/[[{]/);
  if (start < 0) return null;
  const openChar = stripped[start];
  const closeChar = openChar === '[' ? ']' : '}';
  const end = stripped.lastIndexOf(closeChar);
  if (end <= start) return null;
  try {
    return JSON.parse(stripped.slice(start, end + 1));
  } catch {
    return null;
  }
}
