<script setup lang="ts">
import BbiSelect from '@/components/BbiSelect.vue';
import ConfirmDialog from '@/components/ConfirmDialog.vue';
import Icon from '@/components/Icon.vue';
import ModalMask from '@/components/ModalMask.vue';
import { randomUuid } from '@/randomUuid';
import {
  downloadSkillZip,
  parseSingleSkillFile,
  parseSkillFileList,
  parseSkillZip,
} from '@/skills/archive';
import { activeSkillsForBackend } from '@/skills/prompt';
import { deleteSkillData, loadSkillData, saveSkillData } from '@/skills/store';
import {
  buildSkillFilesMeta,
  estimateTextTokens,
  isEntrySkillFile,
  normalizeSkillFilePath,
  type SkillApplyMode,
  type SkillBackendScope,
  type SkillEntry,
  type SkillPackageData,
} from '@/skills/types';
import { settings } from '@/state/settings';
import { computed, ref } from 'vue';

const MODE_OPTIONS: { value: SkillApplyMode; label: string }[] = [
  { value: 'replace', label: '替代内置生图规范（推荐）' },
  { value: 'append', label: '追加在内置规范之后' },
];

const BACKEND_SCOPE_OPTIONS: { value: SkillBackendScope; label: string }[] = [
  { value: 'all', label: '全局通用' },
  { value: 'nai', label: '仅 NovelAI' },
  { value: 'comfyui', label: '仅 ComfyUI' },
];

const FILTER_OPTIONS: { value: 'all-items' | SkillBackendScope; label: string }[] = [
  { value: 'all-items', label: '全部' },
  { value: 'all', label: '全局通用' },
  { value: 'nai', label: '仅 NAI' },
  { value: 'comfyui', label: '仅 ComfyUI' },
];

const filterScope = ref<'all-items' | SkillBackendScope>('all-items');
const busy = ref(false);

const zipInput = ref<HTMLInputElement | null>(null);
const folderInput = ref<HTMLInputElement | null>(null);
const singleInput = ref<HTMLInputElement | null>(null);

const currentBackendLabel = computed(() =>
  settings.defaultBackend === 'nai' ? 'NovelAI' : 'ComfyUI',
);

const activeForCurrentBackend = computed(() =>
  activeSkillsForBackend(settings.skills, settings.defaultBackend),
);

const filteredSkills = computed(() => {
  if (filterScope.value === 'all-items') return settings.skills.items;
  return settings.skills.items.filter(item => item.backend === filterScope.value);
});

const skillModeSel = computed<string>({
  get: () => settings.skills.mode,
  set: v => {
    settings.skills.mode = v === 'append' ? 'append' : 'replace';
  },
});

function backendBadgeLabel(scope: SkillBackendScope): string {
  if (scope === 'nai') return '仅 NovelAI';
  if (scope === 'comfyui') return '仅 ComfyUI';
  return '全局通用';
}

function refFilesOf(skill: SkillEntry) {
  return skill.files.filter(f => !f.isEntry);
}

function pinnedRefCount(skill: SkillEntry): number {
  const pinned = new Set(skill.pinnedFiles);
  return refFilesOf(skill).filter(f => pinned.has(f.path)).length;
}

function unpinnedRefCount(skill: SkillEntry): number {
  const pinned = new Set(skill.pinnedFiles);
  return refFilesOf(skill).filter(f => !pinned.has(f.path)).length;
}

function injectedTokensOf(skill: SkillEntry): number {
  if (skill.lazyEntry) return 0;
  const pinned = new Set(skill.pinnedFiles);
  let total = 0;
  for (const f of skill.files) {
    if (f.isEntry || pinned.has(f.path)) total += f.tokens;
  }
  return total;
}

function triggerZipImport() {
  zipInput.value?.click();
}
function triggerFolderImport() {
  folderInput.value?.click();
}
function triggerSingleImport() {
  singleInput.value?.click();
}

