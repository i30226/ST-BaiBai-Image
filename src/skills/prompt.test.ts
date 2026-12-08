import { describe, expect, it } from 'vitest';
import { buildAutoTagMessages, type AutoTagProfile } from '@/autoTag/prompt';
import type { STContext } from '@/st/context';
import { DEFAULT_NAI_V5_SPEC, DEFAULT_NAI_V5_THINKING, settings } from '@/state/settings';
import {
  SKILL_MODE_THINKING,
  activeSkillsForBackend,
  buildSkillRefFollowupMessages,
  parseSkillRefRequest,
  resolveActiveSkillContext,
} from './prompt';
import type { SkillEntry, SkillPackageData, SkillsSettings } from './types';

function makeSkill(over: Partial<SkillEntry> = {}): SkillEntry {
  return {
    id: 'sk_1',
    name: 'NAI 大师技能',
    description: '高质量构图与写词',
    enabled: true,
    backend: 'nai',
    pinnedFiles: ['references/lighting.md'],
    allowOnDemandRefs: true,
    files: [
      { path: 'SKILL.md', chars: 50, tokens: 20, isEntry: true },
      { path: 'references/lighting.md', chars: 40, tokens: 15, isEntry: false },
      { path: 'references/anatomy.md', chars: 60, tokens: 25, isEntry: false },
    ],
    dataPath: 'user/files/bbi-skill-1.json',
    updatedAt: 1,
    ...over,
  };
}

const packageMap: Record<string, SkillPackageData> = {
  sk_1: {
    files: {
      'SKILL.md': '---\nname: NAI 大师技能\n---\n优先突出视觉焦点与镜头纵深。',
      'references/lighting.md': '善用 rim light 与色温对比。',
      'references/anatomy.md': '手部与姿态细节规范。',
    },
  },
};

