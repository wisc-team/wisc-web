import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { encodePreview, fetchPreview, mobileFocus, previewNames, readPng, widths } from '../web/api/_lib/previews.mjs';

export { previewNames };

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
    const images = path.join(output, 'assets', 'images');
    await mkdir(cache, { recursive: true });
    const previews = await Promise.all(previewNames.map(async name => {
        const cacheFile = path.join(cache, `${name}.png`);
        const fresh = process.env.SKIP_REMOTE_ASSETS === '1' ? undefined
            : await fetchPreview(name, { timeout: 30000 }).catch(() => undefined);
        const preview = fresh ?? await readFile(cacheFile).then(readPng).catch(() => undefined)
            ?? await readFile(new URL(`../web/assets/images/${name}.png`, import.meta.url)).then(readPng);
        const variants = mobileFocus[name] ? [...widths, 'detail'] : widths;
        for (const size of variants) {
            await writeFile(path.join(images, `${name}-${size}.webp`), await encodePreview(preview, name, size));
        }
        await writeFile(path.join(images, `${name}.png`), preview.buffer);
        if (fresh) await cachePreview(cacheFile, preview.buffer);
        return [name, { fresh: Boolean(fresh), revision: fresh?.revision }];
    }));
    return new Map(previews);
}

export function renderPreviews(content, previews) {
    return content.replace(
        /<figure class="([^"]+)" data-preview="([^"]+)" data-preview-alt="([^"]+)"( data-preview-priority)?><\/figure>/g,
        (_, classes, name, alt, priority) => {
            if (!previewNames.includes(name)) throw new Error('Invalid preview name');
            const png = `/api/preview?image=${name}`;
            const revision = previews?.get(name)?.revision;
            const variant = size => `${png}-${size}${revision ? '&amp;rev=' + revision : ''}`;
            const srcset = widths.map(size => `${variant(size)} ${size}w`).join(', ');
            const sizes = classes.includes('walkthrough-preview')
                ? '(min-width: 1160px) 1048px, calc(100vw - 96px)'
                : '(min-width: 1160px) 1100px, calc(100vw - 48px)';
            const mobile = mobileFocus[name];
            const loading = priority ? 'fetchpriority="high"' : 'loading="lazy"';
            const mobileSource = mobile && classes.includes('walkthrough-preview')
                ? `<source media="(max-width: 600px)" type="image/webp" srcset="${variant('detail')}" width="${Math.round(2200 * (1 - mobile.left))}" height="${Math.round(1300 * mobile.height)}"/>` : '';
            return `<figure class="${classes}"><a class="preview-link" href="${png}" aria-label="Open full-size preview: ${alt}"><picture>${mobileSource}<source type="image/webp" srcset="${srcset}" sizes="${sizes}"/><img src="${png}" width="2200" height="1300" alt="${alt}" decoding="async" ${loading}/></picture></a></figure>`;
        },
    );
}
