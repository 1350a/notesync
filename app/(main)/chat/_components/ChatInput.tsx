'use client';

import ModelSelect from '@/components/ModelSelect';
import AiGeneratedNotice from './AiGeneratedNotice';
import AttachmentPicker from './AttachmentPicker';
import AttachmentPreview from './AttachmentPreview';
import OcrConfirmPanel, { type OcrDraft } from './OcrConfirmPanel';
import UploadPrivacyNotice from '@/components/upload/UploadPrivacyNotice';
import { Button } from '@/components/ui/button';
import { useMediaQuery } from '@/hooks/useMediaQuery';
import type { SendOptions } from '@/hooks/useChat';
import { filePrivacyDetail, imagePrivacyDetail } from '@/lib/ui/notices';
import { type ChatTextFile } from '@/lib/chat/messages';
import { ingestFile, ingestImageFile } from '@/lib/intake/ingest';
import { THINKING_EFFORTS, thinkingOffMeansDisabled, type OcrEngine, type ThinkingEffort } from '@/lib/settings/types';
import { useSettingsStore } from '@/store/useSettingsStore';
import {
  convertImagesToTexts,
  resolveImageSendMode,
  type ImageSendMode,
} from '@/lib/ocr/image-handling';
import type { ProviderModel, ProviderStatus } from '@/lib/provider/types';
import { useEffect, useRef, useState } from 'react';

/** 文件选择框的 accept 白名单见 lib/intake/detect.ts 的 FILE_ACCEPT / FILE_ACCEPT_NO_IMAGE
 *  （doc/file-intake.md §9：移动端文件项不含 image/*，避免系统来源选择层） */

export interface ChatInputProps {
  /** ocrTexts：OCR 产物（经回显确认后的最终文本）；options 见 SendOptions */
  onSend: (
    text: string,
    images: string[],
    files: ChatTextFile[],
    ocrTexts?: string[],
    options?: SendOptions
  ) => void;
  onStop: () => void;
  loading: boolean;
  /** 真实可用模型列表（来自 GET /api/models，非硬编码） */
  models: ProviderModel[];
  /** 当前选中模型名（受控） */
  selectedModel: string;
  onModelChange: (model: string) => void;
  /** 各 Provider 明细状态（模型下拉分组标注用） */
  providers?: ProviderStatus[];
  /** 模型列表加载中 */
  modelsLoading?: boolean;
  /** 无可用模型时的后端提示 */
  modelsMessage?: string;
  /** OCR 转写引擎（ocr.engine，doc/cloud-ocr.md §4）：cloud=智谱 glm-ocr（默认）；local=tesseract 浏览器内。
   *  只在纯文本模型路径生效——多模态模型直传原图、无转写（P4 自动路由，2026-11-14） */
  ocrEngine: OcrEngine;
  /** 诊断会话进行中（useChat 上下文非 done）：开关只负责开启新会话，会话内展示状态 */
  diagnosisActive?: boolean;
}

/** 输入区自动高度的上限（px）：超过才内部滚动（注释曾写「例如 250px」与实际不符，2026-11-28 修正） */
const TEXTAREA_MAX_HEIGHT_PX = 226;

const THINKING_LABEL: Record<ThinkingEffort, string> = {
  off: '关闭',
  low: '低',
  medium: '中',
  high: '高',
};

/** 思考强度选择器（doc/user-settings.md §2.1）：聊天框右下角，持久化到设置 */
function ThinkingEffortSelect({
  value,
  onChange,
  disabled,
  /** off 档在该 Provider 上是否等于「真关闭」；否时文案显示为「默认」，四档仍全可切 */
  offMeansDisabled,
}: {
  value: ThinkingEffort;
  onChange: (v: ThinkingEffort) => void;
  disabled: boolean;
  offMeansDisabled: boolean;
}) {
  return (
    <select
      value={value}
      onChange={(e) => onChange(e.target.value as ThinkingEffort)}
      disabled={disabled}
      aria-label="思考强度"
      title={
        offMeansDisabled
          ? '思考强度：高=答得更准但更慢更贵；关闭=不产生思维链'
          : '思考强度：高=答得更准但更慢更贵；默认=不指定思考参数、跟随模型服务商默认（该模型无法真正关闭思考）'
      }
      className="rounded-md border border-border bg-muted/50 px-2 py-1 text-[11px] font-medium text-muted-foreground outline-none touch:px-3 touch:py-2"
    >
      {THINKING_EFFORTS.map((level) => (
        <option key={level} value={level}>
          思考·{level === 'off' && !offMeansDisabled ? '默认' : THINKING_LABEL[level]}
        </option>
      ))}
    </select>
  );
}

