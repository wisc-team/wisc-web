import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { Readable } from 'node:stream';
import sharp from 'sharp';

import { SupabaseApiError } from '../web/api/_lib/supabase.mjs';
import { createSupabaseStorage } from '../web/api/_lib/supabase_storage.mjs';
import { createWiscHandler } from '../web/api/_lib/wisc_handler.mjs';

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

function pngBytes(width, height) {
    return sharp({ create: { width, height, channels: 4, background: '#246eab' } }).png().toBuffer();
}

const USER_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const SKIN = await pngBytes(64, 64);
const CAPE = await pngBytes(64, 32);

function createFakeSupabase(profileOverrides = {}) {
    const profile = {
        id: USER_ID,
        username: 'Steve_MC',
        mc_uuid: '0123456789abcdef0123456789abcdef',
        skin_model: 'classic',
        active_skin_id: null,
        active_cosmetics: {},
        is_banned: false,
        ...profileOverrides,
    };
    const textures = [];
    return {
        _profile: profile,
        _textures: textures,
        isConfigured: () => true,
        checkRateLimit: async () => ({ allowed: true, remaining: 10, reset_in_seconds: 60 }),
        async getUser(token) {
            if (token === 'good-token') return { id: USER_ID, email: 'steve@example.com' };
            return null;
        },
        async getProfileById() {
            return { ...profile };
        },
        async getDevice(_userId, deviceId) {
            return deviceId === 'revoked-device' ? { revoked_at: '2026-01-01T00:00:00Z' } : null;
        },
        async getTextureProfile() {
            return { ...profile, textures: [...textures] };
        },
        async getOwnedSkin(userId, textureId) {
            return textures.find(row => row.user_id === userId && row.id === textureId && row.kind === 'skin');
        },
        async replaceTexture(row) {
            const saved = {
                created_at: new Date().toISOString(),
                is_public: true,
                ...row,
            };
            const retired = textures.filter(texture => texture.user_id === row.user_id && texture.kind === row.kind);
            for (const old of retired) textures.splice(textures.indexOf(old), 1);
            textures.push(saved);
            if (row.kind === 'skin') {
                profile.active_skin_id = row.id;
                profile.skin_model = row.model;
            } else {
                profile.active_cosmetics = { ...profile.active_cosmetics, cape_id: row.id };
            }
            return { profile: { ...profile }, texture: saved, retired_keys: retired.map(old => old.r2_key) };
        },
        async removeTexture(userId, textureId) {
            const index = textures.findIndex(row => row.id === textureId && row.user_id === userId);
            if (index < 0) return null;
            const [removed] = textures.splice(index, 1);
            if (profile.active_skin_id === textureId) profile.active_skin_id = null;
            if (profile.active_cosmetics.cape_id === textureId) delete profile.active_cosmetics.cape_id;
            const stillUsed = textures.some(row => row.r2_key === removed.r2_key);
            return { retired_keys: stillUsed ? [] : [removed.r2_key] };
        },
        async updateProfile(_userId, patch) {
            Object.assign(profile, patch);
            return profile;
        },
    };
}

function createHandler(supabase, options = {}) {
    const deleted = [];
    const objects = new Map();
    const handler = createWiscHandler({
        supabase,
        env: { SITE_URL: 'https://wisc.example.com' },
        storage: {
            async deleteObjects(keys) {
                deleted.push(...keys);
                for (const key of keys) objects.delete(key);
            },
            async putObject(key, bytes) {
                objects.set(key, bytes);
                return true;
            },
        },
        ...options,
    });
    return { handler, deleted, objects };
}

async function upload(handler, kind, image, model) {
    const res = makeMockRes();
    await handler(
        makeMockReq('POST', '/api/wisc/textures', {
            headers: { authorization: 'Bearer good-token' },
            body: { kind, image: image.toString('base64'), model },
        }),
        res,
    );
    return res;
}

test('uploads a skin, activates it, replaces the previous file, and rejects bad images', async () => {
    const supabase = createFakeSupabase();
    const { handler, deleted, objects } = createHandler(supabase);

    let res = await upload(handler, 'skin', SKIN, 'slim');
    assert.equal(res.statusCode, 201);
    const first = res.json().texture;
    assert.equal(first.kind, 'skin');
    assert.equal(first.model, 'slim');
    assert.equal(first.url, `https://wisc.example.com/api/yggdrasil/textures/${first.r2_key}`);
    assert.equal(supabase._profile.active_skin_id, first.id);
    assert.equal(supabase._profile.skin_model, 'slim');

    res = await upload(handler, 'skin', SKIN, 'classic');
    assert.equal(res.statusCode, 201);
    const second = res.json().texture;
    assert.equal(second.sha256, first.sha256);
    assert.notEqual(second.r2_key, first.r2_key);
    assert.deepEqual(objects.get(second.r2_key), SKIN);
    assert.equal(res.json().profile.active_skin_id, second.id);
    assert.equal(supabase._textures.filter(row => row.kind === 'skin').length, 1);
    assert.deepEqual(deleted, [first.r2_key]);

    res = await upload(handler, 'skin', await pngBytes(32, 32), 'classic');
    assert.equal(res.statusCode, 400);
    assert.match(res.json().error, /64x64 or 64x32/);

    res = makeMockRes();
    await handler(
        makeMockReq('POST', '/api/wisc/textures', {
            headers: { authorization: 'Bearer good-token' },
            body: { kind: 'cape', image: Buffer.from('not a png').toString('base64') },
        }),
        res,
    );
    assert.equal(res.statusCode, 400);
    assert.match(res.json().error, /PNG/);

    res = await upload(handler, 'skin', SKIN.subarray(0, 33), 'classic');
    assert.equal(res.statusCode, 400);
    assert.equal(supabase._profile.active_skin_id, second.id);
});

