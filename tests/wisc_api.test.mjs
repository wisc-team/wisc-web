import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { Readable } from 'node:stream';

import { createWiscHandler } from '../web/api/_lib/wisc_handler.mjs';
import { createSupabaseClient } from '../web/api/_lib/supabase.mjs';

function makeMockRes() {
    const headers = {};
    let body = '';
    return {
        statusCode: 200,
        setHeader(k, v) {
            headers[k.toLowerCase()] = v;
        },
        getHeader(k) {
            return headers[k.toLowerCase()];
        },
        end(chunk) {
            if (chunk) body += String(chunk);
        },
        json() {
            return body ? JSON.parse(body) : null;
        },
        headers,
    };
}

function makeMockReq(method, url, { headers = {}, body = undefined } = {}) {
    const payload = body !== undefined ? JSON.stringify(body) : '';
    const stream = Readable.from(payload ? [Buffer.from(payload, 'utf8')] : []);
    stream.method = method;
    stream.url = url;
    stream.headers = { host: 'wisc.test', ...headers };
    stream.socket = { remoteAddress: '127.0.0.1' };
    return stream;
}

function createFakeSupabase() {
    const users = new Map(); // userId -> { id, email, password, email_confirmed_at, identities }
    const profiles = new Map(); // userId -> profileRow
    const devices = new Map(); // `${userId}:${deviceId}` -> deviceRow
    const exchangeCodes = new Map(); // codeHash -> row
    let seq = 1;

    return {
        _users: users,
        _profiles: profiles,
        _devices: devices,
        isConfigured: () => true,
        googleAuthorizeUrl: redirectTo =>
            `https://supabase.test/auth/v1/authorize?provider=google&redirect_to=${encodeURIComponent(redirectTo)}`,
        ping: async () => true,
        checkRateLimit: async () => ({ allowed: true, remaining: 10, reset_in_seconds: 60 }),

        async signUp(email, password) {
            for (const u of users.values()) {
                if (u.email === email) {
                    const err = new Error('User already registered');
                    err.status = 400;
                    throw err;
                }
            }
            const id = `11111111-1111-4111-8111-${String(seq++).padStart(12, '0')}`;
            const user = { id, email, password, email_confirmed_at: null, identities: [{ id }] };
            users.set(id, user);
            return {
                access_token: `tok_${id}`,
                refresh_token: `ref_${id}`,
                expires_in: 3600,
                user,
            };
        },

        async signInWithPassword(email, password) {
            const user = [...users.values()].find(u => u.email === email && u.password === password);
            if (!user) {
                const err = new Error('Invalid login credentials');
                err.status = 400;
                throw err;
            }
            return {
                access_token: `tok_${user.id}`,
                refresh_token: `ref_${user.id}`,
                expires_in: 3600,
                user,
            };
        },

        async refreshToken(refreshToken) {
            const user = [...users.values()].find(u => `ref_${u.id}` === refreshToken);
            if (!user) {
                const err = new Error('Invalid refresh token');
                err.status = 401;
                throw err;
            }
            return {
                access_token: `tok_${user.id}_new`,
                refresh_token: `ref_${user.id}`,
                expires_in: 3600,
                user,
            };
        },

        async signOut() {
            return {};
        },

        async recoverPassword() {
            return {};
        },

        async verifyRecoveryToken(tokenHash) {
            if (tokenHash === 'valid-hash') return { access_token: 'tok_recovery' };
            throw new Error('Invalid');
        },

        async updatePassword(token, newPassword) {
            const id = token.replace(/^tok_/, '').replace(/_new$/, '');
            const user = users.get(id);
            if (user) user.password = newPassword;
            return user || {};
        },

        async getUser(token) {
            const id = token.replace(/^tok_/, '').replace(/_new$/, '');
            return users.get(id) || null;
        },

        async adminGetUser(userId) {
            return users.get(userId) || null;
        },

        async adminDeleteUser(userId) {
            users.delete(userId);
            profiles.delete(userId);
            for (const key of [...devices.keys()]) {
                if (key.startsWith(`${userId}:`)) devices.delete(key);
            }
        },

        async getProfileById(userId) {
            return profiles.get(userId) || null;
        },

        async getProfileByUsername(username) {
            const lower = username.toLowerCase();
            return [...profiles.values()].find(p => p.username.toLowerCase() === lower) || null;
        },

        async insertProfile(profile) {
            const existing = await this.getProfileByUsername(profile.username);
            if (existing) {
                const err = new Error('duplicate key');
                err.status = 409;
                throw err;
            }
            const row = {
                skin_model: 'classic',
                active_skin_id: null,
                active_cosmetics: {},
                role: 'user',
                badges: [],
                username_changed_at: null,
                is_banned: false,
                ban_reason: null,
                created_at: new Date().toISOString(),
                updated_at: new Date().toISOString(),
                ...profile,
            };
            profiles.set(row.id, row);
            return row;
        },

        async updateProfile(userId, patch) {
            const current = profiles.get(userId);
            const updated = { ...current, ...patch, updated_at: new Date().toISOString() };
            profiles.set(userId, updated);
            return updated;
        },

        async upsertDevice({ userId, deviceId, deviceName, platform }) {
            const key = `${userId}:${deviceId}`;
            const existing = devices.get(key);
            const row = {
                id: existing?.id || `22222222-2222-4222-8222-${String(seq++).padStart(12, '0')}`,
                user_id: userId,
                device_id: deviceId,
                device_name: deviceName,
                platform,
                last_seen_at: new Date().toISOString(),
                created_at: existing?.created_at || new Date().toISOString(),
                revoked_at: null,
            };
            devices.set(key, row);
            return row;
        },

        async getDevice(userId, deviceId) {
            return devices.get(`${userId}:${deviceId}`) || null;
        },

        async listDevices(userId) {
            return [...devices.values()].filter(d => d.user_id === userId);
        },

        async revokeDeviceById(userId, deviceRowId) {
            for (const [k, v] of devices.entries()) {
                if (v.user_id === userId && v.id === deviceRowId) {
                    const updated = { ...v, revoked_at: new Date().toISOString() };
                    devices.set(k, updated);
                    return updated;
                }
            }
            return null;
        },

        async revokeDeviceByClientId(userId, deviceId) {
            const key = `${userId}:${deviceId}`;
            const row = devices.get(key);
            if (row) devices.set(key, { ...row, revoked_at: new Date().toISOString() });
        },

        async insertExchangeCode(row) {
            exchangeCodes.set(row.code_hash, row);
        },

        async consumeExchangeCode(codeHash) {
            const row = exchangeCodes.get(codeHash);
            if (!row) return null;
            exchangeCodes.delete(codeHash);
            if (Date.parse(row.expires_at) <= Date.now()) return null;
            return row;
        },

        async listUserTextureKeys() {
            return ['skins/test-user.png'];
        },
    };
}

