import type { ChatMsg } from '@/api/client';
import type { BackendId } from '@/state/settings';
import { extractSkillFrontmatter } from './archive';
import { loadSkillData } from './store';
import {
  estimateTextTokens,
  isEntrySkillFile,
  type SkillApplyMode,
  type SkillEntry,
  type SkillPackageData,
  type SkillsSettings,
} from './types';

export interface OnDemandSkillRef {
  /** 唯一引用 ID（格式 `<skillId>/<path>`），供模型精确请求 */
  refId: string;
  skillId: string;
  skillName: string;
  path: string;
  /** 可选简介（用于按需加载的主文件 SKILL.md，帮助 AI 决定是否触发该技能） */
  description?: string;
  isEntry?: boolean;
  chars: number;
  tokens: number;
  content: string;
}

export interface ResolvedSkillsContext {
  mode: SkillApplyMode;
  simplifyThinking: boolean;
  /** 技能状态指纹（用于滚动会话缓存失效判定） */
  fingerprint: string;
  skillNames: string[];
  promptText: string;
  /** 可按需读取的技能主文件（lazyEntry）与未勾选参考文件清单 */
  onDemandRefs: OnDemandSkillRef[];
}

export interface ParsedSkillRefRequest {
  refs: OnDemandSkillRef[];
}

/**
 * 当用户启用 Skills 且以「替代内置生图规范」模式运行时使用的轻量协议思维链：
 * 仅核对插件硬协议（角色档案/变化、位置与张数、画幅锁、JSON 合法性），
 * 不塞入旧版内置规范的写词条文，避免与用户的 Skills 规则打架。
 */
export const SKILL_MODE_THINKING = `【输出前思考清单（技能接管模式）】
在 <thinking>...</thinking> 中简明完成以下核对，随后紧接输出唯一一个合法 JSON 对象：
1. 角色建档与变化：通读目标正文，检查所有有名有姓的正式角色是否已在【角色固定外貌库】中；未建档的按协议在 changes 中输出 field:"new"，已建档角色若有永久外貌变化则报告对应 changes（带 [locked] 标记的全局角色不得修改）。
2. 画面选择与位置：确认张数满足本轮数量要求（或用户指定选段），每张图对应目标正文中的确切 P 编号，画幅方向符合要求。
3. 技能执行核对：画面构图、风格、镜头、标签与描述严格按上方【用户生图技能（Skills）】的规则与技法撰写，同时确保所有字段名与角色分配严格服从紧随其后的 JSON 输出协议（不输出质量/负面词以外的协议禁区）。
4. 输出格式：确认仅输出一个 <thinking> 块加唯一一个可解析 JSON 对象，不使用 Markdown 代码块。`;

export function activeSkillsForBackend(
  skills: SkillsSettings,
  backend: BackendId,
): SkillEntry[] {
  return (skills.items ?? []).filter(
    item => item.enabled && (item.backend === 'all' || item.backend === backend),
  );
}

export function skillsFingerprint(skills: SkillsSettings, backend: BackendId): string {
  const active = activeSkillsForBackend(skills, backend);
  return JSON.stringify({
    mode: skills.mode,
    simplify: skills.simplifyThinkingOnReplace,
    items: active.map(s => ({
      id: s.id,
      updatedAt: s.updatedAt,
      backend: s.backend,
      lazyEntry: Boolean(s.lazyEntry),
      allowOnDemandRefs: s.allowOnDemandRefs,
      pinnedFiles: [...s.pinnedFiles].sort(),
    })),
  });
}

/**
 * 解析当前后端生效的所有 Skills，载入其正文与参考资料，组装供 autoTag 使用的技能上下文。
 * 当前后端没有任何可用 Skill 时返回 null（无缝回落原版内置规范）。
 */
