/**
 * 容量契约：字节估算、附件收集、预算淘汰（doc/chat-history.md §3）。
 *
 * 全部是纯函数，IDB 与内存实现共用同一套淘汰算法——避免两套实现算出不同结果，
 * 也保证淘汰逻辑可以被 node 环境单测覆盖（IDB 本体无法在 vitest node 环境跑）。
 */
import {
  GLOBAL_ATTACHMENT_BUDGET_CAP_BYTES,
  GLOBAL_QUOTA_RATIO,
  SESSION_ATTACHMENT_BUDGET_BYTES,
  makeBlobKey,
} from './types.ts';
import type {
  AttachmentRef,
  ExpiredImageRef,
  HistoryMessage,
  SessionMeta,
  SessionRecord,
} from './types.ts';
import { sanitizeExpiredRefs, sanitizeMessages } from './sanitize.ts';
import { normalizeTitle } from './title.ts';
import { UNTITLED_SESSION } from './types.ts';
import { dataUrlByteLength } from '../util/base64.ts';

/**
 * UTF-8 字节数（手写不依赖 TextEncoder：scripts/ 冒烟与 RSC 环境都能直接跑）。
 * 语义与 Node 的 Buffer.byteLength(text, 'utf8') 一致。
 */
export function utf8Bytes(text: string): number {
  let bytes = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code < 0x80) bytes += 1;
    else if (code < 0x800) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff) {
      // 代理对：两个 UTF-16 单元共同表示一个 4 字节码点，跳过低位代理
      bytes += 4;
      i += 1;
    } else bytes += 3;
  }
  return bytes;
}

/**
 * dataURL 解码后的字节数（实现收敛到 lib/util/base64 的精确式，原 ceil 近似已弃）。
 * 只用于容量统计。
 */
export function dataUrlBytes(dataUrl: string): number {
  return dataUrlByteLength(dataUrl);
}

/** 一条消息的文本字节数：正文 + 思维链 + 文本文件正文 */
function messageTextBytes(message: HistoryMessage): number {
  let bytes = utf8Bytes(message.content ?? '');
  if (message.reasoning) bytes += utf8Bytes(message.reasoning);
  for (const file of message.files ?? []) bytes += utf8Bytes(file.text);
  return bytes;
}

/** 整个会话的文本字节数（近似：不含结构化字段的 JSON 开销，用于列表展示与排序参考） */
export function messagesTextBytes(messages: HistoryMessage[]): number {
  return messages.reduce((sum, message) => sum + messageTextBytes(message), 0);
}

/**
 * 收集会话内的附件引用，顺序为「最旧在前」（msgIndex 升序、同条内 imgIndex 升序）。
 * 空串槽位（已过期）不计入——它们的字节数已经是 0，收集进去只会污染淘汰计划。
 */
export function collectAttachments(
  sessionId: string,
  messages: HistoryMessage[]
): AttachmentRef[] {
  const refs: AttachmentRef[] = [];
  messages.forEach((message, msgIndex) => {
    (message.images ?? []).forEach((src, imgIndex) => {
      if (!src) return;
      refs.push({
        key: makeBlobKey(sessionId, msgIndex, imgIndex),
        sessionId,
        msgIndex,
        imgIndex,
        bytes: dataUrlBytes(src),
      });
    });
  });
  return refs;
}

/** 附件总字节数 */
export function totalAttachmentBytes(items: AttachmentRef[]): number {
  return items.reduce((sum, item) => sum + item.bytes, 0);
}

/**
 * 需要腾出 needBytes 字节时该过期哪些附件：items 按最旧在前，从最早的开始累计。
 * 选中顺序与「最早先过期」口径一致；needBytes 超过总量时返回全部。
 */
export function planEvictionToFree(items: AttachmentRef[], needBytes: number): AttachmentRef[] {
  if (needBytes <= 0) return [];
  const expired: AttachmentRef[] = [];
  let freed = 0;
  for (const item of items) {
    if (freed >= needBytes) break;
    expired.push(item);
    freed += item.bytes;
  }
  return expired;
}

/**
 * 预算淘汰计划：items 必须按最旧在前排列，返回需要过期的引用（最旧在前）。
 *
 * 规则（§3.2）：合计未超预算 → 不动；超出 → 从最旧的开始逐条淘汰直到不超。
 * 极端情况下最新一张也超标时它同样入列——这张图本就不该入库。
 * 用减法而非"从最新往回填"：后者会为了保住一张大图而淘汰多张小图，与"从最早开始过期"的
 * 产品口径相反（用户看到的是最早的图先消失）。
 */
export function planEviction(items: AttachmentRef[], budget: number): AttachmentRef[] {
  if (budget <= 0) return [...items];
  const total = totalAttachmentBytes(items);
  if (total <= budget) return [];
  return planEvictionToFree(items, total - budget);
}

