import assert from 'node:assert/strict';
import test from 'node:test';
import sharp from 'sharp';
import preview from '../api/preview.mjs';
import { renderPreviews } from '../tools/launcher-previews.mjs';

async function request(image, method = 'GET') {
    const res = {
        headers: {},
        setHeader(key, value) { this.headers[key] = value; },
        end(body) { this.body = body; },
    };
    await preview({ method, url: '/api/preview?image=' + image }, res);
    return res;
}

test('only known routes and variants can fetch an upstream image', async t => {
    const fetch = t.mock.method(globalThis, 'fetch', () => { throw new Error('unexpected'); });
    for (const name of ['../home', 'home-1', 'home-480-x', 'skins-detail', 'home&host=other', 'constructor']) {
        assert.equal((await request(name)).statusCode, 404);
    }
    assert.equal((await request('home', 'POST')).statusCode, 405);
    assert.equal(fetch.mock.callCount(), 0);
});

test('the current PNG and high resolution variants use a short public cache', async t => {
    const png = await sharp({ create: { width: 2200, height: 1300, channels: 3, background: 'navy' } }).png().toBuffer();
    const fetch = t.mock.method(globalThis, 'fetch', async () => new Response(png));
    const original = await request('home');
    assert.deepEqual(original.body, png);
    assert.equal(fetch.mock.calls[0].arguments[0], 'https://raw.githubusercontent.com/wisc-team/wisc-launcher/launcher-preview/wisc-home.png');
    assert.match(original.headers['Cache-Control'], /s-maxage=300/);
    for (const [image, width, height] of [['home-2200', 2200, 1300], ['library-1100', 1100, 650], ['mods-detail', 1276, 741]]) {
        const result = await request(image);
        const meta = await sharp(result.body).metadata();
        assert.deepEqual([meta.width, meta.height, meta.format], [width, height, 'webp']);
    }
    const head = await request('skins', 'HEAD');
    assert.equal(head.body, undefined);
    assert.equal(head.headers['Content-Length'], png.length);
});

test('an unavailable or invalid preview redirects to a local fallback without caching the error', async t => {
    t.mock.method(globalThis, 'fetch', async () => new Response('invalid image'));
    for (const [image, file] of [['home-2200', 'home.png'], ['mods-detail', 'mods-detail.webp']]) {
        const result = await request(image);
        assert.equal(result.statusCode, 302);
        assert.equal(result.headers.Location, '/assets/images/' + file);
        assert.equal(result.headers['Cache-Control'], 'no-store');
    }
});

test('HTML always requests the live full-size image and suitable desktop and mobile sources', () => {
    const html = renderPreviews('<figure class="walkthrough-preview shot" data-preview="mods" data-preview-alt="Mods"></figure>');
    assert.ok(html.includes('href="/api/preview?image=mods"'));
    assert.ok(html.includes('mods-2200 2200w'));
    assert.ok(html.includes('mods-detail'));
    assert.ok(html.includes('1048px'));
});
