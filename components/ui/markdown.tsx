'use client';

import ReactMarkdown from 'react-markdown';
import rehypeKatex from 'rehype-katex';
import rehypeRaw from 'rehype-raw';
import remarkGfm from 'remark-gfm';
import remarkMath from 'remark-math';

import { rehypeSanitizeMarkdown } from '@/lib/markdown/sanitize';

/**
 * 全仓唯一的 Markdown 渲染出口：凡是模型输出（受上传文件抽出文本影响）一律经此组件。
 * 此前插件数组在 ChatList/UploadArea 各写一份，PaperResultPanel 渲染整卷汇总时漏配
 * rehypeRaw + 净化，同一模型输出一处被净化、一处退化为字面文本，行为分叉后收敛于此。
 * 插件顺序不可调整，白名单约束见 lib/markdown/sanitize.ts 头注（raw → 净化 → KaTeX）。
 */
export function Markdown({ children }: { children: string }) {
  return (
    <ReactMarkdown
      remarkPlugins={[remarkGfm, remarkMath]}
      rehypePlugins={[rehypeRaw, rehypeSanitizeMarkdown, rehypeKatex]}
    >
      {children}
    </ReactMarkdown>
  );
}