/** 全局附件预算：min(300MB, quota × 0.3)；quota 不可用时回落硬上限 */
export function resolveGlobalAttachmentBudget(quota?: number | null): number {
  if (typeof quota !== 'number' || !Number.isFinite(quota) || quota <= 0) {
    return GLOBAL_ATTACHMENT_BUDGET_CAP_BYTES;
  }
  return Math.min(GLOBAL_ATTACHMENT_BUDGET_CAP_BYTES, Math.floor(quota * GLOBAL_QUOTA_RATIO));
}

/** 单会话附件预算（当前为常量，收敛成函数便于将来按设备调整而不改调用点） */
export function resolveSessionAttachmentBudget(): number {
  return SESSION_ATTACHMENT_BUDGET_BYTES;
}

/**
 * 按淘汰结果把图片槽位置空（纯函数，返回浅拷贝的新消息数组）。
 * 只改 slots，不压缩数组：下标必须与 blob key 保持对齐。
 */
export function applyEviction(
  messages: HistoryMessage[],
  expired: AttachmentRef[]
): HistoryMessage[] {
  if (expired.length === 0) return messages;
  const byIndex = new Map<number, Set<number>>();
  for (const item of expired) {
    const slots = byIndex.get(item.msgIndex) ?? new Set<number>();
    slots.add(item.imgIndex);
    byIndex.set(item.msgIndex, slots);
  }
  return messages.map((message, msgIndex) => {
    const slots = byIndex.get(msgIndex);
    if (!slots || !message.images) return message;
    return {
      ...message,
      images: message.images.map((src, imgIndex) => (slots.has(imgIndex) ? '' : src)),
    };
  });
}

/** 引用列表折叠为过期位置，去重后按 (msg, img) 升序 */
export function toExpiredRefs(expired: AttachmentRef[]): ExpiredImageRef[] {
  const seen = new Set<string>();
  const out: ExpiredImageRef[] = [];
  for (const item of expired) {
    const key = `${item.msgIndex}:${item.imgIndex}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ msg: item.msgIndex, img: item.imgIndex });
  }
  return out.sort((a, b) => a.msg - b.msg || a.img - b.img);
}

/** 合并已有过期位置与新增过期位置（去重 + 升序），供写库时落进 record */
export function mergeExpiredRefs(
  existing: ExpiredImageRef[],
  added: ExpiredImageRef[]
): ExpiredImageRef[] {
  const seen = new Set<string>();
  const out: ExpiredImageRef[] = [];
  for (const ref of [...existing, ...added]) {
    const key = `${ref.msg}:${ref.img}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ msg: ref.msg, img: ref.img });
  }
  return out.sort((a, b) => a.msg - b.msg || a.img - b.img);
}

/**
 * 写库前的会话头刷新：消息数/字节数/更新时间以实际内容为准，
 * 标题与 titleEdited 属于用户态，原样保留（§2.3）。
 */
export function refreshMeta(meta: SessionMeta, messages: HistoryMessage[], now: number): SessionMeta {
  const attachments = collectAttachments(meta.id, messages);
  return {
    ...meta,
    updatedAt: now,
    messageCount: messages.length,
    textBytes: messagesTextBytes(messages),
    attachmentBytes: totalAttachmentBytes(attachments),
  };
}

/** 附件槽位坐标（回填/清理用，不含字节数） */
export interface ImageSlotRef {
  key: string;
  msgIndex: number;
  imgIndex: number;
}

/** 会话内全部非空图片槽位的坐标，顺序最旧在前 */
export function collectImageSlots(sessionId: string, messages: HistoryMessage[]): ImageSlotRef[] {
  const slots: ImageSlotRef[] = [];
  messages.forEach((message, msgIndex) => {
    (message.images ?? []).forEach((src, imgIndex) => {
      if (!src) return;
      slots.push({ key: makeBlobKey(sessionId, msgIndex, imgIndex), msgIndex, imgIndex });
    });
  });
  return slots;
}

/**
 * 落库形态：把所有图片槽位置为空串（本体进 blobs 表）。
 * 长度保持不变，空串即"此处原本有图"，回填时按坐标找回。
 */
export function stripImageBodies(messages: HistoryMessage[]): HistoryMessage[] {
  return messages.map((message) =>
    message.images ? { ...message, images: message.images.map(() => '') } : message
  );
}

/** 把一个槽位填回图片本体（纯函数，返回新消息数组；越界坐标安全忽略） */
export function fillImage(
  messages: HistoryMessage[],
  msgIndex: number,
  imgIndex: number,
  dataUrl: string
): HistoryMessage[] {
  const target = messages[msgIndex];
  if (!target || !target.images || imgIndex < 0 || imgIndex >= target.images.length) return messages;
  const next = [...messages];
  next[msgIndex] = {
    ...target,
    images: target.images.map((src, index) => (index === imgIndex ? dataUrl : src)),
  };
  return next;
}

