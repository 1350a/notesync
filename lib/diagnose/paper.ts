/**
 * 整卷诊断四步流程的核心纯函数（agent-workflow.md §5）
 *
 * ① 切题（1 次调用，结构化输出）→ ② 分类（本地规则，零 token）→
 * ③ 同类共享诊断（按错因种类数计调用）→ ④ 汇总（1 次调用）。
 * 分类用关键词规则实现（嵌入聚类挂账：嵌入引擎是浏览器端 worker，服务端用不了）；
 * 规则表属 D 级，实测可调。
 * 降级语义（§5.2）：切题失败不静默继续——提示改用手动分题或单题模式，宁可少做不可错做。
 */
import type { ErrorCode } from './error-causes.ts';
import { parseJsonLoose } from '../util/json.ts';

/** 切题产物：一道题的最小表示 */
export interface PaperQuestion {
  /** 题号（原卷编号，缺省时按序生成） */
  number: string;
  /** 题干（含小问） */
  stem: string;
  /** 学生作答（切题能识别就带上，识别不出留空） */
  answer?: string;
  /** 题型（选择/填空/解答…，仅透传展示） */
  type?: string;
}

/**
 * 切题失败原因。调用方据此分层出文案：把「模型没回 JSON」「列表为空」「题干缺失」
 * 和「材料本身没有文字/图片」分开，避免一律误报成「拍照模糊或排版过密」。
 */
export type SplitFailureReason = 'not_json' | 'not_array' | 'empty' | 'no_stem';

export type SplitParseOutcome =
  | { ok: true; questions: PaperQuestion[] }
  | { ok: false; reason: SplitFailureReason };

/** 数组 → 题目列表；每项有非空 stem 才收，题号缺失按序补「第N题」 */
function collectQuestions(parsed: readonly unknown[]): PaperQuestion[] {
  const questions: PaperQuestion[] = [];
  parsed.forEach((item, index) => {
    if (!item || typeof item !== 'object') return;
    const record = item as Record<string, unknown>;
    const stem = typeof record.stem === 'string' ? record.stem.trim() : '';
    if (!stem) return;
    questions.push({
      number: typeof record.number === 'string' && record.number.trim() ? record.number.trim() : `第${index + 1}题`,
      stem: stem.slice(0, 2000),
      answer: typeof record.answer === 'string' && record.answer.trim() ? record.answer.trim().slice(0, 1000) : undefined,
      type: typeof record.type === 'string' && record.type.trim() ? record.type.trim().slice(0, 20) : undefined,
    });
  });
  return questions;
}

/**
 * 题目数组在包装对象里的常见键名。切题请求走 `response_format=json_object`，
 * 顶层必须是对象，所以提示词要求 `{"questions":[...]}`；这里额外兼容模型自带的
 * `data` / `result` / `items` 等外层键，避免换个键名就把有效题目判成 `not_array`。
 */
const QUESTION_ARRAY_KEYS = ['questions', 'data', 'result', 'items', 'list', 'paper'] as const;

/**
 * 取出题目数组：裸数组原样返回；对象则取已知键里的第一个数组；
 * 键名不认识时只在「恰好一个数组值」的情况下兜底采用，多个数组无法判定哪个是题目。
 */
function extractQuestionArray(parsed: unknown): readonly unknown[] | null {
  if (Array.isArray(parsed)) return parsed;
  if (!parsed || typeof parsed !== 'object') return null;
  const record = parsed as Record<string, unknown>;
  for (const key of QUESTION_ARRAY_KEYS) {
    const value = record[key];
    if (Array.isArray(value)) return value;
  }
  const arrays = Object.values(record).filter((value) => Array.isArray(value));
  return arrays.length === 1 ? (arrays[0] as readonly unknown[]) : null;
}

/**
 * 解析切题结果并给出失败原因：`not_json`（无 JSON 可截取或损坏）、
 * `not_array`（对象里没有题目数组，例如只有 error/说明文字）、
 * `empty`（数组为空）、`no_stem`（数组里没有可用的题干）。
 * 既接受裸数组，也接受 `{"questions":[...]}` 这类单键数组外壳。
 */
export function parseSplitResultDetailed(raw: string): SplitParseOutcome {
  const parsed = parseJsonLoose(raw);
  if (parsed === null) return { ok: false, reason: 'not_json' };
  const list = extractQuestionArray(parsed);
  if (!list) return { ok: false, reason: 'not_array' };
  if (list.length === 0) return { ok: false, reason: 'empty' };
  const questions = collectQuestions(list);
  if (questions.length === 0) return { ok: false, reason: 'no_stem' };
  return { ok: true, questions };
}

/**
 * 解析切题结果：数组、每项有非空 stem 即算有效；题号缺失按序补「第N题」。
 * 无有效题目 → null（调用方走 §5.2 降级提示，不静默继续）。
 * 需要区分失败原因时改用 `parseSplitResultDetailed`。
 */
export function parseSplitResult(raw: string): PaperQuestion[] | null {
  const outcome = parseSplitResultDetailed(raw);
  return outcome.ok ? outcome.questions : null;
}

/** 分类关键词表（首条命中即归组；D 级实测可调；嵌入聚类挂账） */
export const CLASSIFY_KEYWORDS: ReadonlyArray<readonly [ErrorCode, readonly string[]]> = [
  ['case_miss', ['分类讨论', '分情况', '不同情况', '漏解', '漏了']],
  ['hidden_cond', ['定义域', '分母', '根号', '判别式', '取值范围', '隐含']],
  ['formula_misuse', ['公式', '定理', '法则', '求根']],
  ['calc_error', ['计算', '移项', '约分', '去括号', '通分', '化简']],
  ['boundary_error', ['端点', '取等', '开区间', '闭区间', '不等号', '方向']],
  ['graph_misread', ['图象', '图像', '交点', '顶点', '单调', '读图']],
  ['unit_error', ['单位', '厘米', '千米', '千克', '量纲']],
  ['concept_confuse', ['概念', '定义', '区别', '辨析']],
  ['modeling_error', ['应用题', '实际', '列式', '方案']],
  ['misread', ['审题', '看错', '问的是']],
  ['step_jump', ['跳步', '依据']],
];

/** 无法归组的题目共用一组，仍走一次共享诊断 */
export const GENERAL_GROUP: ErrorCode | 'general' = 'general';

/** 本地分类（零 token）：stem+answer 命中关键词表的第一个 code；全不中入 general 组 */
export function classifyQuestions(questions: PaperQuestion[]): Array<{ code: ErrorCode | 'general'; questions: PaperQuestion[] }> {
  const groups = new Map<ErrorCode | 'general', PaperQuestion[]>();
  for (const question of questions) {
    const haystack = `${question.stem} ${question.answer ?? ''}`;
    const hit = CLASSIFY_KEYWORDS.find(([, words]) => words.some((word) => haystack.includes(word)));
    const code = hit?.[0] ?? GENERAL_GROUP;
    const bucket = groups.get(code) ?? [];
    bucket.push(question);
    groups.set(code, bucket);
  }
  return [...groups.entries()].map(([code, groupQuestions]) => ({ code, questions: groupQuestions }));
}
