import { getServiceRoleHeaders } from './supabase.mjs';

export const DEFAULT_STORAGE_BUCKET = 'wisc-cosmetics';

function encodeObjectKey(key) {
    return key.split('/').map(encodeURIComponent).join('/');
}

export function createSupabaseStorage({ env = process.env, fetchImpl = fetch } = {}) {
    const origin = String(env.SUPABASE_URL || '').trim().replace(/\/+$/, '');
    const serviceRoleKey = String(env.SUPABASE_SERVICE_ROLE_KEY || '').trim();
    const bucket = encodeURIComponent(String(env.SUPABASE_STORAGE_BUCKET || '').trim() || DEFAULT_STORAGE_BUCKET);
    const configured = Boolean(origin && serviceRoleKey);

    function request(method, path, { headers, body } = {}) {
        return fetchImpl(`${origin}/storage/v1/object/${path}`, {
            method,
            headers: { ...getServiceRoleHeaders(serviceRoleKey), ...headers },
            body,
            redirect: 'error',
            signal: AbortSignal.timeout(10_000),
        });
    }

    return {
        isConfigured: () => configured,

        async putObject(key, bytes, contentType) {
            if (!configured) return false;
            const response = await request('POST', `${bucket}/${encodeObjectKey(key)}`, {
                headers: { 'Content-Type': contentType, 'x-upsert': 'false' },
                body: bytes,
            });
            await response.body?.cancel();
            if (!response.ok) throw new Error(`Storage upload failed (HTTP ${response.status}).`);
            return true;
        },

        async getObject(key) {
            if (!configured) return null;
            const response = await request('GET', `authenticated/${bucket}/${encodeObjectKey(key)}`);
            if (!response.ok) {
                const error = await response.json().catch(() => null);
                if (response.status === 404 || (response.status === 400 && String(error?.statusCode) === '404')) {
                    return null;
                }
                throw new Error(`Storage read failed (HTTP ${response.status}).`);
            }
            return Buffer.from(await response.arrayBuffer());
        },

        async deleteObjects(keys) {
            if (!configured || !keys?.length) return;
            const prefixes = [...new Set(keys.filter(Boolean))];
            if (!prefixes.length) return;
            const response = await request('DELETE', bucket, {
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ prefixes }),
            });
            await response.body?.cancel();
            if (!response.ok) throw new Error(`Storage delete failed (HTTP ${response.status}).`);
        },
    };
}
