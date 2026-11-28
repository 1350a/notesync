/**
 * 诊断响应后编排（自 runtime.ts 拆出）：提交补交重试 → guard 引用判据（含一次重试）
 * → 组装结果 → 状态推进。route 只转发事件，这里决定「发哪些推导事件、要不要重试」。
 *
 * 任何失败都不抛错：诊断是增益路径，坏结果宁可不给（diagnosis=null）也不给假错因。
 */
import type { ProviderMessage } from '../provider/types.ts';
import { attachmentCategories } from './category-tags.ts';
import { checkAnswerQuote } from './guard.ts';
import { GUARD_RETRY_PROMPT, SUBMISSION_RETRY_PROMPT } from './prompts.ts';
import type { DiagnoseAttachment, DiagnoseContext, DiagnosisCompleteness, DiagnosisResult } from './types.ts';
import { transition } from './state-machine.ts';
import { buildDiagnosisResult } from './runtime.ts';
import {
  parseSubmission,
  type ParsedSubmission,
} from './submission-parse.ts';

/** 主错因置信度达标线（A 级假设，实测可调） */
export const CONFIDENCE_THRESHOLD = 0.7;

/** 完整度日志口径：P/W/C/A 依次对应 problem / studentAnswer / correctAnswer / analysis */
function formatCompleteness(c: DiagnosisCompleteness): string {
  const bit = (v: boolean) => (v ? '1' : '0');
  return `${bit(c.hasProblem)}${bit(c.hasStudentAnswer)}${bit(c.hasCorrectAnswer)}${bit(c.hasAnalysis)}`;
}

/**
 * 完整度两套链路判别（runtime.ts 文件头设计口径）：
 * 附件链路（/diagnose 页）以服务端附件推导为准；聊天链路采纳模型判定，缺省回落实测基线。
 */
function resolveCompleteness(
  attachments: DiagnoseAttachment[],
  parsed: ParsedSubmission,
  baseline: DiagnosisCompleteness,
): DiagnosisCompleteness {
  if (attachments.length > 0) return baseline;
  return parsed.completeness ?? baseline;
}

/** 学生作答来源集合：wrong 类附件正文 + 最新一条用户文字（guard 判据的比对基准） */
export function collectStudentSources(attachments: DiagnoseAttachment[], lastUserText: string): string[] {
  // 多标签：只要该附件的任一标签命中 wrong 就算作答来源（不再只认单一 category）
  const sources = attachments
    .filter((item) => attachmentCategories(item).includes('wrong') && item.text && item.text.trim())
    .map((item) => (item.text as string).trim());
  const typed = lastUserText.trim();
  if (typed) sources.push(typed);
  return sources;
}

export type DiagnosisOutcome = 'confident' | 'low_confidence' | 'guard_failed' | 'l1_fallback';

/** L2 提交的出口三态 + 模型自行降级 L1 的第四态 */
export function resolveOutcome(parsed: ParsedSubmission, guardPassed: boolean): DiagnosisOutcome {
  if (parsed.level === 'L1') return 'l1_fallback';
  if (!guardPassed) return 'guard_failed';
  return (parsed.errorCause?.confidence ?? 0) >= CONFIDENCE_THRESHOLD ? 'confident' : 'low_confidence';
}

/**
 * 响应后推进状态机（服务端推导事件的唯一入口）。
 * 各状态的迁移语义见 state-machine.ts；这里决定「发哪些推导事件」：
 * - intake：按 isMath/hasProblem 定 clarify 或 reject；已有作答时快进 diagnose（省一轮空补问）
 * - diagnose：按 outcome 三态迁移；l1_fallback 视为画像已随本轮交付，直接走完 L1_only→done
 * - L1_only / reject：输出已交付，output_done 收尾
 */
export function advanceAfterResponse(input: {
  context: DiagnoseContext;
  completeness: DiagnosisCompleteness;
  submission: ParsedSubmission;
  outcome: DiagnosisOutcome;
}): DiagnoseContext {
  const { context, completeness, submission, outcome } = input;

  if (context.state === 'intake') {
    // 没有原题连学科都判不了：留在 intake 继续引导（diagnosis-model.md §1.1）
    if (!completeness.hasProblem) return context;
    if (!submission.isMath) {
      const rejected = transition(context, { type: 'intake_done', hasProblem: true, isMath: false }).context;
      return transition(rejected, { type: 'output_done' }).context;
    }
    const clarified = transition(context, { type: 'intake_done', hasProblem: true, isMath: true }).context;
    if (completeness.hasStudentAnswer) {
      // 已有作答：clarify 形同虚设，快进 diagnose（迁移仍走状态机，不私设捷径）
      return transition(clarified, { type: 'clarify_done', hasAnswer: true, refused: false }).context;
    }
    return clarified;
  }

  if (context.state === 'diagnose') {
    if (outcome === 'l1_fallback') {
      // 模型自行判定无作答可归因：画像内容已随本轮输出交付，走完降级收尾
      const l1 = transition(context, { type: 'diagnosis_done', outcome: 'guard_failed' }).context;
      return transition(l1, { type: 'output_done' }).context;
    }
    return transition(context, { type: 'diagnosis_done', outcome }).context;
  }

  if (context.state === 'L1_only' || context.state === 'reject') {
    return transition(context, { type: 'output_done' }).context;
  }

  // explain / clarify / done：无服务端推导事件，等待下一轮客户端事件
  return context;
}

