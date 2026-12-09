import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { Script } from 'node:vm';

const script = new Script(await readFile(new URL('../web/assets/scripts/account.js', import.meta.url), 'utf8'));
const html = await readFile(new URL('../web/account.html', import.meta.url), 'utf8');
const sessionKey = 'wisc_web_session_v1';
const flowKey = 'wisc_launcher_oauth_v1';
const flow = { port: 41050, state: 'a'.repeat(32), challenge: 'b'.repeat(43) };
const launcherQuery = '?' + new URLSearchParams({ mode: 'launcher', ...flow });
const webSession = { access_token: 'web-access-fixture', refresh_token: 'web-refresh-fixture' };
const authorizeUrl = 'https://auth.example.test/auth/v1/authorize?provider=google';
const handoffPath = '/api/wisc/auth/launcher-handoff';
const authorizePath = '/api/wisc/auth/google/url';

function mockStorage(key, value) {
    const store = new Map(value ? [[key, JSON.stringify(value)]] : []);
    return {
        getItem: entry => store.get(entry) ?? null,
        setItem: (entry, data) => store.set(entry, data),
        removeItem: entry => store.delete(entry),
    };
}

async function openAccount({ search = launcherQuery, hash = '', session, savedFlow, responses = [] } = {}) {
    const elements = new Map();
    function element(id) {
        if (!elements.has(id)) {
            const sectionClasses = html.match(new RegExp(`id="${id}" class="([^"]*)"`))?.[1] || '';
            const classes = new Set(sectionClasses.split(' '));
            elements.set(id, {
                classList: {
                    add: name => classes.add(name),
                    remove: name => classes.delete(name),
                    contains: name => classes.has(name),
                },
                setAttribute() {},
            });
        }
        return elements.get(id);
    }

    const localStorage = mockStorage(sessionKey, session);
    const sessionStorage = mockStorage(flowKey, savedFlow);
    const calls = [];
    const navigations = [];
    script.runInNewContext({
        URL, URLSearchParams, localStorage, sessionStorage,
        document: { getElementById: element },
        window: { location: {
            search, hash, pathname: '/account',
            replace: url => navigations.push(['replace', url]),
            assign: url => navigations.push(['assign', url]),
        } },
        history: { replaceState() {} },
        async fetch(path, options) {
            const [expected, status, data] = responses[calls.length] ?? [];
            calls.push({ path, options });
            assert.equal(path, expected);
            return { status, ok: status >= 200 && status < 300, json: async () => data };
        },
    });
    await setImmediate();
    return { calls, navigations, element, localStorage, sessionStorage };
}

test('launcher connects with the existing web session without showing the sign-in form', async () => {
    const browser = await openAccount({
        session: webSession,
        responses: [[handoffPath, 200, { code: 'single-use-fixture', state: flow.state }]],
    });
    assert.equal(browser.calls.length, 1);
    const { options } = browser.calls[0];
    assert.equal(options.headers.Authorization, 'Bearer web-access-fixture');
    assert.deepEqual(JSON.parse(options.body), {
        refresh_token: 'web-refresh-fixture', code_challenge: flow.challenge, state: flow.state,
    });
    assert.equal(browser.element('auth-view').classList.contains('hidden'), true);
    assert.deepEqual(browser.navigations, [
        ['replace', `http://127.0.0.1:${flow.port}/callback?code=single-use-fixture&state=${flow.state}`],
    ]);
    assert.equal(browser.sessionStorage.getItem(flowKey), null);
});

test('launcher goes directly to Google with an absent or expired web session', async () => {
    for (const session of [undefined, webSession]) {
        const responses = session ? [[handoffPath, 401, { code: 'INVALID_TOKEN' }]] : [];
        responses.push([authorizePath, 200, { url: authorizeUrl }]);
        const browser = await openAccount({ session, responses });
        assert.deepEqual(browser.calls.map(call => call.path), responses.map(([path]) => path));
        assert.deepEqual(browser.navigations, [['replace', authorizeUrl]]);
        assert.equal(browser.element('auth-view').classList.contains('hidden'), true);
        assert.equal(browser.localStorage.getItem(sessionKey), null);
        assert.equal(JSON.parse(browser.sessionStorage.getItem(flowKey)).state, flow.state);
    }
});

test('an explicit account selection opens Google even when the website has a session', async () => {
    const browser = await openAccount({
        search: launcherQuery + '&prompt=select_account', session: webSession,
        responses: [[authorizePath, 200, { url: authorizeUrl }]],
    });
    assert.deepEqual(browser.calls.map(call => call.path), [authorizePath]);
    assert.deepEqual(browser.navigations, [['replace', authorizeUrl]]);
    assert.deepEqual(JSON.parse(browser.localStorage.getItem(sessionKey)), webSession);
});

test('first-time Google users can claim a username and return to the existing launcher request', async () => {
    const browser = await openAccount({
        search: '', hash: '#access_token=google-access-fixture&refresh_token=google-refresh-fixture',
        savedFlow: { ...flow, expiresAt: Date.now() + 60_000 },
        responses: [
            [handoffPath, 404, { code: 'PROFILE_NOT_FOUND' }],
            ['/api/wisc/profile/claim-username', 201, { profile: { username: 'Builder' } }],
            [handoffPath, 200, { code: 'single-use-fixture', state: flow.state }],
        ],
    });
    assert.equal(browser.element('auth-view').classList.contains('hidden'), true);
    assert.equal(browser.element('claim-view').classList.contains('hidden'), false);
    browser.element('claim-username').value = 'Builder';
    await browser.element('form-claim').onsubmit({ preventDefault() {} });
    assert.deepEqual(browser.navigations, [
        ['replace', `http://127.0.0.1:${flow.port}/callback?code=single-use-fixture&state=${flow.state}`],
    ]);
});

test('the account page still displays the sign-in form when opened directly', async () => {
    assert.match(html, /id="auth-view" class="auth-card hidden"/);
    const browser = await openAccount({ search: '' });
    assert.equal(browser.element('auth-view').classList.contains('hidden'), false);
    assert.equal(browser.calls.length, 0);
});
