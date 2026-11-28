/*
 * RAG 向量存储与检索入口（IndexedDB）
 *
 * 协议见 doc/browser-local-inference.md §5.2：
 * - 库 notesync-local-rag：store chunks（chunkId 主键 + Float32 向量 + 卡片元数据）、
 *   store meta（嵌入模型标记）；
 * - 首次检索惰性构建索引；换嵌入模型 → meta 不匹配 → 全量重建（dtype 微漂移不触发）；
 * - 本模块只做 IO 编排，打分排序在 ./search.ts 纯函数内。
 */
import { embedTexts } from "../embedding";
import { SEED_KNOWLEDGE } from "./seed";
import { rankChunks } from "./search";
import type { KnowledgeChunk, RagHit, RagSearchOptions } from "./types";

/** 嵌入模型版本标记：变更即全量重建索引 */
export const EMBEDDING_MODEL_ID = "bge-small-zh-v1.5";

const DB_NAME = "notesync-local-rag";
const DB_VERSION = 1;
const CHUNK_STORE = "chunks";
const META_STORE = "meta";
const META_KEY = "embedding";

interface StoredChunk {
  chunkId: string;
  vector: Float32Array;
  chunk: KnowledgeChunk;
}

interface EmbeddingMeta {
  model: string;
  dim: number;
}

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(CHUNK_STORE)) {
        db.createObjectStore(CHUNK_STORE, { keyPath: "chunkId" });
      }
      if (!db.objectStoreNames.contains(META_STORE)) {
        db.createObjectStore(META_STORE);
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error("IndexedDB 打开失败"));
  });
}

function idbGet<T>(db: IDBDatabase, store: string, key: string): Promise<T | undefined> {
  return new Promise((resolve, reject) => {
    const req = db.transaction(store, "readonly").objectStore(store).get(key);
    req.onsuccess = () => resolve(req.result as T | undefined);
    req.onerror = () => reject(req.error ?? new Error("IndexedDB 读取失败"));
  });
}

function idbGetAll<T>(db: IDBDatabase, store: string): Promise<T[]> {
  return new Promise((resolve, reject) => {
    const req = db.transaction(store, "readonly").objectStore(store).getAll();
    req.onsuccess = () => resolve(req.result as T[]);
    req.onerror = () => reject(req.error ?? new Error("IndexedDB 读取失败"));
  });
}

/** 重建单事务：清空 chunks、全量写入、更新 meta（半途失败整体回滚，不留脏索引） */
function idbRebuild(
  db: IDBDatabase,
  records: StoredChunk[],
  meta: EmbeddingMeta,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const tx = db.transaction([CHUNK_STORE, META_STORE], "readwrite");
    tx.objectStore(CHUNK_STORE).clear();
    for (const record of records) {
      tx.objectStore(CHUNK_STORE).put(record);
    }
    tx.objectStore(META_STORE).put(meta, META_KEY);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error("IndexedDB 写入失败"));
    tx.onabort = () => reject(tx.error ?? new Error("IndexedDB 事务中止"));
  });
}

/** 批量 upsert（不触碰 meta）：编程式知识卡写入与种子补齐共用 */
function idbPutChunks(db: IDBDatabase, records: StoredChunk[]): Promise<void> {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(CHUNK_STORE, "readwrite");
    for (const record of records) {
      tx.objectStore(CHUNK_STORE).put(record);
    }
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error("IndexedDB 写入失败"));
    tx.onabort = () => reject(tx.error ?? new Error("IndexedDB 事务中止"));
  });
}

let indexPromise: Promise<void> | null = null;
let cachedChunks: StoredChunk[] | null = null;

/** 种子卡 id 集合：用户卡判定（list/remove）与种子补齐都以它为准 */
const SEED_IDS = new Set(SEED_KNOWLEDGE.map((c) => c.id));

/** 嵌入文本构成（与旧服务端 RAG 保持一致：标题+正文+标签一并参与嵌入） */
function chunkText(chunk: KnowledgeChunk): string {
  return `${chunk.title}。${chunk.content}。${chunk.tags.join("，")}`;
}