export async function resolveActiveSkillContext(
  skills: SkillsSettings,
  backend: BackendId,
  loader: (skill: SkillEntry) => Promise<SkillPackageData> = loadSkillData,
): Promise<ResolvedSkillsContext | null> {
  const active = activeSkillsForBackend(skills, backend);
  if (!active.length) return null;

  const sections: string[] = [];
  const skillNames: string[] = [];
  const onDemandRefs: OnDemandSkillRef[] = [];

  for (const skill of active) {
    let data: SkillPackageData;
    try {
      data = await loader(skill);
    } catch (error) {
      console.warn(`[柏宝绘] 载入技能「${skill.name}」失败，已跳过:`, error);
      continue;
    }

    const fileKeys = Object.keys(data.files);
    if (!fileKeys.length) continue;

    const entryPath =
      fileKeys.find(p => isEntrySkillFile(p)) ??
      skill.files.find(f => f.isEntry && pExists(data.files, f.path))?.path ??
      fileKeys[0];
    const rawEntry = data.files[entryPath] ?? '';
    const entryBody = extractSkillFrontmatter(rawEntry).body || rawEntry.trim();
    const otherPaths = fileKeys.filter(p => p !== entryPath).sort((a, b) => a.localeCompare(b));

    if (skill.lazyEntry) {
      // 主文件也按需加载：首轮仅把名称与简介放入按需清单，零正文占槽
      if (entryBody) {
        onDemandRefs.push({
          refId: `${skill.id}/${entryPath}`,
          skillId: skill.id,
          skillName: skill.name,
          path: entryPath,
          description: skill.description || undefined,
          isEntry: true,
          chars: entryBody.length,
          tokens: estimateTextTokens(entryBody),
          content: entryBody,
        });
      }
      if (skill.allowOnDemandRefs) {
        for (const refPath of otherPaths) {
          const content = data.files[refPath] ?? '';
          if (content.trim()) {
            onDemandRefs.push({
              refId: `${skill.id}/${refPath}`,
              skillId: skill.id,
              skillName: skill.name,
              path: refPath,
              chars: content.length,
              tokens: estimateTextTokens(content),
              content: content.trim(),
            });
          }
        }
      }
      skillNames.push(skill.name);
      continue;
    }

    if (!entryBody && !skill.pinnedFiles.length) continue;

    const pinnedSet = new Set(skill.pinnedFiles);
    const skillLines: string[] = [];
    skillLines.push(`### Skill: ${skill.name}`);
    if (skill.description) skillLines.push(`> ${skill.description}`);
    if (entryBody) skillLines.push(entryBody);

    for (const refPath of otherPaths) {
      const content = data.files[refPath] ?? '';
      if (pinnedSet.has(refPath)) {
        if (content.trim()) {
          skillLines.push(`#### Reference: ${refPath}\n${content.trim()}`);
        }
      } else if (skill.allowOnDemandRefs && content.trim()) {
        onDemandRefs.push({
          refId: `${skill.id}/${refPath}`,
          skillId: skill.id,
          skillName: skill.name,
          path: refPath,
          chars: content.length,
          tokens: estimateTextTokens(content),
          content: content.trim(),
        });
      }
    }

    sections.push(skillLines.join('\n\n'));
    skillNames.push(skill.name);
  }

  if (!sections.length && !onDemandRefs.length) return null;

  const headerLines =
    skills.mode === 'replace'
      ? [
          '【用户生图技能（Skills）—— 已替代内置后端生图规范】',
          '以下技能规范定义了本轮画面的构图审美、镜头语言、标签组织与提示词写法，请严格遵循。',
          '注意：若技能正文里包含其自定义的回复模板或纯文本格式要求，仅采纳其中的画面与提示词编写规则；最终交付的数据结构（JSON 字段名、P编号、characters[]、changes[]）仍必须严格服从紧随其后的任务输出协议。',
        ]
      : [
          '【用户生图技能（Skills）—— 补充规范】',
          '请结合上方后端生图规范与下方技能指引编写更高质量的画面提示词；最终输出格式仍严格服从紧随其后的 JSON 任务协议。',
        ];

  const blocks = [headerLines.join('\n'), ...sections];

  if (onDemandRefs.length) {
    const catalogLines = onDemandRefs.map(ref => {
      const desc = ref.description ? ` — ${ref.description}` : '';
      const kind = ref.isEntry ? '技能主文件' : ref.path;
      return `- \`${ref.refId}\`（${ref.skillName} · ${kind}${desc}，约 ${ref.tokens} tokens）`;
    });
    blocks.push(
      [
        '【可按需查阅的技能与参考文件（On-Demand Skills & References）】',
        '以下技能或参考文件尚未展开。如果本轮剧情需要查阅其中某几份资料才能写出更准确的提示词，且它们尚未在上方对话历史中提供过，请**仅输出**如下 JSON 请求读取（不要同时输出 images 或 pages）：',
        '{"need_skill_refs": ["<引用ID>"]}',
        '插件会立刻把所选文件内容追加提供给你（并保存在本会话中供后续楼层直接复用），随后你再输出最终生图 JSON。如果当前上下文里的技能内容已足够完成本轮生图，请直接输出最终 JSON。',
        '',
        '可选引用ID清单：',
        ...catalogLines,
      ].join('\n'),
    );
  }

  return {
    mode: skills.mode,
    simplifyThinking: skills.mode === 'replace' && skills.simplifyThinkingOnReplace,
    fingerprint: skillsFingerprint(skills, backend),
    skillNames,
    promptText: blocks.join('\n\n'),
    onDemandRefs,
  };
}

function pExists(files: Record<string, string>, path: string): boolean {
  return Object.prototype.hasOwnProperty.call(files, path);
}

function stripThinkingAndFences(raw: string): string {
  let text = raw.replace(/<thinking>[\s\S]*?<\/thinking>/gi, '').trim();
  text = text.replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
  const fence = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fence) text = fence[1].trim();
  return text;
}

/**
 * 解析模型首轮是否发出了按需查阅参考文件请求 `{"need_skill_refs": [...]}`。
 * 命中有效参考文件时返回解析结果；若是常规生图 JSON 或无效请求则返回 null。
 */
