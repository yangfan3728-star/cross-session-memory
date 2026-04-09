/**
 * Cross-Session Memory Plugin v2（跨会话记忆增强 - 向量检索版）
 *
 * v1 → v2 改造：关键词匹配 → Ollama embedding 向量检索
 *
 * 核心变化：
 * 1. 用 Ollama nomic-embed-text 对记忆 chunk 做 embedding
 * 2. 用 cosine similarity 做语义检索，替代关键词匹配
 * 3. 内存缓存 embedding 结果，避免重复计算
 * 4. 只索引 MEMORY.md + 最近 N 天的记忆文件（不索引 archive）
 *
 * 小圆 ⭕ 2026-04-08 v2
 */

import { definePluginEntry } from "openclaw/plugin-sdk/plugin-entry";
import { readFileSync, readdirSync, existsSync, statSync } from "fs";
import { join, basename } from "path";

// ============================================================
// 配置
// ============================================================

const MAX_INJECT_CHARS = 2000;
const MAX_MEMORY_FILES = 7;
const MIN_PROMPT_LENGTH = 10;
const CHUNK_SIZE = 400;        // 每个 chunk 约 400 字符（平衡精度和数量）
const CHUNK_OVERLAP = 100;     // chunk 之间重叠 100 字符
const TOP_K = 5;               // 返回最相关的 5 个 chunk
const MIN_SCORE = 0.50;        // 最低相似度阈值（向量检索精度高，阈值可以高一些）
const OLLAMA_URL = "http://localhost:11434/api/embeddings";
const EMBED_MODEL = "nomic-embed-text";
const CACHE_TTL_MS = 30 * 60 * 1000; // 缓存 30 分钟（减少重复计算）
const MAX_CHUNKS_PER_FILE = 30; // 每个文件最多 30 个 chunk（防止大文件爆炸）
const EMBED_CONCURRENCY = 5;    // 并行 embedding 请求数

// ============================================================
// Embedding 缓存
// ============================================================

interface CacheEntry {
  embedding: number[];
  timestamp: number;
}

interface ChunkMeta {
  text: string;
  source: string;
  embedding: number[];
}

// 文件内容哈希 → chunk embeddings 缓存
const fileCache = new Map<string, { mtime: number; chunks: ChunkMeta[] }>();

// 单个文本的 embedding 缓存
const embedCache = new Map<string, CacheEntry>();

// ============================================================
// 向量计算
// ============================================================

function cosineSimilarity(a: number[], b: number[]): number {
  let dot = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  const denom = Math.sqrt(na) * Math.sqrt(nb);
  return denom === 0 ? 0 : dot / denom;
}

// ============================================================
// Ollama Embedding
// ============================================================

async function getEmbedding(text: string): Promise<number[] | null> {
  // 检查缓存
  const cached = embedCache.get(text);
  if (cached && Date.now() - cached.timestamp < CACHE_TTL_MS) {
    return cached.embedding;
  }

  try {
    const resp = await fetch(OLLAMA_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model: EMBED_MODEL, prompt: text }),
      signal: AbortSignal.timeout(5000),
    });

    if (!resp.ok) return null;

    const data = await resp.json() as { embedding?: number[] };
    if (!data.embedding || data.embedding.length === 0) return null;

    // 存入缓存
    embedCache.set(text, { embedding: data.embedding, timestamp: Date.now() });

    return data.embedding;
  } catch {
    return null;
  }
}

// ============================================================
// 文本分 chunk
// ============================================================

