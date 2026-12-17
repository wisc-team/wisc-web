-- Service-only Friends API. One link per unordered pair.
begin;

create table if not exists public.friend_presence (
    user_id uuid primary key references public.profiles on delete cascade,
    status text not null check (status in ('online','away','invisible')),
    seen_at timestamptz not null default now()
);
create table if not exists public.friend_links (
    low_id uuid references public.profiles on delete cascade,
    high_id uuid references public.profiles on delete cascade,
    initiator uuid not null check (initiator in (low_id, high_id)),
    state text not null check (state in ('pending','friend','blocked')),
    low_read bigint not null default 0,
    high_read bigint not null default 0,
    primary key (low_id, high_id),
    check (low_id < high_id)
);
create index if not exists friend_links_high on public.friend_links(high_id);
create table if not exists public.friend_messages (
    id bigint generated always as identity primary key,
    low_id uuid not null,
    high_id uuid not null,
    sender uuid not null check (sender in (low_id, high_id)),
    nonce uuid not null,
    body text not null check (char_length(body) between 1 and 1000),
    sent_at timestamptz not null default now(),
    foreign key (low_id, high_id) references public.friend_links on delete cascade,
    unique (sender, nonce)
);
create index if not exists friend_thread on public.friend_messages(low_id, high_id, id);
alter table public.friend_presence enable row level security;
alter table public.friend_links enable row level security;
alter table public.friend_messages enable row level security;
revoke all on public.friend_presence, public.friend_links, public.friend_messages from public, anon, authenticated;

create or replace function public.wisc_friends(p_user uuid, p_device text, p_input jsonb)
returns jsonb language plpgsql security definer set search_path = public, pg_temp as $$
declare
    op text := p_input->>'action';
    peer uuid := (p_input->>'peer')::uuid;
    lo uuid;
    hi uuid;
    link friend_links%rowtype;
    my_status text;
    roster jsonb;
    messages jsonb := '[]';
    before_id bigint := (p_input->>'before')::bigint;
    after_id bigint := (p_input->>'after')::bigint;
    read_id bigint := (p_input->>'read')::bigint;
    quota record;
begin
    if not exists (select from profiles where id = p_user and not is_banned) then
        return '{"error":"ACCOUNT_BANNED"}';
    end if;
    if not exists (select from user_devices where user_id = p_user and device_id = p_device and revoked_at is null) then
        return '{"error":"DEVICE_REVOKED"}';
    end if;
    select * into quota from wisc_check_rate_limit('friends:' || p_user || ':' || op,
        case op when 'request' then 10 when 'send' then 45 else 90 end, 60);
    if not quota.allowed then return '{"error":"RATE_LIMITED"}'; end if;
    insert into friend_presence(user_id, status) values (p_user, coalesce(p_input->>'status', 'online'))
    on conflict (user_id) do update set seen_at = now(), status = coalesce(p_input->>'status', friend_presence.status)
    where friend_presence.seen_at < now() - interval '20 seconds' or p_input ? 'status';
    select status into my_status from friend_presence where user_id = p_user;

    if op = 'request' then
        select id into peer from profiles where username_lower = lower(p_input->>'username') and not is_banned;
        if peer is null then return '{"error":"UNAVAILABLE"}'; end if;
        if peer = p_user then return '{"error":"SELF_REQUEST"}'; end if;
    end if;
    lo := least(peer, p_user);
    hi := greatest(peer, p_user);
    if peer is not null then
        -- Serialize simultaneous requests, sends and removals for the same pair.
        perform pg_advisory_xact_lock(hashtextextended(lo::text || hi::text, 0));
        select * into link from friend_links where low_id = lo and high_id = hi;
    end if;
    if op = 'request' then
        if link.state = 'blocked' then return '{"error":"UNAVAILABLE"}'; end if;
        if link.state is not null then return '{"error":"ALREADY_LINKED"}'; end if;
        if (select count(*) from friend_links where (low_id = peer or high_id = peer) and state = 'pending' and initiator <> peer) >= 100
            or (select count(*) from friend_links where initiator = p_user and state = 'pending') >= 100 then
            return '{"error":"REQUEST_LIMIT"}';
        end if;
        insert into friend_links(low_id, high_id, initiator, state) values (lo, hi, p_user, 'pending');
    elsif op = 'accept' and link.state = 'pending' and link.initiator <> p_user then
        update friend_links set state = 'friend' where low_id = lo and high_id = hi;
    elsif (op = 'cancel' and link.state = 'pending' and link.initiator = p_user)
        or (op = 'decline' and link.state = 'pending' and link.initiator <> p_user)
        or (op = 'remove' and link.state = 'friend')
        or (op = 'unblock' and link.state = 'blocked' and link.initiator = p_user) then
        delete from friend_links where low_id = lo and high_id = hi;
    elsif op = 'block' and link.state in ('friend','pending') then
        delete from friend_links where low_id = lo and high_id = hi;
        insert into friend_links(low_id, high_id, initiator, state) values (lo, hi, p_user, 'blocked');
    elsif op = 'send' and link.state = 'friend' and exists (select from profiles where id = peer and not is_banned) then
        insert into friend_messages(low_id, high_id, sender, nonce, body)
        values (lo, hi, p_user, (p_input->>'nonce')::uuid, p_input->>'body')
        on conflict (sender, nonce) do nothing;
    elsif op <> 'sync' then
        return '{"error":"LINK_CHANGED"}';
    end if;

    if op in ('sync', 'send') and link.state = 'friend' and exists (select from profiles where id = peer and not is_banned) then
        if read_id > (case when p_user = lo then link.low_read else link.high_read end)
            and exists (select from friend_messages where id = read_id and low_id = lo and high_id = hi) then
            update friend_links set low_read = case when p_user = lo then greatest(low_read, read_id) else low_read end,
                high_read = case when p_user = hi then greatest(high_read, read_id) else high_read end
            where low_id = lo and high_id = hi;
        end if;
        select coalesce(jsonb_agg(jsonb_build_object('id', id::text, 'mine', sender = p_user,
            'body', body, 'sent_at', sent_at) order by id), '[]') into messages
        from (select * from friend_messages where low_id = lo and high_id = hi
            and (before_id is null or id < before_id) and (after_id is null or id > after_id)
            order by case when after_id is not null then id end asc, id desc limit 50) page;
    end if;
    select coalesce(jsonb_agg(jsonb_build_object(
        'id', p.id, 'username', p.username,
        'state', case when f.state <> 'pending' then f.state when f.initiator = p_user then 'outgoing' else 'incoming' end,
        'status', case when f.state = 'friend' and s.seen_at > now() - interval '90 seconds'
            and s.status <> 'invisible' then s.status else 'offline' end,
        'unread', f.state = 'friend' and exists (select from friend_messages m
            where m.low_id = f.low_id and m.high_id = f.high_id and m.sender = p.id
            and m.id > case when f.low_id = p_user then f.low_read else f.high_read end)
    ) order by p.username_lower), '[]') into roster
    from friend_links f join profiles p on p.id = case when f.low_id = p_user then f.high_id else f.low_id end
    left join friend_presence s on s.user_id = p.id
    where (f.low_id = p_user or f.high_id = p_user) and not p.is_banned
        and (f.state <> 'blocked' or f.initiator = p_user);
    return jsonb_build_object('people', roster, 'messages', messages, 'status', my_status);
end;
$$;
revoke all on function public.wisc_friends(uuid, text, jsonb) from public, anon, authenticated;
grant execute on function public.wisc_friends(uuid, text, jsonb) to service_role;

commit;
