-- Private, server-originated hints only. Message content stays behind wisc_friends.
begin;

create policy friends_receive_own on realtime.messages for select to authenticated
    using (extension = 'broadcast' and (select realtime.topic()) = 'friends:' || (select auth.uid())::text);

create index if not exists friend_unread on public.friend_messages(low_id, high_id, sender, id);
create index if not exists rate_limits_reset on public.rate_limits(reset_at);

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
    batch jsonb;
    notify_peer boolean := false;
    last_seen timestamptz;
begin
    if not exists (select from profiles where id = p_user and not is_banned) then
        return '{"error":"ACCOUNT_BANNED"}';
    end if;
    if not exists (select from user_devices where user_id = p_user and device_id = p_device and revoked_at is null) then
        return '{"error":"DEVICE_REVOKED"}';
    end if;
    -- Count messages, including those submitted together, against the same quota.
    if op = 'send' then
        batch := coalesce(p_input->'batch', jsonb_build_array(p_input));
        if jsonb_array_length(batch) not between 1 and 5 then return '{"error":"INVALID_INPUT"}'; end if;
    end if;
    select * into quota from wisc_check_rate_limit('friends:' || p_user || ':' || op,
        case op when 'request' then 10 when 'send' then 45 when 'typing' then 20 else 90 end, 60);
    if not quota.allowed then return '{"error":"RATE_LIMITED"}'; end if;
    if jsonb_array_length(batch) > 1 then
        if quota.remaining < jsonb_array_length(batch) - 1 then return '{"error":"RATE_LIMITED"}'; end if;
        update rate_limits set hits = hits + jsonb_array_length(batch) - 1
        where bucket_key = 'friends:' || p_user || ':send';
    end if;
    select status, seen_at into my_status, last_seen from friend_presence where user_id = p_user;
    if op <> 'typing' and (last_seen is null or last_seen < now() - interval '30 seconds' or p_input ? 'status') then
        insert into friend_presence(user_id, status) values (p_user, coalesce(p_input->>'status', 'online'))
        on conflict (user_id) do update set seen_at = now(), status = coalesce(p_input->>'status', friend_presence.status)
        returning status into my_status;
    end if;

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
    if op = 'typing' then
        if link.state = 'friend' and my_status in ('online','away') and exists (
            select from friend_presence s join profiles p on p.id = s.user_id
            where s.user_id = peer and not p.is_banned and s.seen_at > now() - interval '90 seconds'
        ) then
            perform realtime.send(jsonb_build_object('peer', p_user), 'typing', 'friends:' || peer, true);
        end if;
        return '{}'::jsonb;
    elsif op = 'request' then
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
        select lo, hi, p_user, (item->>'nonce')::uuid, item->>'body'
        from jsonb_array_elements(batch) with ordinality as b(item, pos) order by pos
        on conflict (sender, nonce) do nothing;
        notify_peer := found;
    elsif op <> 'sync' then
        return '{"error":"LINK_CHANGED"}';
    end if;

    if notify_peer or op in ('request','accept','cancel','decline','block','remove') then
        -- The periodic sync still recovers changes during a Realtime outage.
        begin
            perform realtime.send('{}'::jsonb, 'changed', 'friends:' || peer, true);
        exception when others then
            null;
        end;
    end if;

    if op in ('sync', 'send') and link.state = 'friend' and exists (select from profiles where id = peer and not is_banned) then
        if read_id > (case when p_user = lo then link.low_read else link.high_read end)
            and exists (select from friend_messages where id = read_id and low_id = lo and high_id = hi) then
            update friend_links set low_read = case when p_user = lo then greatest(low_read, read_id) else low_read end,
                high_read = case when p_user = hi then greatest(high_read, read_id) else high_read end
            where low_id = lo and high_id = hi;
        end if;
        select coalesce(jsonb_agg(jsonb_build_object('id', id::text, 'mine', sender = p_user,
            'body', body, 'sent_at', sent_at, 'nonce', case when sender = p_user then nonce end)
            order by id), '[]') into messages
        from (
            (select * from friend_messages where low_id = lo and high_id = hi
                and after_id is not null and id > after_id order by id limit 50)
            union all
            (select * from friend_messages where low_id = lo and high_id = hi
                and after_id is null and id < coalesce(before_id, 9223372036854775807) order by id desc limit 50)
        ) page;
        if op = 'send' and p_input->>'compact' = 'true' then
            return jsonb_build_object('people', null, 'messages', messages, 'status', my_status);
        end if;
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