async function importParsed(parsed: {
  name: string;
  description: string;
  files: Record<string, string>;
  filesMeta: SkillEntry['files'];
  skippedBinaryCount: number;
}) {
  const id = `sk_${randomUuid().slice(0, 12)}`;
  const dataPath = await saveSkillData({ files: parsed.files }, '', id);
  const entry: SkillEntry = {
    id,
    name: parsed.name,
    description: parsed.description,
    enabled: true,
    backend: 'all',
    pinnedFiles: [],
    allowOnDemandRefs: parsed.filesMeta.some(f => !f.isEntry),
    files: parsed.filesMeta,
    dataPath,
    updatedAt: Date.now(),
  };
  settings.skills.items.push(entry);
  const refCount = parsed.filesMeta.filter(f => !f.isEntry).length;
  const skipHint = parsed.skippedBinaryCount ? `（跳过 ${parsed.skippedBinaryCount} 个非文本文件）` : '';
  toastr.success(
    `已导入技能「${entry.name}」：主文件 + ${refCount} 份参考${skipHint}`,
    '柏宝绘',
  );
}

async function onZipSelected(e: Event) {
  const input = e.target as HTMLInputElement;
  const file = input.files?.[0];
  input.value = '';
  if (!file) return;
  busy.value = true;
  try {
    const bytes = new Uint8Array(await file.arrayBuffer());
    const parsed = parseSkillZip(bytes, file.name);
    await importParsed(parsed);
  } catch (error) {
    toastr.error(error instanceof Error ? error.message : String(error), '导入技能失败');
  } finally {
    busy.value = false;
  }
}

async function onFolderSelected(e: Event) {
  const input = e.target as HTMLInputElement;
  const files = input.files;
  if (!files?.length) return;
  busy.value = true;
  try {
    const parsed = await parseSkillFileList(files);
    await importParsed(parsed);
  } catch (error) {
    toastr.error(error instanceof Error ? error.message : String(error), '导入技能文件夹失败');
  } finally {
    input.value = '';
    busy.value = false;
  }
}

async function onSingleSelected(e: Event) {
  const input = e.target as HTMLInputElement;
  const file = input.files?.[0];
  input.value = '';
  if (!file) return;
  busy.value = true;
  try {
    const text = await file.text();
    const parsed = parseSingleSkillFile(file.name, text);
    await importParsed(parsed);
  } catch (error) {
    toastr.error(error instanceof Error ? error.message : String(error), '导入技能文件失败');
  } finally {
    busy.value = false;
  }
}

async function createBlankSkill() {
  busy.value = true;
  try {
    const template = `---
name: 新建生图技能
description: 描述本技能擅长的画风、构图或提示词规范
---

# 核心写词与构图规则

1. 在此处编写你的生图提示词技法、构图原则、打光或画风指南。
2. 插件会自动保留底层 JSON 与角色固定外貌库协议，你只需专注描述怎么把画面写好。
`;
    const parsed = parseSingleSkillFile('SKILL.md', template);
    await importParsed(parsed);
    const created = settings.skills.items[settings.skills.items.length - 1];
    if (created) await openEditor(created);
  } catch (error) {
    toastr.error(error instanceof Error ? error.message : String(error), '新建技能失败');
  } finally {
    busy.value = false;
  }
}

function moveSkill(id: string, delta: -1 | 1) {
  const list = settings.skills.items;
  const idx = list.findIndex(item => item.id === id);
  const next = idx + delta;
  if (idx < 0 || next < 0 || next >= list.length) return;
  const [moved] = list.splice(idx, 1);
  list.splice(next, 0, moved);
}

async function exportSkill(skill: SkillEntry) {
  busy.value = true;
  try {
    const data = await loadSkillData(skill);
    downloadSkillZip(skill, data);
    toastr.success(`已导出「${skill.name}.zip」`, '柏宝绘');
  } catch (error) {
    toastr.error(error instanceof Error ? error.message : String(error), '导出技能失败');
  } finally {
    busy.value = false;
  }
}

/* —— 删除确认 —— */
const deletingSkill = ref<SkillEntry | null>(null);

function askDeleteSkill(skill: SkillEntry) {
  deletingSkill.value = skill;
}

