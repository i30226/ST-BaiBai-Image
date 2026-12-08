import { randomUuid } from '@/randomUuid';
import type { ApiChannel } from '@/state/settings';

export interface ApiChannelPreset {
  id: string;
  label: string;
  description: string;
  name: string;
  url: string;
  model?: string;
  temperature: number;
  maxTokens: number;
  timeoutSec: number;
  stream: boolean;
  excludeParams: string[];
  reasoningEffort: string;
  buildCustomHeaders?: (existing?: Record<string, string>) => Record<string, string>;
}

/**
 * 清洗自定义 HTTP 请求头：去除空白键名与非字符串值，保留有效键值对。
 */
export function normalizeCustomHeaders(raw: unknown): Record<string, string> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const result: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    const key = k.trim();
    if (!key) continue;
    if (typeof v !== 'string') continue;
    const value = v.trim();
    if (!value) continue;
    result[key] = value;
  }
  return result;
}

export function hasCustomHeaders(headers: Record<string, string> | undefined): boolean {
  return Object.keys(normalizeCustomHeaders(headers)).length > 0;
}

export const OPENCODE_GO_PRESET_ID = 'opencode-go';
export const OPENCODE_GO_BASE_URL = 'https://opencode.ai/zen/go/v1';

export const API_CHANNEL_PRESETS: ApiChannelPreset[] = [
  {
    id: OPENCODE_GO_PRESET_ID,
    label: 'OpenCode Go',
    description: '填入 OpenCode Go OpenAI 兼容端点与会话请求头，填好 API Key 后可直接拉取模型',
    name: 'OpenCode Go',
    url: OPENCODE_GO_BASE_URL,
    temperature: 1.0,
    maxTokens: 65535,
    timeoutSec: 180,
    stream: true,
    excludeParams: [],
    reasoningEffort: '',
    buildCustomHeaders(existing) {
      const prev = normalizeCustomHeaders(existing);
      const sessionKey = Object.keys(prev).find(k => k.toLowerCase() === 'x-opencode-session');
      const next: Record<string, string> = { ...prev };
      if (!sessionKey) {
        next['x-opencode-session'] = `st-baibai-image-${randomUuid()}`;
      }
      return next;
    },
  },
];

export function getChannelPreset(presetId: string): ApiChannelPreset | null {
  return API_CHANNEL_PRESETS.find(p => p.id === presetId) ?? null;
}

/**
 * 将预设模板应用到渠道草稿上（保留 id、已填写的 key 与已有模型名，避免误清用户输入）。
 */
export function applyChannelPreset(channel: ApiChannel, presetId: string): ApiChannel {
  const preset = getChannelPreset(presetId);
  if (!preset) return channel;
  const customHeaders = preset.buildCustomHeaders
    ? normalizeCustomHeaders(preset.buildCustomHeaders(channel.customHeaders))
    : normalizeCustomHeaders(channel.customHeaders);
  return {
    ...channel,
    name: preset.name,
    url: preset.url,
    model: channel.model.trim() ? channel.model : (preset.model ?? ''),
    temperature: preset.temperature,
    maxTokens: preset.maxTokens,
    timeoutSec: preset.timeoutSec,
    stream: preset.stream,
    excludeParams: [...preset.excludeParams],
    reasoningEffort: preset.reasoningEffort,
    ...(Object.keys(customHeaders).length ? { customHeaders } : {}),
  };
}
