import test from 'node:test';
import assert from 'node:assert/strict';
import { createWiscHandler } from '../web/api/_lib/wisc_handler.mjs';
import { createSupabaseClient } from '../web/api/_lib/supabase.mjs';

const actor = '00000000-0000-4000-a000-000000000001';
const peer = '00000000-0000-4000-a000-000000000002';
const headers = { authorization: 'Bearer fixture', 'x-wisc-device-id': 'test-device' };

async function post(body, options = {}) {
    const calls = [];
    const supabase = createSupabaseClient({
        url: 'https://wisc.test', anonKey: 'anon', serviceRoleKey: 'fixture-service',
        fetchImpl: async (url, init) => {
            if (url.endsWith('/auth/v1/user')) return Response.json({ id: actor });
            calls.push({ url, key: init.headers.apikey, body: JSON.parse(init.body) });
            return Response.json(options.result || { people: [], messages: [], status: 'online' });
        },
    });
    const handler = createWiscHandler({ supabase, env: options.env || {} });
    const req = { method: 'POST', url: '/api/wisc?route=friends', headers: options.headers || headers, body };
    const res = { setHeader() {}, end(value) { this.result = JSON.parse(value); } };
    await handler(req, res);
    return { status: res.statusCode, result: res.result, calls };
}

test('Friends binds identity and device to the authenticated request', async () => {
    const input = { action: 'sync', peer, read: '140', after: '150' };
    const response = await post({ ...input, user: peer, device_id: 'other-device' });
    assert.equal(response.status, 200);
    assert.deepEqual(response.calls, [{ url: 'https://wisc.test/rest/v1/rpc/wisc_friends', key: 'fixture-service',
        body: { p_user: actor, p_device: 'test-device', p_input: input } }]);
    assert.equal((await post(input, { headers: {} })).status, 401);
    assert.equal((await post(input, { headers: { authorization: headers.authorization } })).status, 400);
});

test('Live setup is opt-in and never returns privileged keys', async () => {
    const body = { action: 'sync', live: true };
    const env = { SUPABASE_ANON_KEY: 'sb_publishable_test' };
    assert.equal((await post(body, { env })).result.live.key, env.SUPABASE_ANON_KEY);
    assert.equal((await post({ action: 'sync' }, { env })).result.live, undefined);
    for (const key of ['sb_secret_test', 'a.' + Buffer.from('{"role":"service_role"}').toString('base64url') + '.b']) {
        assert.equal((await post(body, { env: { SUPABASE_ANON_KEY: key } })).result.live.key, null);
    }
    const typing = { action: 'typing', peer };
    assert.deepEqual((await post({ ...typing, body: 'draft', status: 'online' })).calls[0].body.p_input, typing);
});

test('Batches are bounded, validated in full and preserve order', async () => {
    const one = { body: 'one', nonce: actor }, two = { body: 'two', nonce: peer };
    const send = batch => post({ action: 'send', peer, batch, compact: true });
    for (const batch of [[], [one, null], [one, one], [one, { ...two, body: '' }], Array(6).fill(one)]) {
        assert.equal((await send(batch)).calls.length, 0);
    }
    assert.deepEqual((await send([one, two])).calls[0].body.p_input, {
        action: 'send', peer, batch: [one, two], compact: true,
    });
});

test('Friends checks action fields before contacting the database', async () => {
    for (const input of [{ action: 'request', username: 'a' }, { action: 'accept' },
        { action: 'sync', peer, after: '9', before: '3' }, { action: 'sync', status: 'bogus' },
        { action: 'send', peer, body: '   ', nonce: actor }, { action: 'send', peer, body: 'hello' },
        { action: 'send', peer, body: 'a'.repeat(1001), nonce: actor }]) {
        const response = await post(input);
        assert.equal(response.status, 400);
        assert.equal(response.calls.length, 0);
    }
    const response = await post({ action: 'send', peer, body: ' Hi! ', nonce: actor, status: 'away' });
    assert.deepEqual(response.calls[0].body.p_input, { action: 'send', peer, body: 'Hi!', nonce: actor });
});

test('Friends maps denied and stale operations to actionable errors', async () => {
    for (const [error, status] of Object.entries({ DEVICE_REVOKED: 401, ACCOUNT_BANNED: 403,
        LINK_CHANGED: 409, RATE_LIMITED: 429, UNAVAILABLE: 404 })) {
        const response = await post({ action: 'request', username: 'Finch' }, { result: { error } });
        assert.equal(response.status, status);
        assert.equal(response.result.code, error);
    }
});
