import { encodePreview, fetchPreview, mobileFocus, previewNames, widths } from './_lib/previews.mjs';

// Concurrent requests for different sizes can share one bounded upstream transfer.
const pending = new Map();
function loadSource(name, revision) {
    const key = name + ':' + (revision ?? '');
    if (!pending.has(key)) {
        pending.set(key, fetchPreview(name, { revision }).finally(() => pending.delete(key)));
    }
    return pending.get(key);
}

export default async function handler(req, res) {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    if (!['GET', 'HEAD'].includes(req.method)) {
        res.setHeader('Allow', 'GET, HEAD');
        res.statusCode = 405;
        return res.end();
    }
    const params = new URL(req.url, 'https://localhost').searchParams;
    const [name, variant = 'original'] = (params.get('image') || '').split('-');
    const size = widths.find(width => String(width) === variant) ?? variant;
    const validSize = widths.includes(size) || (size === 'detail' && mobileFocus[name]) || size === 'original';
    const canonical = size === 'original' ? name : name + '-' + size;
    const revision = params.get('rev');
    const validParams = revision === null ? params.size === 1
        : params.size === 2 && size !== 'original' && /^[a-f0-9]{64}$/.test(revision);
    if (!previewNames.includes(name) || !validSize || !validParams || params.get('image') !== canonical) {
        res.statusCode = 404;
        return res.end();
    }
    const local = '/assets/images/' + (size === 'original' ? name + '.png' : canonical + '.webp');
    const cache = 'public, max-age=300, s-maxage=300, stale-while-revalidate=300';
    try {
        const source = await loadSource(name, revision);
        if (!source) {
            // GitHub confirmed the build's PNG is current. Use the already encoded WebP.
            res.statusCode = 302;
            res.setHeader('Location', local);
            res.setHeader('Cache-Control', cache);
            return res.end();
        }
        const image = await encodePreview(source, name, size);
        res.setHeader('Content-Type', size === 'original' ? 'image/png' : 'image/webp');
        res.setHeader('Content-Length', image.length);
        res.setHeader('Cache-Control', cache);
        res.statusCode = 200;
        return res.end(req.method === 'HEAD' ? undefined : image);
    } catch {
        res.statusCode = 302;
        res.setHeader('Location', local);
        return res.end();
    }
}
