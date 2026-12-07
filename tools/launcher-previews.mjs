import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { repository } from '../web/api/release.mjs';

// Resolve the image encoder from either the Vercel service or the local project.
const require = createRequire(new URL('../web/package.json', import.meta.url));
const sharp = require('sharp');
const pngSignature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const imageOptions = { limitInputPixels: 16_000_000 };
export const previewNames = ['home', 'library', 'mods', 'skins'];
// Use the controls shown in each walkthrough step as the focus of the mobile crop.
const mobileFocus = {
    home: { left: .52, top: .43, height: .57 },
    library: { left: .51, top: .06, height: .58 },
    mods: { left: .5, top: .07, height: .56 },
};

async function readPng(buffer) {
    if (buffer.length > 16 * 1024 * 1024 || !buffer.subarray(0, 8).equals(pngSignature)) return;
    const { width, height } = await sharp(buffer, imageOptions).metadata();
    if (width && height) return { buffer, width, height };
}

async function fetchPreview(name) {
    try {
        const url = `https://raw.githubusercontent.com/${repository}/launcher-preview/wisc-${name}.png?t=${Date.now()}`;
        const response = await fetch(url, { cache: 'no-store', signal: AbortSignal.timeout(15000) });
        if (response.ok) return await readPng(Buffer.from(await response.arrayBuffer()));
        console.warn(`Unable to fetch ${name} preview (${response.status}); checking local cache.`);
    } catch (error) {
        console.warn(`Unable to fetch ${name} preview (${error?.message || 'network error'}); checking local cache.`);
    }
}

async function cachePreview(file, buffer) {
    const temporary = `${file}.${randomUUID()}.tmp`;
    try {
        await writeFile(temporary, buffer);
        await rename(temporary, file);
    } finally {
        await rm(temporary, { force: true });
    }
}

export async function buildPreviews(output, cache) {
    if (process.env.SKIP_REMOTE_ASSETS === '1') return new Map();

    const images = path.join(output, 'assets', 'images');
    await mkdir(cache, { recursive: true });
    const previews = await Promise.all(previewNames.map(async name => {
        const cacheFile = path.join(cache, `${name}.png`);
        const fresh = await fetchPreview(name);
        const preview = fresh ?? await readFile(cacheFile).then(readPng).catch(() => undefined);
        if (!preview) return [name, undefined];

        const { buffer, width, height } = preview;
        const maximum = Math.min(width, 1280);
        const widths = [480, 768].filter(size => size < maximum).concat(maximum);
        let mobile;
        try {
            for (const size of widths) {
                await sharp(buffer, imageOptions).resize({ width: size }).webp({ quality: 86 })
                    .toFile(path.join(images, `${name}-${size}.webp`));
            }
            const focus = mobileFocus[name];
            if (focus && width >= 480 && height >= 300) {
                const left = Math.round(width * focus.left);
                const top = Math.round(height * focus.top);
                const mobilePath = `/assets/images/${name}-detail.webp`;
                const crop = { left, top, width: width - left, height: Math.min(height - top, Math.round(height * focus.height)) };
                const detail = await sharp(buffer, imageOptions).extract(crop).resize({ width: 768, withoutEnlargement: true }).webp({ quality: 88 })
                    .toFile(path.join(images, path.basename(mobilePath)));
                mobile = { path: mobilePath, width: detail.width, height: detail.height };
            }
        } catch {
            console.warn(`Unable to render the ${name} launcher preview. Omitting it from this build.`);
            return [name, undefined];
        }
        await writeFile(path.join(images, `${name}.png`), buffer);
        if (fresh) await cachePreview(cacheFile, buffer);

        return [name, { png: `/assets/images/${name}.png`, width, height, widths, mobile, fresh: Boolean(fresh) }];
    }));
    return new Map(previews.filter(([, preview]) => preview));
}

export function renderPreviews(content, previews) {
    return content.replace(
        /<figure class="([^"]+)" data-preview="([^"]+)" data-preview-alt="([^"]+)"( data-preview-priority)?><\/figure>/g,
        (_, classes, name, alt, priority) => {
            const preview = previews.get(name);
            if (!preview) return '';
            const { png, width, height, widths, mobile } = preview;
            const srcset = widths.map(size => `/assets/images/${name}-${size}.webp ${size}w`).join(', ');
            const sizes = classes.includes('page-shot')
                ? '(min-width: 1160px) 1112px, calc(100vw - 48px)'
                : '(min-width: 1160px) 650px, (min-width: 850px) 58vw, calc(100vw - 48px)';
            const loading = priority ? 'fetchpriority="high"' : 'loading="lazy"';
            const mobileSource = mobile && classes.includes('walkthrough-preview')
                ? `<source media="(max-width: 600px)" type="image/webp" srcset="${mobile.path}" width="${mobile.width}" height="${mobile.height}"/>` : '';
            return `<figure class="${classes}"><a class="preview-link" href="${png}" aria-label="Open full-size preview: ${alt}"><picture>${mobileSource}<source type="image/webp" srcset="${srcset}" sizes="${sizes}"/><img src="${png}" width="${width}" height="${height}" alt="${alt}" decoding="async" ${loading}/></picture></a></figure>`;
        },
    );
}
