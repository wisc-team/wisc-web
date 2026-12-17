const REQUEST_TIMEOUT_MS = 10_000;
const PROFILE_TEXTURES_SELECT = '*,textures:user_textures!user_textures_user_id_fkey(id,kind,name,model,r2_key,sha256,byte_size,is_public,created_at)';

export class SupabaseApiError extends Error {
    constructor(status, code, message, details = null) {
        super(message);
        this.status = status;
        this.code = code;
        this.details = details;
    }
}

export function getServiceRoleHeaders(key) {
    const headers = { apikey: key };
    if (String(key).startsWith('eyJ')) {
        headers.Authorization = `Bearer ${key}`;
    }
    return headers;
}

export function createSupabaseClient({ url, anonKey, serviceRoleKey, fetchImpl = fetch }) {
    const baseUrl = String(url || '').replace(/\/+$/, '');

    async function request(path, { method = 'GET', headers = {}, body, useServiceRole = false } = {}) {
        if (!baseUrl || !anonKey || !serviceRoleKey) {
            throw new SupabaseApiError(
                503,
                'BACKEND_NOT_CONFIGURED',
                'Wisc account backend is not configured on this server.',
            );
        }
        const reqHeaders = {
            ...(useServiceRole ? getServiceRoleHeaders(serviceRoleKey) : { apikey: anonKey }),
            Accept: 'application/json',
            ...headers,
        };
        let serializedBody;
        if (body !== undefined) {
            reqHeaders['Content-Type'] = 'application/json';
            serializedBody = JSON.stringify(body);
        }

        let response;
        try {
            response = await fetchImpl(`${baseUrl}${path}`, {
                method,
                headers: reqHeaders,
                body: serializedBody,
                signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
            });
        } catch (err) {
            throw new SupabaseApiError(503, 'UPSTREAM_UNAVAILABLE', 'Account database is temporarily unreachable.', err?.message);
        }

        const text = await response.text();
        let data = null;
        if (text) {
            try {
                data = JSON.parse(text);
            } catch {
                data = { message: text };
            }
        }

        if (!response.ok) {
            const code =
                data?.error_code ||
                data?.code ||
                data?.error ||
                `HTTP_${response.status}`;
            const message =
                data?.msg ||
                data?.error_description ||
                data?.message ||
                data?.error ||
                `Upstream request failed (${response.status})`;
            throw new SupabaseApiError(response.status, String(code), String(message), data);
        }

        return data;
    }

    return {
        isConfigured() {
            return Boolean(baseUrl && anonKey && serviceRoleKey);
        },

        googleAuthorizeUrl(redirectTo) {
            const params = new URLSearchParams({
                provider: 'google',
                redirect_to: redirectTo,
                prompt: 'select_account',
            });
            return `${baseUrl}/auth/v1/authorize?${params.toString()}`;
        },

        async ping() {
            await request('/rest/v1/profiles?select=id&limit=1', { useServiceRole: true });
            return true;
        },

        async signUp(email, password) {
            return request('/auth/v1/signup', {
                method: 'POST',
                body: { email, password },
            });
        },

        async signInWithPassword(email, password) {
            return request('/auth/v1/token?grant_type=password', {
                method: 'POST',
                body: { email, password },
            });
        },

        async refreshToken(refreshToken) {
            return request('/auth/v1/token?grant_type=refresh_token', {
                method: 'POST',
                body: { refresh_token: refreshToken },
            });
        },

        async signOut(accessToken) {
            return request('/auth/v1/logout', {
                method: 'POST',
                headers: { Authorization: `Bearer ${accessToken}` },
            });
        },

        async recoverPassword(email, redirectTo) {
            const qs = redirectTo ? `?redirect_to=${encodeURIComponent(redirectTo)}` : '';
            return request(`/auth/v1/recover${qs}`, {
                method: 'POST',
                body: { email },
            });
        },

        async verifyRecoveryToken(tokenHash) {
            return request('/auth/v1/verify', {
                method: 'POST',
                body: { token_hash: tokenHash, type: 'recovery' },
            });
        },

        async updatePassword(accessToken, newPassword) {
            return request('/auth/v1/user', {
                method: 'PUT',
                headers: { Authorization: `Bearer ${accessToken}` },
                body: { password: newPassword },
            });
        },

        async getUser(accessToken) {
            return request('/auth/v1/user', {
                headers: { Authorization: `Bearer ${accessToken}` },
            });
        },

        async adminGetUser(userId) {
            return request(`/auth/v1/admin/users/${encodeURIComponent(userId)}`, {
                useServiceRole: true,
            });
        },

        async adminDeleteUser(userId) {
            return request(`/auth/v1/admin/users/${encodeURIComponent(userId)}`, {
                method: 'DELETE',
                useServiceRole: true,
            });
        },

        async getProfileById(userId) {
            const rows = await request(
                `/rest/v1/profiles?id=eq.${encodeURIComponent(userId)}&select=*&limit=1`,
                { useServiceRole: true },
            );
            return Array.isArray(rows) ? rows[0] || null : null;
        },

        async getProfileByUsername(username) {
            const lower = String(username || '').trim().toLowerCase();
            const rows = await request(
                `/rest/v1/profiles?username_lower=eq.${encodeURIComponent(lower)}&select=*&limit=1`,
                { useServiceRole: true },
            );
            return Array.isArray(rows) ? rows[0] || null : null;
        },

        async insertProfile(profile) {
            const rows = await request('/rest/v1/profiles', {
                method: 'POST',
                useServiceRole: true,
                headers: { Prefer: 'return=representation' },
                body: profile,
            });
            return Array.isArray(rows) ? rows[0] || null : rows;
        },

        async updateProfile(userId, patch) {
            const rows = await request(
                `/rest/v1/profiles?id=eq.${encodeURIComponent(userId)}`,
                {
                    method: 'PATCH',
                    useServiceRole: true,
                    headers: { Prefer: 'return=representation' },
                    body: patch,
                },
            );
            return Array.isArray(rows) ? rows[0] || null : rows;
        },

        async upsertDevice({ userId, deviceId, deviceName, platform }) {
            const now = new Date().toISOString();
            const rows = await request('/rest/v1/user_devices?on_conflict=user_id,device_id', {
                method: 'POST',
                useServiceRole: true,
                headers: { Prefer: 'resolution=merge-duplicates,return=representation' },
                body: {
                    user_id: userId,
                    device_id: deviceId,
                    device_name: deviceName,
                    platform,
                    last_seen_at: now,
                    revoked_at: null,
                },
            });
            return Array.isArray(rows) ? rows[0] || null : rows;
        },

        async friends(userId, deviceId, input) {
            return request('/rest/v1/rpc/wisc_friends', {
                method: 'POST', useServiceRole: true,
                body: { p_user: userId, p_device: deviceId, p_input: input },
            });
        },

        async getDevice(userId, deviceId) {
            const rows = await request(
                `/rest/v1/user_devices?user_id=eq.${encodeURIComponent(userId)}&device_id=eq.${encodeURIComponent(deviceId)}&select=*&limit=1`,
                { useServiceRole: true },
            );
            return Array.isArray(rows) ? rows[0] || null : null;
        },

        async listDevices(userId) {
            const rows = await request(
                `/rest/v1/user_devices?user_id=eq.${encodeURIComponent(userId)}&select=id,device_id,device_name,platform,last_seen_at,created_at,revoked_at&order=last_seen_at.desc&limit=25`,
                { useServiceRole: true },
            );
            return Array.isArray(rows) ? rows : [];
        },

        async revokeDeviceById(userId, deviceRowId) {
            const rows = await request(
                `/rest/v1/user_devices?id=eq.${encodeURIComponent(deviceRowId)}&user_id=eq.${encodeURIComponent(userId)}`,
                {
                    method: 'PATCH',
                    useServiceRole: true,
                    headers: { Prefer: 'return=representation' },
                    body: { revoked_at: new Date().toISOString() },
                },
            );
            return Array.isArray(rows) ? rows[0] || null : null;
        },

        async revokeDeviceByClientId(userId, deviceId) {
            await request(
                `/rest/v1/user_devices?user_id=eq.${encodeURIComponent(userId)}&device_id=eq.${encodeURIComponent(deviceId)}`,
                {
                    method: 'PATCH',
                    useServiceRole: true,
                    body: { revoked_at: new Date().toISOString() },
                },
            );
        },

        async insertExchangeCode(row) {
            return request('/rest/v1/oauth_exchange_codes', {
                method: 'POST',
                useServiceRole: true,
                body: row,
            });
        },

        async consumeExchangeCode(codeHash) {
            const now = new Date().toISOString();
            const rows = await request(
                `/rest/v1/oauth_exchange_codes?code_hash=eq.${encodeURIComponent(codeHash)}&expires_at=gt.${encodeURIComponent(now)}`,
                {
                    method: 'DELETE',
                    useServiceRole: true,
                    headers: { Prefer: 'return=representation' },
                },
            );
            return Array.isArray(rows) ? rows[0] || null : null;
        },

        async getTextureProfileByUsername(username) {
            const lower = String(username || '').toLowerCase();
            const rows = await request(
                `/rest/v1/profiles?username_lower=eq.${encodeURIComponent(lower)}&select=${PROFILE_TEXTURES_SELECT}&limit=1`,
                { useServiceRole: true },
            );
            return Array.isArray(rows) ? rows[0] || null : null;
        },

        async getProfileByMcUuid(mcUuid) {
            const rows = await request(
                `/rest/v1/profiles?mc_uuid=eq.${encodeURIComponent(mcUuid)}&select=${PROFILE_TEXTURES_SELECT}&limit=1`,
                { useServiceRole: true },
            );
            return Array.isArray(rows) ? rows[0] || null : null;
        },

        async getTextureProfile(userId) {
            const rows = await request(
                `/rest/v1/profiles?id=eq.${encodeURIComponent(userId)}&select=${PROFILE_TEXTURES_SELECT}&textures.order=created_at.desc&limit=1`,
                { useServiceRole: true },
            );
            return Array.isArray(rows) ? rows[0] || null : null;
        },

        async getOwnedSkin(userId, textureId) {
            const rows = await request(
                `/rest/v1/user_textures?user_id=eq.${encodeURIComponent(userId)}&id=eq.${encodeURIComponent(textureId)}&kind=eq.skin&select=id,model&limit=1`,
                { useServiceRole: true },
            );
            return Array.isArray(rows) ? rows[0] || null : null;
        },

        async hasPublicTexture(key) {
            const rows = await request(
                `/rest/v1/user_textures?r2_key=eq.${encodeURIComponent(key)}&is_public=eq.true&select=id&limit=1`,
                { useServiceRole: true },
            );
            return Array.isArray(rows) && rows.length > 0;
        },

        async replaceTexture(row) {
            return request('/rest/v1/rpc/wisc_replace_texture', {
                method: 'POST',
                useServiceRole: true,
                body: {
                    p_user_id: row.user_id,
                    p_id: row.id,
                    p_kind: row.kind,
                    p_model: row.model,
                    p_r2_key: row.r2_key,
                    p_sha256: row.sha256,
                    p_byte_size: row.byte_size,
                },
            });
        },

        async saveSkin(row) {
            return request('/rest/v1/rpc/wisc_save_skin', {
                method: 'POST', useServiceRole: true,
                body: { p_user_id: row.user_id, p_id: row.id, p_model: row.model,
                    p_r2_key: row.r2_key, p_sha256: row.sha256, p_byte_size: row.byte_size,
                    p_name: row.name, p_activate: row.activate, p_replace_id: row.replace_id },
            });
        },

        async saveCape(row) {
            return request('/rest/v1/rpc/wisc_save_cape', {
                method: 'POST', useServiceRole: true,
                body: { p_user_id: row.user_id, p_id: row.id,
                    p_r2_key: row.r2_key, p_sha256: row.sha256, p_byte_size: row.byte_size,
                    p_name: row.name, p_activate: row.activate, p_replace_id: row.replace_id },
            });
        },

        async manageTexture(userId, textureId, action, name = null) {
            return request('/rest/v1/rpc/wisc_manage_texture', {
                method: 'POST', useServiceRole: true,
                body: { p_user_id: userId, p_id: textureId, p_action: action, p_name: name },
            });
        },

        async removeTexture(userId, textureId) {
            return request('/rest/v1/rpc/wisc_remove_texture', {
                method: 'POST',
                useServiceRole: true,
                body: { p_user_id: userId, p_id: textureId },
            });
        },

        async listUserTextureKeys(userId) {
            const rows = await request(
                `/rest/v1/user_textures?user_id=eq.${encodeURIComponent(userId)}&select=r2_key`,
                { useServiceRole: true },
            );
            return Array.isArray(rows) ? rows.map(row => row.r2_key).filter(Boolean) : [];
        },

        async checkRateLimit(bucket, maxHits, windowSeconds) {
            const rows = await request('/rest/v1/rpc/wisc_check_rate_limit', {
                method: 'POST',
                useServiceRole: true,
                body: {
                    p_bucket: bucket,
                    p_max_hits: maxHits,
                    p_window_seconds: windowSeconds,
                },
            });
            const row = Array.isArray(rows) ? rows[0] : rows;
            return row || { allowed: true, remaining: maxHits, reset_in_seconds: windowSeconds };
        },
    };
}
