import type { ChatMsg } from '@/api/client';
import { estimateTextTokens } from '@/skills/types';
import { ref } from 'vue';

export interface AutoTagSessionEntry {
  chatId: string;
  /** 静态前缀指纹：后端/协议/技能/视角/极速模式/渠道/角色卡任一变动即失效重开 */
  prefixFingerprint: string;
  /** Append-only 完整消息列表（静态前缀 + 历史轮次 + 已按需加载的参考文件） */
  messages: ChatMsg[];
  /** 本会话中已经提供过的按需技能/参考引用 ID（防跨楼重复读取） */
  loadedRefIds: Set<string>;
  /** 本会话中已经发送过的世界书条目内容指纹（蓝灯/重复绿灯不重复发，仅发新增或变化条目） */
  sentWorldInfoHashes: Set<string>;
  /** 最近一次成功落盘的楼层号 */
  lastFloor: number;
  /** 估算累计 Token 数 */
  estimatedTokens: number;
  /** 本会话累计成功服务的楼层数 */
  turns: number;
  createdAt: number;
  lastUsedAt: number;
}

export interface AutoTagSessionStats {
  active: boolean;
  turns: number;
  estimatedTokens: number;
  loadedRefsCount: number;
  lastFloor: number;
  lastUsedAt: number;
}

const MAX_CACHED_CHATS = 5;
const sessions = new Map<string, AutoTagSessionEntry>();

/** 响应式版本号：用于驱动设置页实时刷新会话缓存统计，不把大消息数组放进 Vue reactive。 */
export const sessionCacheTick = ref(0);

function bumpTick(): void {
  sessionCacheTick.value += 1;
}

export function estimateMessagesTokens(messages: ChatMsg[]): number {
  let total = 0;
  for (const msg of messages) {
    // 每条消息角色/封装约 6 tokens 开销
    total += 6 + estimateTextTokens(msg.content);
  }
  return total;
}

/** 轻量稳定字符串哈希，用于把角色卡/人设放进前缀指纹而不在内存里保存第二份原文。 */
export function quickFingerprintHash(text: string): string {
  let h = 2166136261;
  for (let i = 0; i < text.length; i += 1) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return `${text.length}:${(h >>> 0).toString(36)}`;
}

export function filterUnsentWorldInfoChunks(
  chunks: string[],
  alreadySentHashes: ReadonlySet<string>,
): { unsentChunks: string[]; nextHashes: Set<string> } {
  const nextHashes = new Set(alreadySentHashes);
  const unsentChunks: string[] = [];
  for (const chunk of chunks) {
    const trimmed = chunk.trim();
    if (!trimmed) continue;
    const hash = quickFingerprintHash(trimmed);
    if (nextHashes.has(hash)) continue;
    nextHashes.add(hash);
    unsentChunks.push(trimmed);
  }
  return { unsentChunks, nextHashes };
}

/**
 * 检查当前聊天是否命中可复用的滚动会话：
 * 满足 ① 同聊天 ② 静态前缀指纹完全一致 ③ 楼层单调递增（排除重 roll/回退）
 * ④ 未超过空闲过期小时数 ⑤ 加上本轮增量后不超过 maxTokens 上限。
 */
export function getReusableAutoTagSession(params: {
  chatId: string;
  prefixFingerprint: string;
  floor: number;
  maxTokens: number;
  ttlHours: number;
  nextTurnEstimatedTokens?: number;
  now?: number;
}): AutoTagSessionEntry | null {
  const { chatId, prefixFingerprint, floor, maxTokens, ttlHours } = params;
  const now = params.now ?? Date.now();
  const entry = sessions.get(chatId);
  if (!entry) return null;

  const ttlMs = Math.max(0.5, ttlHours) * 3_600_000;
  if (now - entry.lastUsedAt > ttlMs) {
    sessions.delete(chatId);
    bumpTick();
    return null;
  }
  if (entry.prefixFingerprint !== prefixFingerprint) return null;
  if (floor <= entry.lastFloor) return null;
  const projected = entry.estimatedTokens + (params.nextTurnEstimatedTokens ?? 0);
  if (projected > maxTokens) return null;

  return entry;
}

/**
 * 将成功完成的一轮（单轮或含按需参考的二轮）Append-Only 写入滚动会话。
 * 写入后若超出 maxTokens 上限，会在下一次请求时自动重开新会话。
 */
export function commitAutoTagSession(params: {
  chatId: string;
  prefixFingerprint: string;
  messages: ChatMsg[];
  loadedRefIds: Iterable<string>;
  sentWorldInfoHashes?: Iterable<string>;
  floor: number;
  turns: number;
  createdAt?: number;
  now?: number;
}): AutoTagSessionEntry {
  const now = params.now ?? Date.now();
  const existing = sessions.get(params.chatId);
  const entry: AutoTagSessionEntry = {
    chatId: params.chatId,
    prefixFingerprint: params.prefixFingerprint,
    messages: params.messages.map(m => ({ role: m.role, content: m.content })),
    loadedRefIds: new Set(params.loadedRefIds),
    sentWorldInfoHashes: new Set(params.sentWorldInfoHashes ?? []),
    lastFloor: params.floor,
    estimatedTokens: estimateMessagesTokens(params.messages),
    turns: params.turns,
    createdAt: params.createdAt ?? existing?.createdAt ?? now,
    lastUsedAt: now,
  };

  // LRU 刷新：删后重插，超出上限淘汰最久未用聊天
  sessions.delete(params.chatId);
  sessions.set(params.chatId, entry);
  while (sessions.size > MAX_CACHED_CHATS) {
    const oldestKey = sessions.keys().next().value;
    if (oldestKey === undefined) break;
    sessions.delete(oldestKey);
  }
  bumpTick();
  return entry;
}

export function clearAutoTagSession(chatId?: string): void {
  if (chatId) {
    if (sessions.delete(chatId)) bumpTick();
  } else if (sessions.size) {
    sessions.clear();
    bumpTick();
  }
}

export function getAutoTagSessionStats(
  chatId: string,
  ttlHours = 4,
  now: number = Date.now(),
): AutoTagSessionStats {
  // 订阅 tick 以支持 Vue computed 自动刷新
  void sessionCacheTick.value;
  const entry = chatId ? sessions.get(chatId) : undefined;
  if (!entry || now - entry.lastUsedAt > Math.max(0.5, ttlHours) * 3_600_000) {
    return {
      active: false,
      turns: 0,
      estimatedTokens: 0,
      loadedRefsCount: 0,
      lastFloor: -1,
      lastUsedAt: 0,
    };
  }
  return {
    active: true,
    turns: entry.turns,
    estimatedTokens: entry.estimatedTokens,
    loadedRefsCount: entry.loadedRefIds.size,
    lastFloor: entry.lastFloor,
    lastUsedAt: entry.lastUsedAt,
  };
}
