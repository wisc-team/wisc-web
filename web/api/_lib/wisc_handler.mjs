import { decryptJson, encryptJson, randomTokenHex, sha256Hex, verifyPkceS256 } from './crypto.mjs';
import {
    applyCorsAndSecurityHeaders,
    extractBearerToken,
    getClientIp,
    getRequestOrigin,
    readJsonBody,
    sendError,
    sendJson,
} from './http.mjs';
import { handleFriends } from './friends.mjs';
import { SupabaseApiError } from './supabase.mjs';
import { createSupabaseStorage } from './supabase_storage.mjs';
import {
    MAX_TEXTURE_BODY_BYTES,
    TEXTURE_ID_RE,
    buildTextureKey,
    decodeBase64Image,
    prepareTextureImage,
    serializeTexture,
    validateTextureKind,
} from './textures.mjs';
import {
    generateMcUuid,
    sanitizeDevice,
    serializeProfile,
    validateEmail,
    validatePassword,
    validateSkinModel,
    validateUsername,
} from './validation.mjs';

const USERNAME_CHANGE_COOLDOWN_MS = 30 * 24 * 60 * 60 * 1000;
const OAUTH_EXCHANGE_TTL_MS = 120 * 1000;

function extractRoute(req) {
    const url = new URL(req.url, 'http://localhost');
    const queryRoute = url.searchParams.get('route');
    if (queryRoute !== null) {
        return {
            route: '/' + String(queryRoute).replace(/^\/+/, '').replace(/\/+$/, ''),
            url,
        };
    }
    const stripped = url.pathname.replace(/^\/api\/wisc\/?/, '').replace(/\/+$/, '');
    return {
        route: '/' + stripped,
        url,
    };
}

function getOAuthSecret(env) {
    return env.WISC_OAUTH_SECRET || env.SUPABASE_SERVICE_ROLE_KEY || '';
}

async function enforceRateLimit(supabase, res, bucket, maxHits, windowSeconds) {
    try {
        const result = await supabase.checkRateLimit(bucket, maxHits, windowSeconds);
        if (!result.allowed) {
            res.setHeader('Retry-After', String(result.reset_in_seconds || 60));
            sendError(
                res,
                429,
                'RATE_LIMITED',
                `Too many requests. Try again in ${result.reset_in_seconds || 60}s.`,
            );
            return false;
        }
    } catch {
        // Do not block auth if rate-limit RPC fails transiently.
    }
    return true;
}

async function requireAuthenticatedUser(req, res, supabase) {
    const token = extractBearerToken(req);
    if (!token) {
        sendError(res, 401, 'UNAUTHORIZED', 'Missing Bearer access token.');
        return null;
    }
    try {
        const user = await supabase.getUser(token);
        if (!user || !user.id) {
            sendError(res, 401, 'INVALID_TOKEN', 'Session is invalid or expired.');
            return null;
        }
        return { token, user };
    } catch (err) {
        if (err instanceof SupabaseApiError && (err.status === 401 || err.status === 403)) {
            sendError(res, 401, 'INVALID_TOKEN', 'Session is invalid or expired.');
            return null;
        }
        throw err;
    }
}

async function checkDeviceAllowed(supabase, res, userId, deviceId) {
    if (!deviceId) return true;
    const device = await supabase.getDevice(userId, deviceId);
    if (device && device.revoked_at) {
        sendError(
            res,
            401,
            'DEVICE_REVOKED',
            'This device was signed out remotely. Please sign in again.',
        );
        return false;
    }
    return true;
}

function buildSessionResponse(authData, profile, email) {
    return {
        ok: true,
        access_token: authData.access_token,
        refresh_token: authData.refresh_token,
        expires_in: authData.expires_in ?? 3600,
        email: email || authData.user?.email || null,
        email_verified: Boolean(
            authData.user?.email_confirmed_at || authData.user?.confirmed_at,
        ),
        profile: serializeProfile(profile),
    };
}

function textureProfileResponse(row) {
    const profile = serializeProfile(row);
    return {
        profile,
        active_skin_id: profile.active_skin_id,
        active_cape_id: profile.active_cosmetics.cape_id || null,
    };
}

function mapAuthError(err) {
    const msg = String(err?.message || '').toLowerCase();
    if (err.status === 400 && (msg.includes('invalid login') || msg.includes('invalid credentials'))) {
        return { status: 401, code: 'INVALID_CREDENTIALS', message: 'Invalid username/email or password.' };
    }
    if (msg.includes('email not confirmed')) {
        return {
            status: 403,
            code: 'EMAIL_NOT_CONFIRMED',
            message: 'Please confirm your email address before signing in.',
        };
    }
    if (msg.includes('already registered') || msg.includes('already exists')) {
        return {
            status: 409,
            code: 'EMAIL_TAKEN',
            message: 'An account with that email already exists.',
        };
    }
    if (err.status >= 500) {
        return {
            status: 503,
            code: 'UPSTREAM_UNAVAILABLE',
            message: 'Account service is temporarily unavailable.',
        };
    }
    return { status: err.status || 400, code: err.code || 'AUTH_ERROR', message: err.message };
}

