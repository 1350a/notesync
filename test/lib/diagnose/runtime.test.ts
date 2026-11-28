import { describe, expect, it, vi } from 'vitest';
import {
  advanceAfterResponse,
  collectStudentSources,
  CONFIDENCE_THRESHOLD,
  finalizeDiagnosis,
  resolveOutcome,
  type LoopRunResult,
} from '../../../lib/diagnose/finalize.ts';
import {
  buildDiagnosisResult,
  buildVerifyEvidence,
  parseDiagnoseContext,
  parseDiagnoseEvent,
  resolveDiagnoseSession,
} from '../../../lib/diagnose/runtime.ts';
import { parseSubmission, type ParsedSubmission } from '../../../lib/diagnose/submission-parse.ts';
import { createInitialContext } from '../../../lib/diagnose/state-machine.ts';
import type { DiagnoseAttachment, DiagnoseContext, DiagnosisCompleteness } from '../../../lib/diagnose/types.ts';

const FULL: DiagnosisCompleteness = {
  hasProblem: true,
  hasStudentAnswer: true,
  hasCorrectAnswer: true,
  hasAnalysis: true,
};

function context(partial: Partial<DiagnoseContext>): DiagnoseContext {
  return { ...createInitialContext(), ...partial };
}

describe('payload 严格解析', () => {
  it('字段级钳位：脏字段就地降级，非对象才拒绝', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    // 合法上下文原样通过
    expect(parseDiagnoseContext({ subject: 'math', state: 'explain', clarifyUsed: 2, hintLevel: 3 })).toEqual({
      subject: 'math',
      state: 'explain',
      clarifyUsed: 2,
      hintLevel: 3,
    });

    // 学科非 math：按 math 继续（v1 仅数学），不再整单丢弃
    expect(
      parseDiagnoseContext({ subject: 'english', state: 'intake', clarifyUsed: 0, hintLevel: 1 }),
    ).toEqual({ subject: 'math', state: 'intake', clarifyUsed: 0, hintLevel: 1 });

    // 脏 state：只回落 intake，其余字段保留（旧行为会丢掉整条上下文，导致讲解中被要求重新交题）
    expect(parseDiagnoseContext({ subject: 'math', state: '飞', clarifyUsed: 1, hintLevel: 2 })).toEqual({
      subject: 'math',
      state: 'intake',
      clarifyUsed: 1,
      hintLevel: 2,
    });

    // clarifyUsed 越界钳到上限；负数与非数字落到 0
    expect(
      parseDiagnoseContext({ subject: 'math', state: 'explain', clarifyUsed: 9, hintLevel: 3 })?.clarifyUsed,
    ).toBe(2);
    expect(
      parseDiagnoseContext({ subject: 'math', state: 'explain', clarifyUsed: -3, hintLevel: 3 })?.clarifyUsed,
    ).toBe(0);
    expect(
      parseDiagnoseContext({ subject: 'math', state: 'explain', clarifyUsed: 'two', hintLevel: 3 })?.clarifyUsed,
    ).toBe(0);

    // hintLevel 非法一律回第 1 级（不跳级，避免把答案漏出去）
    expect(
      parseDiagnoseContext({ subject: 'math', state: 'explain', clarifyUsed: 0, hintLevel: 0 })?.hintLevel,
    ).toBe(1);
    expect(
      parseDiagnoseContext({ subject: 'math', state: 'explain', clarifyUsed: 0, hintLevel: 7 })?.hintLevel,
    ).toBe(1);

    // 非对象仍然判非诊断模式
    expect(parseDiagnoseContext(null)).toBeNull();
    expect(parseDiagnoseContext('math')).toBeNull();

    warn.mockRestore();
  });

  it('事件白名单：四类放行，伪造服务端事件拒绝', () => {
    expect(parseDiagnoseEvent({ type: 'clarify_done', hasAnswer: true, refused: false })).not.toBeNull();
    expect(parseDiagnoseEvent({ type: 'hint_descend' })).not.toBeNull();
    expect(parseDiagnoseEvent({ type: 'mastered' })).not.toBeNull();
    expect(parseDiagnoseEvent({ type: 'user_stop' })).not.toBeNull();
    expect(parseDiagnoseEvent({ type: 'intake_done', hasProblem: true, isMath: true })).toBeNull();
    expect(parseDiagnoseEvent({ type: 'clarify_done', hasAnswer: 'yes' })).toBeNull();
  });

  it('resolveDiagnoseSession：非对象不激活；脏上下文回落 intake；合法事件即时应用', () => {
    expect(resolveDiagnoseSession(undefined, [])).toBeNull();
    expect(resolveDiagnoseSession('x', [])).toBeNull();

    const dirty = resolveDiagnoseSession({ context: { state: 'hacked' } }, []);
    expect(dirty?.context.state).toBe('intake');

    const advanced = resolveDiagnoseSession(
      {
        context: { subject: 'math', state: 'explain', clarifyUsed: 2, hintLevel: 1 },
        event: { type: 'hint_descend' },
      },
      [],
    );
    expect(advanced?.context.state).toBe('explain');
    expect(advanced?.context.hintLevel).toBe(2);

    // 与状态不匹配的事件被忽略，不报错
    const mismatch = resolveDiagnoseSession(
      {
        context: { subject: 'math', state: 'done', clarifyUsed: 0, hintLevel: 1 },
        event: { type: 'mastered' },
      },
      [],
    );
    expect(mismatch?.context.state).toBe('done');
  });

  it('完整度由附件推导', () => {
    const session = resolveDiagnoseSession(
      {},
      [
        { name: '题.txt', category: 'origin', text: '题' },
        { name: '答.txt', category: 'wrong', text: '答' },
      ],
    );
    expect(session?.completeness).toEqual({
      hasProblem: true,
      hasStudentAnswer: true,
      hasCorrectAnswer: false,
      hasAnalysis: false,
    });
  });
});

