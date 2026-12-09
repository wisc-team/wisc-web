import crypto from 'node:crypto';

const USERNAME_RE = /^[A-Za-z0-9_]{3,16}$/;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const DEVICE_ID_RE = /^[A-Za-z0-9._:-]{8,128}$/;

export const RESERVED_USERNAMES = new Set([
    'admin',
    'administrator',
    'api',
    'auth',
    'account',
    'accounts',
    'anonymous',
    'bot',
    'console',
    'discord',
    'ely',
    'help',
    'login',
    'logout',
    'microsoft',
    'minecraft',
    'mod',
    'moderator',
    'mojang',
    'null',
    'official',
    'owner',
    'player',
    'register',
    'root',
    'security',
    'server',
    'staff',
    'support',
    'system',
    'undefined',
    'wisc',
    'wisclauncher',
    'wiscstaff',
    'wiscteam',
]);

export function validateUsername(raw) {
    if (typeof raw !== 'string') {
        return { valid: false, reason: 'Username is required.' };
    }
    const username = raw.trim();
    if (!USERNAME_RE.test(username)) {
        return {
            valid: false,
            reason: 'Username must be 3-16 characters using only letters, numbers, and underscores.',
        };
    }
    if (RESERVED_USERNAMES.has(username.toLowerCase())) {
        return { valid: false, reason: 'That username is reserved.' };
    }
    return { valid: true, username };
}

export function validateEmail(raw) {
    if (typeof raw !== 'string') {
        return { valid: false, reason: 'Email address is required.' };
    }
    const email = raw.trim().toLowerCase();
    if (email.length < 5 || email.length > 254 || !EMAIL_RE.test(email)) {
        return { valid: false, reason: 'Enter a valid email address.' };
    }
    return { valid: true, email };
}

export function validatePassword(raw) {
    if (typeof raw !== 'string') {
        return { valid: false, reason: 'Password is required.' };
    }
    if (raw.length < 8) {
        return { valid: false, reason: 'Password must be at least 8 characters.' };
    }
    if (raw.length > 128) {
        return { valid: false, reason: 'Password cannot exceed 128 characters.' };
    }
    return { valid: true, password: raw };
}

export function validateSkinModel(raw) {
    if (raw === undefined || raw === null || raw === '') {
        return { valid: true, model: 'classic' };
    }
    if (raw === 'classic' || raw === 'slim') {
        return { valid: true, model: raw };
    }
    return { valid: false, reason: 'Skin model must be "classic" or "slim".' };
}

export function sanitizeDevice(headers = {}, body = {}) {
    const rawId = body?.device_id ?? headers['x-wisc-device-id'];
    const rawName = body?.device_name ?? headers['x-wisc-device-name'];
    const rawPlatform = body?.platform ?? headers['x-wisc-platform'];

    const deviceId =
        typeof rawId === 'string' && DEVICE_ID_RE.test(rawId.trim()) ? rawId.trim() : null;
    const deviceName =
        typeof rawName === 'string' && rawName.trim()
            ? rawName.trim().slice(0, 64)
            : 'Desktop';
    const platform =
        typeof rawPlatform === 'string' && rawPlatform.trim()
            ? rawPlatform.trim().slice(0, 32).toLowerCase()
            : 'unknown';

    return { deviceId, deviceName, platform };
}

export function generateMcUuid() {
    return crypto.randomUUID().replaceAll('-', '');
}

export function serializeProfile(row) {
    if (!row || typeof row !== 'object') return null;
    return {
        id: row.id,
        username: row.username,
        mc_uuid: row.mc_uuid,
        skin_model: row.skin_model || 'classic',
        active_skin_id: row.active_skin_id || null,
        active_cosmetics:
            row.active_cosmetics && typeof row.active_cosmetics === 'object'
                ? row.active_cosmetics
                : {},
        role: row.role || 'user',
        badges: Array.isArray(row.badges) ? row.badges : [],
        username_changed_at: row.username_changed_at || null,
        created_at: row.created_at || null,
        updated_at: row.updated_at || null,
    };
}