test('cape upload stores a cosmetic reference and lists both textures', async () => {
    const supabase = createFakeSupabase({ active_cosmetics: { badge: 'kept' } });
    const { handler, objects } = createHandler(supabase);
    const skin = (await upload(handler, 'skin', CAPE, 'classic')).json().texture;

    let res = await upload(handler, 'cape', await pngBytes(22, 17));
    assert.equal(res.statusCode, 201);
    const cape = res.json().texture;
    assert.deepEqual(supabase._profile.active_cosmetics, { badge: 'kept', cape_id: cape.id });
    const { width, height } = await sharp(objects.get(cape.r2_key)).metadata();
    assert.deepEqual([width, height], [64, 32]);

    res = makeMockRes();
    await handler(
        makeMockReq('GET', '/api/wisc/textures', {
            headers: { authorization: 'Bearer good-token' },
        }),
        res,
    );
    assert.equal(res.statusCode, 200);
    assert.equal(res.json().textures.length, 2);
    assert.equal(res.json().active_skin_id, skin.id);
    assert.equal(res.json().active_cape_id, cape.id);

    res = makeMockRes();
    await handler(makeMockReq('DELETE', `/api/wisc/textures/${cape.id}`, {
        headers: { authorization: 'Bearer good-token' },
    }), res);
    assert.equal(res.statusCode, 200);
    assert.deepEqual(supabase._profile.active_cosmetics, { badge: 'kept' });
    assert.equal(supabase._profile.active_skin_id, skin.id);
});

test('texture routes fail cleanly without storage or a session', async () => {
    const supabase = createFakeSupabase();
    const handler = createWiscHandler({ supabase, env: {} });

    let res = await upload(handler, 'skin', SKIN, 'classic');
    assert.equal(res.statusCode, 503);
    assert.equal(res.json().code, 'TEXTURE_STORAGE_NOT_CONFIGURED');
    assert.equal(supabase._textures.length, 0);

    res = makeMockRes();
    await handler(makeMockReq('GET', '/api/wisc/textures'), res);
    assert.equal(res.statusCode, 401);
});

test('deleting a texture clears the active reference and removes the object', async () => {
    const supabase = createFakeSupabase();
    const { handler, deleted } = createHandler(supabase);
    const created = (await upload(handler, 'skin', SKIN, 'classic')).json().texture;

    const res = makeMockRes();
    await handler(
        makeMockReq('DELETE', `/api/wisc/textures/${created.id}`, {
            headers: { authorization: 'Bearer good-token' },
        }),
        res,
    );
    assert.equal(res.statusCode, 200);
    assert.equal(supabase._profile.active_skin_id, null);
    assert.equal(supabase._textures.length, 0);
    assert.ok(deleted.includes(created.r2_key));
});

test('PATCH /me accepts only the user own skin as active_skin_id', async () => {
    const supabase = createFakeSupabase();
    const { handler } = createHandler(supabase);
    const created = (await upload(handler, 'skin', SKIN, 'slim')).json().texture;
    const cape = (await upload(handler, 'cape', CAPE)).json().texture;

    let res = makeMockRes();
    await handler(
        makeMockReq('PATCH', '/api/wisc/me', {
            headers: { authorization: 'Bearer good-token' },
            body: { active_skin_id: created.id },
        }),
        res,
    );
    assert.equal(res.statusCode, 200);
    assert.equal(res.json().profile.active_skin_id, created.id);
    assert.equal(res.json().profile.skin_model, 'slim');

    res = makeMockRes();
    await handler(
        makeMockReq('PATCH', '/api/wisc/me', {
            headers: { authorization: 'Bearer good-token' },
            body: { active_skin_id: cape.id },
        }),
        res,
    );
    assert.equal(res.statusCode, 404);
});

test('simultaneous skin and cape uploads keep the winning objects and their references', async () => {
    const supabase = createFakeSupabase();
    const { handler, objects } = createHandler(supabase);
    const responses = await Promise.all([
        upload(handler, 'skin', SKIN, 'slim'),
        upload(handler, 'skin', SKIN, 'classic'),
        upload(handler, 'cape', CAPE),
    ]);
    assert.deepEqual(responses.map(res => res.statusCode), [201, 201, 201]);
    const active = [supabase._profile.active_skin_id, supabase._profile.active_cosmetics.cape_id].sort();
    assert.deepEqual(supabase._textures.map(row => row.id).sort(), active);
    assert.deepEqual([...objects.keys()].sort(), supabase._textures.map(row => row.r2_key).sort());
});