export function createWiscHandler({
    supabase,
    env = process.env,
    storage = createSupabaseStorage({ env }),
} = {}) {
    async function removeStoredTextures(keys) {
        try {
            await storage.deleteObjects(keys);
        } catch {
            // Retired textures are already unavailable through the proxy.
        }
    }

    return async function handleWiscRequest(req, res) {
        applyCorsAndSecurityHeaders(req, res, env);

        if (req.method === 'OPTIONS') {
            res.statusCode = 204;
            return res.end();
        }

        const { route, url } = extractRoute(req);
        const head = req.method === 'HEAD';
        const ip = getClientIp(req);

        try {
            if (!supabase || !supabase.isConfigured()) {
                return sendError(
                    res,
                    503,
                    'BACKEND_NOT_CONFIGURED',
                    'Wisc account backend environment variables are not configured.',
                );
            }

            // 1. Health & Config
            if (route === '/health' && (req.method === 'GET' || head)) {
                await supabase.ping();
                return sendJson(
                    res,
                    200,
                    { ok: true, service: 'wisc-accounts', timestamp: new Date().toISOString() },
                    head,
                );
            }

            if (route === '/auth/config' && (req.method === 'GET' || head)) {
                return sendJson(
                    res,
                    200,
                    {
                        ok: true,
                        google_enabled: true,
                        username_pattern: '^[A-Za-z0-9_]{3,16}$',
                        min_password_length: 8,
                    },
                    head,
                );
            }

            // 2. Username Availability
            if (route === '/availability' && req.method === 'GET') {
                if (!(await enforceRateLimit(supabase, res, `avail:${ip}`, 40, 60))) return;
                const check = validateUsername(url.searchParams.get('username') || '');
                if (!check.valid) {
                    return sendJson(res, 200, { ok: true, valid: false, available: false, reason: check.reason });
                }
                const existing = await supabase.getProfileByUsername(check.username);
                return sendJson(res, 200, {
                    ok: true,
                    valid: true,
                    available: !existing,
                    reason: existing ? 'That username is already taken.' : null,
                });
            }

            // 3. Google OAuth URL
            if (route === '/auth/google/url' && req.method === 'GET') {
                const origin = getRequestOrigin(req, env);
                const redirectTo = `${origin}/account`;
                return sendJson(res, 200, {
                    ok: true,
                    url: supabase.googleAuthorizeUrl(redirectTo),
                });
            }

            // Read JSON body for write endpoints
            let body = {};
            if (['POST', 'PATCH', 'DELETE'].includes(req.method)) {
                try {
                    body = await readJsonBody(req, {
                        maxBytes: (route === '/textures' || route === '/wardrobe/skins' || route === '/wardrobe/capes') ? MAX_TEXTURE_BODY_BYTES : undefined,
                    });
                } catch (err) {
                    return sendError(
                        res,
                        err.statusCode || 400,
                        'INVALID_JSON',
                        err.message || 'Invalid JSON request body.',
                    );
                }
            }

            if (route === '/friends' && req.method === 'POST') {
                const auth = await requireAuthenticatedUser(req, res, supabase);
                if (!auth) return;
                const { deviceId } = sanitizeDevice(req.headers);
                return await handleFriends(res, supabase, auth.user.id, deviceId, body, env);
            }

            // 4. Register (Email + Password + Username)
            if (route === '/auth/register' && req.method === 'POST') {
                if (!(await enforceRateLimit(supabase, res, `reg:${ip}`, 8, 600))) return;

                const emailCheck = validateEmail(body.email);
                if (!emailCheck.valid) return sendError(res, 400, 'INVALID_EMAIL', emailCheck.reason);

                const passCheck = validatePassword(body.password);
                if (!passCheck.valid) return sendError(res, 400, 'INVALID_PASSWORD', passCheck.reason);

                const userCheck = validateUsername(body.username);
                if (!userCheck.valid) return sendError(res, 400, 'INVALID_USERNAME', userCheck.reason);

                const modelCheck = validateSkinModel(body.skin_model);
                if (!modelCheck.valid) return sendError(res, 400, 'INVALID_SKIN_MODEL', modelCheck.reason);

                const existing = await supabase.getProfileByUsername(userCheck.username);
                if (existing) {
                    return sendError(res, 409, 'USERNAME_TAKEN', 'That username is already taken.');
                }

                let authData;
                try {
                    authData = await supabase.signUp(emailCheck.email, passCheck.password);
                } catch (err) {
                    const mapped = mapAuthError(err);
                    return sendError(res, mapped.status, mapped.code, mapped.message);
                }

                const authUser = authData?.user || authData;
                if (!authUser?.id) {
                    return sendError(res, 502, 'SIGNUP_FAILED', 'Account registration failed.');
                }

                // Supabase may return an obfuscated user with empty identities if email exists & confirm email is enabled.
                if (Array.isArray(authUser.identities) && authUser.identities.length === 0) {
                    return sendError(res, 409, 'EMAIL_TAKEN', 'An account with that email already exists.');
                }

                let profile;
                try {
                    profile = await supabase.insertProfile({
                        id: authUser.id,
                        username: userCheck.username,
                        mc_uuid: generateMcUuid(),
                        skin_model: modelCheck.model,
                    });
                } catch (err) {
                    // Roll back orphaned auth user on username race condition
                    try {
                        await supabase.adminDeleteUser(authUser.id);
                    } catch {
                        // ignore rollback error
                    }
                    if (err instanceof SupabaseApiError && err.status === 409) {
                        return sendError(res, 409, 'USERNAME_TAKEN', 'That username is already taken.');
                    }
                    throw err;
                }

                const device = sanitizeDevice(req.headers, body);
                if (device.deviceId) {
                    await supabase.upsertDevice({ userId: authUser.id, ...device });
                }

                if (!authData.access_token) {
                    return sendJson(res, 202, {
                        ok: true,
                        requires_email_verification: true,
                        email: emailCheck.email,
                        profile: serializeProfile(profile),
                        message: 'Account created. Check your email to confirm before signing in.',
                    });
                }

                return sendJson(res, 201, buildSessionResponse(authData, profile, emailCheck.email));
            }

            // 5. Login (Email or @Username + Password)
            if (route === '/auth/login' && req.method === 'POST') {
                if (!(await enforceRateLimit(supabase, res, `login:${ip}`, 15, 300))) return;

                const rawIdentifier = String(body.identifier ?? body.email ?? body.username ?? '').trim();
                const password = typeof body.password === 'string' ? body.password : '';
                if (!rawIdentifier || !password) {
                    return sendError(
                        res,
                        400,
                        'INVALID_CREDENTIALS',
                        'Username/email and password are required.',
                    );
                }

                let loginEmail = rawIdentifier;
                let prefetchedProfile = null;
                if (!rawIdentifier.includes('@')) {
                    const userCheck = validateUsername(rawIdentifier.replace(/^@/, ''));
                    if (!userCheck.valid) {
                        return sendError(res, 401, 'INVALID_CREDENTIALS', 'Invalid username/email or password.');
                    }
                    prefetchedProfile = await supabase.getProfileByUsername(userCheck.username);
                    if (!prefetchedProfile) {
                        return sendError(res, 401, 'INVALID_CREDENTIALS', 'Invalid username/email or password.');
                    }
                    const adminUser = await supabase.adminGetUser(prefetchedProfile.id);
                    if (!adminUser?.email) {
                        return sendError(res, 401, 'INVALID_CREDENTIALS', 'Invalid username/email or password.');
                    }
                    loginEmail = adminUser.email;
                } else {
                    const emailCheck = validateEmail(rawIdentifier);
                    if (!emailCheck.valid) {
                        return sendError(res, 401, 'INVALID_CREDENTIALS', 'Invalid username/email or password.');
                    }
                    loginEmail = emailCheck.email;
                }

                let authData;
                try {
                    authData = await supabase.signInWithPassword(loginEmail, password);
                } catch (err) {
                    const mapped = mapAuthError(err);
                    return sendError(res, mapped.status, mapped.code, mapped.message);
                }

                const userId = authData?.user?.id;
                if (!userId || !authData.access_token) {
                    return sendError(res, 401, 'INVALID_CREDENTIALS', 'Invalid username/email or password.');
                }

                const profile = prefetchedProfile || (await supabase.getProfileById(userId));
                if (!profile) {
                    return sendError(
                        res,
                        404,
                        'PROFILE_NOT_FOUND',
                        'Account profile setup is incomplete. Choose a username on the web portal.',
                    );
                }
                if (profile.is_banned) {
                    return sendError(
                        res,
                        403,
                        'ACCOUNT_BANNED',
                        profile.ban_reason || 'This Wisc account has been suspended.',
                    );
                }

                const device = sanitizeDevice(req.headers, body);
                if (device.deviceId) {
                    await supabase.upsertDevice({ userId, ...device });
                }

                return sendJson(res, 200, buildSessionResponse(authData, profile, loginEmail));
            }

            // 6. Refresh Session (Multi-PC safe)
            if (route === '/auth/refresh' && req.method === 'POST') {
                if (!(await enforceRateLimit(supabase, res, `refresh:${ip}`, 30, 300))) return;
                const refreshToken = typeof body.refresh_token === 'string' ? body.refresh_token.trim() : '';
                if (!refreshToken) {
                    return sendError(res, 400, 'INVALID_REFRESH_TOKEN', 'refresh_token is required.');
                }

                let authData;
                try {
                    authData = await supabase.refreshToken(refreshToken);
                } catch (err) {
                    const mapped = mapAuthError(err);
                    return sendError(res, 401, 'INVALID_REFRESH_TOKEN', mapped.message);
                }

                const userId = authData?.user?.id;
                if (!userId || !authData.access_token) {
                    return sendError(res, 401, 'INVALID_REFRESH_TOKEN', 'Session expired. Please sign in again.');
                }

                const device = sanitizeDevice(req.headers, body);
                if (!(await checkDeviceAllowed(supabase, res, userId, device.deviceId))) return;

                const profile = await supabase.getProfileById(userId);
                if (profile?.is_banned) {
                    return sendError(
                        res,
                        403,
                        'ACCOUNT_BANNED',
                        profile.ban_reason || 'This Wisc account has been suspended.',
                    );
                }

                if (device.deviceId && profile) {
                    await supabase.upsertDevice({ userId, ...device });
                }

                return sendJson(res, 200, buildSessionResponse(authData, profile, authData.user?.email));
            }

            // 7. Logout
            if (route === '/auth/logout' && req.method === 'POST') {
                const token = extractBearerToken(req);
                const device = sanitizeDevice(req.headers, body);
                if (token) {
                    try {
                        const user = await supabase.getUser(token);
                        if (user?.id && device.deviceId) {
                            await supabase.revokeDeviceByClientId(user.id, device.deviceId);
                        }
                    } catch {
                        // Best-effort device revoke
                    }
                    try {
                        await supabase.signOut(token);
                    } catch {
                        // Best-effort upstream sign-out
                    }
                }
                return sendJson(res, 200, { ok: true });
            }

            // 8. Forgot Password (Email Reset Link)
            if (route === '/auth/forgot-password' && req.method === 'POST') {
                if (!(await enforceRateLimit(supabase, res, `forgot:${ip}`, 5, 600))) return;
                const emailCheck = validateEmail(body.email);
                if (!emailCheck.valid) return sendError(res, 400, 'INVALID_EMAIL', emailCheck.reason);

                const origin = getRequestOrigin(req, env);
                try {
                    await supabase.recoverPassword(emailCheck.email, `${origin}/account/reset`);
                } catch {
                    // Never leak whether an email exists.
                }
                return sendJson(res, 200, {
                    ok: true,
                    message: 'If an account exists for that email, a password reset link has been sent.',
                });
            }

            // 9. Reset Password (Complete Recovery)
            if (route === '/auth/reset-password' && req.method === 'POST') {
                if (!(await enforceRateLimit(supabase, res, `reset:${ip}`, 10, 600))) return;
                const passCheck = validatePassword(body.new_password);
                if (!passCheck.valid) return sendError(res, 400, 'INVALID_PASSWORD', passCheck.reason);

                let recoveryToken = extractBearerToken(req) || (typeof body.access_token === 'string' ? body.access_token.trim() : '');
                if (!recoveryToken && typeof body.token_hash === 'string' && body.token_hash.trim()) {
                    try {
                        const verified = await supabase.verifyRecoveryToken(body.token_hash.trim());
                        recoveryToken = verified?.access_token || '';
                    } catch {
                        return sendError(res, 401, 'INVALID_RECOVERY_TOKEN', 'Reset link is invalid or expired.');
                    }
                }
                if (!recoveryToken) {
                    return sendError(res, 401, 'INVALID_RECOVERY_TOKEN', 'Missing recovery token.');
                }

                try {
                    await supabase.updatePassword(recoveryToken, passCheck.password);
                } catch (err) {
                    return sendError(res, 400, 'RESET_FAILED', err.message || 'Could not update password.');
                }
                return sendJson(res, 200, { ok: true, message: 'Password updated successfully.' });
            }

            // 10. Claim Username (for new Google OAuth users)
            if (route === '/profile/claim-username' && req.method === 'POST') {
                const auth = await requireAuthenticatedUser(req, res, supabase);
                if (!auth) return;

                const existingProfile = await supabase.getProfileById(auth.user.id);
                if (existingProfile) {
                    return sendError(res, 409, 'PROFILE_EXISTS', 'Username is already set for this account.');
                }

                const userCheck = validateUsername(body.username);
                if (!userCheck.valid) return sendError(res, 400, 'INVALID_USERNAME', userCheck.reason);

                const modelCheck = validateSkinModel(body.skin_model);
                if (!modelCheck.valid) return sendError(res, 400, 'INVALID_SKIN_MODEL', modelCheck.reason);

                const taken = await supabase.getProfileByUsername(userCheck.username);
                if (taken) {
                    return sendError(res, 409, 'USERNAME_TAKEN', 'That username is already taken.');
                }

                let profile;
                try {
                    profile = await supabase.insertProfile({
                        id: auth.user.id,
                        username: userCheck.username,
                        mc_uuid: generateMcUuid(),
                        skin_model: modelCheck.model,
                    });
                } catch (err) {
                    if (err instanceof SupabaseApiError && err.status === 409) {
                        return sendError(res, 409, 'USERNAME_TAKEN', 'That username is already taken.');
                    }
                    throw err;
                }

                return sendJson(res, 201, { ok: true, profile: serializeProfile(profile) });
            }

            // 11. Desktop Google OAuth Handoff (Browser -> Single-Use Code)
            if (route === '/auth/launcher-handoff' && req.method === 'POST') {
                const auth = await requireAuthenticatedUser(req, res, supabase);
                if (!auth) return;

                const refreshToken = typeof body.refresh_token === 'string' ? body.refresh_token.trim() : '';
                const state = typeof body.state === 'string' ? body.state.trim() : '';
                const codeChallenge = typeof body.code_challenge === 'string' ? body.code_challenge.trim() : '';
                if (!refreshToken || state.length < 16 || codeChallenge.length < 32) {
                    return sendError(res, 400, 'INVALID_HANDOFF_REQUEST', 'Missing OAuth handoff parameters.');
                }

                const profile = await supabase.getProfileById(auth.user.id);
                if (!profile) {
                    return sendError(res, 404, 'PROFILE_NOT_FOUND', 'Pick a Wisc username before continuing.');
                }
                if (profile.is_banned) {
                    return sendError(res, 403, 'ACCOUNT_BANNED', profile.ban_reason || 'Account suspended.');
                }

                const code = randomTokenHex(24);
                const secret = getOAuthSecret(env);
                const encryptedTokens = encryptJson(
                    {
                        access_token: auth.token,
                        refresh_token: refreshToken,
                        email: auth.user.email || null,
                    },
                    secret,
                );

                await supabase.insertExchangeCode({
                    code_hash: sha256Hex(code),
                    user_id: auth.user.id,
                    state,
                    code_challenge: codeChallenge,
                    encrypted_tokens: encryptedTokens,
                    expires_at: new Date(Date.now() + OAUTH_EXCHANGE_TTL_MS).toISOString(),
                });

                return sendJson(res, 200, { ok: true, code, state });
            }

            // 12. Desktop Google OAuth Code Exchange (Launcher -> Tokens + Profile)
            if (route === '/auth/exchange' && req.method === 'POST') {
                if (!(await enforceRateLimit(supabase, res, `exchange:${ip}`, 20, 300))) return;

                const code = typeof body.code === 'string' ? body.code.trim() : '';
                const codeVerifier = typeof body.code_verifier === 'string' ? body.code_verifier.trim() : '';
                const expectedState = typeof body.state === 'string' ? body.state.trim() : '';
                if (!code || !codeVerifier) {
                    return sendError(res, 400, 'INVALID_EXCHANGE', 'code and code_verifier are required.');
                }

                const row = await supabase.consumeExchangeCode(sha256Hex(code));
                if (!row) {
                    return sendError(res, 401, 'EXCHANGE_EXPIRED', 'Login code is invalid or expired.');
                }
                if (expectedState && row.state !== expectedState) {
                    return sendError(res, 401, 'INVALID_STATE', 'OAuth state mismatch.');
                }
                if (!verifyPkceS256(codeVerifier, row.code_challenge)) {
                    return sendError(res, 401, 'INVALID_PKCE', 'PKCE verification failed.');
                }

                const tokens = decryptJson(row.encrypted_tokens, getOAuthSecret(env));
                const profile = await supabase.getProfileById(row.user_id);
                if (!profile) {
                    return sendError(res, 404, 'PROFILE_NOT_FOUND', 'Username setup is incomplete.');
                }
                if (profile.is_banned) {
                    return sendError(res, 403, 'ACCOUNT_BANNED', profile.ban_reason || 'Account suspended.');
                }

                const device = sanitizeDevice(req.headers, body);
                if (device.deviceId) {
                    await supabase.upsertDevice({ userId: row.user_id, ...device });
                }

                return sendJson(res, 200, {
                    ok: true,
                    access_token: tokens.access_token,
                    refresh_token: tokens.refresh_token,
                    expires_in: 3600,
                    email: tokens.email || null,
                    email_verified: true,
                    profile: serializeProfile(profile),
                });
            }

            // 13. Current Profile (/me)
            if (route === '/me') {
                const auth = await requireAuthenticatedUser(req, res, supabase);
                if (!auth) return;

                const device = sanitizeDevice(req.headers, body);
                if (!(await checkDeviceAllowed(supabase, res, auth.user.id, device.deviceId))) return;

                const profile = await supabase.getProfileById(auth.user.id);

                if (req.method === 'GET') {
                    if (!profile) {
                        return sendError(res, 404, 'PROFILE_NOT_FOUND', 'Username setup required.', {
                            email: auth.user.email || null,
                        });
                    }
                    if (profile.is_banned) {
                        return sendError(res, 403, 'ACCOUNT_BANNED', profile.ban_reason || 'Account suspended.');
                    }
                    return sendJson(res, 200, {
                        ok: true,
                        email: auth.user.email || null,
                        email_verified: Boolean(auth.user.email_confirmed_at || auth.user.confirmed_at),
                        profile: serializeProfile(profile),
                    });
                }

                if (req.method === 'PATCH') {
                    if (!profile) {
                        return sendError(res, 404, 'PROFILE_NOT_FOUND', 'Username setup required.');
                    }
                    if (profile.is_banned) {
                        return sendError(res, 403, 'ACCOUNT_BANNED', profile.ban_reason || 'Account suspended.');
                    }

                    const patch = {};
                    if (body.skin_model !== undefined) {
                        const modelCheck = validateSkinModel(body.skin_model);
                        if (!modelCheck.valid) {
                            return sendError(res, 400, 'INVALID_SKIN_MODEL', modelCheck.reason);
                        }
                        patch.skin_model = modelCheck.model;
                    }

                    if (body.active_skin_id !== undefined) {
                        if (body.active_skin_id === null) {
                            patch.active_skin_id = null;
                        } else {
                            const textureId = String(body.active_skin_id || '').trim().toLowerCase();
                            if (!TEXTURE_ID_RE.test(textureId)) {
                                return sendError(res, 400, 'INVALID_TEXTURE_ID', 'Valid active_skin_id is required.');
                            }
                            const owned = await supabase.getOwnedSkin(profile.id, textureId);
                            if (!owned) {
                                return sendError(res, 404, 'TEXTURE_NOT_FOUND', 'Skin texture not found.');
                            }
                            patch.active_skin_id = owned.id;
                            if (patch.skin_model === undefined && owned.model) patch.skin_model = owned.model;
                        }
                    }

                    if (body.username !== undefined) {
                        const userCheck = validateUsername(body.username);
                        if (!userCheck.valid) {
                            return sendError(res, 400, 'INVALID_USERNAME', userCheck.reason);
                        }
                        if (userCheck.username !== profile.username) {
                            if (
                                userCheck.username.toLowerCase() !== profile.username.toLowerCase() &&
                                profile.username_changed_at
                            ) {
                                const elapsed = Date.now() - Date.parse(profile.username_changed_at);
                                if (Number.isFinite(elapsed) && elapsed < USERNAME_CHANGE_COOLDOWN_MS) {
                                    const daysLeft = Math.ceil((USERNAME_CHANGE_COOLDOWN_MS - elapsed) / (24 * 60 * 60 * 1000));
                                    return sendError(
                                        res,
                                        429,
                                        'USERNAME_COOLDOWN',
                                        `You can change your username again in ${daysLeft} day(s).`,
                                    );
                                }
                            }
                            if (userCheck.username.toLowerCase() !== profile.username.toLowerCase()) {
                                const taken = await supabase.getProfileByUsername(userCheck.username);
                                if (taken && taken.id !== profile.id) {
                                    return sendError(res, 409, 'USERNAME_TAKEN', 'That username is already taken.');
                                }
                                patch.username_changed_at = new Date().toISOString();
                            }
                            patch.username = userCheck.username;
                        }
                    }

                    if (Object.keys(patch).length === 0) {
                        return sendJson(res, 200, { ok: true, profile: serializeProfile(profile) });
                    }

                    let updated;
                    try {
                        updated = await supabase.updateProfile(profile.id, patch);
                    } catch (err) {
                        if (patch.active_skin_id && err instanceof SupabaseApiError && err.code === '23503') {
                            return sendError(res, 404, 'TEXTURE_NOT_FOUND', 'Skin texture not found.');
                        }
                        throw err;
                    }
                    return sendJson(res, 200, { ok: true, profile: serializeProfile(updated) });
                }

                if (req.method === 'DELETE') {
                    if (body.confirm !== 'DELETE') {
                        return sendError(
                            res,
                            400,
                            'CONFIRMATION_REQUIRED',
                            'Send {"confirm": "DELETE"} to permanently delete your account.',
                        );
                    }
                    if (typeof body.password === 'string' && body.password && auth.user.email) {
                        try {
                            await supabase.signInWithPassword(auth.user.email, body.password);
                        } catch {
                            return sendError(res, 401, 'INVALID_PASSWORD', 'Current password is incorrect.');
                        }
                    }

                    const keys = await supabase.listUserTextureKeys(auth.user.id);
                    await supabase.adminDeleteUser(auth.user.id);
                    await removeStoredTextures(keys);
                    return sendJson(res, 200, { ok: true, deleted: true });
                }
            }

            // 14. Multi-PC Devices
            if (route === '/devices' && req.method === 'GET') {
                const auth = await requireAuthenticatedUser(req, res, supabase);
                if (!auth) return;
                const currentDevice = sanitizeDevice(req.headers, {});
                const devices = await supabase.listDevices(auth.user.id);
                return sendJson(res, 200, {
                    ok: true,
                    devices: devices.map(item => ({
                        id: item.id,
                        device_name: item.device_name,
                        platform: item.platform,
                        last_seen_at: item.last_seen_at,
                        created_at: item.created_at,
                        revoked_at: item.revoked_at,
                        is_current: Boolean(currentDevice.deviceId && item.device_id === currentDevice.deviceId),
                    })),
                });
            }

            if (route.startsWith('/devices/') && req.method === 'DELETE') {
                const auth = await requireAuthenticatedUser(req, res, supabase);
                if (!auth) return;
                const deviceRowId = route.slice('/devices/'.length).trim();
                if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(deviceRowId)) {
                    return sendError(res, 400, 'INVALID_DEVICE_ID', 'Valid device ID is required.');
                }
                const revoked = await supabase.revokeDeviceById(auth.user.id, deviceRowId);
                if (!revoked) {
                    return sendError(res, 404, 'DEVICE_NOT_FOUND', 'Device session not found.');
                }
                return sendJson(res, 200, { ok: true, revoked_id: deviceRowId });
            }

            // 15. Custom Skins & Capes
            const deletingTexture = route.startsWith('/textures/') && req.method === 'DELETE';
            const skinAction = route.match(/^\/textures\/([0-9a-f-]+)(\/activate)?$/i);
            const managingSkin = skinAction && ((req.method === 'POST' && skinAction[2])
                || (req.method === 'PATCH' && !skinAction[2]));
            const savingWardrobeSkin = route === '/wardrobe/skins';
            const savingWardrobeCape = route === '/wardrobe/capes';
            if (route === '/textures' || savingWardrobeSkin || savingWardrobeCape || deletingTexture || managingSkin) {
                const auth = await requireAuthenticatedUser(req, res, supabase);
                if (!auth) return;
                const device = sanitizeDevice(req.headers, {});
                if (!(await checkDeviceAllowed(supabase, res, auth.user.id, device.deviceId))) return;

                const profile = req.method === 'GET'
                    ? await supabase.getTextureProfile(auth.user.id)
                    : await supabase.getProfileById(auth.user.id);
                if (!profile) {
                    return sendError(res, 404, 'PROFILE_NOT_FOUND', 'Username setup required.');
                }
                if (profile.is_banned) {
                    return sendError(res, 403, 'ACCOUNT_BANNED', profile.ban_reason || 'Account suspended.');
                }

                if (req.method === 'GET') {
                    const origin = getRequestOrigin(req, env);
                    return sendJson(res, 200, {
                        ok: true,
                        ...textureProfileResponse(profile),
                        textures: profile.textures.map(row => serializeTexture(row, origin)),
                        skin_limit: 10,
                        cape_limit: 10,
                        wardrobe_version: 2,
                    });
                }

                if (managingSkin) {
                    const id = skinAction[1].toLowerCase();
                    if (!TEXTURE_ID_RE.test(id)) return sendError(res, 400, 'INVALID_TEXTURE_ID', 'Valid skin ID required.');
                    const action = skinAction[2] ? 'activate' : 'rename';
                    const name = typeof body.name === 'string' ? body.name.trim() : '';
                    if (action === 'rename' && (!name || name.length > 32)) {
                        return sendError(res, 400, 'INVALID_SKIN_NAME', 'Use 1–32 characters for the skin name.');
                    }
                    const result = await supabase.manageTexture(auth.user.id, id, action, name || null);
                    if (!result) return sendError(res, 404, 'TEXTURE_NOT_FOUND', 'Saved item not found.');
                    return sendJson(res, 200, { ok: true, ...textureProfileResponse(result.profile),
                        texture: serializeTexture(result.texture, getRequestOrigin(req, env)) });
                }

                if (deletingTexture) {
                    const textureId = route.slice('/textures/'.length).toLowerCase();
                    if (!TEXTURE_ID_RE.test(textureId)) {
                        return sendError(res, 400, 'INVALID_TEXTURE_ID', 'Valid texture ID is required.');
                    }
                    const result = await supabase.removeTexture(auth.user.id, textureId);
                    if (!result) {
                        return sendError(res, 404, 'TEXTURE_NOT_FOUND', 'Texture not found.');
                    }
                    await removeStoredTextures(result.retired_keys);
                    return sendJson(res, 200, { ok: true, deleted_id: textureId });
                }

                if (req.method !== 'POST') {
                    return sendError(res, 405, 'METHOD_NOT_ALLOWED', 'Use GET or POST.');
                }

                if (!(await enforceRateLimit(supabase, res, `texture:${auth.user.id}`, 10, 300))) return;

                const kindCheck = validateTextureKind(body.kind);
                if (!kindCheck.valid) return sendError(res, 400, 'INVALID_TEXTURE_KIND', kindCheck.reason);
                if (savingWardrobeSkin && kindCheck.kind !== 'skin') {
                    return sendError(res, 400, 'INVALID_TEXTURE_KIND', 'Use the cape wardrobe endpoint for capes.');
                }
                if (savingWardrobeCape && kindCheck.kind !== 'cape') {
                    return sendError(res, 400, 'INVALID_TEXTURE_KIND', 'Use the skin wardrobe endpoint for skins.');
                }

                const name = typeof body.name === 'string' ? body.name.trim() : kindCheck.kind === 'skin' ? 'Skin' : 'Cape';
                if (!name || name.length > 32) return sendError(res, 400, 'INVALID_SKIN_NAME', 'Use 1–32 characters for the skin name.');
                if (body.activate !== undefined && typeof body.activate !== 'boolean') {
                    return sendError(res, 400, 'INVALID_ACTIVATE', 'activate must be a boolean.');
                }
                const replaceId = body.replace_id ?? null;
                if (replaceId !== null && (typeof replaceId !== 'string' || !TEXTURE_ID_RE.test(replaceId))) {
                    return sendError(res, 400, 'INVALID_TEXTURE_ID', 'Valid replacement ID required.');
                }

                let model = null;
                if (kindCheck.kind === 'skin') {
                    const modelCheck = validateSkinModel(body.model ?? profile.skin_model);
                    if (!modelCheck.valid) return sendError(res, 400, 'INVALID_SKIN_MODEL', modelCheck.reason);
                    model = modelCheck.model;
                }

                const image = decodeBase64Image(body.image);
                if (!image.valid) return sendError(res, 400, 'INVALID_TEXTURE_IMAGE', image.reason);

                const imageCheck = await prepareTextureImage(kindCheck.kind, image.bytes);
                if (!imageCheck.valid) return sendError(res, 400, 'INVALID_TEXTURE_IMAGE', imageCheck.reason);

                const { id, sha256, key } = buildTextureKey(auth.user.id, kindCheck.kind, imageCheck.bytes);
                let uploaded;
                try {
                    uploaded = await storage.putObject(key, imageCheck.bytes, 'image/png');
                } catch {
                    return sendError(res, 502, 'TEXTURE_UPLOAD_FAILED', 'Could not store the texture. Try again.');
                }
                if (!uploaded) {
                    return sendError(res, 503, 'TEXTURE_STORAGE_NOT_CONFIGURED', 'Texture storage is not configured on this server.');
                }

                let result;
                try {
                    const row = {
                        id,
                        user_id: auth.user.id,
                        kind: kindCheck.kind,
                        model,
                        r2_key: key,
                        sha256,
                        byte_size: imageCheck.bytes.length,
                    };
                    result = kindCheck.kind === 'skin'
                        ? await supabase.saveSkin({ ...row, name,
                            activate: body.activate ?? !savingWardrobeSkin, replace_id: replaceId })
                        : await supabase.saveCape({ ...row, name,
                            activate: body.activate ?? !savingWardrobeCape, replace_id: replaceId });
                } catch (err) {
                    // A transport error can arrive after PostgreSQL committed the upload.
                    if (err instanceof SupabaseApiError && err.status >= 400 && err.status < 500) {
                        await removeStoredTextures([key]);
                    }
                    return sendError(res, 502, 'TEXTURE_SAVE_FAILED', 'Could not save the texture record.');
                }

                if (result?.error) {
                    await removeStoredTextures([key]);
                    if (result.error === 'WARDROBE_FULL') {
                        return sendJson(res, 409, { ok: false, code: 'WARDROBE_FULL', error: `Your wardrobe has 10 ${kindCheck.kind}s. Replace or delete one.`, used: 10, limit: 10 });
                    }
                    return sendError(res, 404, 'TEXTURE_NOT_FOUND', 'Skin not found.');
                }

                if (result === null) {
                    await removeStoredTextures([key]);
                    return sendError(res, 502, 'TEXTURE_SAVE_FAILED', 'Could not apply the texture.');
                }
                if (!result?.profile || !result.texture) {
                    return sendError(res, 502, 'TEXTURE_SAVE_FAILED', 'Could not confirm the texture upload. Refresh to check.');
                }
                await removeStoredTextures(result.retired_keys);

                return sendJson(res, 201, {
                    ok: true,
                    ...textureProfileResponse(result.profile),
                    texture: serializeTexture(result.texture, getRequestOrigin(req, env)),
                });
            }

            return sendError(res, 404, 'NOT_FOUND', `Unknown endpoint: ${route}`);
        } catch (err) {
            if (err instanceof SupabaseApiError) {
                return sendError(res, err.status || 502, err.code || 'UPSTREAM_ERROR', err.message);
            }
            return sendError(res, 500, 'INTERNAL_ERROR', 'Unexpected server error.');
        }
    };
}
