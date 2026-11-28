/**
 * 用户认证契约聚合出口（契约见 ./types.ts，占位实现见 ./memory.ts）。
 */
export type {
  AuthUser,
  AuthCredentials,
  AuthErrorCode,
  AuthResult,
  AuthProvider,
} from './types.ts';
export { createInMemoryAuthProvider } from './memory.ts';