/** 单次 loop 运行的摘要（调用方的 pump 回填，编排不碰流本身） */
export interface LoopRunResult {
  /** 本段新增的正文全文（guard 判据的比对对象） */
  outputText: string;
  /**
   * 本段思考过程全文（跨轮累积，与正文同源）。注入 assistant 上下文时挂到
   * reasoning_content——DeepSeek 思考模式 + tools 的硬校验，doc/tool-protocol.md §4.3。
   */
  reasoning: string;
  done: {
    usedRounds: number;
    finishReason: string;
    /** 上游 token 用量（末轮为准）；上游未返回时缺省，不等于 0 */
    usage?: import('@/lib/provider/types.ts').TokenUsage;
  } | null;
  awaitingUser: boolean;
  /** error 事件已由调用方转发；失败后不再编排重试 */
  failed: boolean;
}

export interface FinalizeInput {
  session: import('./runtime.ts').DiagnoseSession;
  /** 本轮已组装的完整消息（含诊断 system prompt），重试请求在其上追加 */
  baseMessages: ProviderMessage[];
  /** 主循环运行结果 */
  mainRun: LoopRunResult;
  attachments: DiagnoseAttachment[];
  /** submit_diagnosis 工具绑定的存储（最后一次提交生效） */
  submissionStore: { args: Record<string, unknown> | null };
  lastUserText: string;
  /**
   * 由调用方提供：跑一次工具循环并转发流（重试段内容对用户可见）。
   * silent=true 时只跑循环、不把正文/思考增量转发给前端（补交轮专用：正文已交付过一遍，
   * 再转发会让同一段画像在一条消息里出现两次），工具调用与结果事件照常转发。
   */
  runLoop: (messages: ProviderMessage[], opts?: { silent?: boolean }) => Promise<LoopRunResult>;
}

export interface FinalizeResult {
  context: DiagnoseContext;
  /** 最终结构化结果；null 表示本轮没有可交付的诊断（提交缺失/校验失败/guard 两试不过） */
  diagnosis: DiagnosisResult | null;
  guardPassed: boolean;
  retried: 'submission' | 'guard' | null;
}

/** 必须以 submit_diagnosis 收尾的状态；缺提交自动补一次（协议重试，不耗追问预算） */
const NEEDS_SUBMISSION: ReadonlySet<import('./types.ts').DiagnoseState> = new Set([
  'intake',
  'diagnose',
  'L1_only',
]);

/**
 * 响应后编排：提交补交重试 → guard 引用判据（含一次重试）→ 组装结果 → 状态推进。
 * 任何失败都不抛错：诊断是增益路径，坏结果宁可不给（diagnosis=null）也不给假错因。
 */
