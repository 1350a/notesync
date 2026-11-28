/*
 * 访问日志落盘形态用例（doc：lib/log/access-log.ts 头注字段表）。
 * 验证「逐行 JSON、字段齐全、目录惰性创建、ACCESS_LOG=0 关闭」四个契约点；
 * 真实路由集成不在此测（路由仅一行 logAccess 调用）。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { logAccess, resolveAccessLogPath, writeAccessEntry } from '../../../lib/log/access-log.ts';

let tempDir: string;

beforeEach(async () => {
  tempDir = await mkdtemp(join(tmpdir(), 'access-log-'));
});

afterEach(async () => {
  await rm(tempDir, { recursive: true, force: true });
  vi.unstubAllEnvs();
});

describe('writeAccessEntry（jsonl 落盘形态）', () => {
  it('逐行 JSON：字段齐全、一行一条、目录惰性创建', async () => {
    const filePath = resolveAccessLogPath(tempDir);
    await writeAccessEntry(filePath, {
      ts: '2026-11-28T10:00:00.000Z',
      route: '/api/chat',
      action: 'chat',
      clientId: 'client-1',
    });
    await writeAccessEntry(filePath, {
      ts: '2026-11-28T10:00:01.000Z',
      route: '/api/ocr',
      action: 'ocr',
      clientId: 'anonymous',
    });

    const raw = await readFile(filePath, 'utf8');
    const lines = raw.trim().split('\n');
    expect(lines).toHaveLength(2);
    expect(JSON.parse(lines[0]!)).toEqual({
      ts: '2026-11-28T10:00:00.000Z',
      route: '/api/chat',
      action: 'chat',
      clientId: 'client-1',
    });
    expect(JSON.parse(lines[1]!)).toMatchObject({ route: '/api/ocr', action: 'ocr' });
  });
});

describe('logAccess（开关与上下文目录）', () => {
  it('ACCESS_LOG=0 时不写任何文件', async () => {
    vi.stubEnv('ACCESS_LOG', '0');
    const cwdSpy = vi.spyOn(process, 'cwd');
    logAccess({ route: '/api/models', action: 'models', clientId: 'anonymous' });
    expect(cwdSpy).not.toHaveBeenCalled();
    cwdSpy.mockRestore();
  });

  it('默认开启：向 cwd 下的 logs/access.log 追加一行', async () => {
    vi.stubEnv('ACCESS_LOG', '');
    // 临时目录当 cwd：生产路径策略不变（logs/access.log 相对 cwd），只换根
    const cwdSpy = vi.spyOn(process, 'cwd').mockReturnValue(tempDir);
    logAccess({
      route: '/api/chat',
      action: 'chat',
      clientId: 'client-2',
    });
    // fire-and-forget：轮询等待追加完成
    const filePath = resolveAccessLogPath(tempDir);
    let raw = '';
    for (let i = 0; i < 50 && !raw; i++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
      raw = await readFile(filePath, 'utf8').catch(() => '');
    }
    cwdSpy.mockRestore();
    expect(JSON.parse(raw.trim())).toMatchObject({ route: '/api/chat', clientId: 'client-2' });
  });
});