/** 惰性构建/校验索引；失败后清空单例允许下次调用重试 */
async function buildIfStale(): Promise<void> {
  const db = await openDb();
  const [meta, stored] = await Promise.all([
    idbGet<EmbeddingMeta>(db, META_STORE, META_KEY),
    idbGetAll<StoredChunk>(db, CHUNK_STORE),
  ]);
  if (meta && meta.model === EMBEDDING_MODEL_ID && stored.length > 0) {
    // 索引健康：只补缺失的种子卡（用户卡已在库）。不再按「库存数 === 种子数」
    // 判定重建——那会把编程式添加的用户卡冲掉（doc/browser-local-inference.md §5.5）
    cachedChunks = stored;
    await ensureSeedCards(db, stored);
    return;
  }
  // 全量重建（首跑 / 换嵌入模型）：种子卡与已有用户卡一并重嵌——同库同向量空间，
  // 换模型后旧向量全部失效，用户卡也要换算，不能只重嵌种子（否则用户卡静默失联）
  const userCards = stored.filter((s) => !SEED_IDS.has(s.chunkId)).map((s) => s.chunk);
  const cards = [...SEED_KNOWLEDGE, ...userCards];
  const vectors = await embedTexts(cards.map(chunkText));
  const first = vectors[0];
  if (!first) throw new Error("嵌入结果为空，无法构建索引");
  const records: StoredChunk[] = cards.map((chunk, i) => {
    const vector = vectors[i];
    if (!vector) throw new Error(`嵌入结果缺失：${chunk.id}`);
    return { chunkId: chunk.id, vector, chunk };
  });
  await idbRebuild(db, records, {
    model: EMBEDDING_MODEL_ID,
    dim: first.length,
  });
  cachedChunks = records;
}

/** 索引健康时补齐缺失的种子卡（按 id 判定，upsert 语义，不动用户卡） */
async function ensureSeedCards(db: IDBDatabase, stored: StoredChunk[]): Promise<void> {
  const present = new Set(stored.map((s) => s.chunkId));
  const missing = SEED_KNOWLEDGE.filter((c) => !present.has(c.id));
  if (missing.length === 0) return;
  const vectors = await embedTexts(missing.map(chunkText));
  const records: StoredChunk[] = [];
  for (let i = 0; i < missing.length; i++) {
    const chunk = missing[i]!;
    const vector = vectors[i];
    if (!vector) throw new Error(`嵌入结果缺失：${chunk.id}`);
    records.push({ chunkId: chunk.id, vector, chunk });
  }
  await idbPutChunks(db, records);
  const byId = new Map((cachedChunks ?? stored).map((s) => [s.chunkId, s]));
  for (const record of records) byId.set(record.chunkId, record);
  cachedChunks = [...byId.values()];
}

function ensureIndex(): Promise<void> {
  if (!indexPromise) {
    indexPromise = buildIfStale().catch((err) => {
      indexPromise = null;
      cachedChunks = null;
      throw err;
    });
  }
  return indexPromise;
}

/**
 * 本地知识库检索入口。失败抛错由调用方决定（聊天链路静默跳过，不回落云端）。
 */
export async function searchKnowledge(
  query: string,
  options: RagSearchOptions = {},
): Promise<RagHit[]> {
  if (typeof indexedDB === "undefined") {
    throw new Error("本地检索仅能在浏览器环境运行");
  }
  if (!query.trim()) return [];
  await ensureIndex();
  const chunks = cachedChunks ?? (await idbGetAll<StoredChunk>(await openDb(), CHUNK_STORE));
  cachedChunks = chunks;
  const [queryVector] = await embedTexts([query]);
  if (!queryVector) return [];
  return rankChunks(
    queryVector,
    query,
    chunks.map((s) => s.chunk),
    chunks.map((s) => s.vector),
    options,
  );
}

// ---------------------------------------------------------------------------
// 编程式知识卡接入（doc/browser-local-inference.md §5.5，仅代码入口不设 UI）
// ---------------------------------------------------------------------------

export type KnowledgeCardValidation =
  | { ok: true; chunk: KnowledgeChunk }
  | { ok: false; id: string; reason: string };

/** 校验一张外部知识卡：逐字段判型，不合法返回原因（不抛错，不污染索引） */
export function validateKnowledgeCard(raw: unknown): KnowledgeCardValidation {
  const record = asRecordOrNull(raw);
  if (!record) return { ok: false, id: "", reason: "知识卡不是对象" };
  const id = typeof record.id === "string" ? record.id.trim() : "";
  if (!id) return { ok: false, id: "", reason: "id 缺失" };
  const title = typeof record.title === "string" ? record.title.trim() : "";
  if (!title) return { ok: false, id, reason: "title 缺失" };
  const content = typeof record.content === "string" ? record.content.trim() : "";
  if (!content) return { ok: false, id, reason: "content 缺失" };
  if (record.kind !== "knowledge" && record.kind !== "mistake") {
    return { ok: false, id, reason: "kind 必须是 knowledge 或 mistake" };
  }
  const subject = typeof record.subject === "string" ? record.subject.trim() : "";
  if (!subject) return { ok: false, id, reason: "subject 缺失" };
  if (!Array.isArray(record.tags) || record.tags.some((t) => typeof t !== "string")) {
    return { ok: false, id, reason: "tags 必须是字符串数组" };
  }
  const chunk: KnowledgeChunk = {
    id,
    title,
    kind: record.kind,
    subject,
    content,
    tags: record.tags as string[],
  };
  if (typeof record.source === "string" && record.source.trim()) {
    chunk.source = record.source.trim();
  }
  return { ok: true, chunk };
}

