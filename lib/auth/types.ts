/**
 * 用户注册 / 登录的最小契约（2026-11-28 抽象，代码级入口、不设 UI）。
 *
 * 边界（刻意收窄，等真实后端定下来再扩）：
 * - 只定义 register / login / logout / currentUser 四个操作的函数签名与错误形态，
 *   不做会话持久化、token 刷新、找回密码、第三方登录——没有真实后端之前，
 *   这些设计全是猜测；
 * - 结果一律走 ok 判别联合，不抛错（与 lib/intake、lib/diagnose 的失败契约同口径），
 *   调用方按 code 区分提示口径；
 * - 未接后端前的可用实现只有 memory.ts 的**内存占位**：不落盘、进程重启即失、
 *   不具备任何生产安全属性，仅满足契约可测与联调。
 */

/** 已登录用户的最小表示（真实后端接入后字段按需扩展，id 契约保持稳定） */
export interface AuthUser {
  id: string;
  displayName: string;
}

/** 注册 / 登录凭据。password 规则：8~128 字符（占位实现校验，真实后端会重新校验） */
export interface AuthCredentials {
  username: string;
  password: string;
}

export type AuthErrorCode =
  /** 凭据字段缺失 / 超长 / 密码强度不足等输入问题 */
  | 'invalid_input'
  /** 注册时用户名已存在 */
  | 'user_exists'
  /** 登录时用户名不存在 */
  | 'user_unknown'
  /** 登录时密码不匹配 */
  | 'invalid_credentials'
  /** 当前无已登录会话（logout / currentUser 的非破坏性答复） */
  | 'not_authenticated';

/** ok 判别联合：失败必带 code（调用方据此区分提示口径）与面向用户的 message */
export type AuthResult<T> =
  | { ok: true; value: T }
  | { ok: false; code: AuthErrorCode; message: string };

/**
 * 认证提供方契约。实现方（占位 / 真实后端）必须：
 * - register 幂等失败：同名用户已存在返回 user_exists，不覆盖；
 * - login 不泄露用户是否存在与密码哪个错了的区分度以外的信息
 *   （user_unknown / invalid_credentials 分开是给本地联调用的，真实后端可合并）；
 * - currentUser 未登录时返回 ok + null（这是正常状态，不是错误）。
 */
export interface AuthProvider {
  register(credentials: AuthCredentials): Promise<AuthResult<AuthUser>>;
  login(credentials: AuthCredentials): Promise<AuthResult<AuthUser>>;
  /** 登出当前会话；未登录时返回 not_authenticated（不抛错） */
  logout(): Promise<AuthResult<null>>;
  /** 当前会话用户；未登录返回 ok + null */
  currentUser(): Promise<AuthResult<AuthUser | null>>;
}