async function confirmDeleteSkill() {
  const target = deletingSkill.value;
  deletingSkill.value = null;
  if (!target) return;
  busy.value = true;
  try {
    await deleteSkillData(target).catch(error => {
      console.warn('[柏宝绘] 删除技能数据文件失败（仍将移除列表记录）:', error);
    });
    const idx = settings.skills.items.findIndex(item => item.id === target.id);
    if (idx >= 0) settings.skills.items.splice(idx, 1);
    toastr.success(`已删除技能「${target.name}」`, '柏宝绘');
  } finally {
    busy.value = false;
  }
}

/* —— 技能编辑与文件管理弹窗 —— */
interface SkillEditorDraft {
  id: string;
  name: string;
  description: string;
  backend: SkillBackendScope;
  allowOnDemandRefs: boolean;
  lazyEntry: boolean;
  pinnedFiles: Set<string>;
  files: Record<string, string>;
  dataPath: string;
}

const editorDraft = ref<SkillEditorDraft | null>(null);
const selectedFilePath = ref('');
const newRefPathInput = ref('');
const savingEditor = ref(false);

const editorBackendSel = computed<string>({
  get: () => editorDraft.value?.backend ?? 'all',
  set: v => {
    if (!editorDraft.value) return;
    editorDraft.value.backend = v === 'nai' || v === 'comfyui' ? v : 'all';
  },
});

const editorFilesMeta = computed(() => {
  if (!editorDraft.value) return [];
  return buildSkillFilesMeta(editorDraft.value.files);
});

const currentFileContent = computed<string>({
  get: () => {
    if (!editorDraft.value || !selectedFilePath.value) return '';
    return editorDraft.value.files[selectedFilePath.value] ?? '';
  },
  set: v => {
    if (!editorDraft.value || !selectedFilePath.value) return;
    editorDraft.value.files[selectedFilePath.value] = v;
  },
});

const currentFileTokens = computed(() => estimateTextTokens(currentFileContent.value));

async function openEditor(skill: SkillEntry) {
  busy.value = true;
  try {
    let data: SkillPackageData;
    try {
      data = await loadSkillData(skill);
    } catch {
      data = { files: { 'SKILL.md': '' } };
    }
    const filesCopy = { ...data.files };
    if (!Object.keys(filesCopy).length) filesCopy['SKILL.md'] = '';
    const meta = buildSkillFilesMeta(filesCopy);
    const entryFile = meta.find(f => f.isEntry) ?? meta[0];
    editorDraft.value = {
      id: skill.id,
      name: skill.name,
      description: skill.description,
      backend: skill.backend,
      allowOnDemandRefs: skill.allowOnDemandRefs,
      lazyEntry: Boolean(skill.lazyEntry),
      pinnedFiles: new Set(skill.pinnedFiles),
      files: filesCopy,
      dataPath: skill.dataPath,
    };
    selectedFilePath.value = entryFile?.path ?? '';
    newRefPathInput.value = '';
  } finally {
    busy.value = false;
  }
}

function closeEditor() {
  editorDraft.value = null;
  selectedFilePath.value = '';
  newRefPathInput.value = '';
}

function togglePinFile(path: string) {
  if (!editorDraft.value) return;
  const set = new Set(editorDraft.value.pinnedFiles);
  if (set.has(path)) set.delete(path);
  else set.add(path);
  editorDraft.value.pinnedFiles = set;
}

function addReferenceFile() {
  if (!editorDraft.value) return;
  let path = normalizeSkillFilePath(newRefPathInput.value);
  if (!path) {
    toastr.warning('请输入参考文件路径，如 references/lighting.md', '柏宝绘');
    return;
  }
  if (!path.includes('/')) path = `references/${path}`;
  if (!/\.[a-z0-9]+$/i.test(path)) path = `${path}.md`;
  if (Object.prototype.hasOwnProperty.call(editorDraft.value.files, path)) {
    selectedFilePath.value = path;
    newRefPathInput.value = '';
    return;
  }
  editorDraft.value.files[path] = `# ${path.split('/').pop()}\n\n`;
  selectedFilePath.value = path;
  newRefPathInput.value = '';
}

