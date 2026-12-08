import { beforeEach, describe, expect, it } from 'vitest';
import type { ChatMsg } from '@/api/client';
import {
  clearAutoTagSession,
  commitAutoTagSession,
  estimateMessagesTokens,
  filterUnsentWorldInfoChunks,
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

  it('世界书按条去重：已发过且未变化的蓝灯/绿灯跳过，仅发送新增或内容变化的条目', () => {
    const turn1 = filterUnsentWorldInfoChunks(
      ['蓝灯：学园都市设定', '绿灯：教室描述 v1'],
      new Set(),
    );
    expect(turn1.unsentChunks).toEqual(['蓝灯：学园都市设定', '绿灯：教室描述 v1']);

    // 第 2 轮：蓝灯未变、教室描述未变、新增食堂描述
    const turn2 = filterUnsentWorldInfoChunks(
      ['蓝灯：学园都市设定', '绿灯：教室描述 v1', '绿灯：食堂描述'],
      turn1.nextHashes,
    );
    expect(turn2.unsentChunks).toEqual(['绿灯：食堂描述']);

    // 第 3 轮：全部已发且无变化 -> 空数组（0 额外 Token）
    const turn3 = filterUnsentWorldInfoChunks(
      ['蓝灯：学园都市设定', '绿灯：食堂描述'],
      turn2.nextHashes,
    );
    expect(turn3.unsentChunks).toEqual([]);

    // 第 4 轮：EJS 动态条目内容变更 -> 自动作为增量发送
    const turn4 = filterUnsentWorldInfoChunks(
      ['蓝灯：学园都市设定', '绿灯：教室描述 v2（天色已黑）'],
      turn3.nextHashes,
    );
    expect(turn4.unsentChunks).toEqual(['绿灯：教室描述 v2（天色已黑）']);
  });
});
