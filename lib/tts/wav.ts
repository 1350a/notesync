/**
 * WAV 编码工具：合成产物（ArrayBuffer）→ base64 出站形态。
 * 全引擎共用（真实引擎与 mock 产物统一走这里），自 mock.ts 迁出以消除
 * 「mock 是必经路径」的错觉。
 */

/** 服务端出 base64（Node Buffer；仅 route 在 node runtime 引用） */
export function toWavBase64(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString('base64');
}
