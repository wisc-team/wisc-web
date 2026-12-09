-- Wisc Accounts Core Schema (Phase 1 + Future-Ready Cosmetics/Sync Hooks)
-- Target: Supabase PostgreSQL 15+

create extension if not exists pgcrypto;

-- ---------------------------------------------------------------------------
-- 1. User Profiles (1-to-1 with auth.users)
-- ---------------------------------------------------------------------------
create table if not exists public.profiles (
    id uuid primary key references auth.users(id) on delete cascade,
    username text not null,
    username_lower text generated always as (lower(username)) stored unique,
    mc_uuid char(32) not null unique,
    skin_model text not null default 'classic' check (skin_model in ('classic', 'slim')),
    active_skin_id uuid,
    active_cosmetics jsonb not null default '{}'::jsonb,
    role text not null default 'user' check (role in ('user', 'tester', 'staff', 'admin')),
    badges jsonb not null default '[]'::jsonb,
    username_changed_at timestamptz,
    is_banned boolean not null default false,
    ban_reason text,
    created_at timestamptz not null default now(),
    updated_at timestamptz not null default now(),
    constraint profiles_username_format check (username ~ '^[A-Za-z0-9_]{3,16}$'),
    constraint profiles_mc_uuid_format check (mc_uuid ~ '^[0-9a-f]{32}$')
);

create index if not exists idx_profiles_mc_uuid on public.profiles(mc_uuid);

-- ---------------------------------------------------------------------------
-- 2. Multi-PC Device Sessions
-- ---------------------------------------------------------------------------
create table if not exists public.user_devices (
    id uuid primary key default gen_random_uuid(),
    user_id uuid not null references public.profiles(id) on delete cascade,
    device_id text not null,
    device_name text not null default 'Desktop',
    platform text not null default 'unknown',
    last_seen_at timestamptz not null default now(),
    created_at timestamptz not null default now(),
    revoked_at timestamptz,
    constraint user_devices_unique_pair unique (user_id, device_id),
    constraint user_devices_id_len check (char_length(device_id) between 8 and 128)
);

create index if not exists idx_user_devices_user on public.user_devices(user_id, last_seen_at desc);

-- ---------------------------------------------------------------------------
-- 3. Custom Skins & Capes Registry (Metadata for Cloudflare R2 objects)
-- ---------------------------------------------------------------------------
create table if not exists public.user_textures (
    id uuid primary key default gen_random_uuid(),
    user_id uuid not null references public.profiles(id) on delete cascade,
    kind text not null check (kind in ('skin', 'cape')),
    model text check (model is null or model in ('classic', 'slim')),
    r2_key text not null,
    sha256 char(64) not null,
    byte_size integer not null check (byte_size > 0),
    is_public boolean not null default true,
    created_at timestamptz not null default now()
);

create index if not exists idx_user_textures_user on public.user_textures(user_id, kind, created_at desc);

alter table public.profiles
    drop constraint if exists profiles_active_skin_fk;
alter table public.profiles
    add constraint profiles_active_skin_fk
    foreign key (active_skin_id) references public.user_textures(id) on delete set null;

-- ---------------------------------------------------------------------------
-- 4. Generic User Sync Blobs (Extensible for future launcher sync)
-- ---------------------------------------------------------------------------
create table if not exists public.user_sync_blobs (
    user_id uuid not null references public.profiles(id) on delete cascade,
    namespace text not null,
    version integer not null default 1 check (version >= 1),
    payload jsonb not null default '{}'::jsonb,
    updated_at timestamptz not null default now(),
    primary key (user_id, namespace)
);

-- ---------------------------------------------------------------------------
-- 5. Short-Lived Encrypted Desktop OAuth Exchange Codes (Service-only)
-- ---------------------------------------------------------------------------
create table if not exists public.oauth_exchange_codes (
    code_hash char(64) primary key,
    user_id uuid not null references auth.users(id) on delete cascade,
    state text not null,
    code_challenge text not null,
    encrypted_tokens text not null,
    expires_at timestamptz not null,
    created_at timestamptz not null default now()
);

