/** Dependency-free static build; all source pages and artwork live in web/. */
import { cp, mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const root = fileURLToPath(new URL('../', import.meta.url));
const source = path.join(root, 'web');
if (process.argv.slice(2).some(argument => argument !== '--service')) throw new Error('Usage: node tools/build_web.mjs [--service]');
const output = process.argv.includes('--service') ? path.join(source, 'dist') : path.join(root, 'dist', 'web');
const configured = process.env.SITE_URL || process.env.VERCEL_PROJECT_PRODUCTION_URL || process.env.VERCEL_URL || 'http://localhost:3000';
const site = new URL(configured.includes('://') ? configured : `https://${configured}`);
if (!['http:', 'https:'].includes(site.protocol) || site.username || site.password || site.pathname !== '/' || site.search || site.hash) throw new Error('SITE_URL must be a plain HTTP(S) origin, for example https://launcher.example.com');
const origin = site.origin;
const decodeHtml = value => value.replace(/&(amp|quot|lt|gt|#x27);/g, entity => ({ '&amp;': '&', '&quot;': '"', '&lt;': '<', '&gt;': '>', '&#x27;': "'" })[entity]);
const serializeJsonLd = items => items.map(data => `<script type="application/ld+json">${JSON.stringify(data).replaceAll('<', '\\u003c')}</script>`).join('');
const articlePaths = new Set(['/benchmarks', '/cosmetics', '/docs', '/doctor', '/getting-started', '/minecraft-launcher', '/modpacks', '/mods', '/multiplayer', '/troubleshooting']);
const breadcrumbLabel = (pathname, title) => {
    const labels = {
        '/about': 'About',
        '/benchmarks': 'Performance Guide',
        '/cookies': 'Cookies & Storage',
        '/cosmetics': 'Skins & Ely.by',
        '/docs': 'Documentation',
        '/doctor': 'Launch Checklist',
        '/download': 'Download',
        '/files': 'All Pages',
        '/getting-started': 'Getting Started',
        '/help': 'Help & Support',
        '/licenses': 'Licenses',
        '/minecraft-launcher': 'Minecraft Launcher',
        '/modpacks': 'Modpacks',
        '/mods': 'Mods',
        '/multiplayer': 'Multiplayer',
        '/privacy': 'Privacy',
        '/refunds': 'Refunds',
        '/terms': 'Terms',
        '/troubleshooting': 'Troubleshooting',
    };
    return labels[pathname] || title.split('|')[0].trim();
};
await rm(output, { recursive: true, force: true });
await mkdir(output, { recursive: true });
for (const item of await readdir(source, { withFileTypes: true })) {
    if (['api', 'vercel.json', 'dist', 'node_modules', 'package.json', 'package-lock.json', '.vercel'].includes(item.name)) continue;
    await cp(path.join(source, item.name), path.join(output, item.name), { recursive: true });
}
const remoteScreenshots = {
    'home.png': [
        'https://raw.githubusercontent.com/wisc-launcher/wisc/launcher-preview/wisc-home.png',
        'https://raw.githubusercontent.com/wisc-launcher/wisc/main/docs/screenshots/wisc-qt-home.png',
    ],
    'library.png': [
        'https://raw.githubusercontent.com/wisc-launcher/wisc/launcher-preview/wisc-library.png',
        'https://raw.githubusercontent.com/wisc-launcher/wisc/main/docs/screenshots/wisc-qt-library.png',
    ],
    'skins.png': [
        'https://raw.githubusercontent.com/wisc-launcher/wisc/launcher-preview/wisc-skins.png',
        'https://raw.githubusercontent.com/wisc-launcher/wisc/main/docs/screenshots/wisc-qt-skins.png',
    ],
};
let fetchedScreenshots = 0;
if (process.env.SKIP_REMOTE_ASSETS !== '1') {
    await Promise.all(Object.entries(remoteScreenshots).map(async ([filename, urls]) => {
        for (const url of urls) {
            try {
                const response = await fetch(url, { signal: AbortSignal.timeout(5000) });
                if (!response.ok) continue;
                const buffer = Buffer.from(await response.arrayBuffer());
                if (buffer.length < 1024 || !buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) continue;
                await writeFile(path.join(output, 'assets', 'images', filename), buffer);
                fetchedScreenshots++;
                break;
            } catch {
                // Fall back to the next candidate URL or the bundled local asset.
            }
        }
    }));
}
let pages = 0;
const indexable = [];
async function finish(directory) {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
        const file = path.join(directory, entry.name);
        if (entry.isDirectory()) await finish(file);
        else if (/\.(html|xml|txt)$/.test(entry.name)) {
            let content = (await readFile(file, 'utf8')).replaceAll('__SITE_URL__', origin);
            if (entry.name.endsWith('.html') && !/^google[a-f0-9]+\.html$/i.test(entry.name)) {
                pages++;
                const headAdditions = [];
                if (!content.includes('name="theme-color"')) headAdditions.push('<meta name="theme-color" content="#09090a"/>');
                if (!content.includes('rel="apple-touch-icon"')) headAdditions.push('<link rel="apple-touch-icon" href="/assets/images/logo.png"/>');
                if (directory === output) {
                    const robots = content.match(/<meta\b(?=[^>]*\bname=["']robots["'])[^>]*>/i)?.[0] || '';
                    if (!/\bnoindex\b/i.test(robots)) {
                        const pathname = entry.name === 'index.html' ? '/' : `/${entry.name.slice(0, -5)}`;
                        const title = content.match(/<title>(.*?)<\/title>/i)?.[1];
                        const descriptionTag = content.match(/<meta\b(?=[^>]*\bname="description")[^>]*>/i)?.[0];
                        const description = descriptionTag?.match(/\bcontent="([^"]*)"/i)?.[1];
                        if (!title || !description) throw new Error(`Missing SEO metadata in ${entry.name}`);
                        const decodedTitle = decodeHtml(title);
                        const decodedDescription = decodeHtml(description);
                        const sourceStat = await stat(path.join(source, entry.name));
                        const lastmod = sourceStat.mtime.toISOString().slice(0, 10);
                        indexable.push({ pathname, title: decodedTitle, description: decodedDescription, lastmod });

                        if (!content.includes('property="og:locale"')) headAdditions.push('<meta property="og:locale" content="en_US"/>');

                        const pageUrl = `${origin}${pathname}`;
                        const jsonLd = [];
                        if (entry.name === 'index.html') {
                            jsonLd.push(
                                {
                                    '@context': 'https://schema.org',
                                    '@type': 'SoftwareApplication',
                                    name: 'Wisc Launcher',
                                    applicationCategory: 'GameApplication',
                                    operatingSystem: 'Windows, Linux, macOS',
                                    softwareRequirements: 'Windows x64 (installer/ZIP) or Python 3.10+ with PyQt6 (source)',
                                    url: `${origin}/`,
                                    downloadUrl: `${origin}/download`,
                                    screenshot: `${origin}/assets/images/home.png`,
                                    license: 'https://www.gnu.org/licenses/gpl-3.0.html',
                                    author: {
                                        '@type': 'Organization',
                                        name: 'Wisc Launcher',
                                        url: `${origin}/`,
                                        sameAs: ['https://github.com/wisc-launcher/wisc'],
                                    },
                                    featureList: [
                                        'Vanilla Minecraft releases and snapshots',
                                        'Fabric, Forge, NeoForge, and Quilt mod loaders',
                                        'Modrinth and CurseForge mods, modpacks, shaders, and texture packs',
                                        'Ely.by and offline custom skins with OpenGL 3D preview',
                                        'Isolated game profiles, pre-launch doctor, and crash triage',
                                        'Automatic Java runtime downloads, FPS presets, and Discord Rich Presence',
                                    ],
                                    offers: { '@type': 'Offer', price: '0', priceCurrency: 'USD' },
                                },
                                {
                                    '@context': 'https://schema.org',
                                    '@type': 'WebSite',
                                    '@id': `${origin}/#website`,
                                    name: 'Wisc Launcher',
                                    url: `${origin}/`,
                                    inLanguage: 'en',
                                },
                                {
                                    '@context': 'https://schema.org',
                                    '@type': 'FAQPage',
                                    mainEntity: [
                                        {
                                            '@type': 'Question',
                                            name: 'Does Wisc support Fabric, Forge, NeoForge, and Quilt?',
                                            acceptedAnswer: {
                                                '@type': 'Answer',
                                                text: 'Yes. Choose Fabric, Forge, NeoForge, or Quilt along with a compatible Minecraft Java Edition version when creating a profile, then install mods from Modrinth, CurseForge, or local JAR files.',
                                            },
                                        },
                                        {
                                            '@type': 'Question',
                                            name: 'How do custom Minecraft skins work in Wisc Launcher?',
                                            acceptedAnswer: {
                                                '@type': 'Answer',
                                                text: 'Sign in with Ely.by to sync your skin, or upload a local PNG skin and cape for offline accounts. Preview Classic or Slim models in the OpenGL 3D viewer and apply them in-game.',
                                            },
                                        },
                                        {
                                            '@type': 'Question',
                                            name: 'Can I play Minecraft offline with Wisc?',
                                            acceptedAnswer: {
                                                '@type': 'Answer',
                                                text: 'Yes. Once a Minecraft version and its required files are installed and a compatible Java runtime is configured, you can launch and play offline.',
                                            },
                                        },
                                        {
                                            '@type': 'Question',
                                            name: 'Is Wisc Launcher free and open source?',
                                            acceptedAnswer: {
                                                '@type': 'Answer',
                                                text: 'Yes. Wisc Launcher is completely free to download and licensed under the GNU General Public License v3.0, with all source code hosted publicly on GitHub.',
                                            },
                                        },
                                    ],
                                },
                            );
                        } else {
                            const isArticle = articlePaths.has(pathname);
                            jsonLd.push({
                                '@context': 'https://schema.org',
                                '@type': isArticle ? 'TechArticle' : 'WebPage',
                                name: decodedTitle,
                                description: decodedDescription,
                                url: pageUrl,
                                dateModified: lastmod,
                                inLanguage: 'en',
                                isPartOf: { '@id': `${origin}/#website` },
                                ...(isArticle ? { publisher: { '@type': 'Organization', name: 'Wisc Launcher', url: `${origin}/` } } : {}),
                            });
                            jsonLd.push({
                                '@context': 'https://schema.org',
                                '@type': 'BreadcrumbList',
                                itemListElement: [
                                    { '@type': 'ListItem', position: 1, name: 'Home', item: `${origin}/` },
                                    { '@type': 'ListItem', position: 2, name: breadcrumbLabel(pathname, decodedTitle), item: pageUrl },
                                ],
                            });
                            if (pathname === '/getting-started') {
                                jsonLd.push({
                                    '@context': 'https://schema.org',
                                    '@type': 'HowTo',
                                    name: 'How to set up Wisc Launcher for Minecraft Java Edition',
                                    description: decodedDescription,
                                    step: [
                                        { '@type': 'HowToStep', position: 1, name: 'Get the launcher', text: 'Download the Windows installer or portable ZIP, or run from Python 3.10+ source.' },
                                        { '@type': 'HowToStep', position: 2, name: 'Choose an account', text: 'Set an offline username or sign in with an Ely.by account.' },
                                        { '@type': 'HowToStep', position: 3, name: 'Create a profile', text: 'Use Latest Release or open Library to create a profile with Vanilla, Fabric, Forge, NeoForge, or Quilt.' },
                                        { '@type': 'HowToStep', position: 4, name: 'Set Java and play', text: 'Wisc downloads compatible Java automatically, or you can tune RAM and FPS presets in Settings > Java & Performance, then launch.' },
                                    ],
                                });
                            }
                        }
                        if (jsonLd.length) headAdditions.push(serializeJsonLd(jsonLd));
                    }
                }
                if (headAdditions.length) content = content.replace('</head>', headAdditions.join('') + '</head>');
            }
            await writeFile(file, content);
        }
    }
}
await finish(output);
indexable.sort((a, b) => a.pathname.localeCompare(b.pathname));
const escapeXml = value => value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&apos;');
await writeFile(path.join(output, 'sitemap.xml'), '<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n' + indexable.map(page => `  <url><loc>${escapeXml(origin + page.pathname)}</loc><lastmod>${page.lastmod}</lastmod></url>`).join('\n') + '\n</urlset>\n');
// Keep the discovery file in sync with the actual indexable pages and their metadata.
const discoveryFile = path.join(output, 'llms.txt');
const discovery = await readFile(discoveryFile, 'utf8');
await writeFile(discoveryFile, discovery.replace(/## Website\n[\s\S]*?(?=\n## Current project details)/, '## Website\n\n' + indexable.map(page => `- [${page.title}](${origin}${page.pathname}): ${page.description}`).join('\n') + '\n'));
console.log(`Built ${pages} Wisc pages in ${path.relative(root, output)} for ${origin} (fetched ${fetchedScreenshots} remote screenshots)`);