export interface AddKnowledgeResult {
  /** 成功写入（含同 id 覆盖）的张数 */
  added: number;
  /** 未通过校验或嵌入缺失的卡与原因 */
  skipped: Array<{ id: string; reason: string }>;
}

/**
 * 编程式添加知识卡：校验 → 嵌入 → upsert 进 chunks store（同 id 覆盖）。
 * 调用方需持有本地引擎租约（acquireLocalEngine，与检索同口径）；
 * 嵌入失败抛错由调用方处置。UI 不设入口（诚实接线，§5.5）。
 */
export async function addKnowledgeCards(rawCards: unknown[]): Promise<AddKnowledgeResult> {
  if (typeof indexedDB === "undefined") {
    throw new Error("本地检索仅能在浏览器环境运行");
  }
  const skipped: AddKnowledgeResult["skipped"] = [];
  const valid: KnowledgeChunk[] = [];
  for (const raw of rawCards) {
    const validated = validateKnowledgeCard(raw);
    if (validated.ok) {
      valid.push(validated.chunk);
    } else {
      skipped.push({ id: validated.id, reason: validated.reason });
    }
  }
  if (valid.length === 0) return { added: 0, skipped };

  await ensureIndex();
  const db = await openDb();
  const vectors = await embedTexts(valid.map(chunkText));
  const records: StoredChunk[] = [];
  for (let i = 0; i < valid.length; i++) {
    const chunk = valid[i]!;
    const vector = vectors[i];
    if (!vector) {
      skipped.push({ id: chunk.id, reason: "嵌入结果缺失" });
      continue;
    }
    records.push({ chunkId: chunk.id, vector, chunk });
  }
  if (records.length > 0) {
    await idbPutChunks(db, records);
    // 同步内存缓存（同 id 覆盖写），让本次写入对随后的检索立即可见
    const cache = cachedChunks ?? (await idbGetAll<StoredChunk>(db, CHUNK_STORE));
    const byId = new Map(cache.map((s) => [s.chunkId, s]));
    for (const record of records) byId.set(record.chunkId, record);
    cachedChunks = [...byId.values()];
  }
  return { added: records.length, skipped };
}

/** 列出非种子卡（编程式写入的用户卡；种子卡为只读基线不在此列） */
export async function listUserKnowledgeCards(): Promise<KnowledgeChunk[]> {
  if (typeof indexedDB === "undefined") {
    throw new Error("本地检索仅能在浏览器环境运行");
  }
  await ensureIndex();
  const stored = cachedChunks ?? (await idbGetAll<StoredChunk>(await openDb(), CHUNK_STORE));
  return stored.filter((s) => !SEED_IDS.has(s.chunkId)).map((s) => s.chunk);
}

/** 删除一张非种子卡；种子卡是只读基线，对其返回 false。返回 true 表示已删除 */
export async function removeKnowledgeCard(id: string): Promise<boolean> {
  if (SEED_IDS.has(id)) return false;
  if (typeof indexedDB === "undefined") {
    throw new Error("本地检索仅能在浏览器环境运行");
  }
  await ensureIndex();
  const db = await openDb();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(CHUNK_STORE, "readwrite");
    tx.objectStore(CHUNK_STORE).delete(id);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error("IndexedDB 删除失败"));
    tx.onabort = () => reject(tx.error ?? new Error("IndexedDB 事务中止"));
  });
  cachedChunks = (cachedChunks ?? []).filter((s) => s.chunkId !== id);
  return true;
}

/** 取自有字段对象（排除 null 与数组；local 模块内不引 history 原语，独立实现） */
function asRecordOrNull(raw: unknown): Record<string, unknown> | null {
  return raw && typeof raw === "object" && !Array.isArray(raw)
    ? (raw as Record<string, unknown>)
    : null;
}