describe('parseSubmission / buildDiagnosisResult', () => {
  const l2 = {
    level: 'L2',
    knowledgePoints: ['二次方程'],
    errorCause: { code: 'hidden_cond', confidence: 0.82 },
    hints: [{ level: 1, content: '考定义域。' }],
  };

  it('L2 合法提交通过，策略卡由服务端注入', () => {
    const parsed = parseSubmission(l2);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    const result = buildDiagnosisResult(parsed.value, FULL);
    expect(result.strategy?.errorCode).toBe('hidden_cond');
    expect(result.errorCause?.confidence).toBe(0.82);
  });

  it('未知 code / L2 无主错因 / L1 带错因 → 拒绝', () => {
    expect(parseSubmission({ ...l2, errorCause: { code: 'made_up', confidence: 0.9 } }).ok).toBe(false);
    expect(parseSubmission({ level: 'L2', knowledgePoints: ['x'] }).ok).toBe(false);
    expect(
      parseSubmission({ level: 'L1', knowledgePoints: ['x'], errorCause: { code: 'misread', confidence: 0.9 } }).ok,
    ).toBe(false);
  });

  it('L1 合法：errorCause 为空、strategy 为 null', () => {
    const parsed = parseSubmission({ level: 'L1', knowledgePoints: ['函数'], notes: '未提供作答' });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    const result = buildDiagnosisResult(parsed.value, FULL);
    expect(result.errorCause).toBeNull();
    expect(result.strategy).toBeNull();
    expect(result.notes).toBe('未提供作答');
  });

  it('空壳错因归一：L1 空对象视同 null，L2 空对象仍拒绝，真非法错因不放宽', () => {
    const emptyCause = { code: null, confidence: null };

    // L1 + {code:null,confidence:null}：归一为 null 后通过（不再报"code 不在枚举表"）
    const l1 = parseSubmission({ level: 'L1', knowledgePoints: ['函数'], errorCause: emptyCause });
    expect(l1.ok).toBe(true);
    if (!l1.ok) return;
    expect(l1.value.errorCause).toBeNull();

    // 次错因同一口径：code 空串 + confidence 缺失也视同未提供
    const l1Secondary = parseSubmission({
      level: 'L1',
      knowledgePoints: ['函数'],
      secondaryErrorCause: { code: '  ', confidence: null },
    });
    expect(l1Secondary.ok).toBe(true);
    if (!l1Secondary.ok) return;
    expect(l1Secondary.value.secondaryErrorCause).toBeUndefined();

    // L2 空壳视同未给错因 → 仍拒绝
    expect(parseSubmission({ level: 'L2', knowledgePoints: ['函数'], errorCause: emptyCause }).ok).toBe(false);

    // 真有值的非法错因不许放宽：code 写错字 / confidence 越界仍拒绝
    expect(parseSubmission({ level: 'L2', knowledgePoints: ['函数'], errorCause: { code: 'hiden_cond', confidence: 0.8 } }).ok).toBe(false);
    expect(parseSubmission({ level: 'L2', knowledgePoints: ['函数'], errorCause: { code: 'hidden_cond', confidence: 1.5 } }).ok).toBe(false);
    // code 缺失但 confidence 是有效数值 → 不算空壳，照常拒绝
    expect(parseSubmission({ level: 'L2', knowledgePoints: ['函数'], errorCause: { confidence: 0.8 } }).ok).toBe(false);
  });

  it('L1 带非空 hints → 拒绝（提示阶梯归讲解阶段逐级给出），L2 不受影响', () => {
    const l1WithHints = parseSubmission({
      level: 'L1',
      knowledgePoints: ['二次方程'],
      hints: [{ level: 1, content: '这题考求根公式。' }],
    });
    expect(l1WithHints.ok).toBe(false);
    if (!l1WithHints.ok) expect(l1WithHints.reason).toContain('L1 提交不得带 hints');

    // 空数组等同未提供，不拦
    expect(parseSubmission({ level: 'L1', knowledgePoints: ['二次方程'], hints: [] }).ok).toBe(true);
    // L2 提交仍可带提示阶梯
    expect(parseSubmission(l2).ok).toBe(true);
  });
});