function removeReferenceFile(path: string) {
  if (!editorDraft.value || isEntrySkillFile(path)) return;
  delete editorDraft.value.files[path];
  const nextPinned = new Set(editorDraft.value.pinnedFiles);
  nextPinned.delete(path);
  editorDraft.value.pinnedFiles = nextPinned;
  if (selectedFilePath.value === path) {
    const remaining = buildSkillFilesMeta(editorDraft.value.files);
    selectedFilePath.value = remaining[0]?.path ?? '';
  }
}

async function saveEditor() {
  const draft = editorDraft.value;
  if (!draft) return;
  savingEditor.value = true;
  try {
    const filesMeta = buildSkillFilesMeta(draft.files);
    const validRefPaths = new Set(filesMeta.filter(f => !f.isEntry).map(f => f.path));
    const pinnedFiles = [...draft.pinnedFiles].filter(p => validRefPaths.has(p));
    const savedPath = await saveSkillData({ files: draft.files }, draft.dataPath, draft.id);
    const target = settings.skills.items.find(item => item.id === draft.id);
    if (target) {
      target.name = draft.name.trim() || '未命名技能';
      target.description = draft.description.trim();
      target.backend = draft.backend;
      target.allowOnDemandRefs = draft.allowOnDemandRefs;
      target.lazyEntry = draft.lazyEntry;
      target.pinnedFiles = pinnedFiles;
      target.files = filesMeta;
      target.dataPath = savedPath;
      target.updatedAt = Date.now();
    }
    toastr.success(`已保存技能「${draft.name.trim() || '未命名技能'}」`, '柏宝绘');
    closeEditor();
  } catch (error) {
    toastr.error(error instanceof Error ? error.message : String(error), '保存技能失败');
  } finally {
    savingEditor.value = false;
  }
}
</script>

