const MAX_BODY_BYTES = 32 * 1024;
export const OFFICIAL_SITE_ORIGIN = 'https://wisc.is-a.software';
const LEGACY_SITE_ORIGIN = 'https://wisc-web.vercel.app';

function normalizeOrigin(candidate) {
    if (!candidate) return undefined;
    try {
        const url = new URL(candidate.includes('://') ? candidate : `https://${candidate}`);
        if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return undefined;
        return url.origin;
    } catch {
        return undefined;
    }
}

function siteOrigins(env) {
    return [
        OFFICIAL_SITE_ORIGIN,
        LEGACY_SITE_ORIGIN,
        normalizeOrigin(env.SITE_URL),
        normalizeOrigin(env.VERCEL_PROJECT_PRODUCTION_URL),
        normalizeOrigin(env.VERCEL_URL),
    ].filter(Boolean);
}

export function getRequestOrigin(req, env = process.env) {
    const proto = String(req.headers['x-forwarded-proto'] || 'http').split(',')[0].trim();
    const host = String(req.headers['x-forwarded-host'] || req.headers.host || 'localhost:3000')
        .split(',')[0]
        .trim();
    const origin = `${proto}://${host}`;
    // OAuth must return to the origin that saved the launcher handoff in sessionStorage.
    if (siteOrigins(env).includes(origin)) return origin;
    if (!env.VERCEL && !env.VERCEL_ENV && /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin)) return origin;
    return normalizeOrigin(env.SITE_URL) || OFFICIAL_SITE_ORIGIN;
}

export function getAllowedCorsOrigins(req, env = process.env) {
    const origins = new Set([
        ...siteOrigins(env),
        'http://localhost:3000',
        'http://127.0.0.1:3000',
    ]);
    if (typeof env.WISC_ALLOWED_ORIGINS === 'string') {
        for (const item of env.WISC_ALLOWED_ORIGINS.split(',')) {
            const trimmed = item.trim();
            if (!trimmed) continue;
            try {
                origins.add(new URL(trimmed).origin);
            } catch {
                // ignore invalid origin
            }
        }
    }
    return origins;
}

export function applyCorsAndSecurityHeaders(req, res, env = process.env) {
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');

    const origin = req.headers.origin;
    if (typeof origin === 'string' && origin) {
        const allowed = getAllowedCorsOrigins(req, env);
        if (allowed.has(origin)) {
            res.setHeader('Access-Control-Allow-Origin', origin);
            res.setHeader('Vary', 'Origin');
            res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PATCH, DELETE, OPTIONS');
            res.setHeader(
                'Access-Control-Allow-Headers',
                'Content-Type, Authorization, X-Wisc-Device-Id, X-Wisc-Device-Name, X-Wisc-Platform',
            );
        }
    }
}

export function sendJson(res, status, payload, head = false) {
    res.statusCode = status;
    res.end(head ? undefined : JSON.stringify(payload));
}

export function sendError(res, status, code, error, extra = {}) {
    return sendJson(res, status, { ok: false, code, error, ...extra });
}

export function getClientIp(req) {
    const forwarded = req.headers['x-forwarded-for'];
    if (typeof forwarded === 'string' && forwarded.trim()) {
        return forwarded.split(',')[0].trim();
    }
    return req.socket?.remoteAddress || 'unknown';
}

export function extractBearerToken(req) {
    const auth = req.headers.authorization;
    if (typeof auth !== 'string') return null;
    const match = auth.match(/^Bearer\s+(.+)$/i);
    return match ? match[1].trim() : null;
}

export async function readJsonBody(req) {
    if (req.body !== undefined && req.body !== null) {
        if (typeof req.body === 'object' && !Buffer.isBuffer(req.body)) {
            return req.body;
        }
        if (typeof req.body === 'string') {
            return req.body ? JSON.parse(req.body) : {};
        }
    }

    const chunks = [];
    let total = 0;
    for await (const chunk of req) {
        total += chunk.length;
        if (total > MAX_BODY_BYTES) {
            const err = new Error('Request payload too large.');
            err.statusCode = 413;
            throw err;
        }
        chunks.push(chunk);
    }
    if (chunks.length === 0) return {};
    const text = Buffer.concat(chunks).toString('utf8').trim();
    if (!text) return {};
    const parsed = JSON.parse(text);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        const err = new Error('JSON body must be an object.');
        err.statusCode = 400;
        throw err;
    }
    return parsed;
}