describe('Skills 筛选、分层组装与按需查阅协议', () => {
  it('按当前后端精确过滤启用的技能', () => {
    const cfg: SkillsSettings = {
      mode: 'replace',
      simplifyThinkingOnReplace: true,
      items: [
        makeSkill({ id: 'a', backend: 'all', enabled: true }),
        makeSkill({ id: 'b', backend: 'nai', enabled: true }),
        makeSkill({ id: 'c', backend: 'comfyui', enabled: true }),
        makeSkill({ id: 'd', backend: 'nai', enabled: false }),
      ],
    };
    expect(activeSkillsForBackend(cfg, 'nai').map(s => s.id)).toEqual(['a', 'b']);
    expect(activeSkillsForBackend(cfg, 'comfyui').map(s => s.id)).toEqual(['a', 'c']);
  });

  it('分层注入：主文件 + 已勾选参考直接注入，未勾选参考进入按需清单', async () => {
    const cfg: SkillsSettings = {
      mode: 'replace',
      simplifyThinkingOnReplace: true,
      items: [makeSkill()],
    };
    const ctx = await resolveActiveSkillContext(cfg, 'nai', async s => packageMap[s.id]);
    expect(ctx).not.toBeNull();
    expect(ctx!.mode).toBe('replace');
    expect(ctx!.simplifyThinking).toBe(true);
    expect(ctx!.promptText).toContain('优先突出视觉焦点与镜头纵深');
    expect(ctx!.promptText).toContain('善用 rim light 与色温对比');
    // 未勾选的 anatomy.md 不直接展开正文，只进入按需目录
    expect(ctx!.promptText).not.toContain('手部与姿态细节规范');
    expect(ctx!.promptText).toContain('sk_1/references/anatomy.md');
    expect(ctx!.onDemandRefs).toHaveLength(1);
    expect(ctx!.onDemandRefs[0]?.refId).toBe('sk_1/references/anatomy.md');

    // 解析模型发出的按需读取请求（支持 <thinking> 包装、精确 ID 或唯一短路径）
    const parsed = parseSkillRefRequest(
      '<thinking>需要看姿态规范</thinking>\n{"need_skill_refs": ["references/anatomy.md"]}',
      ctx!.onDemandRefs,
    );
    expect(parsed?.refs.map(r => r.path)).toEqual(['references/anatomy.md']);

    // 正常生图 JSON 不会被误判为按需参考请求
    expect(
      parseSkillRefRequest('{"images":[{"position":"P1","tag":"1girl"}],"changes":[]}', ctx!.onDemandRefs),
    ).toBeNull();

    // 第二轮补发消息包含请求的参考正文并禁止再次请求
    const followup = buildSkillRefFollowupMessages(
      [{ role: 'user', content: 'story' }],
      parsed!.refs,
      false,
    );
    expect(followup.some(m => m.role === 'system' && m.content.includes('手部与姿态细节规范'))).toBe(true);
    expect(followup[followup.length - 1]?.content).toContain('不要再次输出 need_skill_refs');
  });

  it('buildAutoTagMessages 在 replace 模式下替代内置生图规范并保留 JSON 硬协议', async () => {
    const prevBackend = settings.defaultBackend;
    settings.defaultBackend = 'nai';
    try {
      const cfg: SkillsSettings = {
        mode: 'replace',
        simplifyThinkingOnReplace: true,
        items: [makeSkill()],
      };
      const skillsCtx = await resolveActiveSkillContext(cfg, 'nai', async s => packageMap[s.id]);
      const fakeContext = {
        chat: [{ is_user: false, is_system: false, name: '小雪', mes: '她推开教室的门，夕阳照在她的银发上。' }],
        name1: '玩家',
        name2: '小雪',
      } as unknown as STContext;
      const profile: AutoTagProfile = {
        naiCharPrompts: true,
        nl: true,
        lockedSize: null,
        comic: false,
      };

      const messages = await buildAutoTagMessages(
        fakeContext,
        0,
        { ...settings.autoTag, fastMode: false, perspective: 'first-person' },
        null,
        undefined,
        null,
        undefined,
        profile,
        'independent',
        0,
        skillsCtx,
      );

      const sysTexts = messages.filter(m => m.role === 'system').map(m => m.content);
      const joined = sysTexts.join('\n\n');
      // 替代模式：不发原版内置 NAI V5 规范与原版思维链
      expect(joined).not.toContain(DEFAULT_NAI_V5_SPEC.slice(0, 40));
      expect(joined).not.toContain(DEFAULT_NAI_V5_THINKING.slice(0, 40));
      // 包含用户 Skill、精简协议思维链与自然语言第一人称视角规则（不硬塞 looking at viewer，不强制抄不可见字段）
      expect(joined).toContain('优先突出视觉焦点与镜头纵深');
      expect(joined).toContain(SKILL_MODE_THINKING);
      expect(joined).toContain('当前画面默认采用第一人称视角');
      expect(joined).toContain('不要为了凑视角硬加正面或对视标签');
      expect(joined).toContain('Do NOT force invisible or occluded fields into the tag');
      expect(joined).not.toContain('looking at viewer');
      // 完整保留第 4 层 JSON / 角色库硬协议
      expect(joined).toContain('你是严谨的剧情画面规划与生图提示词编写员');
      expect(joined).toContain('"images"');
      expect(joined).toContain('"changes"');

      // 极速模式：跳过 <thinking> 块且不再发送思考清单，大幅缩短写词耗时
      const fastMsgs = await buildAutoTagMessages(
        fakeContext,
        0,
        { ...settings.autoTag, fastMode: true, perspective: 'first-person' },
        null,
        undefined,
        null,
        undefined,
        profile,
        'independent',
        0,
        skillsCtx,
      );
      const fastJoined = fastMsgs.filter(m => m.role === 'system').map(m => m.content).join('\n\n');
      expect(fastJoined).toContain('不要输出 <thinking> 块');
      expect(fastJoined).not.toContain(SKILL_MODE_THINKING);

      // append 模式：同时保留内置规范与用户 Skill
      const appendCtx = await resolveActiveSkillContext(
        { ...cfg, mode: 'append' },
        'nai',
        async s => packageMap[s.id],
      );
      const appendMsgs = await buildAutoTagMessages(
        fakeContext,
        0,
        { ...settings.autoTag, fastMode: false },
        null,
        undefined,
        null,
        undefined,
        profile,
        'independent',
        0,
        appendCtx,
      );
      const appendJoined = appendMsgs.filter(m => m.role === 'system').map(m => m.content).join('\n\n');
      expect(appendJoined).toContain(DEFAULT_NAI_V5_SPEC.slice(0, 40));
      expect(appendJoined).toContain('优先突出视觉焦点与镜头纵深');
    } finally {
      settings.defaultBackend = prevBackend;
    }
  });

  it('lazyEntry 模式仅向首轮暴露技能名称与简介，且重复请求已加载参考时不再重复灌入正文', async () => {
    const cfg: SkillsSettings = {
      mode: 'replace',
      simplifyThinkingOnReplace: true,
      items: [makeSkill({ lazyEntry: true })],
    };
    const ctx = await resolveActiveSkillContext(cfg, 'nai', async s => packageMap[s.id]);
    expect(ctx).not.toBeNull();
    // 主文件正文不直接展开，仅以简介形式进入按需目录
    expect(ctx!.promptText).not.toContain('优先突出视觉焦点与镜头纵深');
    expect(ctx!.promptText).toContain('sk_1/SKILL.md');
    expect(ctx!.promptText).toContain('高质量构图与写词');

    const req = parseSkillRefRequest('{"need_skill_refs": ["NAI 大师技能"]}', ctx!.onDemandRefs);
    expect(req?.refs[0]?.refId).toBe('sk_1/SKILL.md');

    // 若该引用已在滚动会话里加载过，follow-up 只给简短提示而不重复灌入正文
    const dedupFollowup = buildSkillRefFollowupMessages(
      [{ role: 'user', content: 'story' }],
      req!.refs,
      false,
      { alreadyLoadedRefIds: new Set(['sk_1/SKILL.md']), fastMode: true },
    );
    const sys = dedupFollowup.find(m => m.role === 'system')?.content ?? '';
    expect(sys).toContain('此前已提供在上方会话历史中');
    expect(sys).not.toContain('优先突出视觉焦点与镜头纵深');
    expect(dedupFollowup[dedupFollowup.length - 1]?.content).toContain('不要输出 <thinking> 块');
  });
});
