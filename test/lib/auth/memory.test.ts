/*
 * 内存认证实例的契约用例（doc/user-auth.md §1）。
 * 覆盖 register → login → currentUser → logout 全流转与四个错误码，
 * 保证契约签名与判别联合形态不会被无意改坏。
 */
import { describe, expect, it } from 'vitest';
import { createInMemoryAuthProvider } from '../../../lib/auth/memory.ts';

const CREDENTIALS = { username: '学生甲', password: 'p@ssw0rd12' };

describe('createInMemoryAuthProvider（doc/user-auth.md §1 契约）', () => {
  it('register 成功自动登录，currentUser 返回该用户', async () => {
    const auth = createInMemoryAuthProvider();
    const registered = await auth.register(CREDENTIALS);
    expect(registered.ok).toBe(true);
    if (registered.ok) {
      expect(registered.value.displayName).toBe('学生甲');
      expect(registered.value.id).toBeTruthy();
    }
    const current = await auth.currentUser();
    expect(current.ok).toBe(true);
    if (current.ok) expect(current.value?.id).toBe((registered as { value: { id: string } }).value.id);
  });

  it('同名重复注册返回 user_exists，不覆盖原账号', async () => {
    const auth = createInMemoryAuthProvider();
    const first = await auth.register(CREDENTIALS);
    const second = await auth.register({ ...CREDENTIALS, password: 'another-pass-1' });
    expect(first.ok).toBe(true);
    expect(second.ok).toBe(false);
    if (!second.ok) expect(second.code).toBe('user_exists');
    // 原密码仍可登录：账号未被覆盖
    const login = await auth.login(CREDENTIALS);
    expect(login.ok).toBe(true);
  });

  it('login：user_unknown 与 invalid_credentials 分开返回', async () => {
    const auth = createInMemoryAuthProvider();
    await auth.register(CREDENTIALS);
    const unknown = await auth.login({ username: ' nobody ', password: 'p@ssw0rd12' });
    expect(unknown.ok).toBe(false);
    if (!unknown.ok) expect(unknown.code).toBe('user_unknown');
    const wrongPassword = await auth.login({ ...CREDENTIALS, password: 'wrong-pass-99' });
    expect(wrongPassword.ok).toBe(false);
    if (!wrongPassword.ok) expect(wrongPassword.code).toBe('invalid_credentials');
  });

  it('弱密码 / 空用户名返回 invalid_input', async () => {
    const auth = createInMemoryAuthProvider();
    const weak = await auth.register({ username: 'a', password: 'short' });
    expect(weak.ok).toBe(false);
    if (!weak.ok) expect(weak.code).toBe('invalid_input');
    const emptyName = await auth.register({ username: '   ', password: 'p@ssw0rd12' });
    expect(emptyName.ok).toBe(false);
    if (!emptyName.ok) expect(emptyName.code).toBe('invalid_input');
  });

  it('logout 后 currentUser 归 null；再 logout 返回 not_authenticated', async () => {
    const auth = createInMemoryAuthProvider();
    await auth.register(CREDENTIALS);
    const logout = await auth.logout();
    expect(logout.ok).toBe(true);
    const current = await auth.currentUser();
    expect(current.ok).toBe(true);
    if (current.ok) expect(current.value).toBeNull();
    const again = await auth.logout();
    expect(again.ok).toBe(false);
    if (!again.ok) expect(again.code).toBe('not_authenticated');
  });

  it('实例之间互不串扰（工厂语义）', async () => {
    const a = createInMemoryAuthProvider();
    const b = createInMemoryAuthProvider();
    await a.register(CREDENTIALS);
    const bCurrent = await b.currentUser();
    expect(bCurrent.ok).toBe(true);
    if (bCurrent.ok) expect(bCurrent.value).toBeNull();
  });
});
