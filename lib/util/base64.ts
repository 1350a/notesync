/**
 * base64/dataUrl 解码字节数（按 padding 精确）。
 * 此前三处三式（history 近似 ceil、OCR 精确、intake 内联 ×0.75），口径已漂移，收敛于此：
 * 容量预算与门禁共用同一精确实现，近似注释保留在调用方。
 */

/** base64 段 → 解码后字节数（按 padding 精确化） */
export function base64ByteLength(base64: string): number {
  const padding = base64.endsWith('==') ? 2 : base64.endsWith('=') ? 1 : 0;
  return Math.floor((base64.length * 3) / 4) - padding;
}

/** dataUrl → 截取 base64 段 → 解码后字节数（无逗号时按整串是 base64 处理） */
export function dataUrlByteLength(dataUrl: string): number {
  if (!dataUrl) return 0;
  const comma = dataUrl.indexOf(',');
  const payload = comma >= 0 ? dataUrl.slice(comma + 1) : dataUrl;
  return base64ByteLength(payload);
}
