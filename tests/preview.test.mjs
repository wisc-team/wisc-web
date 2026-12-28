import assert from 'node:assert/strict';
import test from 'node:test';
import sharp from 'sharp';
import preview from '../api/preview.mjs';
import { renderPreviews } from '../tools/launcher-previews.mjs';
import { fetchPreview } from '../web/api/_lib/previews.mjs';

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
    for (const name of ['../home', 'home-1', 'home-480-x', 'skins-detail', 'home&host=other', 'constructor',
        'home-480&rev=bad', 'home&rev=' + 'f'.repeat(64), 'home-480&rev=' + 'f'.repeat(64) + '&extra=1']) {
        assert.equal((await request(name)).statusCode, 404);
    }
    assert.equal((await request('home', 'POST')).statusCode, 405);
    assert.equal(fetch.mock.callCount(), 0);
});

test('a build revision reuses local WebP until GitHub returns a changed capture', async t => {
    const png = await sharp({ create: { width: 2200, height: 1300, channels: 3, background: 'navy' } }).png().toBuffer();
    const revision = 'a'.repeat(64);
    const etag = `W/"${revision}"`;
    const fetch = t.mock.method(globalThis, 'fetch', async () => new Response(png, { headers: { etag } }));
    const built = await fetchPreview('mods');
    assert.equal(built.revision, revision);
    const html = renderPreviews('<figure class="walkthrough-preview shot" data-preview="mods" data-preview-alt="Mods"></figure>',
        new Map([['mods', built]]));
    assert.ok(html.includes(`mods-detail&amp;rev=${revision}`));
    assert.ok(html.includes(`mods-2200&amp;rev=${revision} 2200w`));
    assert.ok(html.includes('href="/api/preview?image=mods"'));
    fetch.mock.mockImplementationOnce(async () => new Response(null, { status: 304 }));
    const same = await request('mods-detail&rev=' + revision);
    assert.equal(fetch.mock.calls[1].arguments[1].headers['If-None-Match'], etag);
    assert.equal(same.statusCode, 302);
    assert.equal(same.headers.Location, '/assets/images/mods-detail.webp');
    assert.match(same.headers['Cache-Control'], /s-maxage=300/);
    fetch.mock.mockImplementationOnce(async () => new Response(png, { headers: { etag: 'W/"new"' } }));
    const changed = await request('mods-detail&rev=' + revision);
    assert.equal(changed.statusCode, 200);
    assert.equal((await sharp(changed.body).metadata()).width, 1276);
    fetch.mock.mockImplementationOnce(async () => { throw new Error('offline'); });
    const offline = await request('mods-detail&rev=' + revision);
    assert.equal(offline.headers.Location, same.headers.Location);
    assert.equal(offline.headers['Cache-Control'], 'no-store');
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
    for (const [image, file] of [['home', 'home.png'], ['home-2200', 'home-2200.webp'], ['mods-detail', 'mods-detail.webp']]) {
        const result = await request(image);
        assert.equal(result.statusCode, 302);
        assert.equal(result.headers.Location, '/assets/images/' + file);
        assert.equal(result.headers['Cache-Control'], 'no-store');
    }
});

test('concurrent responsive variants share one transfer and errors are retried', async t => {
    const png = await sharp({ create: { width: 1100, height: 650, channels: 3, background: 'navy' } }).png().toBuffer();
    const fetch = t.mock.method(globalThis, 'fetch', async () => new Response(png));
    const results = await Promise.all([request('home-480'), request('home-768')]);
    assert.equal(fetch.mock.callCount(), 1);
    assert.deepEqual(await Promise.all(results.map(async r => (await sharp(r.body).metadata()).width)), [480, 768]);
    fetch.mock.mockImplementationOnce(async () => { throw new Error('offline'); });
    assert.equal((await request('home-480')).statusCode, 302);
    assert.equal((await request('home-480')).statusCode, 200);
});

test('HTML always requests the live full-size image and suitable desktop and mobile sources', () => {
    const html = renderPreviews('<figure class="walkthrough-preview shot" data-preview="mods" data-preview-alt="Mods"></figure>');
    assert.ok(html.includes('href="/api/preview?image=mods"'));
    assert.ok(html.includes('mods-2200 2200w'));
    assert.ok(html.includes('mods-detail'));
    assert.ok(html.includes('1048px'));
});
