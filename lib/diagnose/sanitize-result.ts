/**
 * 诊断结论（DiagnosisResult）的落库清洗（自 lib/history/sanitize.ts 迁出）。
 *
 * 这是 diagnose 域的 schema 知识（错因枚举、策略卡、提示阶梯），属于诊断契约的
 * 落库侧；history 只消费这里的 sanitizeDiagnosis，不再自己持有领域判型规则。
 * 清洗口径与 history 侧一致：尽力保留 + 逐字段回落，脏数据降级不抛错。
 */
import { isKnownErrorCode } from './error-causes.ts';
import type { DiagnosisResult, ErrorCauseRef, HintStep, StrategyCard } from './types.ts';
import {
  asRecord,
  MAX_LABEL_CHARS,
  sanitizeStringList,
  sanitizeText,
} from '../history/sanitize-text.ts';

/** 结构化字段的清洗上限（落库数据可能被改坏，只保留 UI 真会渲染的部分） */
const MAX_KNOWLEDGE_POINTS = 3;
const MAX_KNOWLEDGE_CHARS = 40;
const MAX_HINTS = 3;
const MAX_HINT_CHARS = 300;
const MAX_STRATEGY_STEPS = 6;
const MAX_STRATEGY_STEP_CHARS = 200;
const MAX_NOTE_CHARS = 200;

/** 清洗错因引用：code 必须落在 14 条枚举内，confidence 收敛到 0~1 */
function sanitizeErrorCause(raw: unknown): ErrorCauseRef | null {
  const record = asRecord(raw);
  if (!record) return null;
  const code = typeof record.code === 'string' ? record.code : '';
  if (!isKnownErrorCode(code)) return null;
  const confidence =
    typeof record.confidence === 'number' && Number.isFinite(record.confidence)
      ? Math.min(1, Math.max(0, record.confidence))
      : 0;
  return { code, confidence };
}

/** 清洗策略卡：errorCode 必须合法，id 与非空 steps 缺一即视为无效（卡片无法渲染） */
function sanitizeStrategyCard(raw: unknown): StrategyCard | null {
  const record = asRecord(raw);
  if (!record) return null;
  const errorCode = typeof record.errorCode === 'string' ? record.errorCode : '';
  if (!isKnownErrorCode(errorCode)) return null;
  const id = sanitizeText(record.id, MAX_LABEL_CHARS).trim();
  const steps = sanitizeStringList(record.steps, MAX_STRATEGY_STEPS, MAX_STRATEGY_STEP_CHARS);
  if (!id || steps.length === 0) return null;
  return {
    errorCode,
    id,
    steps,
    subject: 'math',
    version:
      typeof record.version === 'number' && Number.isFinite(record.version) ? record.version : 1,
  };
}

/** 清洗提示阶梯：level 只接受 1/2/3，content 非空的才保留 */
function sanitizeHints(raw: unknown): HintStep[] {
  if (!Array.isArray(raw)) return [];
  const out: HintStep[] = [];
  for (const item of raw.slice(0, MAX_HINTS)) {
    const record = asRecord(item);
    if (!record) continue;
    const level = record.level;
    if (level !== 1 && level !== 2 && level !== 3) continue;
    const content = sanitizeText(record.content, MAX_HINT_CHARS).trim();
    if (!content) continue;
    out.push({ level, content });
  }
  return out;
}

/** 清洗诊断结论：level 非法整条丢弃，其余字段逐项回落（DiagnosisCard 只渲染已知形状） */
export function sanitizeDiagnosis(raw: unknown): DiagnosisResult | undefined {
  const record = asRecord(raw);
  if (!record) return undefined;
  const level = record.level === 'L1' || record.level === 'L2' ? record.level : null;
  if (!level) return undefined;
  const completeness = asRecord(record.completeness) ?? {};
  const diagnosis: DiagnosisResult = {
    subject: 'math',
    level,
    completeness: {
      hasProblem: completeness.hasProblem === true,
      hasStudentAnswer: completeness.hasStudentAnswer === true,
      hasCorrectAnswer: completeness.hasCorrectAnswer === true,
      hasAnalysis: completeness.hasAnalysis === true,
    },
    knowledgePoints: sanitizeStringList(
      record.knowledgePoints,
      MAX_KNOWLEDGE_POINTS,
      MAX_KNOWLEDGE_CHARS
    ),
    errorCause: sanitizeErrorCause(record.errorCause),
    strategy: sanitizeStrategyCard(record.strategy),
    hints: sanitizeHints(record.hints),
    strategyVersion:
      typeof record.strategyVersion === 'number' && Number.isFinite(record.strategyVersion)
        ? record.strategyVersion
        : 1,
  };
  const secondary = sanitizeErrorCause(record.secondaryErrorCause);
  if (secondary) diagnosis.secondaryErrorCause = secondary;
  const notes = sanitizeText(record.notes, MAX_NOTE_CHARS).trim();
  if (notes) diagnosis.notes = notes;
  return diagnosis;
}
