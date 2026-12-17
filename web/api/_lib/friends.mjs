import { sendError, sendJson } from './http.mjs';
import { validateUsername } from './validation.mjs';

const UUID = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
const actions = new Set(['sync', 'request', 'cancel', 'accept', 'decline', 'send', 'remove', 'block', 'unblock', 'typing']);
const errors = {
    ACCOUNT_BANNED: [403, 'This account is unavailable.'],
    DEVICE_REVOKED: [401, 'Sign in again on this device.'],
    RATE_LIMITED: [429, 'Too many actions. Try again in a minute.'],
    REQUEST_LIMIT: [409, 'Too many pending requests. Try again later.'],
    UNAVAILABLE: [404, 'Could not send a request. Check the Wisc username.'],
    SELF_REQUEST: [400, 'Enter a different Wisc username.'],
    ALREADY_LINKED: [409, 'Already connected. Check your friends and requests.'],
    LINK_CHANGED: [409, 'This connection has changed. Refresh your friends.'],
};

function validId(value) {
    return typeof value === 'string' && UUID.test(value);
}

// Only pass fields used by this action. Actor identity always comes from Wisc Auth.
function parseInput(body) {
    const { action, peer, status } = body;
    if (!actions.has(action)) return null;
    const input = { action };
    if (action === 'request') {
        const name = validateUsername(body.username);
        return name.valid ? { action, username: name.username } : null;
    }
    if (action !== 'sync' || peer !== undefined) {
        if (!validId(peer)) return null;
        input.peer = peer;
    }
    if (action === 'sync' && status !== undefined) {
        if (!['online', 'away', 'invisible'].includes(status)) return null;
        input.status = status;
    }
    if (action === 'send') {
        const batch = body.batch === undefined ? [body] : body.batch;
        if (!Array.isArray(batch) || !batch.length || batch.length > 5) return null;
        const messages = [];
        for (const item of batch) {
            const text = typeof item?.body === 'string' && item.body.trim();
            if (!text || text.length > 1000 || /[\x00-\x1f\x7f]/.test(text) || !validId(item.nonce)) return null;
            messages.push({ body: text, nonce: item.nonce.toLowerCase() });
        }
        if (new Set(messages.map(m => m.nonce)).size !== batch.length) return null;
        if (body.batch === undefined) Object.assign(input, messages[0]);
        else input.batch = messages;
        if (body.compact === true) input.compact = true;
    }
    if (action === 'sync' || action === 'send') {
        if (body.before !== undefined && body.after !== undefined) return null;
        for (const key of ['before', 'after', 'read']) {
            if (body[key] === undefined) continue;
            if (!peer || typeof body[key] !== 'string' || !/^[1-9][0-9]{0,17}$/.test(body[key])) return null;
            input[key] = body[key];
        }
    }
    return input;
}

// Provide only a public Realtime key, even if deployment settings are misconfigured.
function publicKey(key) {
    if (typeof key !== 'string') return null;
    if (/^sb_publishable_[\w-]+$/.test(key)) return key;
    try {
        const claims = JSON.parse(Buffer.from(key.split('.')[1], 'base64url').toString());
        return claims.role === 'anon' ? key : null;
    } catch {
        return null;
    }
}

export async function handleFriends(res, supabase, userId, deviceId, body, env) {
    const input = parseInput(body);
    if (!input || !deviceId) return sendError(res, 400, 'INVALID_INPUT', 'Check your Friends request.');
    const result = await supabase.friends(userId, deviceId, input);
    if (result.error) {
        const [status, message] = errors[result.error] || [503, 'Friends is unavailable.'];
        return sendError(res, status, result.error, message);
    }
    if (input.action === 'sync' && body.live === true) {
        result.live = { key: publicKey(env.SUPABASE_ANON_KEY), version: 2 };
    }
    return sendJson(res, 200, { ok: true, ...result });
}
