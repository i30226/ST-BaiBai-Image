import { beforeEach, describe, expect, it } from 'vitest';
import type { ChatMsg } from '@/api/client';
import {
  clearAutoTagSession,
  commitAutoTagSession,
  estimateMessagesTokens,
  getAutoTagSessionStats,
  getReusableAutoTagSession,
} from './sessionCache';

describe('autoTag 滚动会话缓存', () => {
  beforeEach(() => {
    clearAutoTagSession();
  });

  const baseMsgs: ChatMsg[] = [
    { role: 'system', content: 'static prefix' },
    { role: 'user', content: 'floor 1 story' },
    { role: 'assistant', content: '{"images":[],"changes":[]}' },
  ];

  it('同聊天、同指纹、楼层递增且在 Token/TTL 范围内命中缓存并保留已读参考', () => {
    const t0 = 1_700_000_000_000;
    commitAutoTagSession({
      chatId: 'chat-a',
      prefixFingerprint: 'fp-1',
      messages: baseMsgs,
      loadedRefIds: ['sk_1/references/lighting.md'],
      floor: 1,
      turns: 1,
      now: t0,
    });

    const hit = getReusableAutoTagSession({
      chatId: 'chat-a',
      prefixFingerprint: 'fp-1',
      floor: 3,
      maxTokens: 300_000,
      ttlHours: 4,
      nextTurnEstimatedTokens: 500,
      now: t0 + 2 * 3_600_000, // 2 小时后仍在 4 小时 TTL 内
    });
    expect(hit).not.toBeNull();
    expect(hit?.turns).toBe(1);
    expect(hit?.loadedRefIds.has('sk_1/references/lighting.md')).toBe(true);

    const stats = getAutoTagSessionStats('chat-a', 4, t0 + 2 * 3_600_000);
    expect(stats.active).toBe(true);
    expect(stats.turns).toBe(1);
    expect(stats.loadedRefsCount).toBe(1);
    expect(stats.estimatedTokens).toBe(estimateMessagesTokens(baseMsgs));
  });

  it('指纹变动（修改技能/视角/极速模式等）或楼层回退时不复用旧会话', () => {
    const t0 = 1_700_000_000_000;
    commitAutoTagSession({
      chatId: 'chat-a',
      prefixFingerprint: 'fp-1',
      messages: baseMsgs,
      loadedRefIds: [],
      floor: 5,
      turns: 2,
      now: t0,
    });

    // 指纹变化
    expect(
      getReusableAutoTagSession({
        chatId: 'chat-a',
        prefixFingerprint: 'fp-2',
        floor: 6,
        maxTokens: 300_000,
        ttlHours: 4,
        now: t0 + 1000,
      }),
    ).toBeNull();

    // 楼层回退或同楼重跑
    expect(
      getReusableAutoTagSession({
        chatId: 'chat-a',
        prefixFingerprint: 'fp-1',
        floor: 5,
        maxTokens: 300_000,
        ttlHours: 4,
        now: t0 + 1000,
      }),
    ).toBeNull();
  });

  it('超过 maxTokens 上限或超过空闲小时数时自动失效', () => {
    const t0 = 1_700_000_000_000;
    commitAutoTagSession({
      chatId: 'chat-a',
      prefixFingerprint: 'fp-1',
      messages: baseMsgs,
      loadedRefIds: [],
      floor: 1,
      turns: 1,
      now: t0,
    });

    // 超过 Token 上限
    expect(
      getReusableAutoTagSession({
        chatId: 'chat-a',
        prefixFingerprint: 'fp-1',
        floor: 2,
        maxTokens: 100,
        ttlHours: 4,
        nextTurnEstimatedTokens: 90,
        now: t0 + 1000,
      }),
    ).toBeNull();

    // 超过 TTL（4 小时 + 1 分钟）
    expect(
      getReusableAutoTagSession({
        chatId: 'chat-a',
        prefixFingerprint: 'fp-1',
        floor: 2,
        maxTokens: 300_000,
        ttlHours: 4,
        now: t0 + 4 * 3_600_000 + 60_000,
      }),
    ).toBeNull();
  });
});
