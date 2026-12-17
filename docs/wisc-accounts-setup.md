# Wisc Accounts Backend Setup

This document explains how to wire the `wisc-web` serverless API (`/api/wisc/*`) to Supabase and Vercel.

## 1. Create Supabase Project & Run Migration

1. Create a free project on [Supabase](https://supabase.com).
2. Open **SQL Editor** in the Supabase dashboard and run [`001_wisc_accounts.sql`](../supabase/migrations/001_wisc_accounts.sql) for a new project.
3. Run [`002_wisc_texture_updates.sql`](../supabase/migrations/002_wisc_texture_updates.sql) before deploying or enabling uploads. For an existing Wisc database with the first migration applied, run only the second migration.
4. Run [`003_skin_wardrobe.sql`](../supabase/migrations/003_skin_wardrobe.sql) before deploying the cloud wardrobe API. It preserves existing skins, adds names, and enforces ten saved skins per account with atomic switching and replacement. This migration must precede the API deployment.
5. Run [`004_cape_wardrobe.sql`](../supabase/migrations/004_cape_wardrobe.sql) before deploying cape slots. It preserves existing capes, enforces ten saved capes independently of skins, and supports atomic cape activation, rename, and replacement.
6. Run [005_friends.sql](../supabase/migrations/005_friends.sql) before deploying the Friends API. Existing accounts need no backfill.
7. Apply [006_friends_live.sql](../supabase/migrations/006_friends_live.sql) before updating the API. It enables ordered batches and private Supabase Realtime notifications. Clients subscribe to their own account topic using the public project key and their current session. Notifications contain only a change hint or the typing friend's ID. Typing expires locally and is suppressed for Invisible senders. The launcher falls back to periodic sync if live updates are unavailable.

The launcher uses POST /api/wisc/friends with its Wisc bearer token and registered device ID. Only accepted friends can see presence or exchange messages. Presence expires after 90 seconds of inactivity. Invisible persists across devices. Messages are plain text stored in Postgres, accessible to the service operator. Removing or blocking a friend deletes the conversation for both users. Deleting an account also clears its messages and links.

Launcher wardrobe saves use `POST /api/wisc/wardrobe/skins`. It adds a saved skin
without equipping by default; `activate: true` equips it and `replace_id` explicitly
replaces an owned entry. The separate route prevents older API deployments from
interpreting an Add action as the legacy replace-current upload. Keep
`POST /api/wisc/textures` for older clients and cape uploads. Update the API after
applying migration 003; until then the launcher refuses incompatible wardrobe
saves rather than falling back to the old upload route. Cape saves use
`POST /api/wisc/wardrobe/capes` with the same activation and replacement options,
without a skin model. `GET /api/wisc/textures` advertises `wardrobe_version: 2`,
`skin_limit: 10`, and `cape_limit: 10`. Texture activation and rename routes accept
owned skins or capes.

## 2. Configure Supabase Authentication

1. Go to **Authentication → Providers → Email**:
   - Keep **Confirm email** disabled if you want instant frictionless signup (users can still verify/reset passwords via email).
2. Go to **Authentication → Providers → Google**:
   - Enable **Google** and add your Google OAuth Client ID and Client Secret from Google Cloud Console.
   - Add Supabase's callback URL (`https://<your-project-ref>.supabase.co/auth/v1/callback`) to Google Cloud Console's Authorized redirect URIs.
3. Go to **Authentication → URL Configuration**:
   - Set **Site URL** to your production origin (e.g. `https://wisc.example.com`).
   - Add Redirect URLs:
     - `https://<your-production-domain>/account`
     - `https://<your-production-domain>/account/reset`
     - `http://localhost:3000/account`
     - `http://localhost:3000/account/reset`

## 3. Configure Vercel Environment Variables

Copy `.env.example` values into your Vercel project settings (and `.env` locally if testing):

- `SITE_URL` — Public origin of `wisc-web` (e.g. `https://wisc.example.com`)
- `SUPABASE_URL` — Project URL (`https://<ref>.supabase.co`)
- `SUPABASE_ANON_KEY` — Project publishable key or legacy `anon` key
- `SUPABASE_SERVICE_ROLE_KEY` — Project secret key or legacy `service_role` key (server-only)
- `WISC_OAUTH_SECRET` — Random 64-char hex secret (`openssl rand -hex 32`)

Optional texture settings

- `SUPABASE_STORAGE_BUCKET` — Overrides the default `wisc-cosmetics` bucket in the same Supabase project.
- `WISC_SKIN_SIGNING_KEY` — 2048-bit RSA private key in PEM for signed Yggdrasil profiles. Escape newlines as `\n`.
- `WISC_SKIN_DOMAINS` — Comma-separated extra domains for `skinDomains`.

Generate a key for signed Yggdrasil profiles with this command.

```bash
openssl genpkey -algorithm RSA -pkeyopt rsa_keygen_bits:2048 -out wisc-skin.pem
```

## 4. Skin and Cape Storage (Supabase Storage)

In the project's **Storage** page, create a private bucket named `wisc-cosmetics`. Set a file size limit of 128 KB and allow the MIME type `image/png`. If you use a different bucket name, set `SUPABASE_STORAGE_BUCKET` to that name.

The server uses the existing `SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY` to access the bucket. The Wisc proxy serves registered public textures from the private bucket. Set `WISC_SKIN_SIGNING_KEY` when you want the Yggdrasil profile endpoint to publish signed texture properties.

Wisc accounts can upload PNGs from the launcher's **Skins** tab. Skins support 64×64 and legacy 64×32, with Classic and Slim models. Capes support 64×32 and 22×17. Accounts can save ten of each kind. New wardrobe uploads preserve saved items and equip only when requested; legacy uploads equip immediately while retaining earlier saved items.

## 5. Yggdrasil Endpoints (In-Game Skins)

The serverless API publishes read-only Yggdrasil routes for authlib-injector and compatible launchers:

- `GET /api/yggdrasil` — metadata, `skinDomains`, and `signaturePublickey`
- `GET /api/yggdrasil/sessionserver/session/minecraft/profile/<uuid>` — signed skin and cape property
- `GET /api/yggdrasil/textures/<key>` — serves public skin and cape PNGs from the private bucket

## 6. Keep Free-Tier Supabase Awake

For offline UUID servers, `GET /api/yggdrasil/user/profile/name/<username>` resolves a username (case insensitive) to the same signed public skin/cape profile. Banned and unknown accounts return 404. The signature retains the Wisc UUID.

Supabase free tier pauses after 7 days of zero requests. Set up a free uptime monitor (such as UptimeRobot or Better Stack) to `GET https://<your-domain>/api/wisc/health` once every few hours or daily.