create index if not exists idx_oauth_exchange_expires on public.oauth_exchange_codes(expires_at);

-- ---------------------------------------------------------------------------
-- 6. Serverless Rate Limiting Buckets (Service-only)
-- ---------------------------------------------------------------------------
create table if not exists public.rate_limits (
    bucket_key text primary key,
    hits integer not null default 1,
    reset_at timestamptz not null
);

-- ---------------------------------------------------------------------------
-- Triggers & Helper Functions
-- ---------------------------------------------------------------------------
create or replace function public.wisc_set_updated_at()
returns trigger
language plpgsql
as $$
begin
    new.updated_at = now();
    return new;
end;
$$;

drop trigger if exists trg_profiles_updated_at on public.profiles;
create trigger trg_profiles_updated_at
    before update on public.profiles
    for each row
    execute function public.wisc_set_updated_at();

create or replace function public.wisc_check_rate_limit(
    p_bucket text,
    p_max_hits integer,
    p_window_seconds integer
)
returns table(allowed boolean, remaining integer, reset_in_seconds integer)
language plpgsql
security definer
set search_path = public
as $$
declare
    v_now timestamptz := now();
    v_row public.rate_limits%rowtype;
begin
    delete from public.rate_limits where reset_at < v_now - interval '1 hour';

    insert into public.rate_limits as rl (bucket_key, hits, reset_at)
    values (p_bucket, 1, v_now + make_interval(secs => p_window_seconds))
    on conflict (bucket_key) do update
    set
        hits = case
            when rl.reset_at <= v_now then 1
            else rl.hits + 1
        end,
        reset_at = case
            when rl.reset_at <= v_now then v_now + make_interval(secs => p_window_seconds)
            else rl.reset_at
        end
    returning * into v_row;

    allowed := v_row.hits <= p_max_hits;
    remaining := greatest(p_max_hits - v_row.hits, 0);
    reset_in_seconds := greatest(ceil(extract(epoch from (v_row.reset_at - v_now)))::integer, 1);
    return next;
end;
$$;

revoke all on function public.wisc_check_rate_limit(text, integer, integer) from public, anon, authenticated;
grant execute on function public.wisc_check_rate_limit(text, integer, integer) to service_role;

-- ---------------------------------------------------------------------------
-- Row Level Security (RLS)
-- ---------------------------------------------------------------------------
alter table public.profiles enable row level security;
alter table public.user_devices enable row level security;
alter table public.user_textures enable row level security;
alter table public.user_sync_blobs enable row level security;
alter table public.oauth_exchange_codes enable row level security;
alter table public.rate_limits enable row level security;

drop policy if exists "profiles_select_own" on public.profiles;
create policy "profiles_select_own"
    on public.profiles for select
    to authenticated
    using (auth.uid() = id);

drop policy if exists "user_devices_select_own" on public.user_devices;
create policy "user_devices_select_own"
    on public.user_devices for select
    to authenticated
    using (auth.uid() = user_id);

drop policy if exists "user_textures_select_own" on public.user_textures;
create policy "user_textures_select_own"
    on public.user_textures for select
    to authenticated
    using (auth.uid() = user_id or is_public = true);

drop policy if exists "user_sync_blobs_select_own" on public.user_sync_blobs;
create policy "user_sync_blobs_select_own"
    on public.user_sync_blobs for select
    to authenticated
    using (auth.uid() = user_id);

-- ---------------------------------------------------------------------------
-- Explicit Table Grants for service_role
-- ---------------------------------------------------------------------------
grant usage on schema public to anon, authenticated, service_role;
grant select, insert, update, delete on table
    public.profiles,
    public.user_devices,
    public.user_textures,
    public.user_sync_blobs,
    public.oauth_exchange_codes,
    public.rate_limits
to service_role;