function chunkText(content: string, source: string): { text: string; source: string }[] {
  const chunks: { text: string; source: string }[] = [];

  // 先按 ## 标题分段
  const sections = content.split(/^(?=## )/m).filter(s => s.trim().length > 20);

  for (const section of sections) {
    // 提取标题作为上下文前缀
    const titleMatch = section.match(/^(##+ .+)/);
    const titlePrefix = titleMatch ? titleMatch[1] + "\n" : "";

    if (section.length <= CHUNK_SIZE) {
      chunks.push({ text: section.trim(), source });
    } else {
      // 优先按子标题 (###) 或空行分割
      const subSections = section.split(/\n(?=### |\n(?=- |\d+\. ))/).filter(s => s.trim().length > 10);
      
      for (const sub of subSections) {
        if (sub.length <= CHUNK_SIZE) {
          // 小段落加标题前缀
          const text = (sub.startsWith("##") ? sub : titlePrefix + sub).trim();
          if (text.length > 20) chunks.push({ text, source });
        } else {
          // 大段落按 CHUNK_SIZE 切分
          let pos = 0;
          while (pos < sub.length) {
            const end = Math.min(pos + CHUNK_SIZE, sub.length);
            const chunk = (pos === 0 ? titlePrefix : "") + sub.slice(pos, end).trim();
            if (chunk.length > 20) chunks.push({ text: chunk, source });
            pos += CHUNK_SIZE - CHUNK_OVERLAP;
          }
        }
      }
    }
  }

  // 限制每个文件的 chunk 数量
  return chunks.slice(0, MAX_CHUNKS_PER_FILE);
}

// ============================================================
// 文件索引（带缓存）
// ============================================================

async function indexFile(filePath: string, source: string): Promise<ChunkMeta[]> {
  try {
    const stat = statSync(filePath);
    const mtime = stat.mtimeMs;

    // 检查缓存：文件没修改就不重新索引
    const cached = fileCache.get(filePath);
    if (cached && cached.mtime === mtime) {
      return cached.chunks;
    }

    const content = readFileSync(filePath, "utf-8");
    const rawChunks = chunkText(content, source);

    // 并行获取 embedding（控制并发度）
    const indexedChunks: ChunkMeta[] = [];
    for (let i = 0; i < rawChunks.length; i += EMBED_CONCURRENCY) {
      const batch = rawChunks.slice(i, i + EMBED_CONCURRENCY);
      const results = await Promise.all(
        batch.map(async (chunk) => {
          const embedding = await getEmbedding(chunk.text);
          return embedding ? { text: chunk.text, source: chunk.source, embedding } : null;
        })
      );
      for (const r of results) {
        if (r) indexedChunks.push(r);
      }
    }

    // 写入缓存
    fileCache.set(filePath, { mtime, chunks: indexedChunks });

    return indexedChunks;
  } catch {
    return [];
  }
}

// ============================================================
// 主检索函数
// ============================================================

async function vectorSearch(
  workspacePath: string,
  query: string,
  logger?: { info: (msg: string) => void; warn: (msg: string) => void }
): Promise<{ text: string; source: string; score: number }[]> {
  // 1. 获取 query embedding
  const queryEmb = await getEmbedding(query);
  if (!queryEmb) {
    logger?.warn("[cross-session-memory] Failed to get query embedding, falling back to empty");
    return [];
  }

  // 2. 收集所有需要索引的文件
  const filesToIndex: { path: string; source: string }[] = [];

  // MEMORY.md
  const memoryMd = join(workspacePath, "MEMORY.md");
  if (existsSync(memoryMd)) {
    filesToIndex.push({ path: memoryMd, source: "MEMORY.md" });
  }

  // 最近 N 天的每日记忆
  const memoryDir = join(workspacePath, "memory");
  if (existsSync(memoryDir)) {
    try {
      const files = readdirSync(memoryDir)
        .filter(f => /^\d{4}-\d{2}-\d{2}\.md$/.test(f))
        .sort()
        .reverse()
        .slice(0, MAX_MEMORY_FILES);

      for (const f of files) {
        filesToIndex.push({ path: join(memoryDir, f), source: f });
      }
    } catch { /* ignore */ }
  }

  // 3. 索引所有文件
  const allChunks: ChunkMeta[] = [];
  for (const file of filesToIndex) {
    const chunks = await indexFile(file.path, file.source);
    allChunks.push(...chunks);
  }

  if (allChunks.length === 0) return [];

  // 4. 计算 cosine similarity 并排序
  const scored = allChunks.map(chunk => ({
    text: chunk.text,
    source: chunk.source,
    score: cosineSimilarity(queryEmb, chunk.embedding),
  }));

  scored.sort((a, b) => b.score - a.score);

  // 5. 取 top-K 且 score >= MIN_SCORE
  const results = scored
    .filter(s => s.score >= MIN_SCORE)
    .slice(0, TOP_K);

  return results;
}

// ============================================================
// 插件注册
// ============================================================

export default definePluginEntry({
  id: "cross-session-memory",
  name: "跨会话记忆增强 v2",
  description: "基于向量检索的跨会话记忆自动注入",

  register(api) {
    api.registerHook(
      "before_prompt_build",
      async (event, ctx) => {
        const prompt = (event as any)?.prompt || "";

        // 跳过条件
        if (!prompt || prompt.length < MIN_PROMPT_LENGTH) return;
        if (prompt.includes("HEARTBEAT") || prompt.includes("heartbeat")) return;
        if (prompt.includes("秘书模式") || prompt.includes("通信检查")) return;

        const workspacePath = (ctx as any)?.workspace || (ctx as any)?.agentDir || process.cwd();

        try {
          const results = await vectorSearch(workspacePath, prompt, api.logger as any);

          if (results.length === 0) return;

          // 构造注入文本，控制总长度
          const lines: string[] = [];
          lines.push("## 🧠 跨会话记忆（向量检索）");
          lines.push("");

          let totalChars = 0;
          for (const r of results) {
            const preview = r.text.split("\n").slice(0, 6).join("\n");
            const entry = `**[${r.source}]** (${r.score.toFixed(2)})\n${preview}\n`;

            if (totalChars + entry.length > MAX_INJECT_CHARS) break;

            lines.push(entry);
            totalChars += entry.length;
          }

          lines.push("---");

          const injection = lines.join("\n");
          return { appendSystemContext: injection };
        } catch (err: any) {
          api.logger.warn(`[cross-session-memory] Error: ${err?.message}`);
          return;
        }
      },
    );

    api.logger.info("[cross-session-memory] Plugin v2 registered ✅ hook=before_prompt_build (vector search)");
  },
});
