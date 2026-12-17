import {
    applyCorsAndSecurityHeaders,
    getRequestOrigin,
    sendError,
    sendJson,
} from './http.mjs';
import { SupabaseApiError } from './supabase.mjs';
import { createSupabaseStorage } from './supabase_storage.mjs';
import { TEXTURE_KEY_RE, textureUrlForRow } from './textures.mjs';
import { buildTexturePayload, getSigningKeyPair, getSkinDomains, signTexturePayload } from './yggdrasil.mjs';

const UUID_RE = /^[0-9a-f]{32}$/i;

function extractRoute(req) {
    const url = new URL(req.url, 'http://localhost');
    const queryRoute = url.searchParams.get('route');
    if (queryRoute !== null) {
        return {
            route: '/' + String(queryRoute).replace(/^\/+/, '').replace(/\/+$/, ''),
            url,
        };
    }
    const stripped = url.pathname.replace(/^\/api\/yggdrasil\/?/, '').replace(/\/+$/, '');
    return {
        route: '/' + stripped,
        url,
    };
}

function metadataResponse(req, env, keyPair) {
    const origin = getRequestOrigin(req, env);
    return {
        meta: {
            serverName: 'Wisc Accounts',
            implementationName: 'wisc-web',
            implementationVersion: '1.0.0',
            links: {
                homepage: origin,
                register: `${origin}/account`,
            },
        },
        skinDomains: getSkinDomains(env, origin),
        signaturePublickey: keyPair ? keyPair.publicKey : null,
    };
}

function buildProfileResponse(keyPair, profile, origin) {
    const mcUuid = String(profile.mc_uuid || '').toLowerCase();
    const properties = [];

    if (keyPair) {
        const rows = profile.textures;
        const skinRow = rows.find(row => row.kind === 'skin' && row.id === profile.active_skin_id);
        const capeRow = rows.find(row => row.kind === 'cape' && row.id === profile.active_cosmetics?.cape_id);
        const payload = buildTexturePayload({
            mcUuid,
            username: profile.username,
            skinUrl: textureUrlForRow(skinRow, origin),
            skinModel: profile.skin_model,
            capeUrl: textureUrlForRow(capeRow, origin),
        });
        if (Object.keys(payload.textures).length > 0) {
            const signed = signTexturePayload(payload, keyPair.privateKey);
            properties.push({
                name: 'textures',
                value: signed.value,
                signature: signed.signature,
            });
        }
    }

    return {
        id: mcUuid,
        name: profile.username,
        properties,
    };
}

async function serveTexture(res, key, supabase, storage, head) {
    if (!TEXTURE_KEY_RE.test(key)) {
        return sendError(res, 400, 'INVALID_TEXTURE_KEY', 'Invalid texture path.');
    }
    if (!(await supabase.hasPublicTexture(key))) {
        return sendError(res, 404, 'TEXTURE_NOT_FOUND', 'Texture not found.');
    }
    let bytes;
    try {
        bytes = await storage.getObject(key);
    } catch {
        return sendError(res, 502, 'TEXTURE_UNAVAILABLE', 'Texture storage is temporarily unavailable.');
    }
    if (!bytes) {
        return sendError(res, 404, 'TEXTURE_NOT_FOUND', 'Texture not found.');
    }
    res.setHeader('Content-Type', 'image/png');
    res.setHeader('Content-Length', bytes.length);
    res.setHeader('Cache-Control', 'public, max-age=86400, immutable');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.statusCode = 200;
    res.end(head ? undefined : bytes);
}

export function createYggdrasilHandler({
    supabase,
    env = process.env,
    storage = createSupabaseStorage({ env }),
} = {}) {
    return async function handleYggdrasilRequest(req, res) {
        applyCorsAndSecurityHeaders(req, res, env);
        if (req.method === 'OPTIONS') {
            res.statusCode = 204;
            return res.end();
        }

        const { route } = extractRoute(req);
        const head = req.method === 'HEAD';

        try {
            if (route === '' || route === '/' || route === '/api/yggdrasil') {
                if (req.method !== 'GET' && !head) {
                    return sendError(res, 405, 'METHOD_NOT_ALLOWED', 'Use GET.');
                }
                res.setHeader('Cache-Control', 'public, max-age=300');
                return sendJson(res, 200, metadataResponse(req, env, getSigningKeyPair(env)), head);
            }

            if (route.startsWith('/textures/') && (req.method === 'GET' || head)) {
                const key = route.slice('/textures/'.length);
                if (!supabase?.isConfigured()) {
                    return sendError(res, 503, 'BACKEND_NOT_CONFIGURED', 'Account backend is not configured.');
                }
                return await serveTexture(res, key, supabase, storage, head);
            }

            const profileMatch = route.match(/^\/sessionserver\/session\/minecraft\/profile\/([0-9a-fA-F-]+)$/);
            const nameMatch = route.match(/^\/user\/profile\/name\/([^/]+)$/);
            if (profileMatch || nameMatch) {
                if (req.method !== 'GET' && !head) {
                    return sendError(res, 405, 'METHOD_NOT_ALLOWED', 'Use GET.');
                }
                if (!supabase || !supabase.isConfigured()) {
                    return sendError(res, 503, 'BACKEND_NOT_CONFIGURED', 'Account backend is not configured.');
                }
                const mcUuid = profileMatch?.[1].replace(/-/g, '').toLowerCase();
                if (profileMatch && !UUID_RE.test(mcUuid)) {
                    return sendError(res, 400, 'INVALID_UUID', 'A Minecraft UUID is required.');
                }
                if (nameMatch && !/^[A-Za-z0-9_]{3,16}$/.test(nameMatch[1])) {
                    return sendError(res, 400, 'INVALID_USERNAME', 'A Minecraft username is required.');
                }
                const profile = nameMatch
                    ? await supabase.getTextureProfileByUsername(nameMatch[1])
                    : await supabase.getProfileByMcUuid(mcUuid);
                if (!profile || profile.is_banned) {
                    return sendError(res, 404, 'PROFILE_NOT_FOUND', 'Profile not found.');
                }
                const payload = buildProfileResponse(
                    storage.isConfigured() ? getSigningKeyPair(env) : null,
                    profile,
                    getRequestOrigin(req, env),
                );
                res.setHeader('Cache-Control', 'public, max-age=60');
                return sendJson(res, 200, payload, head);
            }

            return sendError(res, 404, 'NOT_FOUND', `Unknown endpoint: ${route}`);
        } catch (err) {
            if (err instanceof SupabaseApiError) {
                return sendError(res, err.status || 502, err.code || 'UPSTREAM_ERROR', err.message);
            }
            return sendError(res, 500, 'INTERNAL_ERROR', 'Unexpected server error.');
        }
    };
}
