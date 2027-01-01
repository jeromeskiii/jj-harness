// User-attached images for a turn. Loaded from explicit CLI/TUI paths, never via the confined FS seam
// (screenshots often live outside the workspace). Magic-byte sniffing; fail closed on anything else.
import { readFileSync, statSync } from 'node:fs';
import { basename, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';

export const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
export const MAX_IMAGES_PER_TURN = 4;

export class AttachmentError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'AttachmentError';
    this.code = code;
  }
}

export function sniffImageMime(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 12) return null;
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'image/png';
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x38) return 'image/gif';
  if (
    buf[0] === 0x52 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x46 &&
    buf[8] === 0x57 && buf[9] === 0x45 && buf[10] === 0x42 && buf[11] === 0x50
  ) {
    return 'image/webp';
  }
  return null;
}

export function resolveImagePath(input, cwd = process.cwd()) {
  let raw = String(input ?? '').trim();
  if (!raw) throw new AttachmentError('IMAGE_PATH', 'image path is empty');
  if ((raw.startsWith('"') && raw.endsWith('"')) || (raw.startsWith("'") && raw.endsWith("'"))) {
    raw = raw.slice(1, -1);
  }
  if (raw.startsWith('file:')) {
    try {
      raw = fileURLToPath(raw);
    } catch {
      throw new AttachmentError('IMAGE_PATH', `invalid file URL: ${input}`);
    }
  }
  return resolve(cwd, raw);
}

export function loadImageAttachment(inputPath, { cwd } = {}) {
  const path = resolveImagePath(inputPath, cwd);
  let st;
  try {
    st = statSync(path);
  } catch (err) {
    if (err.code === 'ENOENT') throw new AttachmentError('IMAGE_NOT_FOUND', `image not found: ${inputPath}`);
    throw new AttachmentError('IMAGE_STAT', `cannot stat image ${inputPath}: ${err.message}`);
  }
  if (!st.isFile()) throw new AttachmentError('IMAGE_NOT_FILE', `image path is not a file: ${inputPath}`);
  if (st.size > MAX_IMAGE_BYTES) {
    throw new AttachmentError('IMAGE_TOO_LARGE', `image exceeds ${MAX_IMAGE_BYTES} bytes: ${inputPath}`);
  }
  const buf = readFileSync(path);
  const mime = sniffImageMime(buf);
  if (!mime) {
    throw new AttachmentError('IMAGE_UNSUPPORTED', `unsupported image type (png, jpeg, webp, gif): ${inputPath}`);
  }
  return {
    name: basename(path),
    mime,
    sha256: createHash('sha256').update(buf).digest('hex'),
    bytes: buf.length,
    data: buf.toString('base64'),
  };
}

export function loadImageAttachments(paths, opts = {}) {
  const list = (paths ?? []).flatMap((entry) => (Array.isArray(entry) ? entry : [entry])).filter((p) => p && p !== true);
  if (list.length === 0) return [];
  if (list.length > MAX_IMAGES_PER_TURN) {
    throw new AttachmentError('IMAGE_LIMIT', `at most ${MAX_IMAGES_PER_TURN} images per turn`);
  }
  return list.map((path) => loadImageAttachment(path, opts));
}

export function tryLoadLoneImagePath(text, opts = {}) {
  const raw = String(text ?? '').trim();
  if (!raw || raw.includes('\n')) return null;
  try {
    return loadImageAttachment(raw, opts);
  } catch {
    return null;
  }
}

export function omitAttachmentPayloads(attachments) {
  return (attachments ?? []).map((a) => ({
    name: a.name,
    mime: a.mime,
    sha256: a.sha256,
    bytes: a.bytes,
    omitted: true,
  }));
}

export function formatAttachmentLabel(attachment) {
  const name = attachment?.name ? ` ${attachment.name}` : '';
  const mime = attachment?.mime ?? 'image';
  const bytes = Number(attachment?.bytes) || 0;
  const size = bytes >= 1024 ? `${Math.round(bytes / 1024)}KB` : `${bytes}B`;
  const omitted = attachment?.omitted ? ', omitted' : '';
  return `[image${name} ${mime} ${size}${omitted}]`;
}
