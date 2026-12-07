/** Public, cached release metadata; the repository and upstream are fixed. */
export const repository = 'wisc-team/wisc-launcher';
const releasePage = `https://github.com/${repository}/releases/latest`;
const assetPatterns = {
    'win-exe': /windows-x64-setup\.exe$/i,
    'win-zip': /windows-x64\.zip$/i,
    'linux-deb': /\.deb$/i,
    'linux-appimage': /\.AppImage$/i,
    'linux-tar': /linux-x64\.tar\.gz$/i,
    'macos-arm64-dmg': /macos-arm64\.dmg$/i,
    'macos-x64-dmg': /macos-x64\.dmg$/i,
    'macos-arm64-tar': /macos-arm64\.tar\.gz$/i,
    'macos-x64-tar': /macos-x64\.tar\.gz$/i,
    checksums: /^SHA256SUMS\.txt$/i,
};

let cachedRelease = null;
let cachedAt = 0;
const CACHE_TTL_MS = 5 * 60 * 1000;

function respond(res, status, payload, head = false) {
    res.statusCode = status;
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.end(head ? undefined : JSON.stringify(payload));
}

function emptyAssets() {
    return Object.fromEntries(Object.keys(assetPatterns).map(kind => [kind, null]));
}

function parseSize(text) {
    const match = text.match(/([\d.]+)\s*(Bytes|KB|MB|GB)/i);
    if (!match) return null;
    const value = Number.parseFloat(match[1]);
    if (!Number.isFinite(value)) return null;
    const unit = match[2].toUpperCase();
    const scale = { BYTES: 1, KB: 1024, MB: 1024 * 1024, GB: 1024 * 1024 * 1024 }[unit];
    return scale ? Math.round(value * scale) : null;
}

async function fetchFromGitHubApi() {
    const headers = {
        Accept: 'application/vnd.github+json',
        'User-Agent': 'Wisc-Launcher-Website',
        'X-GitHub-Api-Version': '2022-11-28',
    };
    if (process.env.GITHUB_TOKEN) headers.Authorization = `Bearer ${process.env.GITHUB_TOKEN}`;
    const response = await fetch(`https://api.github.com/repos/${repository}/releases/latest`, {
        headers,
        signal: AbortSignal.timeout(8000),
    });
    if (!response.ok) throw new Error(`GitHub API ${response.status}`);
    const release = await response.json();
    if (typeof release.tag_name !== 'string' || release.draft || release.prerelease || !Array.isArray(release.assets)) {
        throw new Error('Invalid release');
    }
    const assets = emptyAssets();
    for (const asset of release.assets) {
        if (typeof asset?.name !== 'string' || typeof asset.browser_download_url !== 'string') continue;
        const url = URL.parse(asset.browser_download_url);
        if (!url || url.protocol !== 'https:' || url.host !== 'github.com' || !url.pathname.startsWith(`/${repository}/releases/download/`)) continue;
        const kind = Object.keys(assetPatterns).find(key => assetPatterns[key].test(asset.name));
        if (kind && !assets[kind]) {
            assets[kind] = { name: asset.name, url: url.href, size: Number.isFinite(asset.size) ? asset.size : null };
        }
    }
    return {
        tag: release.tag_name,
        name: typeof release.name === 'string' ? release.name : release.tag_name,
        publishedAt: release.published_at ?? null,
        url: releasePage,
        assets,
    };
}

async function fetchFromGitHubWeb() {
    const headers = { Accept: 'application/json', 'User-Agent': 'Wisc-Launcher-Website' };
    const latestRes = await fetch(releasePage, { headers, signal: AbortSignal.timeout(8000) });
    if (!latestRes.ok) throw new Error(`GitHub web ${latestRes.status}`);
    const latest = await latestRes.json();
    if (typeof latest?.tag_name !== 'string') throw new Error('Missing tag_name');
    const tag = latest.tag_name;

    const assetsRes = await fetch(`https://github.com/${repository}/releases/expanded_assets/${encodeURIComponent(tag)}`, {
        headers: { 'User-Agent': 'Wisc-Launcher-Website' },
        signal: AbortSignal.timeout(8000),
    });
    if (!assetsRes.ok) throw new Error(`GitHub assets ${assetsRes.status}`);
    const html = await assetsRes.text();

    const assets = emptyAssets();
    const blockRegex = /<li[^>]*>[\s\S]*?href="(\/[^"]+\/releases\/download\/[^"]+)"[\s\S]*?<\/li>/gi;
    for (const match of html.matchAll(blockRegex)) {
        const href = match[1];
        const name = decodeURIComponent(href.split('/').pop() || '');
        const kind = Object.keys(assetPatterns).find(key => assetPatterns[key].test(name));
        if (kind && !assets[kind]) {
            assets[kind] = {
                name,
                url: `https://github.com${href}`,
                size: parseSize(match[0]),
            };
        }
    }
    return { tag, name: tag, publishedAt: null, url: releasePage, assets };
}

export default async function handler(req, res) {
    const head = req.method === 'HEAD';
    if (req.method !== 'GET' && !head) {
        res.setHeader('Allow', 'GET, HEAD');
        res.setHeader('Cache-Control', 'no-store');
        return respond(res, 405, { error: 'Method not allowed' });
    }
    if (cachedRelease && Date.now() - cachedAt < CACHE_TTL_MS) {
        res.setHeader('Cache-Control', 'public, max-age=60, s-maxage=300, stale-while-revalidate=600');
        return respond(res, 200, cachedRelease, head);
    }
    try {
        let data;
        try {
            data = await fetchFromGitHubApi();
        } catch {
            data = await fetchFromGitHubWeb();
        }
        cachedRelease = data;
        cachedAt = Date.now();
        res.setHeader('Cache-Control', 'public, max-age=60, s-maxage=300, stale-while-revalidate=600');
        return respond(res, 200, data, head);
    } catch {
        res.setHeader('Cache-Control', 'no-store');
        return respond(res, 503, { error: 'Live release details are temporarily unavailable.', url: releasePage }, head);
    }
}
