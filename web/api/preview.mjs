import { encodePreview, fetchPreview, mobileFocus, previewNames, widths } from './_lib/previews.mjs';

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
    if (!previewNames.includes(name) || !validSize || params.size !== 1 || params.get('image') !== canonical) {
        res.statusCode = 404;
        return res.end();
    }
    try {
        const image = await encodePreview(await fetchPreview(name), name, size);
        res.setHeader('Content-Type', size === 'original' ? 'image/png' : 'image/webp');
        res.setHeader('Content-Length', image.length);
        res.setHeader('Cache-Control', 'public, max-age=60, s-maxage=300, stale-while-revalidate=300');
        res.statusCode = 200;
        return res.end(req.method === 'HEAD' ? undefined : image);
    } catch {
        res.statusCode = 302;
        res.setHeader('Location', '/assets/images/' + name + (size === 'detail' ? '-detail.webp' : '.png'));
        return res.end();
    }
}
