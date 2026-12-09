# Wisc Accounts Backend Setup

This document explains how to wire the `wisc-web` serverless API (`/api/wisc/*`) to Supabase and Vercel.

## 1. Create Supabase Project & Run Migration

1. Create a free project on [Supabase](https://supabase.com).
2. Open **SQL Editor** in the Supabase dashboard and run [`001_wisc_accounts.sql`](../supabase/migrations/001_wisc_accounts.sql) for a new project.
3. Run [`002_wisc_texture_updates.sql`](../supabase/migrations/002_wisc_texture_updates.sql) before deploying or enabling uploads. For an existing Wisc database with the first migration applied, run only the second migration.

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

Wisc accounts can upload PNGs from the launcher's **Skins** tab. Skins support 64×64 and legacy 64×32, with Classic and Slim models. Capes support 64×32 and 22×17. Uploading a texture replaces the current one of the same kind.

## 5. Yggdrasil Endpoints (In-Game Skins)

The serverless API publishes read-only Yggdrasil routes for authlib-injector and compatible launchers:

- `GET /api/yggdrasil` — metadata, `skinDomains`, and `signaturePublickey`
- `GET /api/yggdrasil/sessionserver/session/minecraft/profile/<uuid>` — signed skin and cape property
- `GET /api/yggdrasil/textures/<key>` — serves public skin and cape PNGs from the private bucket

## 6. Keep Free-Tier Supabase Awake

Supabase free tier pauses after 7 days of zero requests. Set up a free uptime monitor (such as UptimeRobot or Better Stack) to `GET https://<your-domain>/api/wisc/health` once every few hours or daily.