/**
 * 删除单条消息后的过期坐标收缩（doc/chat-history.md §8.3）。
 *
 * `ExpiredImageRef.msg` 是消息下标，与 blob key 的 `msgIndex` 严格对齐；删掉一条消息
 * 会让后面所有下标左移一位，不收缩就会把过期标记落到隔壁消息上（好图被渲染成占位）。
 * 被删的那条自身连同它的登记一起消失。
 */
export function shiftExpiredRefsOnDelete(
  refs: ExpiredImageRef[],
  removedAt: number
): ExpiredImageRef[] {
  if (refs.length === 0) return refs;
  const out: ExpiredImageRef[] = [];
  for (const ref of refs) {
    if (ref.msg < removedAt) out.push(ref);
    else if (ref.msg > removedAt) out.push({ msg: ref.msg - 1, img: ref.img });
  }
  return out;
}

/** 截断到 keepLength 条消息后只保留仍存在的坐标（重新生成 / 编辑重发用，§8.3） */
export function trimExpiredRefs(refs: ExpiredImageRef[], keepLength: number): ExpiredImageRef[] {
  if (refs.length === 0) return refs;
  if (keepLength <= 0) return [];
  return refs.filter((ref) => ref.msg < keepLength);
}

/** 待写入的附件本体（过期清空后仍非空的槽位） */
export interface PlannedBlob {
  key: string;
  body: string;
  bytes: number;
}

export interface SessionWritePlanInput {
  meta: SessionMeta;
  record: Pick<SessionRecord, 'messages' | 'expiredImages'>;
  /** false：本次不写附件本体，全部附件登记过期（配额失败 / 纯文本档） */
  withAttachments: boolean;
  /** 写入前读到的旧会话头（标题保护判据）；无则按全新会话处理 */
  previousMeta?: SessionMeta | null;
  now: number;
}

export interface SessionWritePlan {
  /** 完成两级淘汰后的消息（仍带图片本体，供实现写 blobs） */
  finalMessages: HistoryMessage[];
  blobs: PlannedBlob[];
  dropped: AttachmentRef[];
  freshMeta: SessionMeta;
  /** 落库形态：消息体已置空图片槽、过期坐标已合并登记 */
  storedRecord: SessionRecord;
}

/**
 * 写库前的统一编排（doc/chat-history.md §3）：单会话预算淘汰、附件拆分或全弃、
 * 标题保护（titleEdited）、过期登记与落库形态。此前这段在 indexeddb.writeSession 与
 * memory.saveSession 各逐字一份，改标题保护规则必须同步两处，正是本契约层该收拢的东西；
 * 下沉后两个存储实现只保留 IO。
 */
export function planSessionWrite(input: SessionWritePlanInput): SessionWritePlan {
  const { meta, record, withAttachments, previousMeta, now } = input;
  const messages = sanitizeMessages(record.messages);

  // 第一级：单会话预算，超了过期本会话最早的附件
  const expiredInSession = planEviction(
    collectAttachments(meta.id, messages),
    resolveSessionAttachmentBudget()
  );
  let finalMessages = applyEviction(messages, expiredInSession);
  const dropped: AttachmentRef[] = [...expiredInSession];

  // 第二级：拆分附件本体；不写附件时本次附件一律不入库并全部登记过期（文本照存）
  const blobs: PlannedBlob[] = [];
  if (withAttachments) {
    for (const slot of collectImageSlots(meta.id, finalMessages)) {
      const body = finalMessages[slot.msgIndex].images?.[slot.imgIndex];
      if (body) blobs.push({ key: slot.key, body, bytes: dataUrlBytes(body) });
    }
  } else {
    dropped.push(...collectAttachments(meta.id, finalMessages));
    finalMessages = applyEviction(finalMessages, dropped);
  }

  // 标题：用户手改过的优先，自动派生值不得覆盖（§2.3）
  const titleEdited = meta.titleEdited === true || previousMeta?.titleEdited === true;
  const title =
    previousMeta?.titleEdited && meta.titleEdited !== true
      ? previousMeta.title
      : normalizeTitle(meta.title) ?? UNTITLED_SESSION;
  const freshMeta = refreshMeta({ ...meta, title, titleEdited }, finalMessages, now);
  const storedRecord: SessionRecord = {
    id: meta.id,
    messages: stripImageBodies(finalMessages),
    expiredImages: sanitizeExpiredRefs(
      mergeExpiredRefs(record.expiredImages ?? [], toExpiredRefs(dropped)),
      finalMessages.length
    ),
  };
  return { finalMessages, blobs, dropped, freshMeta, storedRecord };
}

