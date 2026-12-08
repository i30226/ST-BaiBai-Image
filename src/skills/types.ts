export type SkillBackendScope = 'all' | 'nai' | 'comfyui';
export type SkillApplyMode = 'replace' | 'append';

export interface SkillFileMeta {
  /** 规范化相对路径（使用 `/` 分隔），如 `SKILL.md`、`references/lighting.md` */
  path: string;
  /** 字符数（供界面展示与 Token 估算） */
  chars: number;
  /** 估算 Token 数 */
  tokens: number;
  /** 是否为主入口文件（SKILL.md） */
  isEntry: boolean;
}

export interface SkillEntry {
  id: string;
  /** 显示名称 */
  name: string;
  /** 简短说明（优先取 SKILL.md frontmatter description） */
  description: string;
  /** 是否启用 */
  enabled: boolean;
  /** 生效后端：全局通用 / 仅 NovelAI / 仅 ComfyUI */
  backend: SkillBackendScope;
  /** 参考文件（非主入口文件）中勾选「常驻注入」的路径列表 */
  pinnedFiles: string[];
  /** 是否允许 AI 按需查阅未勾选的参考文件（纯文本两段式协议，单次生成最多追问 1 轮） */
  allowOnDemandRefs: boolean;
  /**
   * 主文件（SKILL.md）是否也改为按需加载：
   * - false（默认）：启用即直接注入 SKILL.md，仅 references/ 按需加载
   * - true：首轮仅把名称与简介放进按需目录，AI 判定适用该技能时再读取 SKILL.md（配合滚动会话缓存可跨楼复用）
   */
  lazyEntry?: boolean;
  /** 文件清单元数据（不含大体积正文） */
  files: SkillFileMeta[];
  /** 独立正文 JSON 文件存储路径（ST 文件路径或 `idb:` 本地回退路径） */
  dataPath: string;
  /** 最后更新时间戳（毫秒） */
  updatedAt: number;
}

export interface SkillsSettings {
  /**
   * 生效模式：
   * - `replace`（默认）：当前后端命中至少一条已启用 Skill 时，直接替代第 3 层内置生图规范 (spec)
   * - `append`：保留内置生图规范，将启用的 Skills 追加在其后
   */
  mode: SkillApplyMode;
  /**
   * 替代模式生效时，是否自动改用轻量协议自检思维链替代原版内置思维链（默认 true），
   * 避免原版思维链里的旧写词条文与用户的 Skill 打架。
   */
  simplifyThinkingOnReplace: boolean;
  items: SkillEntry[];
}

export interface SkillPackageData {
  /** key = 规范化相对路径，value = UTF-8 文本正文 */
  files: Record<string, string>;
}

/** 规范化相对路径：统一正斜杠、去除前导 `./` 与 `/`，拒绝路径穿越。 */
export function normalizeSkillFilePath(raw: string): string {
  const cleaned = raw
    .replaceAll('\\', '/')
    .replace(/^\/+/, '')
    .replace(/^\.\//, '')
    .trim();
  if (!cleaned) return '';
  const parts = cleaned.split('/').filter(Boolean);
  if (!parts.length || parts.some(p => p === '.' || p === '..')) return '';
  return parts.join('/');
}

/** 是否为 Skill 主入口文件（根目录 SKILL.md，不区分大小写）。 */
export function isEntrySkillFile(path: string): boolean {
  return path.toLowerCase() === 'skill.md';
}

/** 粗略估算文本 Token 数（CJK 字符按 ~0.7 token/字、其余按 ~4 字符/token）。 */
export function estimateTextTokens(text: string): number {
  if (!text) return 0;
  let cjk = 0;
  let other = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (
      (code >= 0x4e00 && code <= 0x9fff) ||
      (code >= 0x3400 && code <= 0x4dbf) ||
      (code >= 0x3000 && code <= 0x303f) ||
      (code >= 0xff00 && code <= 0xffef)
    ) {
      cjk += 1;
    } else {
      other += 1;
    }
  }
  return Math.max(1, Math.ceil(cjk * 0.7 + other / 4));
}

