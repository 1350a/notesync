/*
 * 编程式知识卡的校验用例（doc/browser-local-inference.md §5.5）。
 *
 * store.ts 的读写路径依赖 IndexedDB，无法在 vitest node 环境跑（与 contract.ts
 * 拆出纯函数同理）；这里覆盖纯函数 validateKnowledgeCard 的逐字段判型契约——
 * 它是对接方第一个碰到的入口，脏卡必须被 skipped 而不是污染索引。
 */
import { describe, expect, it } from 'vitest';
import { validateKnowledgeCard } from '@/lib/local/rag/store';

const VALID = {
  id: 'user-1',
  title: '二次函数顶点式',
  kind: 'knowledge',
  subject: '数学',
  content: 'y=a(x-h)^2+k 的顶点为 (h,k)。',
  tags: ['二次函数', '顶点'],
};

describe('validateKnowledgeCard（§5.5 对接入口的判型契约）', () => {
  it('合法卡通过并保留可选 source', () => {
    const result = validateKnowledgeCard({ ...VALID, source: '用户笔记' });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.chunk.id).toBe('user-1');
      expect(result.chunk.source).toBe('用户笔记');
    }
  });

  it('非对象 / 缺 id / 空 id 一律拒绝', () => {
    expect(validateKnowledgeCard(null).ok).toBe(false);
    expect(validateKnowledgeCard('card').ok).toBe(false);
    const noId = validateKnowledgeCard({ ...VALID, id: '' });
    expect(noId.ok).toBe(false);
    if (!noId.ok) expect(noId.reason).toContain('id');
  });

  it('title / content / subject 缺失各自给出原因', () => {
    for (const field of ['title', 'content', 'subject'] as const) {
      const result = validateKnowledgeCard({ ...VALID, [field]: '  ' });
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.reason).toContain(field);
    }
  });

  it('kind 出枚举拒绝；tags 非字符串数组拒绝', () => {
    const badKind = validateKnowledgeCard({ ...VALID, kind: 'note' });
    expect(badKind.ok).toBe(false);
    if (!badKind.ok) expect(badKind.reason).toContain('kind');

    const badTags = validateKnowledgeCard({ ...VALID, tags: '二次函数' });
    expect(badTags.ok).toBe(false);
    if (!badTags.ok) expect(badTags.reason).toContain('tags');
  });

  it('id / title / content 前后空白被 trim 归一', () => {
    const result = validateKnowledgeCard({
      ...VALID,
      id: ' user-1 ',
      title: '  二次函数顶点式  ',
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.chunk.id).toBe('user-1');
      expect(result.chunk.title).toBe('二次函数顶点式');
    }
  });
});
