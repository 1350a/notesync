/**
 * 聊天输入的文件摄入编排（自 components/chat/ChatInput.tsx 拆出）：
 * 五类文件（图片/纯文本/Office/.doc/PDF）的读取、规范化、截断与用户提示，
 * 通过 IngestHooks 回调把「追加预览」与「提示文案」交回 UI。UI 只剩分发与渲染。
 * 截断上限（MAX_TEXT_FILE_CHARS）此前在图片外两类读取里各写一份，收敛于此。
 */
import { MAX_TEXT_FILE_CHARS } from '@/lib/chat/messages';
import { decodeTextBuffer } from '@/lib/intake/decode-text';
import { detectIntake, type IntakeCategory, type OfficeFormat } from '@/lib/intake/detect';
import { extractImageIntake } from '@/lib/intake/extract-image';
import { extractOfficeText } from '@/lib/intake/extract-office';
import { extractPdfText } from '@/lib/intake/extract-pdf';
import { parseDocViaServer } from '@/lib/intake/parse-doc-client';

export interface IngestHooks {
  /** 用户可见提示（降级/截断/失败原因），由调用方决定展示方式 */
  onHint(message: string): void;
  /** 追加图片预览（dataUrl 已按 intake 规范化：heic 阶梯 / 缩放 / 格式转换） */
  onImage(dataUrl: string): void;
  /** 追加文本文件（超长已在函数内按上限截断） */
  onFileText(entry: { name: string; text: string }): void;
}

/** 图片：走 intake 规范化（heic 三级阶梯 / 缩放 / 格式转换，doc/file-intake.md §5~§6） */
export async function ingestImageFile(file: File, hooks: IngestHooks): Promise<void> {
  const result = await extractImageIntake(file);
  if (!result.ok) {
    hooks.onHint(`${file.name}：${result.reason}`);
    return;
  }
  hooks.onImage(result.dataUrl);
  if (result.format !== result.originalFormat) {
    hooks.onHint(
      `${file.name}：${result.originalFormat.toUpperCase()} 已转为 ${result.format.toUpperCase()} 后添加`
    );
  } else if (result.resized) {
    hooks.onHint(`${file.name} 尺寸较大，已压缩后添加`);
  }
}

/** 纯文本文件：编码探测后读出字符串随消息上行（doc/file-intake.md §4），由服务端拼进正文 */
export async function ingestTextFile(file: File, hooks: IngestHooks): Promise<void> {
  try {
    const decoded = decodeTextBuffer(await file.arrayBuffer());
    if (!decoded.ok) {
      hooks.onHint(`${file.name}：${decoded.reason}`);
      return;
    }
    const text = decoded.text;
    if (!text.trim()) {
      hooks.onHint(`${file.name} 是空文件，已跳过`);
      return;
    }
    const truncated = text.length > MAX_TEXT_FILE_CHARS;
    hooks.onFileText({ name: file.name, text: truncated ? text.slice(0, MAX_TEXT_FILE_CHARS) : text });
    if (truncated) hooks.onHint(`${file.name} 超过 ${MAX_TEXT_FILE_CHARS} 字符，已截断后添加`);
  } catch {
    hooks.onHint(`读取 ${file.name} 失败，请重试`);
  }
}

/** Office 文档：客户端解析成文本随消息上行（docx/pptx/xlsx/xls，doc/file-intake.md §7） */
export async function ingestOfficeFile(
  file: File,
  format: OfficeFormat,
  hooks: IngestHooks,
): Promise<void> {
  const result = await extractOfficeText(file, format, MAX_TEXT_FILE_CHARS);
  if (!result.ok) {
    hooks.onHint(`${file.name}：${result.reason}`);
    return;
  }
  hooks.onFileText({ name: file.name, text: result.text });
  if (result.warning) hooks.onHint(`${file.name}：${result.warning}`);
}

/** .doc：浏览器无法解析，上传至自有服务端解析（UI 明示，doc/file-intake.md §1/§8） */
export async function ingestDocFile(file: File, hooks: IngestHooks): Promise<void> {
  hooks.onHint(`${file.name}：doc 需上传服务器解析，处理中…`);
  const result = await parseDocViaServer(file);
  if (!result.ok) {
    hooks.onHint(`${file.name}：${result.reason}`);
    return;
  }
  if (!result.text.trim()) {
    hooks.onHint(`${file.name}：服务端未提取到文字内容`);
    return;
  }
  const truncated = result.text.length > MAX_TEXT_FILE_CHARS;
  hooks.onFileText({ name: file.name, text: truncated ? result.text.slice(0, MAX_TEXT_FILE_CHARS) : result.text });
  if (truncated) hooks.onHint(`${file.name} 超过 ${MAX_TEXT_FILE_CHARS} 字符，已截断后添加`);
}

/** PDF：与诊断页共用文字层提取（80 页上限，doc/file-intake.md §7）；扫描件无文字层 */
export async function ingestPdfFile(file: File, hooks: IngestHooks): Promise<void> {
  const result = await extractPdfText(file, MAX_TEXT_FILE_CHARS);
  if (!result.ok) {
    hooks.onHint(`${file.name}：PDF 解析失败，请重试或截图后按图片上传`);
    return;
  }
  if (!result.text.trim()) {
    hooks.onHint(`${file.name}：未提取到文字，可能是扫描件 PDF，请截图后按图片上传`);
    return;
  }
  hooks.onFileText({ name: file.name, text: result.text });
}

/**
 * 统一分发：魔数判定优先（iOS 相册 HEIC 转码后扩展名会说谎），doc/file-intake.md §3。
 * onDetected 在判定后、摄入前回调（调用方据此做一次性隐私提醒，类别与原实现一致）；
 * 返回受理类别，null = 未受理（不支持）。
 */
export async function ingestFile(
  file: File,
  hooks: IngestHooks,
  onDetected?: (category: IntakeCategory) => void
): Promise<'image' | 'file' | null> {
  const detected = await detectIntake(file);
  onDetected?.(detected.category);
  if (detected.category === 'image') {
    await ingestImageFile(file, hooks);
    return 'image';
  }
  if (detected.category === 'text') {
    await ingestTextFile(file, hooks);
    return 'file';
  }
  if (detected.category === 'office') {
    // category === 'office' 时 format 必为 OFFICE_EXTENSIONS 之一（detect 的出口约定）
    await ingestOfficeFile(file, detected.format as OfficeFormat, hooks);
    return 'file';
  }
  if (detected.category === 'doc') {
    await ingestDocFile(file, hooks);
    return 'file';
  }
  if (detected.category === 'pdf') {
    await ingestPdfFile(file, hooks);
    return 'file';
  }
  hooks.onHint(`${file.name}：${detected.reason ?? '不支持的文件类型'}`);
  return null;
}
