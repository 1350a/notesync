'use client';

/**
 * 诊断页上传区（单题/整卷共用）。
 * 职责分工：文件行状态域见 use-file-rows.ts，行渲染见 file-row.tsx，
 * 两条提交编排（paper/single SSE 消费）在本文件模块层，组件本体只做装配与提交入口。
 */
import { useEffect, useMemo, useRef, useState } from 'react';

import FileRow from './file-row';
import PaperResultPanel from './PaperResultPanel';
import { useFileRows, type Row } from './use-file-rows';
import ModelSelect from '@/components/ModelSelect';
import UploadPrivacyNotice from '@/components/upload/UploadPrivacyNotice';
import { Markdown } from '@/components/ui/markdown';
import { useMediaQuery } from '@/hooks/useMediaQuery';
import { useModels } from '@/hooks/useModels';
import type { DiagnosisResult, PaperViewState } from '@/lib/diagnose/types';
import { getUserId } from '@/lib/client-id';
import { FILE_ACCEPT, FILE_ACCEPT_NO_IMAGE } from '@/lib/intake/detect';
import {
  convertImagesToTexts,
  mergeOcrText,
  resolveImageSendMode,
  type ImageSendMode,
} from '@/lib/ocr/image-handling';
import { useSettingsStore } from '@/store/useSettingsStore';
import { clearPaperReport, loadPaperReport, savePaperReport } from '@/lib/diagnose/paper-cache';
import { filePrivacyDetail } from '@/lib/ui/notices';
import { consumeSse } from '@/lib/sse';

/** 提交载荷（两模式共用；categories 数组首项为主标签，空数组由服务端兜底为 ['origin']） */
interface DiagnosePayload {
  model: string;
  attachments: Array<{
    name: string;
    categories: string[];
    dataUrl?: string;
    text?: string;
    warning?: string;
    ocrEngine?: string;
  }>;
  user?: string;
}

/** 本地 OCR 预转换：纯文本模型走图片转文字路径，失败阻断提交（不静默丢内容）。按行 id 回填，重名文件互不影响 */
async function prepareOcrRows(
  rows: Row[],
  ocrEngine: 'cloud' | 'local',
  onProgress: (p: { done: number; total: number }) => void,
): Promise<Row[] | { failure: string }> {
  onProgress({ done: 0, total: rows.length });
  const ocrResult = await convertImagesToTexts(
    rows.map((row) => row.dataUrl!),
    (done, total) => onProgress({ done, total }),
    ocrEngine
  );
  if (ocrResult.failures.length > 0) {
    // 识别文本是唯一通道：失败阻断提交，由用户决策（doc/browser-local-ocr.md §6.4：
    // 绝不静默丢图片内容、绝不静默切换引擎；旧混合档"只传原图"分支已随混合档下线）
    const names = ocrResult.failures.map((f) => rows[f.index].name).join('、');
    const engineLabel = ocrEngine === 'cloud' ? '云端' : '本地';
    return {
      failure: `${engineLabel}OCR未能识别：${names}（${ocrResult.failures[0].reason}）。可移除该文件或在设置中切换识别引擎后重试。`,
    };
  }
  const textByRow = new Map(
    rows.map((row, i) => [row.id, ocrResult.texts[i] as string | null] as const)
  );
  return rows.map((row) => {
    const ocrText = textByRow.get(row.id);
    if (!ocrText) return row;
    return {
      ...row,
      text: mergeOcrText(row.text, ocrText),
      // 引擎随附件上行（doc/diagnose-file-intake.md §5）：服务端组装标签
      // 据此标「云端OCR/本地OCR」，不再写死「本地」
      ocrEngine,
      // OCR 路径原图不上行（纯文本附件通道），缩略预览仍在本地保留
      dataUrl: undefined,
    };
  });
}

/**
 * 整卷四步流程：消费 paper SSE 逐步驱动视图，返回最终快照供暂存（doc/diagnose-paper.md §8）。
 * 每个事件都推送新快照（onUpdate），保证步骤/分组结论/汇总正文随流渐进渲染。
 */
