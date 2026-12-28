import sharp from 'sharp';
import { repository } from '../release.mjs';

export const previewNames = ['home', 'library', 'mods', 'skins'];
export const widths = [480, 768, 1100, 1650, 2200];
// Fractions of the full window around the Play, New instance and Discover controls.
export const mobileFocus = {
    home: { left: .50, top: .44, height: .56 },
    library: { left: .50, top: .06, height: .58 },
    mods: { left: .42, top: .07, height: .57 },
};
const maxBytes = 4 * 1024 * 1024;
const options = { limitInputPixels: 8_000_000 };

export async function readPng(buffer) {
    if (buffer.length > maxBytes) throw new Error('Preview exceeds size limit');
    const { format, width, height } = await sharp(buffer, options).metadata();
    if (format !== 'png' || width < 480 || height < 300) throw new Error('Invalid launcher preview');
    return { buffer, width, height };
}

export async function fetchPreview(name, { revision, timeout = 11000 } = {}) {
    if (!previewNames.includes(name)) throw new Error('Unknown launcher preview');
    const url = `https://raw.githubusercontent.com/${repository}/launcher-preview/wisc-${name}.png`;
    const headers = revision ? { 'If-None-Match': `W/"${revision}"` } : {};
    const response = await fetch(url, { headers, redirect: 'error', signal: AbortSignal.timeout(timeout) });
    if (revision && response.status === 304) return null;
    if (!response.ok || Number(response.headers.get('content-length')) > maxBytes) throw new Error('Preview unavailable');
    const chunks = [];
    let bytes = 0;
    for await (const chunk of response.body) {
        bytes += chunk.length;
        if (bytes > maxBytes) throw new Error('Preview exceeds size limit');
        chunks.push(chunk);
    }
    const png = await readPng(Buffer.concat(chunks));
    // Only pass the public GitHub image identifier into the generated HTML.
    const etag = response.headers.get('etag');
    return { ...png, revision: etag?.match(/^W\/"([a-f0-9]{64})"$/)?.[1] };
}

export async function encodePreview({ buffer, width, height }, name, size) {
    if (size === 'original') return buffer;
    const image = sharp(buffer, options);
    if (size === 'detail') {
        const focus = mobileFocus[name];
        const left = Math.round(width * focus.left);
        const top = Math.round(height * focus.top);
        image.extract({ left, top, width: width - left, height: Math.min(height - top, Math.round(height * focus.height)) });
    } else {
        image.resize({ width: size, withoutEnlargement: true });
    }
    return image.webp({ quality: 90, smartSubsample: true }).toBuffer();
}