export function parseSkillRefRequest(
  raw: string,
  availableRefs: OnDemandSkillRef[],
): ParsedSkillRefRequest | null {
  if (!availableRefs.length || !raw.trim()) return null;
  const cleaned = stripThinkingAndFences(raw);
  const start = cleaned.indexOf('{');
  const end = cleaned.lastIndexOf('}');
  if (start === -1 || end <= start) return null;

  let parsed: unknown;
  try {
    parsed = JSON.parse(cleaned.slice(start, end + 1));
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const obj = parsed as Record<string, unknown>;

  // 若已产出常规生图结果（images/pages），按正常结果处理
  if (Array.isArray(obj.images) || Array.isArray(obj.pages)) return null;
  if (!Array.isArray(obj.need_skill_refs)) return null;

  const byRefId = new Map(availableRefs.map(r => [r.refId, r]));
  const byNamePath = new Map(availableRefs.map(r => [`${r.skillName}/${r.path}`, r]));
  const bySkillIdEntry = new Map(
    availableRefs.filter(r => r.isEntry).map(r => [r.skillId, r]),
  );
  const bySkillNameEntry = new Map(
    availableRefs.filter(r => r.isEntry).map(r => [r.skillName, r]),
  );
  // 仅当短路径在全部可用参考中唯一时允许按短路径匹配，避免跨 Skill 撞名
  const pathCount = new Map<string, number>();
  for (const r of availableRefs) pathCount.set(r.path, (pathCount.get(r.path) ?? 0) + 1);
  const byUniquePath = new Map(
    availableRefs.filter(r => pathCount.get(r.path) === 1).map(r => [r.path, r]),
  );

  const resolved: OnDemandSkillRef[] = [];
  const seen = new Set<string>();
  for (const item of obj.need_skill_refs) {
    if (typeof item !== 'string') continue;
    const key = item.trim();
    if (!key) continue;
    const hit =
      byRefId.get(key) ??
      byNamePath.get(key) ??
      bySkillIdEntry.get(key) ??
      bySkillNameEntry.get(key) ??
      byUniquePath.get(key);
    if (hit && !seen.has(hit.refId)) {
      seen.add(hit.refId);
      resolved.push(hit);
    }
  }

  return resolved.length ? { refs: resolved } : null;
}

/**
 * 构造第二轮（补充参考资料后的最终出图轮）尾部追加消息（Append-Only，兼容滚动会话缓存与 ST 预设模式）。
 */
export function buildSkillRefDeliveryMessages(
  refs: OnDemandSkillRef[],
  isComic: boolean,
  opts: {
    alreadyLoadedRefIds?: ReadonlySet<string>;
    fastMode?: boolean;
  } = {},
): ChatMsg[] {
  const jsonRootKey = isComic ? 'pages' : 'images';
  const loaded = opts.alreadyLoadedRefIds ?? new Set<string>();
  const freshRefs = refs.filter(r => !loaded.has(r.refId));
  const duplicateRefs = refs.filter(r => loaded.has(r.refId));

  const sections: string[] = [];
  if (freshRefs.length) {
    sections.push(
      [
        '【已按你的请求补充以下技能/参考文件（本会话后续楼层可直接复用）】',
        ...freshRefs.map(ref => `### Reference: ${ref.skillName} / ${ref.path}\n${ref.content}`),
      ].join('\n\n'),
    );
  }
  if (duplicateRefs.length) {
    sections.push(
      `【提示】以下文件此前已提供在上方会话历史中，请直接引用，无需重复请求：${duplicateRefs.map(r => r.refId).join('、')}`,
    );
  }

  const formatHint = opts.fastMode
    ? `请直接输出唯一一个合法的最终生图 JSON（顶层包含 "${jsonRootKey}" 与 "changes" 键），不要输出 <thinking> 块，不要再次输出 need_skill_refs。`
    : `请在 <thinking>...</thinking> 后输出唯一一个合法的最终生图 JSON（顶层包含 "${jsonRootKey}" 与 "changes" 键），不要再次输出 need_skill_refs。`;

  return [
    {
      role: 'system',
      content: sections.join('\n\n'),
    },
    {
      role: 'user',
      content: `你请求的技能/参考文件已全部就绪。本轮请直接基于全部技能、参考资料与目标正文，${formatHint}`,
    },
  ];
}

/**
 * 构造完整的第二轮消息列表（保留原签名供测试与非会话路径调用）。
 */
export function buildSkillRefFollowupMessages(
  baseMessages: ChatMsg[],
  refs: OnDemandSkillRef[],
  isComic: boolean,
  opts: {
    alreadyLoadedRefIds?: ReadonlySet<string>;
    fastMode?: boolean;
    firstRoundAssistantReply?: string;
  } = {},
): ChatMsg[] {
  const assistantTurn: ChatMsg[] = opts.firstRoundAssistantReply?.trim()
    ? [{ role: 'assistant', content: opts.firstRoundAssistantReply.trim() }]
    : [];
  return [
    ...baseMessages,
    ...assistantTurn,
    ...buildSkillRefDeliveryMessages(refs, isComic, opts),
  ];
}