async function submitPaper(
  res: Response,
  hooks: { onUpdate: (snapshot: PaperViewState) => void; onError: (message: string) => void },
): Promise<PaperViewState> {
  const view: PaperViewState = { steps: [], results: [], summary: '' };
  await consumeSse(res.body!, (event, data) => {
    const p = data as {
      step?: string;
      progress?: string;
      status?: string;
      result?: DiagnosisResult;
      questionNumbers?: string[];
      groupCode?: string;
      delta?: string;
      error?: string;
    };
    if (event === 'paper_step' && p.step) {
      const failed = p.status === 'failed';
      view.steps = [
        ...view.steps,
        { text: p.step, progress: p.progress, status: failed ? 'failed' : undefined },
      ];
      // 服务端终止步骤（如「切题失败」）：整块进度立刻标为已中断，不留「处理中」观感
      if (failed) view.interrupted = true;
      hooks.onUpdate({ ...view });
    } else if (event === 'diagnosis' && p.result) {
      view.results = [
        ...view.results,
        { result: p.result, questionNumbers: p.questionNumbers ?? [], groupCode: p.groupCode ?? '' },
      ];
      hooks.onUpdate({ ...view });
    } else if (event === 'content' && p.delta) {
      view.summary += p.delta;
      hooks.onUpdate({ ...view });
    } else if (event === 'error') {
      // 兜底：即便服务端没发终止步骤，error 也是流程终点，不能继续显示为进行中
      view.interrupted = true;
      hooks.onUpdate({ ...view });
      hooks.onError(p.error ?? '整卷诊断失败');
    }
  });
  return view;
}

