import { utf8ToBase64 } from '@/base64';
import { deleteUploadedFile, uploadBase64File } from '@/floor/upload';
import { randomUuid } from '@/randomUuid';
import { normalizeSkillFilePath, type SkillEntry, type SkillPackageData } from './types';

const FETCH_TIMEOUT_MS = 20_000;
const LOCAL_DB_NAME = 'baibai_image_skills';
const LOCAL_DB_VERSION = 1;
const LOCAL_STORE_NAME = 'skills';
const LOCAL_PATH_PREFIX = 'idb:';

let localDbPromise: Promise<IDBDatabase> | null = null;
const memoryCache = new Map<string, SkillPackageData>();

function openLocalDb(): Promise<IDBDatabase> {
  if (localDbPromise) return localDbPromise;
  localDbPromise = new Promise((resolve, reject) => {
    const request = indexedDB.open(LOCAL_DB_NAME, LOCAL_DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(LOCAL_STORE_NAME)) db.createObjectStore(LOCAL_STORE_NAME);
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('打开技能本地存储失败'));
    request.onblocked = () => reject(new Error('技能本地存储被其他页面占用'));
  });
  return localDbPromise;
}

async function writeLocalData(key: string, data: SkillPackageData): Promise<string> {
  const db = await openLocalDb();
  await new Promise<void>((resolve, reject) => {
    const request = db
      .transaction(LOCAL_STORE_NAME, 'readwrite')
      .objectStore(LOCAL_STORE_NAME)
      .put(data, key);
    request.onsuccess = () => resolve();
    request.onerror = () => reject(request.error ?? new Error('写入技能本地存储失败'));
  });
  return `${LOCAL_PATH_PREFIX}${key}`;
}

async function readLocalData(path: string): Promise<SkillPackageData> {
  const db = await openLocalDb();
  const key = path.slice(LOCAL_PATH_PREFIX.length);
  return new Promise((resolve, reject) => {
    const request = db
      .transaction(LOCAL_STORE_NAME, 'readonly')
      .objectStore(LOCAL_STORE_NAME)
      .get(key);
    request.onsuccess = () => {
      const data = request.result as SkillPackageData | undefined;
      if (data && typeof data === 'object' && data.files && typeof data.files === 'object') {
        resolve(sanitizePackageData(data));
      } else {
        reject(new Error('技能本地数据不存在'));
      }
    };
    request.onerror = () => reject(request.error ?? new Error('读取技能本地存储失败'));
  });
}

async function deleteLocalData(path: string): Promise<void> {
  const db = await openLocalDb();
  const key = path.slice(LOCAL_PATH_PREFIX.length);
  await new Promise<void>((resolve, reject) => {
    const request = db
      .transaction(LOCAL_STORE_NAME, 'readwrite')
      .objectStore(LOCAL_STORE_NAME)
      .delete(key);
    request.onsuccess = () => resolve();
    request.onerror = () => reject(request.error ?? new Error('删除技能本地数据失败'));
  });
}

function safeFileKey(key: string): string {
  return key.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 120);
}

function storageFileName(path?: string, key = ''): string {
  const current = path?.split('/').pop();
  return current || `bbi-skill-${safeFileKey(key) || randomUuid()}.json`;
}

function sanitizePackageData(raw: Partial<SkillPackageData>): SkillPackageData {
  const files: Record<string, string> = {};
  if (raw.files && typeof raw.files === 'object') {
    for (const [k, v] of Object.entries(raw.files)) {
      const normalized = normalizeSkillFilePath(k);
      if (!normalized || typeof v !== 'string') continue;
      files[normalized] = v;
    }
  }
  return { files };
}

export function clearSkillCache(dataPath?: string): void {
  if (dataPath) memoryCache.delete(dataPath);
  else memoryCache.clear();
}

/**
 * 保存 Skill 完整正文包：优先写入 ST 服务端文件存储，失败且为新建时自动回退浏览器 IndexedDB。
 */
export async function saveSkillData(
  data: SkillPackageData,
  currentPath = '',
  key = '',
): Promise<string> {
  const sanitized = sanitizePackageData(data);
  const localKey = currentPath.startsWith(LOCAL_PATH_PREFIX)
    ? currentPath.slice(LOCAL_PATH_PREFIX.length)
    : safeFileKey(key) || randomUuid();

  let savedPath: string;
  if (currentPath.startsWith(LOCAL_PATH_PREFIX)) {
    savedPath = await writeLocalData(localKey, sanitized);
  } else {
    try {
      const json = JSON.stringify(sanitized);
      savedPath = await uploadBase64File(storageFileName(currentPath, localKey), utf8ToBase64(json));
    } catch (error) {
      if (currentPath) throw error;
      console.warn('[柏宝绘] Skill 写入 ST 文件存储失败，回退浏览器 IndexedDB:', error);
      savedPath = await writeLocalData(localKey, sanitized);
    }
  }
  memoryCache.set(savedPath, sanitized);
  return savedPath;
}

/**
 * 读取 Skill 完整正文包（命中内存缓存时零网络请求）。
 */
export async function loadSkillData(
  skill: Pick<SkillEntry, 'dataPath' | 'name'>,
  opts: { bypassCache?: boolean } = {},
): Promise<SkillPackageData> {
  if (!skill.dataPath) throw new Error(`技能「${skill.name}」缺少数据文件`);
  if (!opts.bypassCache) {
    const cached = memoryCache.get(skill.dataPath);
    if (cached) return { files: { ...cached.files } };
  }
  if (skill.dataPath.startsWith(LOCAL_PATH_PREFIX)) {
    const local = await readLocalData(skill.dataPath);
    memoryCache.set(skill.dataPath, local);
    return { files: { ...local.files } };
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    const response = await fetch(skill.dataPath, { signal: controller.signal });
    if (!response.ok) throw new Error(`读取技能「${skill.name}」失败 (${response.status})`);
    const raw = (await response.json()) as Partial<SkillPackageData>;
    if (!raw || typeof raw !== 'object' || !raw.files || typeof raw.files !== 'object') {
      throw new Error(`技能「${skill.name}」数据格式无效`);
    }
    const sanitized = sanitizePackageData(raw);
    memoryCache.set(skill.dataPath, sanitized);
    return { files: { ...sanitized.files } };
  } finally {
    clearTimeout(timer);
  }
}

export async function deleteSkillData(skill: Pick<SkillEntry, 'dataPath'>): Promise<void> {
  if (!skill.dataPath) return;
  memoryCache.delete(skill.dataPath);
  if (skill.dataPath.startsWith(LOCAL_PATH_PREFIX)) {
    await deleteLocalData(skill.dataPath);
  } else {
    await deleteUploadedFile(skill.dataPath);
  }
}