describe('resolveOutcome / advanceAfterResponse 推进矩阵', () => {
  const submit = (over: Partial<ParsedSubmission> = {}): ParsedSubmission => ({
    isMath: true,
    level: 'L2',
    knowledgePoints: ['x'],
    errorCause: { code: 'misread', confidence: 0.9 },
    hints: [],
    ...over,
  });

  it('intake + 非数学 → reject → done', () => {
    const ctx = advanceAfterResponse({
      context: context({ state: 'intake' }),
      completeness: FULL,
      submission: submit({ isMath: false, level: 'L1', errorCause: null }),
      outcome: 'l1_fallback',
    });
    expect(ctx.state).toBe('done');
  });

  it('intake + 数学 + 无作答 → clarify（预扣 1）；有作答 → 快进 diagnose', () => {
    const noAnswer = advanceAfterResponse({
      context: context({ state: 'intake' }),
      completeness: { ...FULL, hasStudentAnswer: false },
      submission: submit({ level: 'L1', errorCause: null }),
      outcome: 'l1_fallback',
    });
    expect(noAnswer.state).toBe('clarify');
    expect(noAnswer.clarifyUsed).toBe(1);

    const withAnswer = advanceAfterResponse({
      context: context({ state: 'intake' }),
      completeness: FULL,
      submission: submit(),
      outcome: 'confident',
    });
    expect(withAnswer.state).toBe('diagnose');
  });

  it('intake + 无原题 → 留在 intake 引导', () => {
    const ctx = advanceAfterResponse({
      context: context({ state: 'intake' }),
      completeness: { ...FULL, hasProblem: false },
      submission: submit({ level: 'L1', errorCause: null }),
      outcome: 'l1_fallback',
    });
    expect(ctx.state).toBe('intake');
  });

  it('diagnose：confident → explain；low_confidence 预算有余 → clarify；guard_failed → L1_only 待下轮', () => {
    expect(
      advanceAfterResponse({ context: context({ state: 'diagnose' }), completeness: FULL, submission: submit(), outcome: 'confident' }).state,
    ).toBe('explain');
    expect(
      advanceAfterResponse({ context: context({ state: 'diagnose', clarifyUsed: 1 }), completeness: FULL, submission: submit({ errorCause: { code: 'misread', confidence: 0.3 } }), outcome: 'low_confidence' }).state,
    ).toBe('clarify');
    const degraded = advanceAfterResponse({
      context: context({ state: 'diagnose', clarifyUsed: 2 }),
      completeness: FULL,
      submission: submit({ errorCause: { code: 'misread', confidence: 0.3 } }),
      outcome: 'low_confidence',
    });
    expect(degraded.state).toBe('explain');
    expect(
      advanceAfterResponse({ context: context({ state: 'diagnose' }), completeness: FULL, submission: submit(), outcome: 'guard_failed' }).state,
    ).toBe('L1_only');
  });

  it('diagnose + 模型自行 L1（l1_fallback）→ L1_only → done 一步走完', () => {
    const ctx = advanceAfterResponse({
      context: context({ state: 'diagnose' }),
      completeness: FULL,
      submission: submit({ level: 'L1', errorCause: null, notes: '未辨认出作答' }),
      outcome: 'l1_fallback',
    });
    expect(ctx.state).toBe('done');
  });

  it('L1_only / reject 提交后收尾到 done；explain 不动', () => {
    expect(
      advanceAfterResponse({ context: context({ state: 'L1_only' }), completeness: FULL, submission: submit({ level: 'L1', errorCause: null }), outcome: 'l1_fallback' }).state,
    ).toBe('done');
    expect(
      advanceAfterResponse({ context: context({ state: 'explain', hintLevel: 2 }), completeness: FULL, submission: submit(), outcome: 'confident' }).state,
    ).toBe('explain');
  });

  it('resolveOutcome 阈值分界', () => {
    expect(resolveOutcome(submit(), true)).toBe('confident');
    expect(resolveOutcome(submit({ errorCause: { code: 'misread', confidence: CONFIDENCE_THRESHOLD - 0.01 } }), true)).toBe('low_confidence');
    expect(resolveOutcome(submit(), false)).toBe('guard_failed');
    expect(resolveOutcome(submit({ level: 'L1', errorCause: null }), true)).toBe('l1_fallback');
  });
});