export default function UploadArea() {
  const fileRows = useFileRows();
  const { rows, readyRows, blockedCount } = fileRows;
  const [isDragging, setIsDragging] = useState(false);
  const [isSending, setIsSending] = useState(false);
  const [result, setResult] = useState('');
  const [error, setError] = useState('');
  /** 诊断模式：single 单题（对话式组装）/ paper 整卷（四步流程，agent-workflow.md §5） */
  const [mode, setMode] = useState<'single' | 'paper'>('single');
  const [paperView, setPaperView] = useState<PaperViewState | null>(null);
  /** 当前展示的 paperView 是否来自本机暂存恢复（决定「清除暂存」横条显隐，doc/diagnose-paper.md §8） */
  const [restoredReport, setRestoredReport] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);
  /** 移动端相册选图入口（accept=image/* 无 capture，直进照片选择器，doc/file-intake.md §9） */
  const galleryInputRef = useRef<HTMLInputElement>(null);
  /** 移动端快速拍照入口（capture 属性直调系统相机，doc/file-intake.md §9） */
  const cameraInputRef = useRef<HTMLInputElement>(null);
  const isCoarsePointer = useMediaQuery('(pointer: coarse)');

  // 模型清单与聊天页同源（GET /api/models），不再由服务端隐式取首个模型
  const {
    models,
    providers,
    loading: modelsLoading,
    message: modelsMessage,
    error: modelsError,
  } = useModels();
  const [pickedModel, setPickedModel] = useState('');
  // 默认模型记忆：与聊天页共用设置里的 defaultModel（doc/user-settings.md §5）
  const defaultModel = useSettingsStore((s) => s.settings.defaultModel);
  const ocrEngine = useSettingsStore((s) => s.settings.ocr.engine);
  const updateSettings = useSettingsStore((s) => s.update);
  /** OCR 进行中进度（提交阶段）；非 null 时阻断重复提交 */
  const [ocrProgress, setOcrProgress] = useState<{ done: number; total: number } | null>(null);
  /**
   * 移动端附件方式列表（doc/file-intake.md §9）：触屏点上传区就地展开「文件/拍照」
   * 列表（列表式非弹窗）；桌面点上传区直开文件选择，该状态不参与
   */
  const [pickerOpen, setPickerOpen] = useState(false);

  // 派生选中值：用户手选的仍有效则沿用；否则用设置里的默认模型（也须在列表中）；
  // 再回落到首个可用模型（不保留过期模型名）
  const selectedModel = useMemo(() => {
    if (models.length === 0) return '';
    if (pickedModel && models.some((m) => m.name === pickedModel)) return pickedModel;
    if (defaultModel && models.some((m) => m.name === defaultModel)) return defaultModel;
    return models[0].name;
  }, [models, pickedModel, defaultModel]);

  /** 用户手动换模型即视为新的默认偏好，与聊天页共享同一份记忆 */
  const handleModelChange = (model: string) => {
    setPickedModel(model);
    updateSettings({ defaultModel: model });
  };

  const currentModel = models.find((m) => m.name === selectedModel);
  // 图片路径全自动派生（product-vision.md P4，2026-11-14）：多模态直传、其余 OCR 转写。
  // 无当次覆盖与档位控件——UI 只展示派生结果与代价（诚实接线）
  const imageMode: ImageSendMode = resolveImageSendMode(currentModel);

  // 进入页面恢复上次整卷报告（doc/diagnose-paper.md §8）：仅回看，不拦新诊断。
  // 放进微任务：effect 体内同步 setState 会触发级联渲染（react-hooks 规则，同 useChat 信号消费手法）
  useEffect(() => {
    const saved = loadPaperReport();
    if (!saved) return;
    queueMicrotask(() => {
      setPaperView(saved);
      setRestoredReport(true);
    });
  }, []);

  const handleDrop = (e: React.DragEvent) => {
    e.preventDefault();
    setIsDragging(false);
    void fileRows.addFiles(Array.from(e.dataTransfer.files));
  };

  const handleFileSelect = (e: React.ChangeEvent<HTMLInputElement>) => {
    const picked = e.target.files ? Array.from(e.target.files) : [];
    // 清空 input.value，保证同一个文件可以再次选择触发 onChange
    e.target.value = '';
    void fileRows.addFiles(picked);
  };

  /** 上传区入口：桌面直开文件选择；触屏展开列表式三选项（file-intake.md §9） */
  const openPicker = () => {
    if (isCoarsePointer) setPickerOpen((v) => !v);
    else fileInputRef.current?.click();
  };

  /** 提交：把提取结果按四类标签发给诊断端点，服务端负责组装成模型消息。
   *  single → /api/chat（单题对话式）；paper → /api/diagnose-paper（四步整卷流程）。
   *  OCR 模式下图片行先在浏览器本地转文字，再以纯文本附件上行（原图不出设备） */
  const handleSubmit = async () => {
    if (readyRows.length === 0 || isSending || !selectedModel || ocrProgress) return;
    setIsSending(true);
    setResult('');
    setError('');
    setPaperView(null);
    setRestoredReport(false);

    try {
      const imageRows = readyRows.filter((row) => row.dataUrl);
      // OCR 转写路径（引擎由 ocr.engine 决定，doc/cloud-ocr.md §6）：仅纯文本模型走到这里，
      // 多模态模型直传原图不经过转写（product-vision.md P4 自动路由）
      let preparedRows = readyRows;
      if (imageMode === 'ocr-text' && imageRows.length > 0) {
        const ocr = await prepareOcrRows(imageRows, ocrEngine, setOcrProgress);
        setOcrProgress(null);
        if ('failure' in ocr) {
          setError(ocr.failure);
          return;
        }
        preparedRows = ocr;
      }

      const payload: DiagnosePayload = {
        model: selectedModel,
        attachments: preparedRows.map((row) => ({
          name: row.name,
          // 多标签契约：数组上行，首项为主标签；空数组由服务端兜底为 ['origin']
          categories: row.categories,
          dataUrl: row.dataUrl,
          text: row.text,
          warning: row.warning,
          ocrEngine: row.ocrEngine,
        })),
        user: getUserId() || undefined,
      };

      if (mode === 'paper') {
        const res = await fetch('/api/diagnose-paper', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        });
        if (!res.ok) throw new Error(`请求失败（HTTP ${res.status}）`);
        const view = await submitPaper(res, { onUpdate: setPaperView, onError: setError });
        // 整卷结束即暂存最终快照（含部分失败的中途态）：刷新/跳走后可回看（doc/diagnose-paper.md §8）
        savePaperReport(view);
        return;
      }

      const res = await fetch('/api/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      if (!res.ok) throw new Error(`请求失败（HTTP ${res.status}）`);

      await consumeSse(res.body!, (event, data) => {
        const p = data as { delta?: string; error?: string };
        if (event === 'content' && p.delta) {
          setResult((prev) => prev + p.delta!);
        } else if (event === 'error') {
          setError(p.error ?? '诊断请求失败');
        }
      });
      setResult((prev) => prev || '服务端未返回任何内容，请检查模型配置或稍后重试。');
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setIsSending(false);
    }
  };

  return (
    <div className="w-full max-w-3xl mx-auto space-y-6">
      {/* 诊断模式：单题对话式 / 整卷四步流程（agent-workflow.md §5） */}
      <div
        className="flex items-center overflow-hidden rounded-xl border border-border bg-card text-sm shadow-sm w-fit"
        role="group"
        aria-label="诊断模式"
      >
        <button
          type="button"
          disabled={isSending}
          onClick={() => setMode('single')}
          className={`px-4 py-2 transition-colors disabled:cursor-not-allowed disabled:opacity-60 touch:px-5 touch:py-2.5 ${
            mode === 'single' ? 'bg-primary font-medium text-primary-foreground' : 'text-muted-foreground hover:bg-muted'
          }`}
          title="单题：逐题对话式诊断，支持追问与分级提示"
        >
          单题诊断
        </button>
        <button
          type="button"
          disabled={isSending}
          onClick={() => setMode('paper')}
          className={`px-4 py-2 transition-colors disabled:cursor-not-allowed disabled:opacity-60 touch:px-5 touch:py-2.5 ${
            mode === 'paper' ? 'bg-primary font-medium text-primary-foreground' : 'text-muted-foreground hover:bg-muted'
          }`}
          title="整卷：切题 → 分类 → 同类共享诊断 → 汇总（同类题只诊断一次，省 token）"
        >
          整卷诊断
        </button>
      </div>

      {/* 诊断模型：真实清单来自 GET /api/models，选中值随请求上行。
          窄屏（<md）纵向堆叠，标签 / 下拉 / 图片方式各占整行：
          此前三者挤在同一弹性行里，图片方式的容器被压到 6~19px 宽，
          长文案逐字竖排、按钮组被 overflow-hidden 裁掉（doc/mobile-ux.md §7）。 */}
      <div className="flex flex-col gap-3 bg-card px-4 py-3 rounded-2xl shadow-sm border border-border md:flex-row md:flex-wrap md:items-center">
        <span className="text-sm font-medium text-foreground md:shrink-0">诊断模型</span>
        <ModelSelect
          models={models}
          providers={providers}
          selectedModel={selectedModel}
          onModelChange={handleModelChange}
          loading={modelsLoading}
          disabled={isSending}
          emptyHint={modelsError ?? modelsMessage}
          className="w-full border border-border touch:min-h-11 touch:text-base md:w-auto md:max-w-[280px]"
        />
        {models.length === 0 ? (
          <span
            className="w-full break-words text-xs text-destructive md:min-w-0 md:flex-1"
            title={modelsError ?? modelsMessage}
          >
            {modelsError ?? modelsMessage ?? '暂无可选模型'}
          </span>
        ) : (
          // 图片路径全自动派生（product-vision.md P4，2026-11-14）：无档位控件，
          // 只展示派生结果。P4 约束①：外发代价写在发送处（触屏无 hover）
          <span
            className={`w-full break-words text-xs md:min-w-0 md:flex-1 ${
              imageMode === 'direct' || ocrEngine === 'cloud' ? 'text-amber-600' : 'text-muted-foreground'
            }`}
          >
            {imageMode === 'direct'
              ? '多模态：图片原图将上传至模型服务商'
              : ocrEngine === 'cloud'
                ? '云端转文字：提交时图片像素上传至智谱 OCR（glm-ocr）转写后发送，公式/手写识别更好'
                : '本地转文字：提交时图片在浏览器内 OCR 转文字后发送（原图不出设备）；图文混排/手写可能识别有误'}
          </span>
        )}
      </div>

      {/* 上传区：桌面点按直开文件选择；触屏展开列表式三选项（file-intake.md §9）。
          文件项 accept 不含 image/*（避免系统来源选择层），桌面统一为全量白名单（§9） */}
      <div
        onDragOver={(e) => {
          e.preventDefault();
          setIsDragging(true);
        }}
        onDragLeave={() => setIsDragging(false)}
        onDrop={handleDrop}
        onClick={openPicker}
        className={`relative flex flex-col items-center justify-center p-6 md:p-12 border-2 border-dashed rounded-2xl cursor-pointer transition-colors ${
          isDragging ? 'border-primary bg-accent' : 'border-border bg-card hover:bg-muted'
        }`}
      >
        <input
          type="file"
          accept={isCoarsePointer ? FILE_ACCEPT_NO_IMAGE : FILE_ACCEPT}
          multiple
          className="hidden"
          ref={fileInputRef}
          onChange={handleFileSelect}
        />
        <input
          type="file"
          accept="image/*"
          multiple
          className="hidden"
          ref={galleryInputRef}
          onChange={handleFileSelect}
        />
        <input
          type="file"
          accept="image/*"
          capture="environment"
          className="hidden"
          ref={cameraInputRef}
          onChange={handleFileSelect}
        />
        <div className="text-4xl mb-4">📁</div>
        <p className="text-lg font-medium text-foreground">点击或拖拽文件到这里</p>
        <p className="text-sm text-muted-foreground mt-2">
          支持图片 / PDF / 纯文本 / Word / PPT / Excel（仅旧版 .doc 需上传服务器解析）
        </p>
        {/*
          上传前隐私提醒（区域常驻，不用弹窗打断）：把「什么会被上传、本站是否留存、
          怎么关掉」三点写在这里，用户在选择文件之前就能看到。
          图片行随「模型能力 × OCR 引擎」派生（云端 OCR / 原图直传 / 本地识别各不相同）。
        */}
        <div className="mt-3 w-full max-w-xl space-y-1 text-left">
          <UploadPrivacyNotice mode={imageMode} engine={ocrEngine} variant="detail" />
          <p className="px-2 text-xs leading-snug text-muted-foreground">
            {filePrivacyDetail(rows.some((row) => row.kind === 'doc') ? 'doc' : 'other')}
          </p>
        </div>
        {pickerOpen && (
          <>
            {/* 透明点击层：点列表外任意处收起（stopPropagation 防止冒泡回上传区重新展开） */}
            <div
              className="fixed inset-0 z-0"
              onClick={(e) => {
                e.stopPropagation();
                setPickerOpen(false);
              }}
            />
            <div
              role="menu"
              aria-label="选择上传方式"
              className="absolute bottom-6 left-1/2 z-10 w-44 -translate-x-1/2 overflow-hidden rounded-xl border border-border bg-background py-1 shadow-lg"
            >
              <button
                type="button"
                role="menuitem"
                onClick={(e) => {
                  e.stopPropagation();
                  setPickerOpen(false);
                  fileInputRef.current?.click();
                }}
                className="flex w-full items-center gap-2 px-3 py-2.5 text-sm text-foreground hover:bg-muted touch:py-3"
              >
                <span aria-hidden>📄</span> 选择文件
              </button>
              <button
                type="button"
                role="menuitem"
                onClick={(e) => {
                  e.stopPropagation();
                  setPickerOpen(false);
                  galleryInputRef.current?.click();
                }}
                className="flex w-full items-center gap-2 px-3 py-2.5 text-sm text-foreground hover:bg-muted touch:py-3"
              >
                <span aria-hidden>🖼️</span> 从相册选择
              </button>
              <button
                type="button"
                role="menuitem"
                onClick={(e) => {
                  e.stopPropagation();
                  setPickerOpen(false);
                  cameraInputRef.current?.click();
                }}
                className="flex w-full items-center gap-2 px-3 py-2.5 text-sm text-foreground hover:bg-muted touch:py-3"
              >
                <span aria-hidden>📷</span> 拍照
              </button>
            </div>
          </>
        )}
      </div>

      {rows.length > 0 && (
        <div className="bg-card p-6 rounded-2xl shadow-sm border border-border space-y-4">
          <h3 className="font-semibold text-foreground">已上传文件 ({rows.length})</h3>

          <div className="space-y-3">
            {rows.map((row) => (
              <FileRow
                key={row.id}
                row={row}
                imageMode={imageMode}
                ocrEngine={ocrEngine}
                tagPickerOpen={fileRows.tagPickerRowId === row.id}
                onToggleTagPicker={() =>
                  fileRows.setTagPickerRowId((prev) => (prev === row.id ? null : row.id))
                }
                onAddCategory={(category) => fileRows.addCategory(row.id, category)}
                onRemoveCategory={(category) => fileRows.removeCategory(row.id, category)}
                onRemove={() => fileRows.removeRow(row.id)}
              />
            ))}
          </div>

          {blockedCount > 0 && (
            <p className="text-xs text-amber-600 dark:text-amber-400">
              有 {blockedCount} 个文件不会被发送（类型不支持或未提取到内容）
            </p>
          )}

          <button
            onClick={() => void handleSubmit()}
            disabled={readyRows.length === 0 || isSending || !selectedModel || ocrProgress !== null}
            className="w-full py-4 mt-4 bg-primary text-primary-foreground font-semibold rounded-xl hover:bg-primary/90 transition-colors shadow-sm disabled:bg-muted disabled:text-muted-foreground disabled:cursor-not-allowed"
          >
            {ocrProgress
              ? `${ocrEngine === 'cloud' ? '云端OCR识别中' : '本地OCR识别中'} ${ocrProgress.done}/${ocrProgress.total}…`
              : isSending
                ? mode === 'paper'
                  ? '整卷处理中…'
                  : '正在诊断…'
                : mode === 'paper'
                  ? `开始整卷诊断（${readyRows.length} 个文件）`
                  : `开始诊断（${readyRows.length} 个文件）`}
          </button>
          {readyRows.length === 0 && (
            <p className="text-xs text-muted-foreground">至少需要 1 个已成功提取内容的文件才能开始诊断</p>
          )}
          {readyRows.length > 0 && !selectedModel && (
            <p className="text-xs text-destructive">
              没有可用模型，无法开始诊断：请在 .env.local 配置任一 Provider（DEEPSEEK_API_KEY /
              ZHIPU_API_KEY / CUSTOM_API_KEY+BASE_URL）后重启服务。
            </p>
          )}
        </div>
      )}

      {error && (
        <div className="bg-card p-6 rounded-2xl shadow-sm border border-border">
          <p className="text-sm text-destructive whitespace-pre-wrap">{error}</p>
        </div>
      )}

      {restoredReport && paperView && (
        <div className="flex items-center gap-3 rounded-xl border border-border bg-muted/40 px-3 py-2 text-xs text-muted-foreground">
          <span className="flex-1">已恢复上次整卷诊断报告（仅保存在本机浏览器，不上传）</span>
          <button
            type="button"
            onClick={() => {
              clearPaperReport();
              setPaperView(null);
              setRestoredReport(false);
            }}
            className="shrink-0 font-medium text-foreground underline underline-offset-2 hover:opacity-80"
          >
            清除暂存
          </button>
        </div>
      )}

      {paperView && paperView.steps.length > 0 && <PaperResultPanel view={paperView} />}

      {!paperView && result && (
        <div className="bg-card p-6 rounded-2xl shadow-sm border border-border">
          <h3 className="font-semibold text-foreground mb-3">诊断结果</h3>
          {/* 此前是 <pre> 直出，模型输出的 **加粗**、公式等标记原样漏出；与 ChatList 同管线渲染 */}
          <div className="markdown-body text-sm text-foreground">
            <Markdown>{result}</Markdown>
          </div>
        </div>
      )}
    </div>
  );
}