export async function finalizeDiagnosis(input: FinalizeInput): Promise<FinalizeResult> {
  const { session, baseMessages, mainRun, attachments, submissionStore, lastUserText, runLoop } = input;
  let context = session.context;
  let retried: FinalizeResult['retried'] = null;
  let outputText = mainRun.outputText;
  // 与 outputText 同源追踪：注入 assistant 上下文时挂 reasoning_content（§4.3 思考回传），
  // 正文换成补交轮产出时思考也必须跟着换成补交轮的，否则正文与思考对不上号
  let outputReasoning = mainRun.reasoning;
  let guardPassed = true;

  // ① 该交没交：带上下文补一次（模型看得见自己刚输出的内容）
  if (!submissionStore.args && NEEDS_SUBMISSION.has(context.state) && !mainRun.failed) {
    retried = 'submission';
    // 补交轮只补结构化提交：正文已在上一次循环里交付给学生，这一段既不转发也不并入 outputText，
    // 否则前端会在同一条消息里看到两遍画像（实测现象：第二段以「## L1 · 题目画像」原文开头）。
    // 主轮正文为空（模型直接跳工具、没写画像）时不静默，让补交轮正文成为唯一的那一段。
    const hasMainText = Boolean(mainRun.outputText.trim());
    const run = await runLoop(
      [
        ...baseMessages,
        {
          role: 'assistant',
          content: outputText,
          ...(outputReasoning ? { reasoning_content: outputReasoning } : {}),
        },
        // 重试指令用 user 收尾而非 system：DeepSeek 灰度中的新校验把「assistant 之后
        // 未紧跟 tool/user」判为前缀续写并 400（部分账号已生效，见 doc/tool-protocol.md §4.3）
        { role: 'user', content: SUBMISSION_RETRY_PROMPT },
      ],
      { silent: hasMainText },
    );
    if (!hasMainText) {
      outputText = run.outputText;
      outputReasoning = run.reasoning;
    }
  }

  let diagnosis: DiagnosisResult | null = null;
  const submission = submissionStore.args;
  if (!submission) {
    // 两轮都不交：上下文原地不动，下一轮请求自然重试；不硬编结果
    return { context, diagnosis: null, guardPassed, retried };
  }

  const parsed = parseSubmission(submission);
  if (!parsed.ok) {
    console.warn(`[diagnose] 提交校验失败：${parsed.reason}`);
    return { context, diagnosis: null, guardPassed, retried };
  }
  // 成功路径也留痕：与失败日志配对，服务端日志即可判定 submit_diagnosis 是否真的被调用。
  // completeness 必须一起打：判级（L1/L2）只由 hasStudentAnswer 决定，缺了它无法解释
  // 「材料里明明有作答却停在 L1 + 补问」是模型判错还是模型没提交（回落基线全 false）
  const intakeCompleteness = resolveCompleteness(attachments, parsed.value, session.completeness);
  if (attachments.length === 0 && !parsed.value.completeness) {
    console.warn(
      `[diagnose] 聊天链路提交缺 completeness，回落基线（全 false）→ 判级按 L1 处理（state=${context.state}）`,
    );
  }
  console.log(
    `[diagnose] 已收到结构化提交 level=${parsed.value.level} errorCause=${parsed.value.errorCause?.code ?? 'null'} completeness=${formatCompleteness(intakeCompleteness)}(${attachments.length > 0 ? '附件链路' : '聊天链路'}) retried=${retried ?? 'no'}`,
  );

  diagnosis = buildDiagnosisResult(parsed.value, intakeCompleteness);

  /**
   * 最终生效的提交。guard 重试后模型可能**重交**，且重交的 level 未必与首次相同；
   * 交付结论、完整度、状态迁移必须同源，否则会出现「发出去的是 L1 画像、状态机却按 L2 进 explain」
   * （或反之：拿到 L2 结论却没有掌握度回路）这类错配。
   */
  let effective = parsed.value;

  // ② guard：diagnose 态的 L2 必须引用作答原文（§7.3，重试一次不耗追问预算）
  if (context.state === 'diagnose' && effective.level === 'L2') {
    const sources = collectStudentSources(attachments, lastUserText);
    if (sources.length > 0) {
      guardPassed = checkAnswerQuote({ output: outputText, studentSources: sources }).quoted;
      if (!guardPassed) {
        retried = 'guard';
        const run = await runLoop([
          ...baseMessages,
          {
            role: 'assistant',
            content: outputText,
            ...(outputReasoning ? { reasoning_content: outputReasoning } : {}),
          },
          // 同补交轮：user 收尾规避上游灰度中的「assistant 悬空 = 前缀续写」校验（§4.3）
          { role: 'user', content: GUARD_RETRY_PROMPT },
        ]);
        outputText += run.outputText;
        const resubmission = submissionStore.args;
        const reparsed = resubmission ? parseSubmission(resubmission) : null;
        if (reparsed?.ok) {
          effective = reparsed.value;
          // 重交为 L1 时引用判据不适用（画像本就不引用作答），直接视为通过
          guardPassed =
            effective.level === 'L1'
              ? true
              : checkAnswerQuote({ output: outputText, studentSources: sources }).quoted;
          if (guardPassed) {
            diagnosis = buildDiagnosisResult(
              effective,
              resolveCompleteness(attachments, effective, session.completeness),
            );
          }
        } else {
          guardPassed = false;
        }
        if (!guardPassed) {
          // 两试不过：本次 L2 不交付（疑似解析），降级路径交给状态机（下一轮 L1_only 输出画像）
          diagnosis = null;
        }
      }
    }
  }

  const outcome = resolveOutcome(effective, guardPassed);
  context = advanceAfterResponse({
    context,
    completeness: resolveCompleteness(attachments, effective, session.completeness),
    submission: effective,
    outcome,
  });
  return { context, diagnosis, guardPassed, retried };
}
