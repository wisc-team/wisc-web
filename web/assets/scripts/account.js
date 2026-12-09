(() => {
    const STORAGE_SESSION_KEY = 'wisc_web_session_v1';
    const LAUNCHER_FLOW_KEY = 'wisc_launcher_oauth_v1';
    const LAUNCHER_FLOW_TTL_MS = 180_000;

    const statusBanner = document.getElementById('status-banner');
    const authView = document.getElementById('auth-view');
    const claimView = document.getElementById('claim-view');
    const portalView = document.getElementById('portal-view');
    const pageTitle = document.getElementById('page-title');
    const pageSubtitle = document.getElementById('page-subtitle');

    const tabs = {
        login: document.getElementById('tab-login'),
        register: document.getElementById('tab-register'),
        forgot: document.getElementById('tab-forgot'),
    };
    const forms = {
        login: document.getElementById('form-login'),
        register: document.getElementById('form-register'),
        forgot: document.getElementById('form-forgot'),
    };

    function showStatus(message, kind = 'info') {
        statusBanner.textContent = message;
        statusBanner.className = `status-box ${kind === 'error' ? 'error' : kind === 'ok' ? 'ok' : ''}`;
        statusBanner.classList.remove('hidden');
    }

    function clearStatus() {
        statusBanner.className = 'status-box hidden';
        statusBanner.textContent = '';
    }

    function switchTab(active) {
        clearStatus();
        for (const key of Object.keys(tabs)) {
            const isActive = key === active;
            tabs[key].setAttribute('aria-selected', String(isActive));
            forms[key].classList.toggle('hidden', !isActive);
        }
    }

    function saveWebSession(session) {
        localStorage.setItem(STORAGE_SESSION_KEY, JSON.stringify(session));
    }

    function loadWebSession() {
        try {
            return JSON.parse(localStorage.getItem(STORAGE_SESSION_KEY) || 'null');
        } catch {
            return null;
        }
    }

    function clearWebSession() {
        localStorage.removeItem(STORAGE_SESSION_KEY);
    }

    function getLauncherParamsFromUrl() {
        const params = new URLSearchParams(window.location.search);
        if (params.get('mode') !== 'launcher') return null;
        const port = Number(params.get('port'));
        const state = params.get('state') || '';
        const challenge = params.get('challenge') || '';
        if (!Number.isInteger(port) || port < 1024 || port > 65535 ||
            !/^[a-f0-9]{32}$/.test(state) || !/^[A-Za-z0-9_-]{43}$/.test(challenge)) {
            return null;
        }
        return { port, state, challenge, selectAccount: params.get('prompt') === 'select_account' };
    }

    function saveLauncherFlow(flow) {
        sessionStorage.setItem(LAUNCHER_FLOW_KEY, JSON.stringify({
            ...flow, expiresAt: Date.now() + LAUNCHER_FLOW_TTL_MS,
        }));
    }

    function loadLauncherFlow() {
        try {
            const flow = JSON.parse(sessionStorage.getItem(LAUNCHER_FLOW_KEY) || 'null');
            return flow?.expiresAt > Date.now() ? flow : null;
        } catch {
            return null;
        }
    }

    function clearLauncherFlow() {
        sessionStorage.removeItem(LAUNCHER_FLOW_KEY);
    }

    async function apiFetch(path, { method = 'GET', token = null, body = null } = {}) {
        const headers = {};
        if (token) headers.Authorization = `Bearer ${token}`;
        if (body !== null) headers['Content-Type'] = 'application/json';
        const res = await fetch(`/api/wisc${path}`, {
            method,
            headers,
            body: body !== null ? JSON.stringify(body) : undefined,
        });
        const data = await res.json().catch(() => ({}));
        return { status: res.status, ok: res.ok, data };
    }

    async function completeLauncherHandoff(accessToken, refreshToken, flow, reuseSession = false) {
        showStatus('Returning you to Wisc Launcher...', 'ok');
        const result = await apiFetch('/auth/launcher-handoff', {
            method: 'POST',
            token: accessToken,
            body: {
                refresh_token: refreshToken,
                state: flow.state,
                code_challenge: flow.challenge,
            },
        });
        if (!result.ok) {
            if (reuseSession && result.status === 401) {
                return false;
            }
            if (result.status === 404 && result.data?.code === 'PROFILE_NOT_FOUND') {
                clearStatus();
                showClaimView(accessToken, refreshToken);
            } else {
                showStatus(result.data?.error || 'Could not connect to Wisc Launcher.', 'error');
            }
            return true;
        }
        clearLauncherFlow();
        const callbackUrl = new URL(`http://127.0.0.1:${flow.port}/callback`);
        callbackUrl.searchParams.set('code', result.data.code);
        callbackUrl.searchParams.set('state', result.data.state);
        window.location.replace(callbackUrl.toString());
        return true;
    }

    function showLauncherView() {
        authView.classList.add('hidden');
        claimView.classList.add('hidden');
        portalView.classList.add('hidden');
        pageTitle.textContent = 'Connect to Wisc Launcher';
        pageSubtitle.textContent = '';
    }

    async function openGoogleSignIn(fromLauncher = false) {
        if (fromLauncher) {
            showStatus('Opening Google sign-in…');
        } else {
            clearStatus();
        }
        try {
            const res = await apiFetch('/auth/google/url');
            if (res.ok && res.data?.url) {
                if (fromLauncher) {
                    window.location.replace(res.data.url);
                } else {
                    window.location.assign(res.data.url);
                }
                return;
            }
            showStatus(res.data?.error || 'Google sign-in is unavailable right now.', 'error');
        } catch {
            showStatus('Could not reach Wisc to open Google sign-in.', 'error');
        }
    }

    async function startLauncherSignIn(flow) {
        const existing = loadWebSession();
        if (!flow.selectAccount && existing?.access_token && existing.refresh_token) {
            if (await completeLauncherHandoff(existing.access_token, existing.refresh_token, flow, true)) {
                return;
            }
            clearWebSession();
        }
        await openGoogleSignIn(true);
    }

    function showAuthView() {
        authView.classList.remove('hidden');
        claimView.classList.add('hidden');
        portalView.classList.add('hidden');
        pageTitle.textContent = 'Sign in to Wisc';
        pageSubtitle.textContent = 'Manage your Wisc Account, connected PCs, and recovery settings.';
    }

    function showClaimView(accessToken, refreshToken) {
        authView.classList.add('hidden');
        claimView.classList.remove('hidden');
        portalView.classList.add('hidden');
        pageTitle.textContent = 'Finish Account Setup';
        pageSubtitle.textContent = 'Choose your unique Wisc username to complete Google sign-in.';

        const form = document.getElementById('form-claim');
        form.onsubmit = async event => {
            event.preventDefault();
            clearStatus();
            const username = document.getElementById('claim-username').value.trim();
            const res = await apiFetch('/profile/claim-username', {
                method: 'POST',
                token: accessToken,
                body: { username },
            });
            if (!res.ok) {
                showStatus(res.data?.error || 'Could not claim username.', 'error');
                return;
            }
            const flow = loadLauncherFlow();
            if (flow && refreshToken) {
                await completeLauncherHandoff(accessToken, refreshToken, flow);
                return;
            }
            const session = { access_token: accessToken, refresh_token: refreshToken, profile: res.data.profile };
            saveWebSession(session);
            await showPortalView(session);
        };
    }

    async function loadDevices(token) {
        const container = document.getElementById('devices-list');
        container.textContent = 'Loading devices...';
        const res = await apiFetch('/devices', { token });
        if (!res.ok) {
            container.textContent = 'Could not load connected devices.';
            return;
        }
        const devices = (res.data.devices || []).filter(item => !item.revoked_at);
        container.textContent = '';
        if (devices.length === 0) {
            const p = document.createElement('p');
            p.style.color = 'var(--mu)';
            p.textContent = 'No desktop launcher sessions recorded yet.';
            container.appendChild(p);
            return;
        }
        for (const device of devices) {
            const row = document.createElement('div');
            row.className = 'device-row';

            const info = document.createElement('div');
            const title = document.createElement('strong');
            title.textContent = device.device_name || 'Desktop';
            const sub = document.createElement('div');
            sub.style.color = 'var(--mu)';
            sub.style.fontSize = '12px';
            sub.textContent = `${device.platform || 'unknown'} · Last active ${new Date(device.last_seen_at).toLocaleString()}`;
            info.append(title, sub);

            const btn = document.createElement('button');
            btn.type = 'button';
            btn.className = 'btn';
            btn.textContent = 'Sign Out PC';
            btn.onclick = async () => {
                const rev = await apiFetch(`/devices/${encodeURIComponent(device.id)}`, {
                    method: 'DELETE',
                    token,
                });
                if (rev.ok) {
                    showStatus('Device signed out.', 'ok');
                    await loadDevices(token);
                } else {
                    showStatus(rev.data?.error || 'Could not revoke device.', 'error');
                }
            };

            row.append(info, btn);
            container.appendChild(row);
        }
    }

    async function showPortalView(session) {
        const me = await apiFetch('/me', { token: session.access_token });
        if (me.status === 404 && me.data?.code === 'PROFILE_NOT_FOUND') {
            showClaimView(session.access_token, session.refresh_token);
            return;
        }
        if (!me.ok) {
            clearWebSession();
            showAuthView();
            return;
        }

        const profile = me.data.profile;
        saveWebSession({ ...session, profile, email: me.data.email });

        authView.classList.add('hidden');
        claimView.classList.add('hidden');
        portalView.classList.remove('hidden');
        pageTitle.textContent = profile.username;
        pageSubtitle.textContent = me.data.email ? `Signed in as ${me.data.email}` : 'Signed in to Wisc Account';

        document.getElementById('profile-username').textContent = `@${profile.username}`;
        document.getElementById('profile-meta').textContent = `Minecraft UUID: ${profile.mc_uuid}`;
        document.getElementById('edit-skin-model').value = profile.skin_model || 'classic';

        document.getElementById('form-profile').onsubmit = async event => {
            event.preventDefault();
            clearStatus();
            const skinModel = document.getElementById('edit-skin-model').value;
            const res = await apiFetch('/me', {
                method: 'PATCH',
                token: session.access_token,
                body: { skin_model: skinModel },
            });
            if (res.ok) {
                showStatus('Preferences saved.', 'ok');
            } else {
                showStatus(res.data?.error || 'Failed to save preferences.', 'error');
            }
        };

        document.getElementById('btn-logout').onclick = async () => {
            await apiFetch('/auth/logout', { method: 'POST', token: session.access_token });
            clearWebSession();
            showAuthView();
            showStatus('Signed out.', 'ok');
        };

        document.getElementById('btn-delete-account').onclick = async () => {
            clearStatus();
            const confirmVal = document.getElementById('delete-confirm').value.trim();
            if (confirmVal !== 'DELETE') {
                showStatus('Type DELETE in the confirmation box first.', 'error');
                return;
            }
            const res = await apiFetch('/me', {
                method: 'DELETE',
                token: session.access_token,
                body: { confirm: 'DELETE' },
            });
            if (res.ok) {
                clearWebSession();
                showAuthView();
                showStatus('Your Wisc Account has been permanently deleted.', 'ok');
            } else {
                showStatus(res.data?.error || 'Account deletion failed.', 'error');
            }
        };

        await loadDevices(session.access_token);
    }

    async function handleOAuthRedirectIfPresent() {
        const hash = window.location.hash.startsWith('#') ? window.location.hash.slice(1) : '';
        if (!hash) return false;
        const params = new URLSearchParams(hash);
        const accessToken = params.get('access_token');
        const refreshToken = params.get('refresh_token');
        const errDesc = params.get('error_description') || params.get('error');
        history.replaceState(null, '', window.location.pathname + window.location.search);

        const flow = loadLauncherFlow();
        if (flow && (errDesc || accessToken)) showLauncherView();
        if (errDesc) {
            clearLauncherFlow();
            if (!flow) showAuthView();
            showStatus(errDesc, 'error');
            return true;
        }
        if (!accessToken) return false;
        if (flow) {
            if (refreshToken) {
                await completeLauncherHandoff(accessToken, refreshToken, flow);
            } else {
                showStatus('Google did not return a complete session. Retry from Wisc Launcher.', 'error');
            }
            return true;
        }

        const me = await apiFetch('/me', { token: accessToken });
        if (me.status === 404 && me.data?.code === 'PROFILE_NOT_FOUND') {
            showClaimView(accessToken, refreshToken);
            return true;
        }
        if (!me.ok) {
            showAuthView();
            showStatus(me.data?.error || 'Google sign-in failed.', 'error');
            return true;
        }

        const session = { access_token: accessToken, refresh_token: refreshToken, profile: me.data.profile };
        saveWebSession(session);
        await showPortalView(session);
        return true;
    }

    async function init() {
        tabs.login.onclick = () => switchTab('login');
        tabs.register.onclick = () => switchTab('register');
        tabs.forgot.onclick = () => switchTab('forgot');

        const urlLauncherFlow = getLauncherParamsFromUrl();
        if (urlLauncherFlow) {
            saveLauncherFlow(urlLauncherFlow);
            showLauncherView();
        }

        document.getElementById('btn-google').onclick = () => openGoogleSignIn();

        forms.login.onsubmit = async event => {
            event.preventDefault();
            clearStatus();
            const identifier = document.getElementById('login-identifier').value.trim();
            const password = document.getElementById('login-password').value;
            const res = await apiFetch('/auth/login', {
                method: 'POST',
                body: { identifier, password },
            });
            if (!res.ok) {
                showStatus(res.data?.error || 'Sign in failed.', 'error');
                return;
            }
            const flow = loadLauncherFlow();
            if (flow) {
                await completeLauncherHandoff(res.data.access_token, res.data.refresh_token, flow);
                return;
            }
            saveWebSession(res.data);
            await showPortalView(res.data);
        };

        forms.register.onsubmit = async event => {
            event.preventDefault();
            clearStatus();
            const username = document.getElementById('reg-username').value.trim();
            const email = document.getElementById('reg-email').value.trim();
            const password = document.getElementById('reg-password').value;
            const res = await apiFetch('/auth/register', {
                method: 'POST',
                body: { username, email, password },
            });
            if (!res.ok) {
                showStatus(res.data?.error || 'Registration failed.', 'error');
                return;
            }
            if (res.data.requires_email_verification) {
                showStatus(res.data.message || 'Check your email to confirm your account.', 'ok');
                switchTab('login');
                return;
            }
            const flow = loadLauncherFlow();
            if (flow) {
                await completeLauncherHandoff(res.data.access_token, res.data.refresh_token, flow);
                return;
            }
            saveWebSession(res.data);
            await showPortalView(res.data);
        };

        forms.forgot.onsubmit = async event => {
            event.preventDefault();
            clearStatus();
            const email = document.getElementById('forgot-email').value.trim();
            const res = await apiFetch('/auth/forgot-password', {
                method: 'POST',
                body: { email },
            });
            if (res.ok) {
                showStatus(res.data.message || 'Password reset email sent.', 'ok');
            } else {
                showStatus(res.data?.error || 'Could not send reset email.', 'error');
            }
        };

        const handledOAuth = await handleOAuthRedirectIfPresent();
        if (handledOAuth) return;

        if (urlLauncherFlow) {
            await startLauncherSignIn(urlLauncherFlow);
            return;
        }

        clearLauncherFlow();
        const existing = loadWebSession();
        if (existing?.access_token) {
            await showPortalView(existing);
        } else {
            showAuthView();
        }
    }

    init().catch(() => showStatus('Could not reach Wisc. Please try again.', 'error'));
})();
