import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { Readable } from 'node:stream';

import { createYggdrasilHandler } from '../web/api/_lib/yggdrasil_handler.mjs';
import { getSigningKeyPair } from '../web/api/_lib/yggdrasil.mjs';

function makeMockRes() {
    const headers = {};
    const chunks = [];
    return {
        statusCode: 200,
        setHeader(k, v) {
            headers[k.toLowerCase()] = v;
        },
        getHeader(k) {
            return headers[k.toLowerCase()];
        },
        end(chunk) {
            if (chunk) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
        },
        json() {
            const text = Buffer.concat(chunks).toString('utf8');
            return text ? JSON.parse(text) : null;
        },
        get body() {
            return Buffer.concat(chunks);
        },
        headers,
    };
}

function makeMockReq(method, url, headers = {}) {
    const stream = Readable.from([]);
    stream.method = method;
    stream.url = url;
    stream.headers = { host: 'wisc.test', ...headers };
    stream.socket = { remoteAddress: '127.0.0.1' };
    return stream;
}

const MC_UUID = '0123456789abcdef0123456789abcdef';
const USER_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const SKIN_KEY = `skins/${USER_ID}/skin-${'1'.repeat(24)}.png`;
const CAPE_KEY = `capes/${USER_ID}/cape-${'2'.repeat(32)}.png`;
const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const PRIVATE_PEM = privateKey.export({ type: 'pkcs8', format: 'pem' });

function createFakeSupabase(textures, profile = {}) {
    return {
        isConfigured: () => true,
        async getTextureProfileByUsername(name) {
            return name.toLowerCase() === 'steve_mc' ? this.getProfileByMcUuid(MC_UUID) : null;
        },
        async getProfileByMcUuid(uuid) {
            if (uuid !== MC_UUID) return null;
            return {
                id: USER_ID,
                username: 'Steve_MC',
                mc_uuid: MC_UUID,
                skin_model: 'slim',
                active_skin_id: 'skin-row',
                active_cosmetics: { cape_id: 'cape-row' },
                is_banned: false,
                textures,
                ...profile,
            };
        },
        async hasPublicTexture(key) {
            return textures.some(row => row.r2_key === key && row.is_public !== false);
        },
    };
}

const ENV = {
    SITE_URL: 'https://wisc.is-a.software',
    SUPABASE_URL: 'https://fixtures.supabase.co',
    SUPABASE_SERVICE_ROLE_KEY: 'sb_secret_fixture',
    WISC_SKIN_SIGNING_KEY: PRIVATE_PEM,
};

test('Yggdrasil metadata advertises the signature public key and skin domains', async () => {
    const handler = createYggdrasilHandler({ supabase: createFakeSupabase([]), env: ENV });
    const res = makeMockRes();
    await handler(makeMockReq('GET', '/api/yggdrasil/'), res);

    assert.equal(res.statusCode, 200);
    const data = res.json();
    assert.match(data.signaturePublickey, /BEGIN PUBLIC KEY/);
    assert.deepEqual(data.skinDomains, ['wisc.is-a.software']);
    assert.equal(data.meta.implementationName, 'wisc-web');
});

test('profile endpoint signs a textures property with the active skin and cape', async () => {
    const textures = [
        { id: 'newer-inactive-skin', kind: 'skin', r2_key: `skins/${USER_ID}/skin-${'a'.repeat(32)}.png` },
        { id: 'skin-row', kind: 'skin', r2_key: SKIN_KEY },
        { id: 'cape-row', kind: 'cape', r2_key: CAPE_KEY },
    ];
    const handler = createYggdrasilHandler({ supabase: createFakeSupabase(textures), env: ENV });
    const res = makeMockRes();
    await handler(
        makeMockReq('GET', `/api/yggdrasil/sessionserver/session/minecraft/profile/${MC_UUID}`),
        res,
    );

    assert.equal(res.statusCode, 200);
    const data = res.json();
    assert.equal(data.id, MC_UUID);
    assert.equal(data.name, 'Steve_MC');
    assert.equal(data.properties.length, 1);

    const property = data.properties[0];
    assert.equal(property.name, 'textures');
    const verified = crypto.verify(
        'sha1',
        Buffer.from(property.value, 'utf8'),
        publicKey,
        Buffer.from(property.signature, 'base64'),
    );
    assert.equal(verified, true);

    const payload = JSON.parse(Buffer.from(property.value, 'base64').toString('utf8'));
    assert.equal(payload.profileId, MC_UUID);
    assert.equal(payload.profileName, 'Steve_MC');
    assert.equal(payload.textures.SKIN.metadata.model, 'slim');
    assert.equal(payload.textures.SKIN.url, `https://wisc.is-a.software/api/yggdrasil/textures/${SKIN_KEY}`);
    assert.equal(payload.textures.CAPE.url, `https://wisc.is-a.software/api/yggdrasil/textures/${CAPE_KEY}`);
});

test('cleared and private textures are excluded from the signed profile and proxy', async () => {
    const supabase = createFakeSupabase([
        { id: 'skin-row', kind: 'skin', r2_key: SKIN_KEY },
        { id: 'cape-row', kind: 'cape', r2_key: CAPE_KEY, is_public: false },
    ], { active_skin_id: null });
    const handler = createYggdrasilHandler({ supabase, env: ENV });
    let res = makeMockRes();
    await handler(makeMockReq('GET', `/api/yggdrasil/sessionserver/session/minecraft/profile/${MC_UUID}`), res);
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.json().properties, []);

    res = makeMockRes();
    await handler(makeMockReq('GET', `/api/yggdrasil/textures/${CAPE_KEY}`), res);
    assert.equal(res.statusCode, 404);
});

