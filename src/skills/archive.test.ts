import { strToU8, zipSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import {
  buildSkillZipBytes,
  extractSkillFrontmatter,
  parseSingleSkillFile,
  parseSkillZip,
} from './archive';

describe('extractSkillFrontmatter', () => {
  it('提取单行与多行 folded description 与正文', () => {
    const md = `---
name: "nai-cinema-director"
description: >
  电影感分镜与光影提示词技能
  适用于 NovelAI V5
---

# 构图核心
优先使用三分法与前景纵深。`;
    const fm = extractSkillFrontmatter(md);
    expect(fm.name).toBe('nai-cinema-director');
    expect(fm.description).toBe('电影感分镜与光影提示词技能 适用于 NovelAI V5');
    expect(fm.body).toBe('# 构图核心\n优先使用三分法与前景纵深。');
  });

  it('无 frontmatter 时原样返回正文', () => {
    const fm = extractSkillFrontmatter('# Pure Markdown\nhello');
    expect(fm.name).toBe('');
    expect(fm.description).toBe('');
    expect(fm.body).toBe('# Pure Markdown\nhello');
  });
});

describe('parseSkillZip & buildSkillZipBytes', () => {
  it('自动剥离共同顶层目录、跳过系统隐藏与二进制文件，并完整保留 references', () => {
    const rawZip = zipSync({
      'my-skill/SKILL.md': strToU8(`---\nname: 电影构图\ndescription: 强化镜头感\n---\n主正文`),
      'my-skill/references/lighting.md': strToU8('逆光与体积光指南'),
      'my-skill/references/camera.md': strToU8('景别与焦段指南'),
      'my-skill/preview.png': new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]),
      '__MACOSX/my-skill/._SKILL.md': strToU8('junk'),
      'my-skill/.DS_Store': strToU8('junk'),
    });

    const parsed = parseSkillZip(rawZip, 'my-skill.zip');
    expect(parsed.name).toBe('电影构图');
    expect(parsed.description).toBe('强化镜头感');
    expect(parsed.skippedBinaryCount).toBe(1);
    expect(Object.keys(parsed.files).sort()).toEqual([
      'SKILL.md',
      'references/camera.md',
      'references/lighting.md',
    ]);
    expect(parsed.filesMeta[0]?.path).toBe('SKILL.md');
    expect(parsed.filesMeta[0]?.isEntry).toBe(true);

    // 打包导出再解包应无损一致
    const exported = buildSkillZipBytes({ name: parsed.name }, { files: parsed.files });
    const reparsed = parseSkillZip(exported, '电影构图.zip');
    expect(reparsed.name).toBe('电影构图');
    expect(reparsed.files).toEqual(parsed.files);
  });

  it('单个非 SKILL.md 文本文件会自动规范化为 SKILL.md', () => {
    const parsed = parseSingleSkillFile('anime-lighting.md', '# 打光技巧\nrim light');
    expect(parsed.name).toBe('anime-lighting');
    expect(Object.keys(parsed.files)).toEqual(['SKILL.md']);
  });
});
