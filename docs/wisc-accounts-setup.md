# Wisc Accounts Backend Setup

This document explains how to wire the `wisc-web` serverless API (`/api/wisc/*`) to Supabase and Vercel.

## 1. Create Supabase Project & Run Migration

1. Create a free project on [Supabase](https://supabase.com).
2. Open **SQL Editor** in the Supabase dashboard and run [`supabase/migrations/001_wisc_accounts.sql`](../supabase/migrations/001_wisc_accounts.sql).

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
- `SUPABASE_ANON_KEY` — Project `anon` public key
- `SUPABASE_SERVICE_ROLE_KEY` — Project `service_role` secret key (server-only)
- `WISC_OAUTH_SECRET` — Random 64-char hex secret (`openssl rand -hex 32`)

## 4. Keep Free-Tier Supabase Awake

Supabase free tier pauses after 7 days of zero requests. Set up a free uptime monitor (such as UptimeRobot or Better Stack) to `GET https://<your-domain>/api/wisc/health` once every few hours or daily.