const TEST_ENV = {
    SITE_URL: 'https://wisc.example.com',
    WISC_OAUTH_SECRET: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
};

test('Google OAuth returns to the official site even with a legacy production setting', async () => {
    const handler = createWiscHandler({
        supabase: createFakeSupabase(),
        env: { ...TEST_ENV, SITE_URL: 'https://wisc-web.vercel.app' },
    });
    const res = makeMockRes();
    await handler(makeMockReq('GET', '/api/wisc/auth/google/url', {
        headers: { host: 'wisc.is-a.software', 'x-forwarded-proto': 'https' },
    }), res);

    assert.equal(res.statusCode, 200);
    const url = new URL(res.json().url);
    assert.equal(url.searchParams.get('provider'), 'google');
    assert.equal(url.searchParams.get('redirect_to'), 'https://wisc.is-a.software/account');
});

test('register, login by username/email, multi-PC refresh, revoke, and hard delete', async () => {
    const supabase = createFakeSupabase();
    const deletedKeys = [];
    const handler = createWiscHandler({
        supabase,
        env: TEST_ENV,
        storage: { deleteObjects: async keys => deletedKeys.push(...keys) },
    });

    // 1. Register
    let res = makeMockRes();
    await handler(
        makeMockReq('POST', '/api/wisc/auth/register', {
            headers: { 'x-wisc-device-id': 'pc-alpha-12345', 'x-wisc-device-name': 'Alpha PC', 'x-wisc-platform': 'windows' },
            body: { email: 'Steve@Example.com', password: 'StrongPassword1!', username: 'Steve_MC' },
        }),
        res,
    );
    assert.equal(res.statusCode, 201);
    const regData = res.json();
    assert.equal(regData.profile.username, 'Steve_MC');
    assert.match(regData.profile.mc_uuid, /^[0-9a-f]{32}$/);

    // 2. Case-insensitive username collision
    res = makeMockRes();
    await handler(
        makeMockReq('POST', '/api/wisc/auth/register', {
            body: { email: 'other@example.com', password: 'StrongPassword1!', username: 'steve_mc' },
        }),
        res,
    );
    assert.equal(res.statusCode, 409);
    assert.equal(res.json().code, 'USERNAME_TAKEN');

    // 3. Login by @username from second PC
    res = makeMockRes();
    await handler(
        makeMockReq('POST', '/api/wisc/auth/login', {
            headers: { 'x-wisc-device-id': 'pc-beta-67890', 'x-wisc-device-name': 'Beta Laptop', 'x-wisc-platform': 'linux' },
            body: { identifier: 'steve_mc', password: 'StrongPassword1!' },
        }),
        res,
    );
    assert.equal(res.statusCode, 200);
    const loginData = res.json();
    assert.equal(loginData.profile.username, 'Steve_MC');

    // 4. Devices list shows both PCs
    res = makeMockRes();
    await handler(
        makeMockReq('GET', '/api/wisc/devices', {
            headers: { authorization: `Bearer ${loginData.access_token}`, 'x-wisc-device-id': 'pc-beta-67890' },
        }),
        res,
    );
    assert.equal(res.statusCode, 200);
    const devicesList = res.json().devices;
    assert.equal(devicesList.length, 2);
    const alphaRow = devicesList.find(d => d.device_name === 'Alpha PC');
    assert.ok(alphaRow);

    // 5. Revoke Alpha PC remotely
    res = makeMockRes();
    await handler(
        makeMockReq('DELETE', `/api/wisc/devices/${alphaRow.id}`, {
            headers: { authorization: `Bearer ${loginData.access_token}` },
        }),
        res,
    );
    assert.equal(res.statusCode, 200);

    // 6. Alpha PC refresh is rejected with DEVICE_REVOKED, Beta PC still works
    res = makeMockRes();
    await handler(
        makeMockReq('POST', '/api/wisc/auth/refresh', {
            headers: { 'x-wisc-device-id': 'pc-alpha-12345' },
            body: { refresh_token: regData.refresh_token },
        }),
        res,
    );
    assert.equal(res.statusCode, 401);
    assert.equal(res.json().code, 'DEVICE_REVOKED');

    res = makeMockRes();
    await handler(
        makeMockReq('POST', '/api/wisc/auth/refresh', {
            headers: { 'x-wisc-device-id': 'pc-beta-67890' },
            body: { refresh_token: loginData.refresh_token },
        }),
        res,
    );
    assert.equal(res.statusCode, 200);

    // 7. Hard account deletion cleans up R2 + DB
    res = makeMockRes();
    await handler(
        makeMockReq('DELETE', '/api/wisc/me', {
            headers: { authorization: `Bearer ${loginData.access_token}` },
            body: { confirm: 'DELETE', password: 'StrongPassword1!' },
        }),
        res,
    );
    assert.equal(res.statusCode, 200);
    assert.equal(res.json().deleted, true);
    assert.deepEqual(deletedKeys, ['skins/test-user.png']);
    assert.equal(supabase._users.size, 0);
    assert.equal(supabase._profiles.size, 0);
});