test('unknown profiles return 404 and the texture proxy serves private Storage bytes', async () => {
    const handler = createYggdrasilHandler({
        supabase: createFakeSupabase([{ id: 'skin-row', kind: 'skin', r2_key: SKIN_KEY }]),
        env: ENV,
        storage: { getObject: async key => key === SKIN_KEY ? Buffer.from([1, 2, 3]) : null },
    });

    let res = makeMockRes();
    await handler(
        makeMockReq('GET', '/api/yggdrasil/sessionserver/session/minecraft/profile/ffffffffffffffffffffffffffffffff'),
        res,
    );
    assert.equal(res.statusCode, 404);

    res = makeMockRes();
    await handler(makeMockReq('GET', `/api/yggdrasil/textures/${SKIN_KEY}`), res);
    assert.equal(res.statusCode, 200);
    assert.equal(res.headers['content-type'], 'image/png');
    assert.deepEqual([...res.body], [1, 2, 3]);

    res = makeMockRes();
    await handler(makeMockReq('HEAD', `/api/yggdrasil?route=textures/${SKIN_KEY}`), res);
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.length, 0);
    assert.equal(Number(res.headers['content-length']), 3);

    res = makeMockRes();
    await handler(makeMockReq('GET', '/api/yggdrasil/textures/not-a-texture'), res);
    assert.equal(res.statusCode, 400);
});

test('Vercel query-style routes resolve the same profile', async () => {
    const handler = createYggdrasilHandler({ supabase: createFakeSupabase([]), env: ENV });
    const res = makeMockRes();
    await handler(
        makeMockReq('GET', `/api/yggdrasil?route=sessionserver/session/minecraft/profile/${MC_UUID}`),
        res,
    );
    assert.equal(res.statusCode, 200);
    assert.equal(res.json().name, 'Steve_MC');
});

test('profile without a signing key returns no unsigned textures', async () => {
    const handler = createYggdrasilHandler({
        supabase: createFakeSupabase([
            { id: 'skin-row', kind: 'skin', r2_key: SKIN_KEY },
        ]),
        env: { ...ENV, WISC_SKIN_SIGNING_KEY: '' },
    });
    const res = makeMockRes();
    await handler(
        makeMockReq('GET', `/api/yggdrasil/sessionserver/session/minecraft/profile/${MC_UUID}`),
        res,
    );
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.json().properties, []);
});

test('metadata allows the actual proxy host when using a Vercel alias', async () => {
    const env = { ...ENV, VERCEL_URL: 'preview.example.com' };
    const supabase = createFakeSupabase([{ id: 'skin-row', kind: 'skin', r2_key: SKIN_KEY }]);
    const handler = createYggdrasilHandler({ supabase, env });
    const headers = { 'x-forwarded-host': env.VERCEL_URL, 'x-forwarded-proto': 'https' };
    let res = makeMockRes();
    await handler(makeMockReq('GET', '/api/yggdrasil', headers), res);
    assert.ok(res.json().skinDomains.includes(env.VERCEL_URL));

    res = makeMockRes();
    await handler(makeMockReq('GET', `/api/yggdrasil/sessionserver/session/minecraft/profile/${MC_UUID}`, headers), res);
    const data = JSON.parse(Buffer.from(res.json().properties[0].value, 'base64'));
    assert.equal(data.textures.SKIN.url, `https://${env.VERCEL_URL}/api/yggdrasil/textures/${SKIN_KEY}`);
});

test('username lookup signs canonical identity and rejects invalid, unknown and banned names', async () => {
    const handler = createYggdrasilHandler({ supabase: createFakeSupabase([{ id: 'skin-row', kind: 'skin', r2_key: SKIN_KEY }]), env: ENV });
    for (const url of ['/api/yggdrasil/user/profile/name/sTeVe_MC', '/api/yggdrasil?route=user/profile/name/Steve_MC']) {
        const res = makeMockRes();
        await handler(makeMockReq('GET', url), res);
        assert.equal(res.statusCode, 200);
        const data = res.json();
        assert.deepEqual(Object.keys(data).sort(), ['id', 'name', 'properties']);
        assert.equal(data.id, MC_UUID);
        const property = data.properties[0];
        assert.ok(crypto.verify('sha1', Buffer.from(property.value), publicKey, Buffer.from(property.signature, 'base64')));
        assert.equal(JSON.parse(Buffer.from(property.value, 'base64')).profileId, MC_UUID);
    }
    for (const [method, name, expected] of [['HEAD', 'Steve_MC', 200], ['POST', 'Steve_MC', 405], ['GET', 'Unknown', 404], ['GET', 'bad-name', 400]]) {
        const res = makeMockRes();
        await handler(makeMockReq(method, '/api/yggdrasil/user/profile/name/' + name), res);
        assert.equal(res.statusCode, expected);
        if (method === 'HEAD') assert.equal(res.body.length, 0);
    }
    const banned = createYggdrasilHandler({ supabase: createFakeSupabase([], { is_banned: true }), env: ENV });
    const res = makeMockRes();
    await banned(makeMockReq('GET', '/api/yggdrasil/user/profile/name/Steve_MC'), res);
    assert.equal(res.statusCode, 404);
});

test('getSigningKeyPair accepts escaped newlines and base64 PEM', () => {
    const escaped = getSigningKeyPair({ WISC_SKIN_SIGNING_KEY: PRIVATE_PEM.replace(/\n/g, '\\n') });
    assert.match(escaped.publicKey, /BEGIN PUBLIC KEY/);
    const encoded = getSigningKeyPair({ WISC_SKIN_SIGNING_KEY: Buffer.from(PRIVATE_PEM).toString('base64') });
    assert.equal(encoded.publicKey, escaped.publicKey);
    assert.equal(getSigningKeyPair({ WISC_SKIN_SIGNING_KEY: 'garbage' }), null);
});
