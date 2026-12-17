/** Build the static site and prepare the launcher previews from the preview branch. */
import { cp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { buildPreviews, previewNames, renderPreviews } from './launcher-previews.mjs';
import { repository } from '../web/api/release.mjs';
import { OFFICIAL_SITE_ORIGIN } from '../web/api/_lib/http.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const source = path.join(root, 'web');
if (process.argv.slice(2).some(argument => argument !== '--service')) throw new Error('Usage: node tools/build_web.mjs [--service]');
const output = process.argv.includes('--service') ? path.join(source, 'dist') : path.join(root, 'dist', 'web');
const configured = process.env.SITE_URL || OFFICIAL_SITE_ORIGIN;
const site = new URL(configured.includes('://') ? configured : `https://${configured}`);
if (!['http:', 'https:'].includes(site.protocol) || site.username || site.password || site.pathname !== '/' || site.search || site.hash) throw new Error('SITE_URL must be a plain HTTP(S) origin, for example https://launcher.example.com');
const origin = site.origin;
const decodeHtml = value => value.replace(/&(amp|quot|lt|gt|#x27);/g, entity => ({ '&amp;': '&', '&quot;': '"', '&lt;': '<', '&gt;': '>', '&#x27;': "'" })[entity]);
const serializeJsonLd = items => items.map(data => `<script type="application/ld+json">${JSON.stringify(data).replaceAll('<', '\\u003c')}</script>`).join('');
const articlePaths = new Set(['/benchmarks', '/cosmetics', '/docs', '/doctor', '/getting-started', '/minecraft-launcher', '/modpacks', '/mods', '/multiplayer', '/safety', '/troubleshooting']);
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
        '/safety': 'Safety & Trust',
        '/terms': 'Terms',
        '/troubleshooting': 'Troubleshooting',
    };
    return labels[pathname] || title.split('|')[0].trim();
};
const bundledPreviews = new Set(previewNames.map(name => path.join(source, 'assets', 'images', `${name}.png`)));
await rm(output, { recursive: true, force: true });
await mkdir(output, { recursive: true });
for (const item of await readdir(source, { withFileTypes: true })) {
    if (['api', 'vercel.json', 'dist', 'node_modules', 'package.json', 'package-lock.json', '.vercel'].includes(item.name)) continue;
    await cp(path.join(source, item.name), path.join(output, item.name), {
        recursive: true, filter: file => !bundledPreviews.has(file),
    });
}
const previews = await buildPreviews(output, path.join(source, 'node_modules', '.cache', 'launcher-previews'));
const homePreview = previews.get('home');
const isPreviewDeployment = process.env.VERCEL_ENV === 'preview';

function updateSocialPreview(content) {
    content = content.replace(/<meta\b[^>]* property="og:image:(?:width|height)"[^>]*\/>/g, '');
    if (homePreview) {
        if (!content.includes('property="og:image"')) return content;
        return content.replace('</head>', `<meta property="og:image:width" content="${homePreview.width}"/><meta property="og:image:height" content="${homePreview.height}"/></head>`);
    }
    return content.replaceAll(`${origin}/assets/images/home.png`, `${origin}/assets/images/logo.png`)
        .replaceAll('Wisc Launcher home screen', 'Wisc Launcher logo')
        .replace('content="summary_large_image" name="twitter:card"', 'content="summary" name="twitter:card"');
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
                content = updateSocialPreview(renderPreviews(content, previews));
                const headAdditions = [];
                if (!content.includes('name="theme-color"')) headAdditions.push('<meta name="theme-color" content="#09090a"/>');
                if (!content.includes('type="image/svg+xml"')) headAdditions.push('<link rel="icon" type="image/svg+xml" href="/assets/images/wisc.svg"/>');
                if (!content.includes('sizes="48x48"')) headAdditions.push('<link rel="icon" type="image/png" sizes="48x48" href="/assets/images/icon-48.png"/>');
                if (!content.includes('sizes="96x96"')) headAdditions.push('<link rel="icon" type="image/png" sizes="96x96" href="/assets/images/icon-96.png"/>');
                if (!content.includes('sizes="192x192"')) headAdditions.push('<link rel="icon" type="image/png" sizes="192x192" href="/assets/images/icon-192.png"/>');
                if (!content.includes('rel="apple-touch-icon"')) headAdditions.push('<link rel="apple-touch-icon" sizes="192x192" href="/assets/images/icon-192.png"/>');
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
                        indexable.push({ pathname, title: decodedTitle, description: decodedDescription });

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
                                    softwareRequirements: 'Published x64 release package or Python 3.10+ with PyQt6 (source)',
                                    url: `${origin}/`,
                                    downloadUrl: `${origin}/download`,
                                    image: `${origin}/assets/images/icon-192.png`,
                                    ...(homePreview ? { screenshot: `${origin}${homePreview.png}` } : {}),
                                    license: 'https://www.gnu.org/licenses/gpl-3.0.html',
                                    author: {
                                        '@type': 'Organization',
                                        name: 'Wisc Launcher',
                                        url: `${origin}/`,
                                        logo: `${origin}/assets/images/icon-192.png`,
                                        sameAs: [`https://github.com/${repository}`, 'https://dsc.gg/wisc'],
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
                                    alternateName: ['Wisc', site.hostname],
                                    description: decodedDescription,
                                    url: `${origin}/`,
                                    inLanguage: 'en',
                                    publisher: {
                                        '@type': 'Organization',
                                        name: 'Wisc Launcher',
                                        url: `${origin}/`,
                                        logo: `${origin}/assets/images/icon-192.png`,
                                        sameAs: [`https://github.com/${repository}`, 'https://dsc.gg/wisc'],
                                    },
                                },
                                {
                                    '@context': 'https://schema.org',
                                    '@type': 'FAQPage',
                                    mainEntity: [
                                        ...Array.from(content.matchAll(/<details\b[^>]*>\s*<summary>([^<]+)<\/summary>\s*<p>(.*?)<\/p>\s*<\/details>/gs), ([, question, answer]) => ({
                                            '@type': 'Question',
                                            name: decodeHtml(question),
                                            acceptedAnswer: { '@type': 'Answer', text: decodeHtml(answer.replace(/<[^>]+>/g, '')) },
                                        })),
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
                                        { '@type': 'HowToStep', position: 1, name: 'Get the launcher', text: 'Download a packaged build for your platform, or run from Python 3.10+ source.' },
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
                if (isPreviewDeployment) {
                    content = content.replace(/<meta\b(?=[^>]*\bname="robots")[^>]*>/i, '');
                    headAdditions.push('<meta name="robots" content="noindex, follow"/>');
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
const buildDate = new Date().toISOString().slice(0, 10);
const sitemapPriority = pathname => {
    if (pathname === '/') return '1.0';
    if (['/download', '/minecraft-launcher', '/mods', '/modpacks', '/getting-started', '/docs', '/safety'].includes(pathname)) return '0.8';
    if (['/cookies', '/licenses', '/privacy', '/refunds', '/terms'].includes(pathname)) return '0.4';
    return '0.6';
};
await writeFile(path.join(output, 'sitemap.xml'), '<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n' + indexable.map(page => `  <url><loc>${escapeXml(origin + page.pathname)}</loc><lastmod>${buildDate}</lastmod><priority>${sitemapPriority(page.pathname)}</priority></url>`).join('\n') + '\n</urlset>\n');
// Keep the discovery file in sync with the actual indexable pages and their metadata.
const discoveryFile = path.join(output, 'llms.txt');
const discovery = await readFile(discoveryFile, 'utf8');
await writeFile(discoveryFile, discovery.replace(/## Website\n[\s\S]*?(?=\n## Current project details)/, '## Website\n\n' + indexable.map(page => `- [${page.title}](${origin}${page.pathname}): ${page.description}`).join('\n') + '\n'));
const freshPreviews = [...previews.values()].filter(preview => preview.fresh).length;
console.log(`Built ${pages} Wisc pages in ${path.relative(root, output)} for ${origin} (${freshPreviews} fetched previews, ${previews.size - freshPreviews} cached)`);
