import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ApiChannel } from '@/state/settings';
import {
  OPENCODE_GO_BASE_URL,
  OPENCODE_GO_PRESET_ID,
  applyChannelPreset,
  normalizeCustomHeaders,
} from './channelPresets';
import { buildRequestBody, fetchModels } from './client';

vi.mock('@/st/context', () => ({
  getContext: () => ({ getRequestHeaders: () => ({ 'X-CSRF': 'tok' }) }),
}));

const baseChannel: ApiChannel = {
  id: 'ch_test',
  name: '新渠道',
  url: '',
  key: 'sk-my-key',
  model: '',
  temperature: 1,
  maxTokens: 65535,
  timeoutSec: 180,
  stream: false,
  excludeParams: [],
  reasoningEffort: '',
};

describe('normalizeCustomHeaders', () => {
  it('清洗空白键与空值，并去除首尾空白', () => {
    expect(
      normalizeCustomHeaders({
        ' x-opencode-session ': ' sess-1 ',
        '': 'ignored',
        'X-Empty': '   ',
        'X-Num': 123,
      }),
    ).toEqual({ 'x-opencode-session': 'sess-1' });
  });

  it('非法输入返回空对象', () => {
    expect(normalizeCustomHeaders(null)).toEqual({});
    expect(normalizeCustomHeaders(['a'])).toEqual({});
  });
});

describe('OpenCode Go API 预设', () => {
  it('填入 OpenCode Go 地址、流式与稳定会话请求头，同时保留已有 id 与密钥', () => {
    const applied = applyChannelPreset(baseChannel, OPENCODE_GO_PRESET_ID);
    expect(applied.id).toBe('ch_test');
    expect(applied.key).toBe('sk-my-key');
    expect(applied.name).toBe('OpenCode Go');
    expect(applied.url).toBe(OPENCODE_GO_BASE_URL);
    expect(applied.stream).toBe(true);
    expect(applied.customHeaders?.['x-opencode-session']).toMatch(/^st-baibai-image-/);
  });

  it('重复应用预设时保留已有的 x-opencode-session 与已填写的模型名', () => {
    const applied = applyChannelPreset(
      {
        ...baseChannel,
        model: 'opencode-go/glm-5',
        customHeaders: { 'x-opencode-session': 'my-fixed-session', 'X-Extra': '1' },
      },
      OPENCODE_GO_PRESET_ID,
    );
    expect(applied.model).toBe('opencode-go/glm-5');
    expect(applied.customHeaders).toEqual({
      'x-opencode-session': 'my-fixed-session',
      'X-Extra': '1',
    });
  });
});

describe('customHeaders 透传到 ST custom 源', () => {
  const msgs = [{ role: 'user' as const, content: 'hi' }];

  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it('配置 customHeaders 但未设 reasoningEffort 时切 custom 源，仅发 custom_include_headers', () => {
    const body = buildRequestBody(
      {
        ...baseChannel,
        url: OPENCODE_GO_BASE_URL,
        model: 'opencode-go/glm-5',
        customHeaders: { 'x-opencode-session': 'sess-123' },
      },
      msgs,
      OPENCODE_GO_BASE_URL,
      true,
    );
    expect(body.chat_completion_source).toBe('custom');
    expect(body.custom_url).toBe(OPENCODE_GO_BASE_URL);
    expect(body.custom_include_body).toBeUndefined();
    expect(JSON.parse(body.custom_include_headers as string)).toEqual({
      Authorization: 'Bearer sk-my-key',
      'x-opencode-session': 'sess-123',
    });
  });

  it('customHeaders 显式含 Authorization 时不重复生成两份 Authorization', () => {
    const body = buildRequestBody(
      {
        ...baseChannel,
        url: OPENCODE_GO_BASE_URL,
        model: 'm',
        customHeaders: { authorization: 'Bearer override-key', 'X-Foo': 'bar' },
      },
      msgs,
      OPENCODE_GO_BASE_URL,
      false,
    );
    expect(JSON.parse(body.custom_include_headers as string)).toEqual({
      authorization: 'Bearer override-key',
      'X-Foo': 'bar',
    });
  });

  it('fetchModels 在配置 customHeaders 时也经 custom 源透传请求头', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ data: [{ id: 'opencode-go/glm-5' }] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    );

    const list = await fetchModels({
      url: OPENCODE_GO_BASE_URL,
      key: 'sk-my-key',
      customHeaders: { 'x-opencode-session': 'sess-999' },
    });

    expect(list).toEqual(['opencode-go/glm-5']);
    const sent = JSON.parse(String(fetchSpy.mock.calls[0]?.[1]?.body));
    expect(sent.chat_completion_source).toBe('custom');
    expect(sent.custom_url).toBe(OPENCODE_GO_BASE_URL);
    expect(JSON.parse(sent.custom_include_headers)).toEqual({
      Authorization: 'Bearer sk-my-key',
      'x-opencode-session': 'sess-999',
    });
  });
});
