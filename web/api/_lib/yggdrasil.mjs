import crypto from 'node:crypto';

import { OFFICIAL_SITE_ORIGIN } from './http.mjs';

/**
 * Reads the Wisc skin signing key from the environment.
 * Accepts a PEM string with real newlines or "\\n" escapes, or base64-encoded PEM.
 */
export function getSigningKeyPair(env = process.env) {
    const raw = String(env.WISC_SKIN_SIGNING_KEY || '').trim();
    if (!raw) return null;
    let pem = raw.replace(/\\n/g, '\n');
    if (!pem.includes('BEGIN')) {
        try {
            pem = Buffer.from(pem, 'base64').toString('utf8');
        } catch {
            return null;
        }
    }
    if (!pem.includes('BEGIN')) return null;
    try {
        const privateKey = crypto.createPrivateKey(pem);
        if (privateKey.asymmetricKeyType !== 'rsa') return null;
        const publicKey = crypto.createPublicKey(privateKey).export({
            type: 'spki',
            format: 'pem',
        });
        return { privateKey, publicKey: String(publicKey) };
    } catch {
        return null;
    }
}

export function signTexturePayload(payload, privateKey) {
    const value = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64');
    const signature = crypto.sign('sha1', Buffer.from(value, 'utf8'), privateKey).toString('base64');
    return { value, signature };
}

export function buildTexturePayload({ mcUuid, username, skinUrl, skinModel, capeUrl, timestamp = Date.now() }) {
    const textures = {};
    if (skinUrl) {
        textures.SKIN = {
            url: skinUrl,
            metadata: { model: skinModel === 'slim' ? 'slim' : 'classic' },
        };
    }
    if (capeUrl) {
        textures.CAPE = { url: capeUrl };
    }
    return {
        timestamp,
        profileId: String(mcUuid || '').replace(/-/g, '').toLowerCase(),
        profileName: username,
        textures,
    };
}

export function getSkinDomains(env = process.env, origin = OFFICIAL_SITE_ORIGIN) {
    const domains = new Set();
    for (const item of String(env.WISC_SKIN_DOMAINS || '').split(',')) {
        const trimmed = item.trim().toLowerCase();
        if (trimmed) domains.add(trimmed.replace(/^https?:\/\//, '').replace(/\/.*$/, ''));
    }
    domains.add(new URL(origin).hostname);
    return [...domains];
}
