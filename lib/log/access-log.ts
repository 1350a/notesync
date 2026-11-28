/**
 * 服务端访问日志（2026-11-28 新增）：记录「谁访问了服务、调用了什么」。
 *
 * 形态：`logs/access.log`，逐行 JSON（jsonl 语义、.log 后缀），一行一次请求：
 *   {"ts":"2026-11-28T10:00:00.000Z","route":"/api/chat","action":"chat","clientId":"…"}
 *
 * 口径：
 * - clientId 是匿名客户端标识（x-client-id 头，doc/user-settings.md §4，无登录体系）；
 * - 在路由入口记录：访问面只回答「谁、何时、调了什么」，SSE 流时长不入日志；
 * - `ACCESS_LOG=0` 关闭（默认开启）；写失败静默吞掉——日志故障绝不打断请求链路；
 * - 仅本地运维回看，rotation / 上报不做（本地单文件场景，量级可控）。
 */
import { appendFile, mkdir } from 'node:fs/promises';
import { join, dirname } from 'node:path';

export interface AccessLogEntry {
  /** ISO 时间戳 */
  ts: string;
  /** 路由路径 */
  route: string;
  /** 动作语义（chat / paper / models / ocr / parse-doc / tts） */
  action: string;
  /** 匿名客户端标识（x-client-id 头；缺省 anonymous） */
  clientId: string;
}

const LOG_DIR = 'logs';
const LOG_FILE = 'access.log';

/** 落盘路径（cwd 相对；测试可注入 cwd） */
export function resolveAccessLogPath(cwd: string = process.cwd()): string {
  return join(cwd, LOG_DIR, LOG_FILE);
}

/** 追加一行 JSONL（目录每次幂等创建——不做「已建过」单例，避免换根路径后漏建） */
export async function writeAccessEntry(filePath: string, entry: AccessLogEntry): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true });
  await appendFile(filePath, `${JSON.stringify(entry)}\n`, 'utf8');
}

/** 路由入口调用（fire-and-forget）；`ACCESS_LOG=0` 时整体关闭 */
export function logAccess(entry: Omit<AccessLogEntry, 'ts'>): void {
  if (process.env.ACCESS_LOG === '0') return;
  void writeAccessEntry(resolveAccessLogPath(), {
    ...entry,
    ts: new Date().toISOString(),
  }).catch(() => {});
}