describe('证据与来源收集', () => {
  const attachments: DiagnoseAttachment[] = [
    { name: '题目.txt', category: 'origin', text: '解方程' },
    { name: '作答.txt', category: 'wrong', text: 'x=2' },
    { name: '答案.txt', category: 'correct', text: 'x=±2' },
  ];

  it('wrong 附件 + 最新用户文本都进来源', () => {
    expect(collectStudentSources(attachments, ' 我写的是 x=2 ')).toEqual(['x=2', '我写的是 x=2']);
  });

  it('机械判定证据：漏解场景产出 not_equivalent 文本；缺正确答案为空', () => {
    const evidence = buildVerifyEvidence(attachments);
    expect(evidence).toContain('不等');
    expect(evidence).toContain('机械判定');
    expect(buildVerifyEvidence(attachments.slice(0, 2))).toBe('');
  });

  it('多标签：任一标签命中 wrong 即进作答来源', () => {
    const multi: DiagnoseAttachment[] = [
      { name: '题与解.txt', categories: ['origin', 'wrong'], text: 'x=2' },
    ];
    expect(collectStudentSources(multi, '')).toEqual(['x=2']);
  });

  it('多标签：仅标注 correct 的附件不算学生作答', () => {
    const multi: DiagnoseAttachment[] = [
      { name: '答案.txt', categories: ['origin', 'correct'], text: 'x=±2' },
    ];
    expect(collectStudentSources(multi, '')).toEqual([]);
  });

  it('多标签：同一附件兼含 wrong 与 correct 时仍能出机械判定证据', () => {
    const multi: DiagnoseAttachment[] = [
      { name: '一图两写.txt', categories: ['wrong', 'correct'], text: 'x=2' },
      { name: '订正.txt', categories: ['correct'], text: 'x=±2' },
    ];
    const evidence = buildVerifyEvidence(multi);
    // 两侧都按「取首份」命中同一份文件，机械判定两个答案一致
    expect(evidence).toContain('机械判定参考');
    expect(evidence).toContain('两个答案等价');
  });

  it('多份同标签附件：证据仍取首份（与多标签引入前语义一致）', () => {
    const many: DiagnoseAttachment[] = [
      { name: '答1.txt', category: 'wrong', text: 'x=2' },
      { name: '答2.txt', category: 'wrong', text: 'x=99' },
      { name: '准答案.txt', category: 'correct', text: 'x=±2' },
    ];
    const evidence = buildVerifyEvidence(many);
    // 首份错误答案「x=2」进证据；第二份「x=99」不参与机械比对
    expect(evidence).toContain('x=2');
    expect(evidence).not.toContain('x=99');
  });
});

