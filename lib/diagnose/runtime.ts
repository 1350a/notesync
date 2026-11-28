/**
 * 诊断模式请求侧运行时（服务端）
 *
 * 职责：payload 严格解析、客户端事件应用、证据构建与结果组装。
 * 提交严格解析在 submission-parse.ts；响应后重试与状态推进编排（finalizeDiagnosis）
 * 在 finalize.ts；route 只做校验与委托，编排逻辑全部收在本目录。
 *
 * 设计口径：
 * - 上下文由客户端持久回传（服务端无会话），解析从严——脏数据一律回落初始 intake，不抛错；
 * - 事件白名单：只有「模型调用前就能确定」的事件允许客户端上报（clarify_done/hint_descend/mastered/user_stop），
 *   intake_done/diagnosis_done/output_done 由服务端在响应后自行推导，客户端不得伪造；
 * - completeness 分两套链路（不做 OR 合并）：请求带 attachments（/diagnose 页）以服务端附件推导为准——
 *   附件是机器可验证的硬证据；无 attachments（聊天页贴图/打字）以模型在 intake 提交的判定为准，
 *   服务端严格校验后采纳——模型是此时唯一看得到材料的证据来源。
 */
import { attachmentCategories } from './category-tags.ts';
import { deriveCompleteness } from './completeness.ts';
import { createInitialContext, transition } from './state-machine.ts';
import { findStrategyCard, STRATEGY_VERSION } from './strategies.ts';
import type {
  DiagnoseAttachment,
  DiagnoseContext,
  DiagnoseRequestEvent,
  DiagnoseState,
  DiagnosisCompleteness,
  DiagnosisResult,
} from './types.ts';
import type { ParsedSubmission } from './submission-parse.ts';
import { verifyAnswerEquivalence } from './verify.ts';

const STATES = new Set<DiagnoseState>(['intake', 'clarify', 'diagnose', 'explain', 'L1_only', 'reject', 'done']);

/** 追问预算上限（与 transition 的状态机口径一致） */
export const MAX_CLARIFY_USED = 2;

/** 追问次数钳位：非有限数按 0、负数按 0、超预算按上限，不做整单拒绝 */
function normalizeClarifyUsed(raw: unknown): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return 0;
  const int = Math.trunc(raw);
  if (int < 0) return 0;
  return Math.min(int, MAX_CLARIFY_USED);
}

/** 提示级别钳位：非法值一律回到第 1 级（讲解从最低级起，不会跳级把答案漏出去） */
function normalizeHintLevel(raw: unknown): 1 | 2 | 3 {
  if (raw === 2) return 2;
  if (raw === 3) return 3;
  return 1;
}

/**
 * 客户端回传上下文解析：字段级宽容，只有「根本不是对象」才判非诊断模式。
 *
 * 旧实现是「任一字段非法 → null」，调用方据此回落初始 intake 重新收题。实测这是
 * 最伤的误伤形态：讲解阶段只要 clarifyUsed 或 hintLevel 带一个脏值（旧本地快照、
 * 客户端未校验就上行），整条上下文被丢弃，用户明明在问第 3 级提示，却收到一句
 * 「请把题目发我」。
 *
 * 现在单字段脏值只降级该字段并留日志，其余字段照常使用——宁可带着保守默认值继续，
 * 也不把整轮对话打断。真正的脏数据（非对象）仍然拒绝。
 */
export function parseDiagnoseContext(raw: unknown): DiagnoseContext | null {
  if (!raw || typeof raw !== 'object') return null;
  const record = raw as Record<string, unknown>;

  if (record.subject !== 'math') {
    // v1 仅数学；未知学科按 math 继续跑，但留痕便于定位客户端串数据
    console.warn(`[diagnose] 上下文学科非预期（${String(record.subject)}），按 math 继续`);
  }

  const state: DiagnoseState =
    typeof record.state === 'string' && STATES.has(record.state as DiagnoseState)
      ? (record.state as DiagnoseState)
      : 'intake';
  if (state !== record.state) {
    console.warn(`[diagnose] 上下文状态非法（${String(record.state)}），回落 intake`);
  }

  const clarifyUsed = normalizeClarifyUsed(record.clarifyUsed);
  if (clarifyUsed !== record.clarifyUsed) {
    console.warn(
      `[diagnose] clarifyUsed 非法（${String(record.clarifyUsed)}），钳位为 ${clarifyUsed}`,
    );
  }

  const hintLevel = normalizeHintLevel(record.hintLevel);
  if (hintLevel !== record.hintLevel) {
    console.warn(`[diagnose] hintLevel 非法（${String(record.hintLevel)}），钳位为 ${hintLevel}`);
  }

  return { subject: 'math', state, clarifyUsed, hintLevel };
}

