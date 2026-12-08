import { strFromU8, strToU8, unzipSync, zipSync } from 'fflate';
import {
  buildSkillFilesMeta,
  isEntrySkillFile,
  normalizeSkillFilePath,
  type SkillEntry,
  type SkillFileMeta,
  type SkillPackageData,
} from './types';

export interface ParsedSkillImport {
  name: string;
  description: string;
  files: Record<string, string>;
  filesMeta: SkillFileMeta[];
  skippedBinaryCount: number;
}

const IGNORED_SEGMENTS = new Set(['__macosx', '.git', '.svn', '.hg', 'node_modules']);
const IGNORED_FILES = new Set(['.ds_store', 'thumbs.db', 'desktop.ini']);

/** 明确跳过的二进制扩展名（只导入可作为提示词/参考文档读取的文本文件）。 */
const BINARY_EXTENSIONS = new Set([
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.webp',
  '.bmp',
  '.ico',
  '.svgz',
  '.pdf',
  '.zip',
  '.gz',
  '.tar',
  '.7z',
  '.rar',
  '.woff',
  '.woff2',
  '.ttf',
  '.otf',
  '.eot',
  '.mp3',
  '.mp4',
  '.wav',
  '.ogg',
  '.webm',
  '.exe',
  '.dll',
  '.so',
  '.dylib',
  '.pyc',
  '.wasm',
]);

function shouldIgnorePath(path: string): boolean {
  const segments = path.split('/');
  for (const seg of segments) {
    if (IGNORED_SEGMENTS.has(seg.toLowerCase())) return true;
  }
  const base = segments[segments.length - 1]?.toLowerCase() ?? '';
  if (!base || IGNORED_FILES.has(base)) return true;
  return false;
}

function hasBinaryExtension(path: string): boolean {
  const dot = path.lastIndexOf('.');
  if (dot <= path.lastIndexOf('/')) return false;
  return BINARY_EXTENSIONS.has(path.slice(dot).toLowerCase());
}

function looksBinary(bytes: Uint8Array): boolean {
  const len = Math.min(bytes.length, 4096);
  for (let i = 0; i < len; i += 1) {
    if (bytes[i] === 0) return true;
  }
  return false;
}

/**
 * 剥离共同的唯一顶层文件夹前缀（如 `my-skill/SKILL.md`、`my-skill/references/a.md` -> `SKILL.md`、`references/a.md`）。
 * 返回剥离后的文件数组与被剥离的文件夹名（可用于缺省技能名）。
 */
function stripCommonRootFolder<T extends { path: string }>(
  items: T[],
): { items: T[]; rootFolder: string } {
  if (!items.length) return { items, rootFolder: '' };
  const split = items.map(item => item.path.split('/'));
  if (split.some(parts => parts.length < 2)) return { items, rootFolder: '' };
  const first = split[0][0];
  if (!first || !split.every(parts => parts[0] === first)) return { items, rootFolder: '' };
  return {
    rootFolder: first,
    items: items.map((item, idx) => ({
      ...item,
      path: split[idx].slice(1).join('/'),
    })),
  };
}

/**
 * 从 SKILL.md 的 YAML frontmatter 提取 name 与 description（轻量解析，支持单/双引号与多行 folded）。
 */
export function extractSkillFrontmatter(markdown: string): {
  name: string;
  description: string;
  body: string;
} {
  const normalized = markdown.replace(/^\uFEFF/, '');
  const match = normalized.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  if (!match) {
    return { name: '', description: '', body: normalized.trim() };
  }
  const rawYaml = match[1];
  const body = normalized.slice(match[0].length).trim();
  const lines = rawYaml.split(/\r?\n/);

  const readField = (field: string): string => {
    const regex = new RegExp(`^${field}\\s*:\\s*(.*)$`, 'i');
    for (let i = 0; i < lines.length; i += 1) {
      const m = lines[i].match(regex);
      if (!m) continue;
      let val = m[1].trim();
      // 支持 YAML 块标量 > / |
      if (val === '|' || val === '>' || val === '|-' || val === '>-') {
        const blockLines: string[] = [];
        for (let j = i + 1; j < lines.length; j += 1) {
          if (/^\s+/.test(lines[j])) blockLines.push(lines[j].trim());
          else if (!lines[j].trim()) blockLines.push('');
          else break;
        }
        return blockLines.join(val.startsWith('>') ? ' ' : '\n').trim();
      }
      if (
        (val.startsWith('"') && val.endsWith('"')) ||
        (val.startsWith("'") && val.endsWith("'"))
      ) {
        val = val.slice(1, -1);
      }
      return val.trim();
    }
    return '';
  };

  return {
    name: readField('name'),
    description: readField('description'),
    body,
  };
}

function stripFileExtension(name: string): string {
  return name.replace(/\.(zip|md|markdown|txt)$/i, '').trim();
}

