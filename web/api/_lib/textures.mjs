import crypto from 'node:crypto';

export const MAX_TEXTURE_BYTES = 128 * 1024;
export const MAX_TEXTURE_BODY_BYTES = 512 * 1024;

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const TEXTURE_KINDS = new Set(['skin', 'cape']);
const UUID_PATTERN = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
export const TEXTURE_ID_RE = new RegExp(`^${UUID_PATTERN}$`, 'i');
export const TEXTURE_KEY_RE = new RegExp(
    `^(?:skins/${UUID_PATTERN}/skin|capes/${UUID_PATTERN}/cape)-(?:[0-9a-f]{24}|[0-9a-f]{32})\\.png$`,
);

const ALLOWED_DIMENSIONS = {
    skin: new Set(['64x64', '64x32']),
    cape: new Set(['64x32', '22x17']),
};

export function validateTextureKind(raw) {
    const kind = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
    if (!TEXTURE_KINDS.has(kind)) {
        return { valid: false, reason: 'Texture kind must be "skin" or "cape".' };
    }
    return { valid: true, kind };
}

export function decodeBase64Image(raw) {
    if (typeof raw !== 'string') {
        return { valid: false, reason: 'Send the PNG image as a base64 string.' };
    }
    const cleaned = raw.replace(/^data:image\/png;base64,/i, '').replace(/\s+/g, '');
    if (!cleaned) {
        return { valid: false, reason: 'The image is empty.' };
    }
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(cleaned) || cleaned.length % 4 === 1) {
        return { valid: false, reason: 'The image is not valid base64.' };
    }
    const bytes = Buffer.from(cleaned, 'base64');
    const canonical = bytes.toString('base64');
    if (cleaned !== canonical && cleaned !== canonical.replace(/=+$/, '')) {
        return { valid: false, reason: 'The image is not valid base64.' };
    }
    if (bytes.length > MAX_TEXTURE_BYTES) {
        return { valid: false, reason: 'Texture files must be 128 KB or smaller.' };
    }
    return { valid: true, bytes };
}

function readPngDimensions(bytes) {
    if (bytes.length < 33) return null;
    if (!bytes.subarray(0, 8).equals(PNG_SIGNATURE)) return null;
    if (bytes.readUInt32BE(8) !== 13 || bytes.toString('latin1', 12, 16) !== 'IHDR') return null;
    return {
        width: bytes.readUInt32BE(16),
        height: bytes.readUInt32BE(20),
    };
}

function isStillPng(bytes) {
    let offset = PNG_SIGNATURE.length;
    while (offset + 12 <= bytes.length) {
        const size = bytes.readUInt32BE(offset);
        const type = bytes.toString('latin1', offset + 4, offset + 8);
        offset += 12 + size;
        if (type === 'acTL') return false;
        if (type === 'IEND') return size === 0 && offset === bytes.length;
    }
    return false;
}

export async function prepareTextureImage(kind, bytes) {
    const pngError = { valid: false, reason: 'Upload a complete, unanimated PNG image.' };
    const dimensions = readPngDimensions(bytes);
    if (!dimensions) return pngError;
    const size = `${dimensions.width}x${dimensions.height}`;
    if (!ALLOWED_DIMENSIONS[kind]?.has(size)) {
        const expected = kind === 'skin' ? '64x64 or 64x32' : '64x32 or 22x17';
        return { valid: false, reason: `A ${kind} PNG must be ${expected} pixels.` };
    }
    if (!isStillPng(bytes)) return pngError;
    const { default: sharp } = await import('sharp');
    try {
        const image = sharp(bytes, { limitInputPixels: 64 * 64, failOn: 'warning' });
        if (size === '22x17') {
            // The cape occupies the top-left of Minecraft's 64x32 texture atlas.
            bytes = await image.ensureAlpha().extend({
                top: 0, bottom: 15, left: 0, right: 42,
                background: { r: 0, g: 0, b: 0, alpha: 0 },
            }).png().toBuffer();
        } else {
            await image.raw().toBuffer();
        }
        return { valid: true, bytes };
    } catch {
        return pngError;
    }
}

export function buildTextureKey(userId, kind, bytes) {
    const id = crypto.randomUUID();
    const digest = crypto.createHash('sha256').update(bytes).digest('hex');
    const prefix = kind === 'skin' ? 'skins' : 'capes';
    return {
        id,
        sha256: digest,
        key: `${prefix}/${userId}/${kind}-${id.replaceAll('-', '')}.png`,
    };
}

export function serializeTexture(row, origin) {
    if (!row || typeof row !== 'object') return null;
    return {
        id: row.id,
        kind: row.kind,
        name: row.name || 'Skin',
        model: row.model || null,
        r2_key: row.r2_key || null,
        sha256: row.sha256 || null,
        byte_size: row.byte_size || 0,
        is_public: row.is_public !== false,
        created_at: row.created_at || null,
        url: textureUrlForRow(row, origin),
    };
}

export function textureUrlForRow(row, origin) {
    const key = row?.r2_key;
    if (!TEXTURE_KEY_RE.test(key) || row.is_public === false) return null;
    return `${origin}/api/yggdrasil/textures/${key}`;
}
