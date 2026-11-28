# 用户认证契约（lib/auth/，2026-11-28）

> 状态：契约已定稿（v1），**代码级入口、不设 UI**（AGENTS.md §8 诚实接线）。
> 真实后端未定，本文件只约定函数签名与错误形态；会话持久化、token、找回密码、
> 第三方登录**全部不在契约内**，后端定了再扩（刻意不做可插拔全家桶）。

## 1. 契约

`AuthProvider` 四个操作，结果一律 ok 判别联合（不抛错，与 lib/intake、
lib/diagnose 的失败契约同口径）：

| 操作 | 成功 | 失败 code |
|---|---|---|
| `register({username, password})` | ok + AuthUser（自动登录） | `invalid_input` / `user_exists` |
| `login({username, password})` | ok + AuthUser | `invalid_input` / `user_unknown` / `invalid_credentials` |
| `logout()` | ok + null | `not_authenticated`（无会话，非破坏性答复） |
| `currentUser()` | ok + AuthUser 或 null（未登录是正常状态） | — |

- `AuthUser = { id, displayName }`；id 由实现方生成，接入真实后端后契约保持稳定。
- password 规则 8~128 字符（占位实现校验；真实后端会重新校验）。

## 2. 实现

- `memory.ts` `createInMemoryAuthProvider()`：**内存占位**，唯一可用实现。
  账号存进程内存 Map，不落盘、进程重启即失；SHA-256 只避免明文留存于内存对象，
  无防暴力破解与速率限制，**不具备任何生产安全属性，不得对用户暴露**。
- 工厂函数而非模块级单例：会话归属由调用方持有（接 store 还是接后端 SDK，
  等真实后端定了再定），测试实例互不串扰。

## 3. 迁移点（真实后端接入时）

1. 新增后端实现 `AuthProvider`（token 存取、刷新逻辑收在实现内部，契约不变）；
2. 调用方从 `createInMemoryAuthProvider()` 切换到后端实现（唯一改动点）；
3. `user_unknown` / `invalid_credentials` 是否合并为单一 `invalid_credentials`
   （防用户名枚举）由后端安全口径决定，届时更新本表；
4. 注册即登录的语义（当前占位实现 register 成功后自动建会话）如与后端不符，
   在实现层收敛，不改契约。