/** 根据正文文件映射重建排序后的元数据清单（SKILL.md 排第一，其余按路径字典序）。 */
export function buildSkillFilesMeta(files: Record<string, string>): SkillFileMeta[] {
  const entries = Object.entries(files)
    .map(([rawPath, content]) => ({
      path: normalizeSkillFilePath(rawPath),
      content: typeof content === 'string' ? content : '',
    }))
    .filter(item => item.path.length > 0);

  // 确保存在一个入口标记：优先 SKILL.md，否则第一个文件作为入口
  const hasExplicitEntry = entries.some(item => isEntrySkillFile(item.path));
  entries.sort((a, b) => {
    const aEntry = isEntrySkillFile(a.path);
    const bEntry = isEntrySkillFile(b.path);
    if (aEntry !== bEntry) return aEntry ? -1 : 1;
    return a.path.localeCompare(b.path);
  });

  return entries.map((item, idx) => ({
    path: item.path,
    chars: item.content.length,
    tokens: estimateTextTokens(item.content),
    isEntry: hasExplicitEntry ? isEntrySkillFile(item.path) : idx === 0,
  }));
}

export function skillsDefaults(): SkillsSettings {
  return {
    mode: 'replace',
    simplifyThinkingOnReplace: true,
    items: [],
  };
}

function normalizeSkillFileMeta(raw: unknown): SkillFileMeta | null {
  if (!raw || typeof raw !== 'object') return null;
  const o = raw as Partial<SkillFileMeta>;
  const path = typeof o.path === 'string' ? normalizeSkillFilePath(o.path) : '';
  if (!path) return null;
  const chars = typeof o.chars === 'number' && Number.isFinite(o.chars) ? Math.max(0, Math.floor(o.chars)) : 0;
  const tokens =
    typeof o.tokens === 'number' && Number.isFinite(o.tokens)
      ? Math.max(0, Math.floor(o.tokens))
      : Math.ceil(chars / 3);
  return {
    path,
    chars,
    tokens,
    isEntry: typeof o.isEntry === 'boolean' ? o.isEntry : isEntrySkillFile(path),
  };
}

let skillSeq = 0;

export function normalizeSkillEntry(raw: unknown): SkillEntry | null {
  if (!raw || typeof raw !== 'object') return null;
  const o = raw as Partial<SkillEntry>;
  const id = typeof o.id === 'string' && o.id.trim() ? o.id.trim() : `sk_${Date.now()}_${++skillSeq}`;
  const files = Array.isArray(o.files)
    ? o.files.map(normalizeSkillFileMeta).filter((x): x is SkillFileMeta => x !== null)
    : [];
  const validPaths = new Set(files.filter(f => !f.isEntry).map(f => f.path));
  const pinnedFiles = Array.isArray(o.pinnedFiles)
    ? o.pinnedFiles
        .filter((x): x is string => typeof x === 'string')
        .map(normalizeSkillFilePath)
        .filter(p => p && (validPaths.size === 0 || validPaths.has(p)))
    : [];
  const backend: SkillBackendScope =
    o.backend === 'nai' || o.backend === 'comfyui' || o.backend === 'all' ? o.backend : 'all';
  return {
    id,
    name: typeof o.name === 'string' && o.name.trim() ? o.name.trim() : '未命名技能',
    description: typeof o.description === 'string' ? o.description.trim() : '',
    enabled: typeof o.enabled === 'boolean' ? o.enabled : true,
    backend,
    pinnedFiles: [...new Set(pinnedFiles)],
    allowOnDemandRefs: typeof o.allowOnDemandRefs === 'boolean' ? o.allowOnDemandRefs : false,
    lazyEntry: typeof o.lazyEntry === 'boolean' ? o.lazyEntry : false,
    files,
    dataPath: typeof o.dataPath === 'string' ? o.dataPath : '',
    updatedAt:
      typeof o.updatedAt === 'number' && Number.isFinite(o.updatedAt) ? o.updatedAt : Date.now(),
  };
}

export function normalizeSkillsSettings(raw: unknown): SkillsSettings {
  const d = skillsDefaults();
  if (!raw || typeof raw !== 'object') return d;
  const o = raw as Partial<SkillsSettings>;
  const items = Array.isArray(o.items)
    ? o.items.map(normalizeSkillEntry).filter((x): x is SkillEntry => x !== null)
    : [];
  // 按 id 去重，保留靠前项
  const seen = new Set<string>();
  const deduped: SkillEntry[] = [];
  for (const item of items) {
    if (seen.has(item.id)) continue;
    seen.add(item.id);
    deduped.push(item);
  }
  return {
    mode: o.mode === 'append' ? 'append' : 'replace',
    simplifyThinkingOnReplace:
      typeof o.simplifyThinkingOnReplace === 'boolean'
        ? o.simplifyThinkingOnReplace
        : d.simplifyThinkingOnReplace,
    items: deduped,
  };
}
