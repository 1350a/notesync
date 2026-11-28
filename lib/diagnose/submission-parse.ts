/**
 * submit_diagnosis 提交的严格解析（自 runtime.ts 拆出的独立契约）。
 *
 * 本模块被 /api/chat 诊断链路（finalize）与整卷诊断（paper route / mock）共同消费，
 * 是「模型提交 → 结构化结果」的唯一入口：任一硬字段非法整体拒绝，不静默降级——
 * route 会以重试提示让模型补交。
 */
import { isKnownErrorCode } from './error-causes.ts';
import type {
  DiagnosisCompleteness,
  ErrorCauseRef,
  HintStep,
} from './types.ts';

/** 模型提交经严格校验后的形态 */
export interface ParsedSubmission {
  isMath: boolean;
  level: 'L1' | 'L2';
  knowledgePoints: string[];
  errorCause: ErrorCauseRef | null;
  secondaryErrorCause?: ErrorCauseRef;
  hints: HintStep[];
  notes?: string;
  /** 完整度判定（聊天链路的推进依据）；缺省表示模型未提供（回落实测基线） */
  completeness?: DiagnosisCompleteness;
}

export type SubmissionParseResult = { ok: true; value: ParsedSubmission } | { ok: false; reason: string };

/** 单条知识点 / 备注 / 提示的长度上限，防模型倾倒长文 */
const MAX_FIELD_CHARS = 200;

/**
 * 判定「只有空 code 的对象」——空壳错因归一。
 *
 * 动机：errorCause 在 schema 里是对象，模型在 L1（本不该带错因）时倾向于凑一个
 * `{code: null, confidence: null}` 而不是干脆不传；若直接交给 parseCauseRef，会被判成
 * 「code 不在枚举表」，让整个 L1 提交被拒、白白多花一轮重试。
 * 这里只清空壳，不做放宽：code 有值（哪怕写错字）或 confidence 是有效数值，一律照常
 * 进入 parseCauseRef 严格校验并如实拒绝。
 *
 * 空壳判定：code 为 null / undefined / 去空格后空串，且 confidence 不是 0~1 的有限数值。
 */
function isEmptyCauseRef(raw: unknown): boolean {
  if (!raw || typeof raw !== 'object') return false; // 非对象交给 parseCauseRef 报「错因不是对象」
  const record = raw as Record<string, unknown>;
  const code = record.code;
  const hasCode = typeof code === 'string' ? code.trim().length > 0 : code !== null && code !== undefined;
  if (hasCode) return false;
  const confidence = record.confidence;
  const hasConfidence =
    typeof confidence === 'number' && Number.isFinite(confidence) && confidence >= 0 && confidence <= 1;
  return !hasConfidence;
}

function parseCauseRef(raw: unknown): ErrorCauseRef | { error: string } {
  if (!raw || typeof raw !== 'object') return { error: '错因不是对象' };
  const record = raw as Record<string, unknown>;
  if (typeof record.code !== 'string' || !isKnownErrorCode(record.code)) {
    return { error: `错因 code「${String(record.code)}」不在枚举表` };
  }
  const confidence = record.confidence;
  if (typeof confidence !== 'number' || !Number.isFinite(confidence) || confidence < 0 || confidence > 1) {
    return { error: 'confidence 不是 0~1 的数值' };
  }
  return { code: record.code, confidence: Math.round(confidence * 100) / 100 };
}

/** 提交严格解析：任一硬字段非法整体拒绝（route 会以重试提示让模型补交），不静默降级 */
export function parseSubmission(raw: unknown): SubmissionParseResult {
  if (!raw || typeof raw !== 'object') return { ok: false, reason: '提交不是对象' };
  const record = raw as Record<string, unknown>;

  const level = record.level;
  if (level !== 'L1' && level !== 'L2') return { ok: false, reason: 'level 必须是 L1 或 L2' };

  if (!Array.isArray(record.knowledgePoints) || record.knowledgePoints.length === 0) {
    return { ok: false, reason: 'knowledgePoints 缺失' };
  }
  const knowledgePoints = record.knowledgePoints
    .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
    .map((item) => item.trim().slice(0, MAX_FIELD_CHARS))
    .slice(0, 3);

  // 空壳错因（模型在 L1 传的 {code: null, confidence: null}）视同 null：先归一，真有值才严格校验
  let errorCause: ErrorCauseRef | null = null;
  if (record.errorCause != null && !isEmptyCauseRef(record.errorCause)) {
    const parsed = parseCauseRef(record.errorCause);
    if ('error' in parsed) return { ok: false, reason: `主错因非法：${parsed.error}` };
    errorCause = parsed;
  }
  if (level === 'L2' && !errorCause) {
    return { ok: false, reason: 'L2 提交必须带主错因 errorCause' };
  }
  if (level === 'L1' && errorCause) {
    return { ok: false, reason: 'L1 提交不得带 errorCause（不硬编错因）' };
  }

  // 次错因同一口径：空壳视同未提供
  let secondaryErrorCause: ErrorCauseRef | undefined;
  if (record.secondaryErrorCause != null && !isEmptyCauseRef(record.secondaryErrorCause)) {
    const parsed = parseCauseRef(record.secondaryErrorCause);
    if ('error' in parsed) return { ok: false, reason: `次错因非法：${parsed.error}` };
    secondaryErrorCause = parsed;
  }

  const hints: HintStep[] = [];
  if (Array.isArray(record.hints)) {
    for (const item of record.hints.slice(0, 3)) {
      if (!item || typeof item !== 'object') continue;
      const hint = item as Record<string, unknown>;
      if ((hint.level !== 1 && hint.level !== 2 && hint.level !== 3) || typeof hint.content !== 'string' || !hint.content.trim()) {
        return { ok: false, reason: 'hints 条目必须是 {level: 1|2|3, content}' };
      }
      hints.push({ level: hint.level, content: hint.content.trim().slice(0, MAX_FIELD_CHARS) });
    }
  }
  // L1 是题目画像，提示阶梯属 explain 态逐级产出：L1 自带 hints 会一次性把三级提示摆到卡片上
  if (level === 'L1' && hints.length > 0) {
    return { ok: false, reason: 'L1 提交不得带 hints（提示阶梯由讲解阶段逐级给出）' };
  }

  const notes = typeof record.notes === 'string' && record.notes.trim() ? record.notes.trim().slice(0, MAX_FIELD_CHARS) : undefined;
  const isMath = record.isMath === false ? false : true; // 缺省按数学处理；reject 靠 intake 阶段显式传 false

  // completeness 可选：缺省=模型未提供（调用方回落实测基线）；给了就必须四布尔齐全，脏数据整体拒绝
  let completeness: DiagnosisCompleteness | undefined;
  if (record.completeness != null) {
    const c = record.completeness as Record<string, unknown>;
    const isBool = (v: unknown) => typeof v === 'boolean';
    if (
      !c ||
      !isBool(c.hasProblem) ||
      !isBool(c.hasStudentAnswer) ||
      !isBool(c.hasCorrectAnswer) ||
      !isBool(c.hasAnalysis)
    ) {
      return { ok: false, reason: 'completeness 必须含四个布尔字段（hasProblem/hasStudentAnswer/hasCorrectAnswer/hasAnalysis）' };
    }
    completeness = {
      hasProblem: c.hasProblem,
      hasStudentAnswer: c.hasStudentAnswer,
      hasCorrectAnswer: c.hasCorrectAnswer,
      hasAnalysis: c.hasAnalysis,
    };
  }

  return {
    ok: true,
    value: { isMath, level, knowledgePoints, errorCause, secondaryErrorCause, hints, notes, completeness },
  };
}