<template>
  <div class="bbi-skills-page">
    <header class="bbi-skills-head">
      <div>
        <h2 class="bbi-title bbi-title-sub">生图技能（Skills）</h2>
        <p class="bbi-skills-subtitle">
          <template v-if="activeForCurrentBackend.length">
            当前后端（{{ currentBackendLabel }}）已生效
            <strong>{{ activeForCurrentBackend.length }}</strong> 条技能 ·
            {{ settings.skills.mode === 'replace' ? '已替代内置生图规范' : '追加在内置规范之后' }}
          </template>
          <template v-else>
            当前后端（{{ currentBackendLabel }}）未启用技能，将自动沿用内置生图规范
          </template>
        </p>
      </div>
    </header>

    <!-- 生效策略与导入栏 -->
    <section class="bbi-skill-panel">
      <div class="bbi-skill-row">
        <span class="bbi-skill-label">应用模式</span>
        <BbiSelect v-model="skillModeSel" :options="MODE_OPTIONS" aria-label="技能应用模式" />
      </div>
      <p class="bbi-skill-hint">
        {{
          settings.skills.mode === 'replace'
            ? '命中当前后端的技能将直接替代第 3 层内置生图规范（spec），同时完整保留底层 JSON 协议、P 位置与角色固定外貌库。'
            : '保留内置生图规范，将启用的技能追加在其后作为补充指南。'
        }}
      </p>

      <label v-if="settings.skills.mode === 'replace'" class="bbi-skill-check-row">
        <input v-model="settings.skills.simplifyThinkingOnReplace" type="checkbox" class="bbi-checkbox" />
        <span>替代内置规范时改用轻量协议思维链（避免旧版思维链条款与你的技能打架）</span>
      </label>

      <div class="bbi-skill-actions">
        <button class="bbi-btn bbi-btn-primary" type="button" :disabled="busy" @click="triggerZipImport">
          <Icon name="upload" /> 导入 .zip 技能包
        </button>
        <button class="bbi-btn" type="button" :disabled="busy" @click="triggerFolderImport">
          <Icon name="folder" /> 导入文件夹
        </button>
        <button class="bbi-btn" type="button" :disabled="busy" @click="triggerSingleImport">
          <Icon name="summary" /> 导入单文件 (.md)
        </button>
        <button class="bbi-btn" type="button" :disabled="busy" @click="createBlankSkill">
          <Icon name="plus" /> 新建空白技能
        </button>
      </div>

      <input ref="zipInput" type="file" accept=".zip" hidden @change="onZipSelected" />
      <input ref="folderInput" type="file" webkitdirectory multiple hidden @change="onFolderSelected" />
      <input ref="singleInput" type="file" accept=".md,.markdown,.txt" hidden @change="onSingleSelected" />
    </section>

    <!-- 筛选条 -->
    <div v-if="settings.skills.items.length" class="bbi-skill-filter">
      <button
        v-for="opt in FILTER_OPTIONS"
        :key="opt.value"
        type="button"
        class="bbi-filter-pill"
        :class="{ 'is-active': filterScope === opt.value }"
        @click="filterScope = opt.value"
      >
        {{ opt.label }}
      </button>
    </div>

    <!-- 空状态 -->
    <div v-if="!settings.skills.items.length" class="bbi-skill-empty">
      <Icon name="skills" :size="28" />
      <p>还没有导入任何生图技能</p>
      <span>支持上传完整 Skill 目录或 .zip 压缩包（含 SKILL.md 与 references/ 参考资料），按 NovelAI / ComfyUI 分别控制生效。</span>
    </div>

    <div v-else-if="!filteredSkills.length" class="bbi-skill-empty">
      <p>当前筛选下没有技能</p>
    </div>

    <!-- 技能列表 -->
    <div v-else class="bbi-skill-list">
      <article
        v-for="skill in filteredSkills"
        :key="skill.id"
        class="bbi-skill-card"
        :class="{ 'is-disabled': !skill.enabled }"
      >
        <div class="bbi-skill-card-top">
          <label class="bbi-skill-toggle">
            <input v-model="skill.enabled" type="checkbox" class="bbi-checkbox" />
            <span class="bbi-skill-name">{{ skill.name }}</span>
          </label>
          <div class="bbi-skill-badges">
            <span class="bbi-badge" :class="`is-${skill.backend}`">{{ backendBadgeLabel(skill.backend) }}</span>
            <span
              v-if="skill.lazyEntry"
              class="bbi-badge is-ondemand"
              title="平时仅向 AI 展示名称与简介，触发时再按需读取 SKILL.md"
            >
              主文件按需
            </span>
            <span
              v-if="skill.allowOnDemandRefs && unpinnedRefCount(skill) > 0"
              class="bbi-badge is-ondemand"
              title="未勾选的参考文件允许 AI 按需查阅（上限 1 轮）"
            >
              按需查阅 ({{ unpinnedRefCount(skill) }})
            </span>
          </div>
        </div>

        <p v-if="skill.description" class="bbi-skill-desc">{{ skill.description }}</p>

        <div class="bbi-skill-card-foot">
          <span class="bbi-skill-meta">
            {{ skill.files.length }} 个文件 ·
            <template v-if="skill.lazyEntry">
              仅简介常驻（触发时读主文件）
            </template>
            <template v-else>
              常驻主文件
              <template v-if="refFilesOf(skill).length">
                + {{ pinnedRefCount(skill) }}/{{ refFilesOf(skill).length }} 参考
              </template>
              · 约 {{ injectedTokensOf(skill) }} tokens
            </template>
          </span>
          <div class="bbi-skill-card-btns">
            <button
              class="bbi-icon-mini"
              type="button"
              title="上移（提高优先级）"
              :disabled="settings.skills.items[0]?.id === skill.id"
              @click="moveSkill(skill.id, -1)"
            >
              <Icon name="arrow-up" />
            </button>
            <button
              class="bbi-icon-mini"
              type="button"
              title="下移"
              :disabled="settings.skills.items[settings.skills.items.length - 1]?.id === skill.id"
              @click="moveSkill(skill.id, 1)"
            >
              <Icon name="arrow-down" />
            </button>
            <button class="bbi-btn bbi-btn-sm" type="button" :disabled="busy" @click="openEditor(skill)">
              <Icon name="edit" /> 编辑与文件
            </button>
            <button class="bbi-icon-mini" type="button" title="导出 .zip" :disabled="busy" @click="exportSkill(skill)">
              <Icon name="download" />
            </button>
            <button class="bbi-icon-mini is-danger" type="button" title="删除" :disabled="busy" @click="askDeleteSkill(skill)">
              <Icon name="trash" />
            </button>
          </div>
        </div>
      </article>
    </div>

    <!-- 技能编辑与文件管理弹窗 -->
    <ModalMask :open="!!editorDraft" @close="closeEditor">
      <div v-if="editorDraft" class="bbi-modal bbi-skill-modal" role="dialog" aria-modal="true" aria-label="编辑技能">
        <header class="bbi-modal-head">
          <span class="bbi-modal-title">编辑技能 · {{ editorDraft.name || '未命名技能' }}</span>
          <button class="bbi-icon-mini" type="button" title="关闭" @click="closeEditor">
            <Icon name="close" />
          </button>
        </header>

        <div class="bbi-skill-editor-meta">
          <label class="bbi-modal-field">
            <span class="bbi-modal-label">技能名称</span>
            <input v-model="editorDraft.name" class="bbi-input" placeholder="技能名称" />
          </label>
          <div class="bbi-modal-field">
            <span class="bbi-modal-label">生效后端</span>
            <BbiSelect v-model="editorBackendSel" :options="BACKEND_SCOPE_OPTIONS" aria-label="技能生效后端" />
          </div>
        </div>

        <label class="bbi-modal-field">
          <span class="bbi-modal-label">简短说明</span>
          <input v-model="editorDraft.description" class="bbi-input" placeholder="可选：描述该技能的用途或适用画风" />
        </label>

        <label class="bbi-skill-check-row">
          <input v-model="editorDraft.lazyEntry" type="checkbox" class="bbi-checkbox" />
          <span>主文件也按需加载（平时仅向 AI 展示名称与简介，触发时再读 SKILL.md，适合挂载多套不同风格技能）</span>
        </label>

        <label class="bbi-skill-check-row">
          <input v-model="editorDraft.allowOnDemandRefs" type="checkbox" class="bbi-checkbox" />
          <span>允许 AI 按需查阅未勾选的参考文件（开启滚动会话缓存后，读过一次即可跨楼直接复用）</span>
        </label>

        <div class="bbi-skill-workbench">
          <!-- 左侧文件清单 -->
          <aside class="bbi-skill-files">
            <div class="bbi-skill-files-head">
              <span>文件清单（勾选参考文件常驻注入）</span>
            </div>
            <ul class="bbi-skill-file-list">
              <li
                v-for="f in editorFilesMeta"
                :key="f.path"
                class="bbi-skill-file-item"
                :class="{ 'is-selected': selectedFilePath === f.path }"
              >
                <input
                  v-if="f.isEntry"
                  type="checkbox"
                  class="bbi-checkbox"
                  checked
                  disabled
                  title="主文件（SKILL.md）在技能启用时始终注入"
                />
                <input
                  v-else
                  type="checkbox"
                  class="bbi-checkbox"
                  :checked="editorDraft.pinnedFiles.has(f.path)"
                  title="勾选后每次出图常驻注入；不勾选则可由 AI 按需查阅"
                  @change="togglePinFile(f.path)"
                />
                <button
                  type="button"
                  class="bbi-skill-file-btn"
                  @click="selectedFilePath = f.path"
                >
                  <span class="bbi-skill-file-path">{{ f.path }}</span>
                  <span class="bbi-skill-file-stat">
                    {{ f.isEntry ? '主文件' : editorDraft.pinnedFiles.has(f.path) ? '常驻' : '参考' }} · ~{{ f.tokens }}t
                  </span>
                </button>
                <button
                  v-if="!f.isEntry"
                  type="button"
                  class="bbi-icon-mini"
                  title="删除该参考文件"
                  @click="removeReferenceFile(f.path)"
                >
                  <Icon name="trash" />
                </button>
              </li>
            </ul>
            <div class="bbi-skill-add-file">
              <input
                v-model="newRefPathInput"
                class="bbi-input"
                placeholder="新增参考，如 references/style.md"
                @keydown.enter.prevent="addReferenceFile"
              />
              <button class="bbi-icon-mini" type="button" title="添加参考文件" @click="addReferenceFile">
                <Icon name="plus" />
              </button>
            </div>
          </aside>

          <!-- 右侧内容编辑 -->
          <div class="bbi-skill-editor-pane">
            <div class="bbi-skill-editor-bar">
              <span class="bbi-skill-editor-path">{{ selectedFilePath || '未选择文件' }}</span>
              <span class="bbi-skill-editor-stat">
                {{ currentFileContent.length }} 字符 · 约 {{ currentFileTokens }} tokens
              </span>
            </div>
            <textarea
              v-model="currentFileContent"
              class="bbi-skill-textarea"
              spellcheck="false"
              placeholder="在此编写或修改技能内容…"
            />
          </div>
        </div>

        <footer class="bbi-modal-foot">
          <span class="bbi-modal-foot-spacer"></span>
          <button class="bbi-btn" type="button" @click="closeEditor">取消</button>
          <button class="bbi-btn bbi-btn-primary" type="button" :disabled="savingEditor" @click="saveEditor">
            {{ savingEditor ? '保存中…' : '保存更改' }}
          </button>
        </footer>
      </div>
    </ModalMask>

    <ConfirmDialog
      :open="!!deletingSkill"
      title="删除技能"
      :message="`确定删除技能「${deletingSkill?.name ?? ''}」及其全部参考文件吗？此操作不可撤销。`"
      confirm-text="删除"
      danger
      @cancel="deletingSkill = null"
      @confirm="confirmDeleteSkill"
    />
  </div>