export default function ChatInput({
  onSend,
  onStop,
  loading,
  models,
  selectedModel,
  onModelChange,
  providers,
  modelsLoading = false,
  modelsMessage,
  ocrEngine,
  diagnosisActive = false,
}: ChatInputProps) {
  const [input, setInput] = useState('');
  const [images, setImages] = useState<string[]>([]);
  const [files, setFiles] = useState<ChatTextFile[]>([]);
  const [hint, setHint] = useState('');
  const hintTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  // 触屏（虚拟键盘）Enter 应为换行，发送只靠按钮，避免选字回车误发（doc/mobile-ux.md §4）
  const isCoarsePointer = useMediaQuery('(pointer: coarse)');
  /** OCR 进行中进度；非 null 时阻断重复发送 */
  const [ocrBusy, setOcrBusy] = useState<{ done: number; total: number } | null>(null);
  /**
   * 首次选文件是否已给过隐私提醒（本次会话一次即可）。
   * 用 ref 不用 state：提醒内容是「一次性告知」，不需要驱动任何渲染分支，
   * 放进 state 只会多一次无意义的重渲染。
   */
  const privacyNotified = useRef(false);
  /** 诊断模式开关：开启后发送即开启/延续诊断会话（对话模式主线，product-vision.md §3.3） */
  const [diagnosisMode, setDiagnosisMode] = useState(false);
  /** OCR 回显确认草稿：非 null 时输入区上方出现确认面板，阻断直接发送 */
  const [ocrDraft, setOcrDraft] = useState<OcrDraft | null>(null);
  // 思考强度档位（doc/user-settings.md §2.1）：持久化设置，聊天框右下角快捷切换
  const generation = useSettingsStore((s) => s.settings.generation);
  const thinkingEffort = generation.thinkingEffort ?? 'medium';
  const updateSettings = useSettingsStore((s) => s.update);
  // store.update 是浅合并：必须展开现有 generation，否则其他生成参数会被整体清掉
  const setThinkingEffort = (v: ThinkingEffort) =>
    updateSettings({ generation: { ...generation, thinkingEffort: v } });

  useEffect(() => {
    return () => {
      if (hintTimer.current) clearTimeout(hintTimer.current);
    };
  }, []);

  /** 短暂展示一行提示（不支持的文件、截断、空文件等） */
  const pushHint = (message: string) => {
    setHint(message);
    if (hintTimer.current) clearTimeout(hintTimer.current);
    hintTimer.current = setTimeout(() => setHint(''), 4000);
  };

  // 自动调整高度的核心逻辑
  useEffect(() => {
    if (textareaRef.current) {
      // 1. 先把高度重置为空（让浏览器重新计算内容的真实高度）
      textareaRef.current.style.height = 'auto';
      const scrollHeight = textareaRef.current.scrollHeight;

      // 2. 设定最大高度，超过才出现滚动条
      const maxHeight = TEXTAREA_MAX_HEIGHT_PX;

      if (scrollHeight <= maxHeight) {
        // 如果没有超过最大值，高度等于内容高度
        textareaRef.current.style.height = `${scrollHeight}px`;
      } else {
        // 如果超过了，就固定为最大值，内部产生滚动条
        textareaRef.current.style.height = `${maxHeight}px`;
        textareaRef.current.style.overflowY = 'auto';
      }
    }
  }, [input]);

  /** 五类文件的读取/规范化/截断/提示在 lib/intake/ingest.ts，这里只接预览与提示 */
  const ingestHooks = {
    onHint: pushHint,
    onImage: (dataUrl: string) => setImages((prev) => [...prev, dataUrl]),
    onFileText: (entry: { name: string; text: string }) => setFiles((prev) => [...prev, entry]),
  };

  /** 统一分发（魔数判定在 ingest.ts），首传一次性隐私提醒留在组件（要读 imageMode/ocrEngine） */
  const handleFileSelect = async (files: File[]) => {
    for (const file of files) {
      /**
       * 首次选文件的一次性隐私提醒（按实际类型给具体去向，doc/file-intake.md §1 隐私口径）。
       * 只给一次：常驻行（UploadPrivacyNotice）负责长期可见，这里补「详细三点说明」，
       * 每次上传都弹会变成打断式弹窗，反而被用户无视。
       */
      await ingestFile(file, ingestHooks, (category) => {
        if (!privacyNotified.current) {
          privacyNotified.current = true;
          pushHint(
            category === 'image'
              ? imagePrivacyDetail(imageMode, ocrEngine)
              : filePrivacyDetail(category === 'doc' ? 'doc' : 'other'),
          );
        }
      });
    }
  };

  const handlePaste = (e: React.ClipboardEvent) => {
    const items = e.clipboardData?.items;
    if (!items) return;
    for (const item of Array.from(items)) {
      if (item.type.indexOf('image') !== -1) {
        const file = item.getAsFile();
        // 粘贴图片同样会把像素发往云端（或本地识别），首次粘贴也要给一次性提醒
        if (file && !privacyNotified.current) {
          privacyNotified.current = true;
          pushHint(imagePrivacyDetail(imageMode, ocrEngine));
        }
        if (file) void ingestImageFile(file, ingestHooks);
      }
    }
  };

  const removeImage = (index: number) => {
    setImages((prev) => prev.filter((_, i) => i !== index));
  };

  const removeFile = (index: number) => {
    setFiles((prev) => prev.filter((_, i) => i !== index));
  };

  const currentModel = models.find((m) => m.name === selectedModel);
  /**
   * 思考 off 档文案口径（doc/user-settings.md §2.1）：deepseek 上确为「关闭」，
   * 其余 Provider 关不掉思考，同一档显示「默认」（不发参数、跟随服务商默认）。
   * 只影响文案，四档始终可切。
   */
  const offMeansDisabled = thinkingOffMeansDisabled(currentModel?.provider);
  // 图片路径全自动派生（product-vision.md P4，2026-11-14）：多模态直传、其余 OCR 转写。
  // 无当次覆盖、无档位控件——UI 只展示派生结果与代价（诚实接线）
  const imageMode: ImageSendMode = resolveImageSendMode(currentModel);
  const hasPayload = input.trim().length > 0 || images.length > 0 || files.length > 0;

  /** OCR 完成后进入回显确认，而不是直接发送（识别结果必须先经学生确认，§1.3 规则①②） */
  const runOcrThenConfirm = async (): Promise<boolean> => {
    setOcrBusy({ done: 0, total: images.length });
    const result = await convertImagesToTexts(
      images,
      (done, total) => setOcrBusy({ done, total }),
      ocrEngine
    );
    setOcrBusy(null);
    if (result.failures.length > 0) {
      // 失败阻断发送：绝不静默丢图片内容、绝不静默切换引擎，由用户决策
      // （doc/browser-local-ocr.md §6.4、doc/cloud-ocr.md §6）
      const index = result.failures.map((f) => f.index + 1).join('、');
      const engineLabel = ocrEngine === 'cloud' ? '云端' : '本地';
      pushHint(
        `第 ${index} 张图${engineLabel}OCR失败：${result.failures[0].reason}。可移除该图或在设置中切换识别引擎后重试`
      );
      return false;
    }
    setOcrDraft({ texts: result.texts as string[], confidences: result.confidences });
    return true;
  };

  const handleSend = async () => {
    if (!hasPayload || loading || ocrBusy || ocrDraft) return;
    // OCR 转写路径：先 OCR → 回显确认；确认面板的发送按钮负责真正的上行
    if (images.length > 0 && imageMode === 'ocr-text') {
      const ok = await runOcrThenConfirm();
      if (!ok) return;
      return; // 等待回显确认，不在此处发送
    }
    doSend(undefined);
  };

  /** 确认面板「确认发送」/ 纯文本与直传路径的实际发送 */
  const doSend = (ocrTexts: string[] | undefined) => {
    // 引擎随消息落库（useChat 写入 ChatMsg.ocrEngine）：徽章与导出按它区分
    // 「云端转文字/本地转文字」口径，不再写死「本地」
    const options: SendOptions | undefined =
      diagnosisMode || (ocrTexts && ocrTexts.length > 0)
        ? {
            ...(diagnosisMode ? { startDiagnosis: true } : {}),
            ...(ocrTexts && ocrTexts.length > 0 ? { ocrEngine } : {}),
          }
        : undefined;
    // 不传 imageSendMode：混合档已下线，客户端不再产出（doc/browser-local-ocr.md §6.2）
    onSend(input.trim(), images, files, ocrTexts, options);
    setInput('');
    setImages([]);
    setFiles([]);
    setHint('');
    setOcrDraft(null);
  };

  /** 确认面板编辑某张图的识别文本 */
  const updateDraftText = (index: number, text: string) => {
    setOcrDraft((prev) => {
      if (!prev) return prev;
      const texts = [...prev.texts];
      texts[index] = text;
      return { ...prev, texts };
    });
  };

  // 停止/发送两分支的思考强度档 props 完全一致，提到三元外只声明一次
  const effortSelect = (
    <ThinkingEffortSelect
      value={thinkingEffort}
      onChange={setThinkingEffort}
      disabled={loading || ocrBusy !== null}
      offMeansDisabled={offMeansDisabled}
    />
  );

  return (
    <div className="mx-auto flex flex-col gap-2 max-w-3xl w-full">
      {/* 附件预览区：图片缩略图 + 文本文件 chip */}
      <AttachmentPreview
        images={images}
        files={files}
        onRemoveImage={removeImage}
        onRemoveFile={removeFile}
      />

      {/* OCR 回显确认面板（diagnosis-model.md §1.3）：识别文本先经学生确认/修正才上行 */}
      {ocrDraft && (
        <OcrConfirmPanel
          draft={ocrDraft}
          engine={ocrEngine}
          loading={loading}
          onChangeText={updateDraftText}
          onCancel={() => setOcrDraft(null)}
          onConfirm={doSend}
        />
      )}

      {(hint || ocrBusy) && (
        <div className="px-2 text-[11px] text-amber-600">
          {ocrBusy && (
            <div className="text-muted-foreground">
              {ocrEngine === 'cloud' ? '云端OCR识别中' : '本地OCR识别中'} {ocrBusy.done}/
              {ocrBusy.total}…
            </div>
          )}
          {hint}
        </div>
      )}

      {/*
        常驻隐私提醒（上传前可见，不打断）：图片是否出设备随「模型能力 × OCR 引擎」
        派生，文案与发送路径同源（lib/ocr/image-handling.ts imageLeavesDevice）。
        放输入框外一行小字——放进底栏会被窄屏 flex 压成竖排（同上一条教训）。
      */}
      <UploadPrivacyNotice mode={imageMode} engine={ocrEngine} />

      {/*
        大外框容器：这是一个带有边框和背景的整体
        它的内部包含了顶部下拉框、中间的文本区、底部的按钮区
      */}
      <div className="flex flex-col rounded-2xl border border-border bg-background p-2 shadow-sm focus-within:border-ring focus-within:ring-1 focus-within:ring-ring/30 transition-colors">
        {/* 顶栏：模型与模式选择 */}
        <div className="flex items-center gap-2 px-1 pb-2">
          {/* 模型下拉：真实数据来自 GET /api/models，受控 */}
          <ModelSelect
            models={models}
            providers={providers}
            selectedModel={selectedModel}
            onModelChange={onModelChange}
            loading={modelsLoading}
            disabled={loading}
            emptyHint={modelsMessage}
            className="max-w-[220px]"
          />
          {models.length === 0 && modelsMessage && (
            <span className="min-w-0 truncate text-[10px] text-red-500" title={modelsMessage}>
              {modelsMessage}
            </span>
          )}
          {/* 诊断模式开关（对话模式主线，product-vision.md §3.3）：
              开启后发送即开启/延续诊断会话（错因归因，不给答案开场）。
              2026-11-15 改版：文案改「启用诊断模式/已启用诊断」，悬浮 title 说明结构化输出 */}
          <button
            type="button"
            onClick={() => setDiagnosisMode((v) => !v)}
            disabled={loading}
            className={`rounded-md px-2 py-1 text-xs transition-colors touch:px-3 touch:py-2 disabled:cursor-not-allowed disabled:opacity-60 ${
              diagnosisMode || diagnosisActive
                ? 'bg-foreground/10 font-medium text-foreground'
                : 'text-muted-foreground hover:bg-muted'
            }`}
            title={
              diagnosisMode || diagnosisActive
                ? '已开启诊断：回复将结构化输出（错因定位、知识点、分级提示）；点击关闭回到普通对话'
                : '开启后，回复将结构化输出：先定位你为什么错，再按需给分级提示（答案须主动索取）；可随时关闭'
            }
          >
            🩺 {diagnosisMode || diagnosisActive ? '已启用诊断' : '启用诊断模式'}
          </button>
          {diagnosisActive && (
            <span className="hidden text-[10px] text-muted-foreground sm:inline">会话进行中</span>
          )}
        </div>

        {/* 中间：透明无边框的输入区 */}
        <textarea
          ref={textareaRef}
          value={input}
          onChange={(e) => setInput(e.target.value)}
          onPaste={handlePaste}
          onKeyDown={(e) => {
            // 触屏放开 Enter 给输入法换行；桌面维持回车直发
            if (isCoarsePointer) return;
            if (e.key === 'Enter' && !e.shiftKey) {
              e.preventDefault();
              void handleSend();
            }
          }}
          // 提示跟随回车行为：触屏 Enter 只换行，键盘与占位符都不再谎称"发送"（doc/mobile-ux.md §4）
          enterKeyHint={isCoarsePointer ? 'enter' : 'send'}
          placeholder={
            isCoarsePointer
              ? '输入你的问题，支持上传图片、PDF、文本与 Office 文档'
              : '输入你的问题，支持上传图片、PDF、文本与 Office 文档，回车发送…'
          }
          // 关键点：背景透明、无边框、无 resize，去掉所有可能干扰的样式
          // touch 16px：iOS 对 <16px 输入框聚焦时强制放大页面（doc/mobile-ux.md §4）
          className="w-full resize-none bg-transparent px-2 py-2 text-sm outline-none placeholder:text-muted-foreground leading-relaxed min-h-[44px] touch:text-base"
          style={{
            // 清除可能被感染的全局代码块样式
            fontFamily: 'inherit',
            counterReset: 'none',
          }}
        />

        {/* 派生模式提示独占一行：此前与按钮同行，窄屏被 flex 压缩成一字一列的竖排（mobile-ux.md §7 同款教训） */}
        {images.length > 0 && (
          <p
            className={`px-2 text-[10px] leading-snug ${
              imageMode === 'direct' || ocrEngine === 'cloud'
                ? 'text-amber-600'
                : 'text-muted-foreground'
            }`}
          >
            {imageMode === 'direct'
              ? '多模态：原图直传，图片将上传至模型服务商'
              : ocrEngine === 'cloud'
                ? '云端转文字：发送时图片像素上传至智谱 OCR（公式/手写更好），确认识别结果后发送'
                : '本地转文字：发送时浏览器内 OCR，原图不出设备；图文混排/手写可能识别有误'}
          </p>
        )}

        {/* 底栏：左侧附件入口，右侧思考强度与发送 */}
        <div className="flex items-center justify-between px-1 pt-1">
          <div className="flex items-center gap-2">
            {/* 附件入口：桌面直开文件选择；触屏展开列表式三选项（file-intake.md §9） */}
            <AttachmentPicker disabled={loading} isCoarsePointer={isCoarsePointer} onFiles={handleFileSelect} />
          </div>

          {/* 思考强度档在停止/发送两分支的 props 完全一致，见上方 effortSelect */}
          {loading ? (
            <div className="flex items-center gap-2">
              {effortSelect}
              <Button
                onClick={onStop}
                variant="destructive"
                className="rounded-full h-8 px-4 text-xs touch:h-11 touch:px-5"
              >
                停止
              </Button>
            </div>
          ) : (
            <div className="flex items-center gap-2">
              {effortSelect}
              <Button
                onClick={() => void handleSend()}
                disabled={!hasPayload || !selectedModel || ocrBusy !== null}
                className="rounded-full h-8 px-4 text-xs touch:h-11 touch:px-5 bg-foreground text-background hover:bg-foreground/90"
              >
                发送
              </Button>
            </div>
          )}
        </div>
      </div>

      {/* 常驻 AI 生成提示：输入框正下方单行小字（纯展示，无 state、不发请求）。
          放输入区之外而不是底栏内：底栏已有附件/思考强度/发送三个控件，
          窄屏再塞文案会被 flex 压成竖排（doc/mobile-ux.md §7 同款教训） */}
      <AiGeneratedNotice />
    </div>
  );
}