function finalizeParsedFiles(
  rawEntries: { path: string; content: string }[],
  fallbackName: string,
  skippedBinaryCount: number,
): ParsedSkillImport {
  if (!rawEntries.length) {
    throw new Error('未找到可导入的文本文件（需要包含 SKILL.md 或 .md/.txt 文件）');
  }
  const { items: stripped, rootFolder } = stripCommonRootFolder(rawEntries);
  const files: Record<string, string> = {};
  for (const item of stripped) {
    const normalized = normalizeSkillFilePath(item.path);
    if (!normalized) continue;
    // 若只有单个非 SKILL.md 文件且文件名大小写类似 skill.md，统一大小写为 SKILL.md
    const canonical = isEntrySkillFile(normalized) ? 'SKILL.md' : normalized;
    files[canonical] = item.content.replace(/^\uFEFF/, '');
  }

  // 如果包里只有一个文本文件但名字不是 SKILL.md，把它规范化为 SKILL.md，确保入口统一
  const keys = Object.keys(files);
  if (keys.length === 1 && !isEntrySkillFile(keys[0])) {
    const onlyKey = keys[0];
    const onlyContent = files[onlyKey];
    delete files[onlyKey];
    files['SKILL.md'] = onlyContent;
  }

  const filesMeta = buildSkillFilesMeta(files);
  const entryMeta = filesMeta.find(f => f.isEntry) ?? filesMeta[0];
  const entryContent = entryMeta ? files[entryMeta.path] ?? '' : '';
  const fm = extractSkillFrontmatter(entryContent);

  const name = fm.name || rootFolder || stripFileExtension(fallbackName) || '未命名技能';
  const description = fm.description || '';

  return {
    name,
    description,
    files,
    filesMeta,
    skippedBinaryCount,
  };
}

/**
 * 解析 `.zip` 压缩包为 Skill 结构（支持顶层单目录自动剥离、跳过二进制与系统隐藏文件）。
 */
export function parseSkillZip(bytes: Uint8Array, fileName = 'skill.zip'): ParsedSkillImport {
  let unpacked: Record<string, Uint8Array>;
  try {
    unpacked = unzipSync(bytes);
  } catch (error) {
    throw new Error(`解压 Skill 压缩包失败：${error instanceof Error ? error.message : String(error)}`);
  }

  const textEntries: { path: string; content: string }[] = [];
  let skippedBinaryCount = 0;

  for (const [rawPath, data] of Object.entries(unpacked)) {
    if (rawPath.endsWith('/')) continue; // 目录条目
    const normalized = normalizeSkillFilePath(rawPath);
    if (!normalized || shouldIgnorePath(normalized)) continue;
    if (hasBinaryExtension(normalized) || looksBinary(data)) {
      skippedBinaryCount += 1;
      continue;
    }
    textEntries.push({ path: normalized, content: strFromU8(data) });
  }

  return finalizeParsedFiles(textEntries, fileName, skippedBinaryCount);
}

/**
 * 解析浏览器文件夹上传（`webkitdirectory`）或多个选中的文件。
 */
export async function parseSkillFileList(
  fileList: ArrayLike<File>,
): Promise<ParsedSkillImport> {
  const files = Array.from(fileList);
  if (!files.length) throw new Error('未选择任何文件');

  // 单个 .zip 文件直接走 zip 解析
  if (files.length === 1 && files[0].name.toLowerCase().endsWith('.zip')) {
    const buf = new Uint8Array(await files[0].arrayBuffer());
    return parseSkillZip(buf, files[0].name);
  }

  const textEntries: { path: string; content: string }[] = [];
  let skippedBinaryCount = 0;

  for (const file of files) {
    const rel = (file as File & { webkitRelativePath?: string }).webkitRelativePath || file.name;
    const normalized = normalizeSkillFilePath(rel);
    if (!normalized || shouldIgnorePath(normalized)) continue;
    const buf = new Uint8Array(await file.arrayBuffer());
    if (hasBinaryExtension(normalized) || looksBinary(buf)) {
      skippedBinaryCount += 1;
      continue;
    }
    textEntries.push({ path: normalized, content: strFromU8(buf) });
  }

  return finalizeParsedFiles(textEntries, files[0].name, skippedBinaryCount);
}

/**
 * 解析单个 `.md` / `.txt` 技能文本。
 */
export function parseSingleSkillFile(fileName: string, content: string): ParsedSkillImport {
  return finalizeParsedFiles([{ path: 'SKILL.md', content }], fileName, 0);
}

function safeFolderName(name: string): string {
  const cleaned = name.trim().replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').replace(/\.+$/, '');
  return cleaned || 'skill';
}

/**
 * 将 Skill 打包为标准 `.zip` 二进制（含顶层技能名目录）。
 */
export function buildSkillZipBytes(
  entry: Pick<SkillEntry, 'name'>,
  data: SkillPackageData,
): Uint8Array {
  const folder = safeFolderName(entry.name);
  const archive: Record<string, Uint8Array> = {};
  for (const [path, content] of Object.entries(data.files)) {
    const normalized = normalizeSkillFilePath(path);
    if (!normalized) continue;
    archive[`${folder}/${normalized}`] = strToU8(content);
  }
  return zipSync(archive, { level: 6 });
}

export function downloadSkillZip(entry: Pick<SkillEntry, 'name'>, data: SkillPackageData): void {
  const bytes = buildSkillZipBytes(entry, data);
  const blob = new Blob([bytes.buffer as ArrayBuffer], { type: 'application/zip' });
  const url = URL.createObjectURL(blob);
  try {
    const a = document.createElement('a');
    a.href = url;
    a.download = `${safeFolderName(entry.name)}.zip`;
    document.body.appendChild(a);
    a.click();
    a.remove();
  } finally {
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
}
