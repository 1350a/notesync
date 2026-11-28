/**
 * 内存占位实现（lib/auth/types.ts AuthProvider 的唯一实现，2026-11-28）。
 *
 * ⚠️ 仅满足「契约可测 + 本地联调」：账号存进程内存（Map），**不落盘、进程重启即失，
 * 无防暴力破解、无速率限制**。生产接入真实后端前不得以任何形式对用户暴露——
 * 这里没有也不该有任何「本地安全存储」的伪装（SHA-256 只防明文落日志，不防攻击）。
 */
import { generateId } from '../client-id.ts';
import type { AuthCredentials, AuthProvider, AuthResult, AuthUser } from './types.ts';

/** 密码规则（占位实现口径；真实后端会重新校验） */
const MIN_PASSWORD_CHARS = 8;
const MAX_PASSWORD_CHARS = 128;
const MAX_USERNAME_CHARS = 50;

interface StoredAccount {
  user: AuthUser;
  passwordHash: string;
}

/** SHA-256 摘要（Web Crypto，async 与契约签名对齐；仅避免明文留存于内存对象） */
async function hashPassword(password: string): Promise<string> {
  const data = new TextEncoder().encode(password);
  const digest = await crypto.subtle.digest('SHA-256', data);
  return Array.from(new Uint8Array(digest))
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join('');
}

/** 字段级校验：失败返回面向用户的文案（code 恒为 invalid_input） */
function validateCredentials(credentials: AuthCredentials): string | null {
  const username = credentials.username?.trim() ?? '';
  if (!username) return '用户名不能为空';
  if (username.length > MAX_USERNAME_CHARS) return `用户名不能超过 ${MAX_USERNAME_CHARS} 字符`;
  const password = credentials.password ?? '';
  if (password.length < MIN_PASSWORD_CHARS) return `密码至少 ${MIN_PASSWORD_CHARS} 字符`;
  if (password.length > MAX_PASSWORD_CHARS) return `密码不能超过 ${MAX_PASSWORD_CHARS} 字符`;
  return null;
}

/** 创建一个独立的内存认证实例（测试互不串扰；不做模块级单例——会话归属由调用方持有） */
export function createInMemoryAuthProvider(): AuthProvider {
  const accounts = new Map<string, StoredAccount>();
  const byUsername = new Map<string, string>();
  let currentUserId: string | null = null;

  return {
    async register(credentials: AuthCredentials): Promise<AuthResult<AuthUser>> {
      const invalid = validateCredentials(credentials);
      if (invalid) return { ok: false, code: 'invalid_input', message: invalid };
      const username = credentials.username.trim();
      if (byUsername.has(username)) {
        return { ok: false, code: 'user_exists', message: '用户名已存在' };
      }
      const user: AuthUser = { id: generateId(), displayName: username };
      accounts.set(user.id, { user, passwordHash: await hashPassword(credentials.password) });
      byUsername.set(username, user.id);
      currentUserId = user.id;
      return { ok: true, value: user };
    },

    async login(credentials: AuthCredentials): Promise<AuthResult<AuthUser>> {
      const invalid = validateCredentials(credentials);
      if (invalid) return { ok: false, code: 'invalid_input', message: invalid };
      const username = credentials.username.trim();
      const accountId = byUsername.get(username);
      const account = accountId ? accounts.get(accountId) : undefined;
      if (!account) {
        return { ok: false, code: 'user_unknown', message: '用户不存在' };
      }
      const passwordHash = await hashPassword(credentials.password);
      if (passwordHash !== account.passwordHash) {
        return { ok: false, code: 'invalid_credentials', message: '密码不正确' };
      }
      currentUserId = account.user.id;
      return { ok: true, value: account.user };
    },

    async logout(): Promise<AuthResult<null>> {
      if (!currentUserId) {
        return { ok: false, code: 'not_authenticated', message: '当前没有已登录会话' };
      }
      currentUserId = null;
      return { ok: true, value: null };
    },

    async currentUser(): Promise<AuthResult<AuthUser | null>> {
      const account = currentUserId ? accounts.get(currentUserId) : undefined;
      return { ok: true, value: account?.user ?? null };
    },
  };
}