test('an uncertain database response leaves the possibly committed object intact', async () => {
    const supabase = createFakeSupabase();
    const replaceTexture = supabase.replaceTexture;
    supabase.replaceTexture = async row => {
        await replaceTexture(row);
        throw new SupabaseApiError(503, 'UPSTREAM_UNAVAILABLE', 'Network timeout.');
    };
    const { handler, objects } = createHandler(supabase);
    const res = await upload(handler, 'skin', SKIN, 'classic');
    assert.equal(res.statusCode, 502);
    assert.equal(res.json().code, 'TEXTURE_SAVE_FAILED');
    assert.equal(supabase._profile.active_skin_id, supabase._textures[0].id);
    assert.ok(objects.has(supabase._textures[0].r2_key));
});

test('texture routes reject revoked devices and oversized pre-parsed bodies', async () => {
    const { handler } = createHandler(createFakeSupabase());
    for (const [method, path] of [
        ['GET', '/api/wisc/textures'],
        ['POST', '/api/wisc/textures'],
        ['DELETE', `/api/wisc/textures/${crypto.randomUUID()}`],
    ]) {
        const res = makeMockRes();
        await handler(makeMockReq(method, path, {
            headers: { authorization: 'Bearer good-token', 'x-wisc-device-id': 'revoked-device' },
        }), res);
        assert.equal(res.statusCode, 401);
        assert.equal(res.json().code, 'DEVICE_REVOKED');
    }

    const req = makeMockReq('POST', '/api/wisc?route=textures', {
        headers: { authorization: 'Bearer good-token' },
    });
    req.body = { kind: 'skin', image: 'a'.repeat(512 * 1024) };
    const oversized = makeMockRes();
    await handler(req, oversized);
    assert.equal(oversized.statusCode, 413);
    req.body = [];
    const invalid = makeMockRes();
    await handler(req, invalid);
    assert.equal(invalid.statusCode, 400);
});

test('Supabase Storage uploads, reads, and deletes from the default bucket with a server key', async () => {
    const origin = 'https://fixtures.supabase.co';
    const key = 'skins/test user/skin+1.png';
    const requests = [];
    const storage = createSupabaseStorage({
        env: { SUPABASE_URL: origin, SUPABASE_SERVICE_ROLE_KEY: 'sb_secret_fixture' },
        fetchImpl: async (url, options) => {
            requests.push({ url, ...options });
            return new Response(options.method === 'GET' ? SKIN : null);
        },
    });

    assert.equal(await storage.putObject(key, SKIN, 'image/png'), true);
    assert.deepEqual(await storage.getObject(key), SKIN);
    await storage.deleteObjects([key, key]);
    const endpoint = `${origin}/storage/v1/object`;
    assert.deepEqual(requests.map(item => [item.method, item.url]), [
        ['POST', `${endpoint}/wisc-cosmetics/skins/test%20user/skin%2B1.png`],
        ['GET', `${endpoint}/authenticated/wisc-cosmetics/skins/test%20user/skin%2B1.png`],
        ['DELETE', `${endpoint}/wisc-cosmetics`],
    ]);
    assert.deepEqual(requests[0].body, SKIN);
    assert.equal(requests[0].headers['Content-Type'], 'image/png');
    assert.equal(requests[0].headers['x-upsert'], 'false');
    assert.equal(requests[1].headers.apikey, 'sb_secret_fixture');
    assert.equal(requests[1].headers.Authorization, undefined);
    assert.equal(requests[1].redirect, 'error');
    assert.deepEqual(JSON.parse(requests[2].body), { prefixes: [key] });
});

test('Supabase Storage respects a bucket override and handles missing objects', async () => {
    const responses = [
        new Response(null, { status: 404 }),
        Response.json({ statusCode: '404' }, { status: 400 }),
        new Response(null, { status: 403 }),
    ];
    const storage = createSupabaseStorage({
        env: {
            SUPABASE_URL: 'https://fixtures.supabase.co/',
            SUPABASE_SERVICE_ROLE_KEY: 'eyJ.fixture',
            SUPABASE_STORAGE_BUCKET: 'custom-bucket',
        },
        fetchImpl: async (url, options) => {
            assert.equal(url, 'https://fixtures.supabase.co/storage/v1/object/authenticated/custom-bucket/missing.png');
            assert.equal(options.headers.Authorization, 'Bearer eyJ.fixture');
            return responses.shift();
        },
    });
    assert.equal(await storage.getObject('missing.png'), null);
    assert.equal(await storage.getObject('missing.png'), null);
    await assert.rejects(storage.getObject('missing.png'), /HTTP 403/);
});
