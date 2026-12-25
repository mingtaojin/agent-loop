import { realpathSync, statSync, openSync, readSync, closeSync, readFileSync } from 'node:fs';
import { basename, extname, isAbsolute, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { sanitizeSecretText } from '../security.js';

const READABLE_TEXT_EXTENSIONS = new Set([
  '.md',
  '.markdown',
  '.txt',
  '.log',
  '.json',
  '.yaml',
  '.yml',
  '.diff',
  '.patch',
  '.csv',
  '.tsv',
]);

const READABLE_IMAGE_EXTENSIONS = new Set([
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.webp',
  '.image',
]);

export const MAX_ARTIFACT_PREVIEW_BYTES = 256 * 1024;
export const MAX_IMAGE_ARTIFACT_PREVIEW_BYTES = 20 * 1024 * 1024;

export type SafeImageMime = 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp';

export interface ArtifactImageMetaResult {
  readonly ok: true;
  readonly kind: 'image';
  readonly name: string;
  readonly relativePath: string;
  readonly mimeType: SafeImageMime;
  readonly sizeBytes: number;
}

export interface ArtifactImageReadResult extends ArtifactImageMetaResult {
  readonly data: Buffer;
}

export interface ArtifactClassification {
  readonly name: string;
  readonly rawPath: string;
  readonly normalizedPath: string;
  readonly relativePath: string | null;
  readonly readable: boolean;
}

export interface ArtifactReadResult {
  readonly ok: true;
  readonly name: string;
  readonly relativePath: string;
  readonly content: string;
  readonly truncated: boolean;
  readonly sizeBytes: number;
}

export interface ArtifactReadError {
  readonly ok: false;
  readonly status: 400 | 403 | 404 | 415;
  readonly error: string;
}

function normalizeForCompare(target: string): string {
  const resolved = resolve(target);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function isWithinRoot(rootPath: string, candidatePath: string): boolean {
  const rel = relative(normalizeForCompare(rootPath), normalizeForCompare(candidatePath));
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel);
}

function allowedRoots(dataDir: string): string[] {
  return [resolve(dataDir, 'tasks'), resolve(dataDir, 'attachments')];
}

export function stripFileUrlToPath(rawRef: string): string | null {
  const trimmed = rawRef.trim();
  if (!trimmed) return null;
  if (/^file:\/\//i.test(trimmed)) {
    try {
      return fileURLToPath(trimmed);
    } catch {
      const stripped = trimmed.replace(/^file:\/\/\/?/i, '');
      try {
        return decodeURIComponent(stripped);
      } catch {
        return stripped;
      }
    }
  }
  return trimmed;
}

function isReadableExtension(filePath: string): boolean {
  const ext = extname(filePath).toLowerCase();
  return READABLE_TEXT_EXTENSIONS.has(ext);
}

export function isReadableImageExtension(filePath: string): boolean {
  const ext = extname(filePath).toLowerCase();
  return READABLE_IMAGE_EXTENSIONS.has(ext);
}

/**
 * Sniff raster image format from magic bytes only (never SVG or arbitrary types).
 */
export function detectSafeImageMime(header: Uint8Array): SafeImageMime | null {
  if (header.length >= 8
    && header[0] === 0x89 && header[1] === 0x50 && header[2] === 0x4e && header[3] === 0x47
    && header[4] === 0x0d && header[5] === 0x0a && header[6] === 0x1a && header[7] === 0x0a) {
    return 'image/png';
  }
  if (header.length >= 3 && header[0] === 0xff && header[1] === 0xd8 && header[2] === 0xff) {
    return 'image/jpeg';
  }
  if (header.length >= 6
    && header[0] === 0x47 && header[1] === 0x49 && header[2] === 0x46 && header[3] === 0x38
    && (header[4] === 0x37 || header[4] === 0x39) && header[5] === 0x61) {
    return 'image/gif';
  }
  if (header.length >= 12
    && header[0] === 0x52 && header[1] === 0x49 && header[2] === 0x46 && header[3] === 0x46
    && header[8] === 0x57 && header[9] === 0x45 && header[10] === 0x42 && header[11] === 0x50) {
    return 'image/webp';
  }
  return null;
}

export function toManagedRelativePath(dataDir: string | null | undefined, filePath: string | null | undefined): string | null {
  if (!dataDir || !filePath) return null;
  const decoded = stripFileUrlToPath(filePath);
  if (!decoded || decoded.includes('\0')) return null;
  const candidate = isAbsolute(decoded)
    ? resolve(decoded)
    : resolve(dataDir, decoded.replace(/^[/\\]+/, ''));
  if (!allowedRoots(dataDir).some(root => isWithinRoot(root, candidate))) return null;
  return relative(resolve(dataDir), candidate).split(sep).join('/');
}

/**
 * Classify a local file path or file:/// reference without touching disk,
 * determining whether it belongs to the managed read-only artifact roots under dataDir.
 */
export function classifyArtifactReference(dataDir: string | null | undefined, rawRef: string): ArtifactClassification {
  const trimmed = rawRef.trim();
  const decoded = stripFileUrlToPath(trimmed) ?? trimmed;
  const fallbackName = basename(decoded.replace(/\\/g, '/')) || decoded;

  if (!dataDir) {
    return {
      name: fallbackName,
      rawPath: trimmed,
      normalizedPath: decoded,
      relativePath: null,
      readable: false,
    };
  }

  const candidate = isAbsolute(decoded)
    ? resolve(decoded)
    : resolve(dataDir, decoded.replace(/^[/\\]+/, ''));

  const roots = allowedRoots(dataDir);
  const matchedRoot = roots.find(root => isWithinRoot(root, candidate));
  if (!matchedRoot || (!isReadableExtension(candidate) && !isReadableImageExtension(candidate))) {
    return {
      name: fallbackName,
      rawPath: trimmed,
      normalizedPath: candidate,
      relativePath: null,
      readable: false,
    };
  }

  const relFromDataDir = relative(resolve(dataDir), candidate).split(sep).join('/');
  return {
    name: basename(candidate) || fallbackName,
    rawPath: trimmed,
    normalizedPath: candidate,
    relativePath: relFromDataDir,
    readable: true,
  };
}

interface ResolvedManagedTarget {
  readonly ok: true;
  readonly realTarget: string;
  readonly relativePath: string;
  readonly name: string;
  readonly sizeBytes: number;
}

function resolveManagedTarget(
  dataDir: string,
  requestedPath: string,
  allowExtension: (filePath: string) => boolean,
): ResolvedManagedTarget | ArtifactReadError {
  const trimmed = requestedPath.trim();
  if (!trimmed || trimmed.includes('\0')) {
    return { ok: false, status: 400, error: '无效的产物路径' };
  }

  const decoded = stripFileUrlToPath(trimmed);
  if (!decoded) {
    return { ok: false, status: 400, error: '无法解析产物路径' };
  }

  const candidate = isAbsolute(decoded)
    ? resolve(decoded)
    : resolve(dataDir, decoded.replace(/^[/\\]+/, ''));

  const roots = allowedRoots(dataDir);
  if (!roots.some(root => isWithinRoot(root, candidate))) {
    return { ok: false, status: 403, error: '仅允许只读查看任务产物目录内的文件' };
  }

  if (!allowExtension(candidate)) {
    return { ok: false, status: 415, error: '该文件类型不支持在看板内只读预览，请复制路径查阅' };
  }

  let realTarget: string;
  try {
    realTarget = realpathSync(candidate);
  } catch {
    return { ok: false, status: 404, error: '产物文件不存在或已被清理' };
  }

  const realRoots: string[] = [];
  for (const root of roots) {
    try {
      realRoots.push(realpathSync(root));
    } catch {
      realRoots.push(root);
    }
  }

  if (!realRoots.some(root => isWithinRoot(root, realTarget))) {
    return { ok: false, status: 403, error: '产物路径越出受管只读目录' };
  }

  let stat;
  try {
    stat = statSync(realTarget);
  } catch {
    return { ok: false, status: 404, error: '无法读取产物文件信息' };
  }
  if (!stat.isFile()) {
    return { ok: false, status: 400, error: '目标路径不是可读文件' };
  }

  const realDataDir = (() => {
    try { return realpathSync(dataDir); } catch { return resolve(dataDir); }
  })();
  const relativePath = relative(realDataDir, realTarget).split(sep).join('/');
  return {
    ok: true,
    realTarget,
    relativePath,
    name: basename(realTarget),
    sizeBytes: stat.size,
  };
}

/**
 * Safely read a bounded, secret-redacted text artifact strictly inside
 * `<dataDir>/tasks` or `<dataDir>/attachments`. Rejects traversal, symlink escapes,
 * binary/unsupported extensions, and missing files.
 */
export function readManagedArtifact(dataDir: string, requestedPath: string): ArtifactReadResult | ArtifactReadError {
  const resolved = resolveManagedTarget(dataDir, requestedPath, isReadableExtension);
  if (!resolved.ok) return resolved;

  const bytesToRead = Math.min(resolved.sizeBytes, MAX_ARTIFACT_PREVIEW_BYTES);
  const buffer = Buffer.alloc(bytesToRead);
  const fd = openSync(resolved.realTarget, 'r');
  try {
    if (bytesToRead > 0) {
      readSync(fd, buffer, 0, bytesToRead, 0);
    }
  } finally {
    closeSync(fd);
  }

  const truncated = resolved.sizeBytes > MAX_ARTIFACT_PREVIEW_BYTES;
  const rawText = buffer.toString('utf8');
  const content = sanitizeSecretText(rawText) + (truncated ? '\n\n…（文件超过 256 KB，已截断仅展示前段内容）' : '');

  return {
    ok: true,
    name: resolved.name,
    relativePath: resolved.relativePath,
    content,
    truncated,
    sizeBytes: resolved.sizeBytes,
  };
}

export function readManagedImageMeta(dataDir: string, requestedPath: string): ArtifactImageMetaResult | ArtifactReadError {
  const resolved = resolveManagedTarget(dataDir, requestedPath, isReadableImageExtension);
  if (!resolved.ok) return resolved;
  if (resolved.sizeBytes === 0 || resolved.sizeBytes > MAX_IMAGE_ARTIFACT_PREVIEW_BYTES) {
    return { ok: false, status: 415, error: '图片为空或超出看板预览大小限制（20 MB）' };
  }
  const header = Buffer.alloc(Math.min(16, resolved.sizeBytes));
  const fd = openSync(resolved.realTarget, 'r');
  try {
    readSync(fd, header, 0, header.length, 0);
  } finally {
    closeSync(fd);
  }
  const mimeType = detectSafeImageMime(header);
  if (!mimeType) {
    return { ok: false, status: 415, error: '该图片格式不支持在看板内只读预览，请复制路径查阅' };
  }
  return {
    ok: true,
    kind: 'image',
    name: resolved.name,
    relativePath: resolved.relativePath,
    mimeType,
    sizeBytes: resolved.sizeBytes,
  };
}

export function readManagedImageArtifact(dataDir: string, requestedPath: string): ArtifactImageReadResult | ArtifactReadError {
  const meta = readManagedImageMeta(dataDir, requestedPath);
  if (!meta.ok) return meta;
  const resolved = resolveManagedTarget(dataDir, meta.relativePath, isReadableImageExtension);
  if (!resolved.ok) return resolved;
  if (resolved.sizeBytes === 0 || resolved.sizeBytes > MAX_IMAGE_ARTIFACT_PREVIEW_BYTES) {
    return { ok: false, status: 415, error: '图片为空或超出看板预览大小限制（20 MB）' };
  }
  const data = readFileSync(resolved.realTarget);
  const mimeType = detectSafeImageMime(data);
  if (!mimeType) {
    return { ok: false, status: 415, error: '该图片格式不支持在看板内只读预览，请复制路径查阅' };
  }
  return {
    ok: true,
    kind: 'image',
    name: resolved.name,
    relativePath: resolved.relativePath,
    mimeType,
    sizeBytes: data.byteLength,
    data,
  };
}
