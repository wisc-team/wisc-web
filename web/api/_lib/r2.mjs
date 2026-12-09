import crypto from 'node:crypto';

function hmacSha256(key, data) {
    return crypto.createHmac('sha256', key).update(data).digest();
}

function sha256Hex(data) {
    return crypto.createHash('sha256').update(data).digest('hex');
}

function encodeR2Path(key) {
    return String(key)
        .split('/')
        .map(segment => encodeURIComponent(segment))
        .join('/');
}

/**
 * Deletes Cloudflare R2 objects using AWS S3 Signature Version 4 (zero external deps).
 * Silently no-ops if R2 env vars are not configured yet (Phase 1).
 */
export async function deleteR2ObjectsIfConfigured(keys, env = process.env, fetchImpl = fetch) {
    if (!Array.isArray(keys) || keys.length === 0) return;
    const accountId = env.R2_ACCOUNT_ID;
    const accessKeyId = env.R2_ACCESS_KEY_ID;
    const secretAccessKey = env.R2_SECRET_ACCESS_KEY;
    const bucket = env.R2_BUCKET_NAME;
    if (!accountId || !accessKeyId || !secretAccessKey || !bucket) return;

    const host = `${accountId}.r2.cloudflarestorage.com`;
    const region = 'auto';
    const service = 's3';

    for (const key of keys) {
        const now = new Date();
        const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, '');
        const dateStamp = amzDate.slice(0, 8);
        const canonicalUri = `/${encodeURIComponent(bucket)}/${encodeR2Path(key)}`;
        const payloadHash = sha256Hex('');
        const canonicalHeaders = `host:${host}\nx-amz-content-sha256:${payloadHash}\nx-amz-date:${amzDate}\n`;
        const signedHeaders = 'host;x-amz-content-sha256;x-amz-date';
        const canonicalRequest = `DELETE\n${canonicalUri}\n\n${canonicalHeaders}\n${signedHeaders}\n${payloadHash}`;
        const credentialScope = `${dateStamp}/${region}/${service}/aws4_request`;
        const stringToSign = `AWS4-HMAC-SHA256\n${amzDate}\n${credentialScope}\n${sha256Hex(canonicalRequest)}`;

        const kDate = hmacSha256(`AWS4${secretAccessKey}`, dateStamp);
        const kRegion = hmacSha256(kDate, region);
        const kService = hmacSha256(kRegion, service);
        const kSigning = hmacSha256(kService, 'aws4_request');
        const signature = crypto.createHmac('sha256', kSigning).update(stringToSign).digest('hex');

        const authorization =
            `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;

        try {
            await fetchImpl(`https://${host}${canonicalUri}`, {
                method: 'DELETE',
                headers: {
                    Host: host,
                    'x-amz-date': amzDate,
                    'x-amz-content-sha256': payloadHash,
                    Authorization: authorization,
                },
                signal: AbortSignal.timeout(5000),
            });
        } catch {
            // Best-effort asset cleanup; database rows still delete cleanly.
        }
    }
}
