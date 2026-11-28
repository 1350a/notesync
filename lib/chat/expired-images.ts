/**
 * 过期附件的消息态回写（自 hooks/useChat.ts 文件头下沉）。
 * 存储层淘汰坐标（ExpiredImageRef）到气泡展示态的两个纯变换，hook 与导出侧共用。
 */
import type { ChatMsg } from '@/lib/chat/messages';
import type { ExpiredImageRef } from '@/lib/history/types';

/** 把存储层的过期坐标折算成消息上的展示态字段（doc/chat-history.md §4.1） */
export function attachExpiredImages(messages: ChatMsg[], refs: ExpiredImageRef[]): ChatMsg[] {
  if (refs.length === 0) return messages;
  const next = [...messages];
  for (const ref of refs) {
    const target = next[ref.msg];
    if (!target) continue;
    const list = target.expiredImages ?? [];
    if (list.includes(ref.img)) continue;
    next[ref.msg] = { ...target, expiredImages: [...list, ref.img].sort((a, b) => a - b) };
  }
  return next;
}

/**
 * 淘汰结果回写内存态：清空对应图片槽位并留痕。
 * 不清会把已被删掉的附件继续挂在气泡上，用户点开还能看到"已过期"的图。
 */
export function applyEviction(messages: ChatMsg[], expired: ExpiredImageRef[]): ChatMsg[] {
  if (expired.length === 0) return messages;
  const next = [...messages];
  for (const item of expired) {
    const target = next[item.msg];
    const current = target?.images?.[item.img];
    if (!target?.images || typeof current !== 'string' || current === '') continue;
    const images = [...target.images];
    images[item.img] = '';
    const list = target.expiredImages ?? [];
    const marked = list.includes(item.img) ? list : [...list, item.img].sort((a, b) => a - b);
    next[item.msg] = { ...target, images, expiredImages: marked };
  }
  return next;
}