describe('finalizeDiagnosis 编排', () => {
  const attachments: DiagnoseAttachment[] = [
    { name: '题目.png', category: 'origin', text: '解方程 x^2=4' },
    { name: '作答.png', category: 'wrong', text: 'x=2' },
  ];
  const baseMessages = [{ role: 'system' as const, content: '诊断提示词' }, { role: 'user' as const, content: '题面' }];
  const doneRun = (outputText: string, reasoning = ''): LoopRunResult => ({
    outputText,
    reasoning,
    done: { usedRounds: 1, finishReason: 'stop' },
    awaitingUser: false,
    failed: false,
  });

  it('缺提交自动补一次重试（submission），拿到提交即组装', async () => {
    const store: { args: Record<string, unknown> | null } = { args: null };
    let calls = 0;
    const fin = await finalizeDiagnosis({
      session: { context: context({ state: 'intake' }), completeness: FULL },
      baseMessages,
      mainRun: doneRun('L1 画像正文'),
      attachments,
      submissionStore: store,
      lastUserText: '',
      runLoop: async () => {
        calls += 1;
        store.args = { level: 'L1', knowledgePoints: ['二次方程'], notes: '首次未提交，补交' };
        return doneRun('（补交段）');
      },
    });
    expect(calls).toBe(1);
    expect(fin.retried).toBe('submission');
    expect(fin.diagnosis?.level).toBe('L1');
    expect(fin.context.state).toBe('diagnose'); // intake + 有作答快进
  });

  it('补交轮静默：不转发正文，且补交段正文不并入 outputText', async () => {
    // 实测现象：主轮已交付 L1 画像，补交轮又把同一段画像写一遍 → 同一条消息里出现两遍。
    // 约束：补交轮 silent=true（route 不转发 delta），且 outputText 只保留主轮正文。
    const store: { args: Record<string, unknown> | null } = { args: null };
    const silents: Array<boolean | undefined> = [];
    const seenAssistant: string[] = [];
    let round = 0;
    const fin = await finalizeDiagnosis({
      // diagnose 态 + L2 才走 guard：用于观察重试轮拿到的 outputText 是否被污染
      session: { context: context({ state: 'diagnose' }), completeness: FULL },
      baseMessages,
      mainRun: doneRun('主轮正文：这题考一元二次方程的解法'), // 不引用作答 → guard 必败
      attachments,
      submissionStore: store,
      lastUserText: '',
      runLoop: async (messages, opts) => {
        round += 1;
        silents.push(opts?.silent);
        seenAssistant.push(
          messages
            .filter((item) => item.role === 'assistant')
            .map((item) => String(item.content))
            .join('\n'),
        );
        if (round === 1) {
          store.args = {
            level: 'L2',
            knowledgePoints: ['二次方程'],
            errorCause: { code: 'case_miss', confidence: 0.9 },
          };
          return doneRun('补交轮不该出现的重复正文');
        }
        return doneRun('（重试仍未引用作答）');
      },
    });
    expect(fin.retried).toBe('guard'); // 首次补交已拿到提交，之后走 guard 重试
    expect(silents[0]).toBe(true);
    // guard 重试轮拿到的 assistant 上下文只有主轮正文，补交段被丢弃
    expect(seenAssistant[1]).toBe('主轮正文：这题考一元二次方程的解法');
  });

  it('guard 两试不过：不交付 L2，上下文降级 L1_only', async () => {
    const store = { args: null as Record<string, unknown> | null };
    const sources = collectStudentSources(attachments, '');
    expect(sources.length).toBeGreaterThan(0);
    // 输出完全不引用作答 → guard 必败
    const unrelated = '这道题考一元二次方程的解法，先用因式分解，再……';
    let retried = false;
    const fin = await finalizeDiagnosis({
      session: { context: context({ state: 'diagnose' }), completeness: FULL },
      baseMessages,
      mainRun: doneRun(unrelated),
      attachments,
      submissionStore: store,
      lastUserText: '',
      runLoop: async () => {
        retried = true;
        store.args = {
          level: 'L2',
          knowledgePoints: ['二次方程'],
          errorCause: { code: 'case_miss', confidence: 0.9 },
        };
        return doneRun('（重试仍未引用）');
      },
    });
    // 主循环没有提交时先触发 submission 重试，其中已带上提交；guard 再试一次
    expect(retried).toBe(true);
    expect(fin.guardPassed).toBe(false);
    expect(fin.diagnosis).toBeNull();
    expect(fin.context.state).toBe('L1_only');
  });

  it('guard 重试后重交 L1：结论、守卫、状态三者同源', async () => {
    // 首次交 L2 且正文不引用作答 → guard 必败；重试时模型改交 L1（画像本就不引用作答）
    const store = {
      args: {
        level: 'L2',
        knowledgePoints: ['二次方程'],
        errorCause: { code: 'case_miss', confidence: 0.9 },
      } as Record<string, unknown> | null,
    };
    const fin = await finalizeDiagnosis({
      session: { context: context({ state: 'diagnose' }), completeness: FULL },
      baseMessages,
      mainRun: doneRun('这道题考一元二次方程的解法，先用因式分解，再……'),
      attachments,
      submissionStore: store,
      lastUserText: '',
      runLoop: async () => {
        store.args = { level: 'L1', knowledgePoints: ['二次方程'], notes: '未辨认出作答' };
        return doneRun('（改交 L1 画像）');
      },
    });
    // 交付的是 L1 结论，就不该按 L2 进 explain（旧实现此处 state 会是 explain）
    expect(fin.retried).toBe('guard');
    expect(fin.diagnosis?.level).toBe('L1');
    expect(fin.guardPassed).toBe(true);
    expect(fin.context.state).toBe('done');
  });

  it('guard 重试后重交高置信 L2：按重交置信度进 explain，不回 clarify', async () => {
    // 首次提交低置信、正文不引用 → guard 败；重试重交高置信且正文引用作答
    const store = {
      args: {
        level: 'L2',
        knowledgePoints: ['二次方程'],
        errorCause: { code: 'case_miss', confidence: 0.3 },
      } as Record<string, unknown> | null,
    };
    const fin = await finalizeDiagnosis({
      session: { context: context({ state: 'diagnose' }), completeness: FULL },
      baseMessages,
      mainRun: doneRun('这道题考一元二次方程的解法，先用因式分解，再……'),
      attachments,
      submissionStore: store,
      lastUserText: '',
      runLoop: async () => {
        store.args = {
          level: 'L2',
          knowledgePoints: ['二次方程'],
          errorCause: { code: 'case_miss', confidence: 0.9 },
        };
        return doneRun('你写到 x=2 就停了，另一个根哪去了？');
      },
    });
    // 结论按重交值组装，状态迁移也必须按重交值：高置信 → explain（旧实现会按首次 0.3 回 clarify）
    expect(fin.guardPassed).toBe(true);
    expect(fin.diagnosis?.errorCause?.code).toBe('case_miss');
    expect(fin.context.state).toBe('explain');
  });

  it('guard 首查通过：直接交付，无重试调用', async () => {
    const store = {
      args: {
        level: 'L2',
        knowledgePoints: ['二次方程'],
        errorCause: { code: 'case_miss', confidence: 0.9 },
      } as Record<string, unknown>,
    };
    let calls = 0;
    const fin = await finalizeDiagnosis({
      session: { context: context({ state: 'diagnose' }), completeness: FULL },
      baseMessages,
      mainRun: doneRun('你写到 x=2 就停了，另一个根哪去了？'),
      attachments,
      submissionStore: store,
      lastUserText: '',
      runLoop: async () => {
        calls += 1;
        return doneRun('');
      },
    });
    expect(calls).toBe(0);
    expect(fin.diagnosis?.errorCause?.code).toBe('case_miss');
    expect(fin.diagnosis?.strategy?.errorCode).toBe('case_miss');
    expect(fin.context.state).toBe('explain');
    expect(fin.guardPassed).toBe(true);
  });

  it('两轮都不提交：无诊断交付，上下文原地', async () => {
    const fin = await finalizeDiagnosis({
      session: { context: context({ state: 'intake' }), completeness: FULL },
      baseMessages,
      mainRun: doneRun('讲了一堆但没交表'),
      attachments,
      submissionStore: { args: null },
      lastUserText: '',
      runLoop: async () => doneRun('仍未交'),
    });
    expect(fin.diagnosis).toBeNull();
    expect(fin.context.state).toBe('intake');
  });

  it('注入轮携带思考回传（reasoning_content），正文与思考同源', async () => {
    // doc/tool-protocol.md §4.3：DeepSeek 思考模式 + tools 下，注入的 assistant 上下文
    // 缺 reasoning_content 会被上游 400；正文换成补交轮产出时思考必须跟着换
    const store: { args: Record<string, unknown> | null } = { args: null };
    const seen: Array<Array<{ role: string; reasoning_content?: string; content?: unknown }>> = [];
    const fin = await finalizeDiagnosis({
      session: { context: context({ state: 'intake' }), completeness: FULL },
      baseMessages,
      mainRun: doneRun('主轮正文', '主轮思考全文'),
      attachments,
      submissionStore: store,
      lastUserText: '',
      runLoop: async (messages) => {
        seen.push(messages);
        store.args = { level: 'L1', knowledgePoints: ['二次方程'] };
        return doneRun('（补交段）', '补交思考');
      },
    });
    expect(fin.retried).toBe('submission');
    const injected = seen[0].find((m) => m.role === 'assistant');
    expect(injected?.content).toBe('主轮正文');
    expect(injected?.reasoning_content).toBe('主轮思考全文');
  });

  it('主轮无思考（思考关闭）时注入轮不挂 reasoning_content', async () => {
    const store: { args: Record<string, unknown> | null } = { args: null };
    let injected: { reasoning_content?: string } | undefined;
    await finalizeDiagnosis({
      session: { context: context({ state: 'intake' }), completeness: FULL },
      baseMessages,
      mainRun: doneRun('主轮正文'),
      attachments,
      submissionStore: store,
      lastUserText: '',
      runLoop: async (messages) => {
        injected = messages.find((m) => m.role === 'assistant');
        store.args = { level: 'L1', knowledgePoints: ['二次方程'] };
        return doneRun('（补交段）');
      },
    });
    expect(injected && 'reasoning_content' in injected).toBe(false);
  });
});