test('Google OAuth launcher handoff + PKCE exchange + username claim', async () => {
    const supabase = createFakeSupabase();
    const handler = createWiscHandler({ supabase, env: TEST_ENV });

    // Simulate Google user already in auth.users without profile yet
    const googleId = '99999999-9999-4999-8999-999999999999';
    supabase._users.set(googleId, {
        id: googleId,
        email: 'alex@gmail.com',
        email_confirmed_at: new Date().toISOString(),
        identities: [{ provider: 'google' }],
    });

    // /me returns 404 PROFILE_NOT_FOUND
    let res = makeMockRes();
    await handler(
        makeMockReq('GET', '/api/wisc/me', {
            headers: { authorization: `Bearer tok_${googleId}` },
        }),
        res,
    );
    assert.equal(res.statusCode, 404);
    assert.equal(res.json().code, 'PROFILE_NOT_FOUND');

    // Claim username
    res = makeMockRes();
    await handler(
        makeMockReq('POST', '/api/wisc/profile/claim-username', {
            headers: { authorization: `Bearer tok_${googleId}` },
            body: { username: 'Alex_Builder' },
        }),
        res,
    );
    assert.equal(res.statusCode, 201);
    assert.equal(res.json().profile.username, 'Alex_Builder');

    // Launcher handoff with PKCE
    const codeVerifier = 'verifier_abcdefghijklmnopqrstuvwxyz_0123456789';
    const codeChallenge = crypto.createHash('sha256').update(codeVerifier, 'ascii').digest('base64url');
    const state = 'state_1234567890abcdef';

    res = makeMockRes();
    await handler(
        makeMockReq('POST', '/api/wisc/auth/launcher-handoff', {
            headers: { authorization: `Bearer tok_${googleId}` },
            body: { refresh_token: `ref_${googleId}`, state, code_challenge: codeChallenge },
        }),
        res,
    );
    assert.equal(res.statusCode, 200);
    const { code } = res.json();

    // Exchange with valid verifier succeeds once
    res = makeMockRes();
    await handler(
        makeMockReq('POST', '/api/wisc/auth/exchange', {
            headers: { 'x-wisc-device-id': 'pc-google-1111' },
            body: { code, code_verifier: codeVerifier, state },
        }),
        res,
    );
    assert.equal(res.statusCode, 200);
    assert.equal(res.json().access_token, `tok_${googleId}`);
    assert.equal(res.json().profile.username, 'Alex_Builder');

    // Replaying the same one-time code fails
    res = makeMockRes();
    await handler(
        makeMockReq('POST', '/api/wisc/auth/exchange', {
            body: { code, code_verifier: codeVerifier, state },
        }),
        res,
    );
    assert.equal(res.statusCode, 401);
    assert.equal(res.json().code, 'EXCHANGE_EXPIRED');
});