/** 客户端事件严格解析：白名单外一律 null（不报错，按未携带处理） */
export function parseDiagnoseEvent(raw: unknown): DiagnoseRequestEvent | null {
  if (!raw || typeof raw !== 'object') return null;
  const record = raw as Record<string, unknown>;
  switch (record.type) {
    case 'clarify_done':
      if (typeof record.hasAnswer !== 'boolean' || typeof record.refused !== 'boolean') return null;
      return { type: 'clarify_done', hasAnswer: record.hasAnswer, refused: record.refused };
    case 'hint_descend':
    case 'mastered':
    case 'user_stop':
      return { type: record.type };
    default:
      return null;
  }
}

/** 一次诊断会话快照：payload 解析 + 客户端事件应用后的本轮入口状态 */
export interface DiagnoseSession {
  context: DiagnoseContext;
  completeness: DiagnosisCompleteness;
}

/**
 * 解析请求体 diagnose 字段并应用客户端事件。
 * 返回 null 表示本请求不在诊断模式（普通聊天）；payload 是对象即算激活，
 * 上下文脏数据回落初始 intake（重新收题比带着伪造状态跑更安全）。
 */
export function resolveDiagnoseSession(payloadRaw: unknown, attachments: DiagnoseAttachment[]): DiagnoseSession | null {
  if (!payloadRaw || typeof payloadRaw !== 'object') return null;
  const record = payloadRaw as Record<string, unknown>;
  let context = parseDiagnoseContext(record.context) ?? createInitialContext();

  const event = parseDiagnoseEvent(record.event);
  if (event) {
    const outcome = transition(context, event);
    if (outcome.accepted) {
      context = outcome.context;
    } else {
      // 事件与状态不匹配（如 done 后还发 mastered）：忽略，按当前状态继续
      console.warn(`[diagnose] 忽略与状态 ${context.state} 不匹配的客户端事件 ${event.type}`);
    }
  }
  return { context, completeness: deriveCompleteness(attachments) };
}

/**
 * mathjs 机械判定证据文本：仅当 wrong 与 correct 两类附件都有正文时生成。
 * unverifiable 不注入（无信息量的证据只会稀释提示词）；文案按理念 3 标注来源与冲突处理口径。
 * 多标签口径：标签集合含 wrong / correct 即可入选；仍按「取首份」处理（与多标签引入前一致），
 * 因为机械判定只能比对一对答案，多份时先到先得，其余交由模型阅读。
 */
export function buildVerifyEvidence(attachments: DiagnoseAttachment[]): string {
  const wrong = attachments
    .find((item) => attachmentCategories(item).includes('wrong') && item.text?.trim())
    ?.text?.trim();
  const correct = attachments
    .find((item) => attachmentCategories(item).includes('correct') && item.text?.trim())
    ?.text?.trim();
  if (!wrong || !correct) return '';
  const verdict = verifyAnswerEquivalence(wrong, correct);
  if (verdict.verdict === 'unverifiable') return '';
  const verdictText = verdict.verdict === 'equivalent' ? '两个答案等价' : '两个答案不等';
  const unitNote = verdict.unitMismatch ? '；数值等价但单位表述不同，注意单位类错因' : '';
  return `【机械判定参考】学生作答「${wrong}」与所给正确答案「${correct}」的确定性比对结果：${verdictText}${unitNote}。（来源：mathjs 机械判定，仅供参考；与学生自述冲突时以学生原值为准，先回显确认再裁量）`;
}

/**
 * 组装最终 DiagnosisResult：completeness 由调用方按链路判别后传入，策略卡按 code 直查注入（模型不产卡）。
 */
export function buildDiagnosisResult(parsed: ParsedSubmission, completeness: DiagnosisCompleteness): DiagnosisResult {
  return {
    subject: 'math',
    level: parsed.level,
    completeness,
    knowledgePoints: parsed.knowledgePoints,
    errorCause: parsed.level === 'L2' ? parsed.errorCause : null,
    secondaryErrorCause: parsed.level === 'L2' ? parsed.secondaryErrorCause : undefined,
    strategy: parsed.level === 'L2' && parsed.errorCause ? findStrategyCard(parsed.errorCause.code) : null,
    hints: parsed.hints,
    notes: parsed.notes,
    strategyVersion: STRATEGY_VERSION,
  };
}
