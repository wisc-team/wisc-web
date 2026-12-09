import crypto from 'node:crypto';

export function sha256Hex(value) {
    return crypto.createHash('sha256').update(value).digest('hex');
}

export function randomTokenHex(bytes = 32) {
    return crypto.randomBytes(bytes).toString('hex');
}

export function deriveEncryptionKey(secret) {
    if (typeof secret !== 'string' || secret.length < 16) {
        throw new Error('WISC_OAUTH_SECRET (or SUPABASE_SERVICE_ROLE_KEY) must be configured.');
    }
    return crypto.hkdfSync('sha256', Buffer.from(secret, 'utf8'), Buffer.from('wisc-oauth-v1'), Buffer.from('aes-256-gcm'), 32);
}

export function encryptJson(payload, secret) {
    const key = deriveEncryptionKey(secret);
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
    const plaintext = Buffer.from(JSON.stringify(payload), 'utf8');
    const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    const tag = cipher.getAuthTag();
    return `${iv.toString('base64url')}.${tag.toString('base64url')}.${encrypted.toString('base64url')}`;
}

export function decryptJson(tokenString, secret) {
    if (typeof tokenString !== 'string') throw new Error('Invalid encrypted payload.');
    const parts = tokenString.split('.');
    if (parts.length !== 3) throw new Error('Malformed encrypted payload.');
    const [ivB64, tagB64, dataB64] = parts;
    const key = deriveEncryptionKey(secret);
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(ivB64, 'base64url'));
    decipher.setAuthTag(Buffer.from(tagB64, 'base64url'));
    const decrypted = Buffer.concat([
        decipher.update(Buffer.from(dataB64, 'base64url')),
        decipher.final(),
    ]);
    return JSON.parse(decrypted.toString('utf8'));
}

export function verifyPkceS256(codeVerifier, codeChallenge) {
    if (typeof codeVerifier !== 'string' || typeof codeChallenge !== 'string') return false;
    if (codeVerifier.length < 32 || codeVerifier.length > 128) return false;
    const computed = crypto.createHash('sha256').update(codeVerifier, 'ascii').digest('base64url');
    const a = Buffer.from(computed, 'utf8');
    const b = Buffer.from(codeChallenge, 'utf8');
    if (a.length !== b.length) return false;
    return crypto.timingSafeEqual(a, b);
}