describe('完整度两套链路（附件权威 / 聊天模型判定）', () => {
  const baseMessages = [{ role: 'system' as const, content: '诊断提示词' }, { role: 'user' as const, content: '题面' }];
  const doneRun = (outputText: string, reasoning = ''): LoopRunResult => ({
    outputText,
    reasoning,
    done: { usedRounds: 1, finishReason: 'stop' },
    awaitingUser: false,
    failed: false,
  });
  const submitWith = (completeness: unknown): Record<string, unknown> => ({
    level: 'L1',
    knowledgePoints: ['长方形周长'],
    isMath: true,
    ...(completeness !== undefined ? { completeness } : {}),
  });

  it('parseSubmission：四布尔齐全通过；缺省可选；任一非布尔拒绝', () => {
    const good = parseSubmission(submitWith({ hasProblem: true, hasStudentAnswer: false, hasCorrectAnswer: false, hasAnalysis: false }));
    expect(good.ok).toBe(true);
    const absent = parseSubmission(submitWith(undefined));
    expect(absent.ok).toBe(true);
    const dirty = parseSubmission(submitWith({ hasProblem: 'yes', hasStudentAnswer: false, hasCorrectAnswer: false, hasAnalysis: false }));
    expect(dirty.ok).toBe(false);
    const partial = parseSubmission(submitWith({ hasProblem: true }));
    expect(partial.ok).toBe(false);
  });

  it('聊天链路：无附件时模型判定推进状态机', async () => {
    const attachments: DiagnoseAttachment[] = [];
    // 有题无作答 → intake 推进到 clarify（预扣 1）
    const storeA = {
      args: submitWith({ hasProblem: true, hasStudentAnswer: false, hasCorrectAnswer: false, hasAnalysis: false }),
    };
    const toClarify = await finalizeDiagnosis({
      session: { context: context({ state: 'intake' }), completeness: { hasProblem: false, hasStudentAnswer: false, hasCorrectAnswer: false, hasAnalysis: false } },
      baseMessages,
      mainRun: doneRun('画像正文'),
      attachments,
      submissionStore: storeA,
      lastUserText: '',
      runLoop: async () => doneRun(''),
    });
    expect(toClarify.context.state).toBe('clarify');
    expect(toClarify.context.clarifyUsed).toBe(1);
    expect(toClarify.diagnosis?.completeness.hasProblem).toBe(true);

    // 有题有作答 → 快进 diagnose
    const storeB = {
      args: submitWith({ hasProblem: true, hasStudentAnswer: true, hasCorrectAnswer: false, hasAnalysis: false }),
    };
    const toDiagnose = await finalizeDiagnosis({
      session: { context: context({ state: 'intake' }), completeness: { hasProblem: false, hasStudentAnswer: false, hasCorrectAnswer: false, hasAnalysis: false } },
      baseMessages,
      mainRun: doneRun('画像正文'),
      attachments,
      submissionStore: storeB,
      lastUserText: '',
      runLoop: async () => doneRun(''),
    });
    expect(toDiagnose.context.state).toBe('diagnose');

    // 模型没提供 completeness → 回落实测基线（全 false），留在 intake 引导
    const storeC = { args: submitWith(undefined) };
    const stuck = await finalizeDiagnosis({
      session: { context: context({ state: 'intake' }), completeness: { hasProblem: false, hasStudentAnswer: false, hasCorrectAnswer: false, hasAnalysis: false } },
      baseMessages,
      mainRun: doneRun('画像正文'),
      attachments,
      submissionStore: storeC,
      lastUserText: '',
      runLoop: async () => doneRun(''),
    });
    expect(stuck.context.state).toBe('intake');
  });

  it('附件链路防回归：模型提交的 completeness 与附件矛盾时仍以附件为准', async () => {
    const attachments: DiagnoseAttachment[] = [{ name: '题.txt', category: 'origin', text: '题目正文' }];
    const store = {
      args: submitWith({ hasProblem: false, hasStudentAnswer: true, hasCorrectAnswer: true, hasAnalysis: true }),
    };
    const fin = await finalizeDiagnosis({
      session: { context: context({ state: 'intake' }), completeness: { hasProblem: true, hasStudentAnswer: false, hasCorrectAnswer: false, hasAnalysis: false } },
      baseMessages,
      mainRun: doneRun('画像正文'),
      attachments,
      submissionStore: store,
      lastUserText: '',
      runLoop: async () => doneRun(''),
    });
    // 附件只有 origin：hasProblem=true / hasStudentAnswer=false → clarify，不被模型的 hasStudentAnswer=true 快进
    expect(fin.context.state).toBe('clarify');
    expect(fin.diagnosis?.completeness).toEqual({
      hasProblem: true,
      hasStudentAnswer: false,
      hasCorrectAnswer: false,
      hasAnalysis: false,
    });
  });
});