</template>

<style scoped>
.bbi-skills-page {
  display: flex;
  flex-direction: column;
  gap: 14px;
}
.bbi-skills-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
}
.bbi-skills-subtitle {
  margin: 4px 0 0;
  font-size: 12px;
  color: var(--bbi-ink-muted);
}
.bbi-skill-panel {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 14px;
  border: 1px solid var(--bbi-line);
  border-radius: var(--bbi-radius);
  background: var(--bbi-surface);
}
.bbi-skill-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
}
.bbi-skill-label {
  font-size: 13px;
  font-weight: 500;
  color: var(--bbi-ink);
}
.bbi-skill-hint {
  margin: 0;
  font-size: 12px;
  color: var(--bbi-ink-muted);
  line-height: 1.5;
}
.bbi-skill-check-row {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  font-size: 12px;
  color: var(--bbi-ink);
  cursor: pointer;
}
.bbi-skill-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  margin-top: 2px;
}
.bbi-skill-filter {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}
.bbi-filter-pill {
  padding: 4px 11px;
  border: 1px solid var(--bbi-line-strong);
  border-radius: 999px;
  background: var(--bbi-surface);
  color: var(--bbi-ink-muted);
  font-size: 12px;
  cursor: pointer;
}
.bbi-filter-pill.is-active {
  border-color: var(--bbi-accent);
  background: var(--bbi-accent);
  color: var(--bbi-accent-ink);
}
.bbi-skill-empty {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 8px;
  padding: 36px 20px;
  text-align: center;
  border: 1px dashed var(--bbi-line-strong);
  border-radius: var(--bbi-radius);
  color: var(--bbi-ink-muted);
}
.bbi-skill-empty p {
  margin: 0;
  font-size: 14px;
  font-weight: 500;
  color: var(--bbi-ink);
}
.bbi-skill-empty span {
  max-width: 440px;
  font-size: 12px;
}
.bbi-skill-list {
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.bbi-skill-card {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 12px 14px;
  border: 1px solid var(--bbi-line);
  border-radius: var(--bbi-radius);
  background: var(--bbi-surface);
  transition: opacity var(--bbi-dur) var(--bbi-ease);
}
.bbi-skill-card.is-disabled {
  opacity: 0.65;
}
.bbi-skill-card-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
}
.bbi-skill-toggle {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  cursor: pointer;
}
.bbi-skill-name {
  font-size: 14px;
  font-weight: 600;
  color: var(--bbi-ink);
}
.bbi-skill-badges {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}
.bbi-badge {
  display: inline-flex;
  align-items: center;
  padding: 2px 8px;
  border-radius: 999px;
  font-size: 11px;
  border: 1px solid var(--bbi-line-strong);
  color: var(--bbi-ink-muted);
  background: var(--bbi-bg);
}
.bbi-badge.is-nai,
.bbi-badge.is-comfyui,
.bbi-badge.is-ondemand {
  border-color: var(--bbi-accent);
  color: var(--bbi-accent);
}
.bbi-skill-desc {
  margin: 0;
  font-size: 12px;
  color: var(--bbi-ink-muted);
  line-height: 1.5;
}
.bbi-skill-card-foot {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
}
.bbi-skill-meta {
  font-size: 12px;
  color: var(--bbi-ink-muted);
}
.bbi-skill-card-btns {
  display: flex;
  align-items: center;
  gap: 6px;
}
.bbi-btn-sm {
  padding: 5px 10px;
  font-size: 12px;
}
.bbi-icon-mini.is-danger:hover {
  color: var(--bbi-danger, #d9534f);
  border-color: var(--bbi-danger, #d9534f);
}

/* —— 技能编辑弹窗 —— */
.bbi-skill-modal {
  width: min(860px, 94vw);
  max-height: 88vh;
}
.bbi-skill-editor-meta {
  display: grid;
  grid-template-columns: minmax(0, 1.4fr) minmax(0, 1fr);
  gap: 10px;
}
.bbi-skill-workbench {
  display: grid;
  grid-template-columns: 240px minmax(0, 1fr);
  gap: 10px;
  min-height: 300px;
  max-height: 48vh;
}
.bbi-skill-files {
  display: flex;
  flex-direction: column;
  gap: 6px;
  border: 1px solid var(--bbi-line);
  border-radius: var(--bbi-radius-sm);
  padding: 8px;
  background: var(--bbi-bg);
  min-height: 0;
}
.bbi-skill-files-head {
  font-size: 11px;
  color: var(--bbi-ink-muted);
}
.bbi-skill-file-list {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 4px;
  overflow-y: auto;
  flex: 1 1 auto;
  min-height: 0;
}
.bbi-skill-file-item {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 4px 6px;
  border-radius: var(--bbi-radius-sm);
  border: 1px solid transparent;
}
.bbi-skill-file-item.is-selected {
  background: var(--bbi-surface);
  border-color: var(--bbi-accent);
}
.bbi-skill-file-btn {
  flex: 1 1 auto;
  min-width: 0;
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  border: 0;
  background: transparent;
  padding: 0;
  text-align: left;
  cursor: pointer;
  color: var(--bbi-ink);
}
.bbi-skill-file-path {
  width: 100%;
  font-size: 12px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.bbi-skill-file-stat {
  font-size: 10px;
  color: var(--bbi-ink-muted);
}
.bbi-skill-add-file {
  display: flex;
  gap: 4px;
  align-items: center;
}
.bbi-skill-add-file .bbi-input {
  font-size: 12px;
  padding: 5px 8px;
}
.bbi-skill-editor-pane {
  display: flex;
  flex-direction: column;
  gap: 6px;
  min-height: 0;
}
.bbi-skill-editor-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  font-size: 12px;
}
.bbi-skill-editor-path {
  font-weight: 500;
  color: var(--bbi-ink);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.bbi-skill-editor-stat {
  font-size: 11px;
  color: var(--bbi-ink-muted);
  white-space: nowrap;
}
.bbi-skill-textarea {
  flex: 1 1 auto;
  min-height: 240px;
  width: 100%;
  padding: 10px;
  border: 1px solid var(--bbi-line-strong);
  border-radius: var(--bbi-radius-sm);
  background: var(--bbi-surface);
  color: var(--bbi-ink);
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 12.5px;
  line-height: 1.55;
  resize: vertical;
}
.bbi-skill-textarea:focus {
  outline: none;
  border-color: var(--bbi-accent);
}

@media (max-width: 720px) {
  .bbi-skill-editor-meta {
    grid-template-columns: 1fr;
  }
  .bbi-skill-workbench {
    grid-template-columns: 1fr;
    max-height: none;
  }
  .bbi-skill-files {
    max-height: 180px;
  }
  .bbi-skill-textarea {
    min-height: 200px;
  }
}
</style>
