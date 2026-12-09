begin;

create index if not exists idx_user_textures_r2_key on public.user_textures(r2_key);

create or replace function public.wisc_replace_texture(
    p_user_id uuid,
    p_id uuid,
    p_kind text,
    p_model text,
    p_r2_key text,
    p_sha256 text,
    p_byte_size integer
)
returns jsonb
language plpgsql
set search_path = ''
as $$
declare
    profile_row public.profiles;
    texture_row public.user_textures;
    retired_keys jsonb;
begin
    select * into profile_row from public.profiles where id = p_user_id for update;
    if not found or profile_row.is_banned then
        return null;
    end if;

    insert into public.user_textures (id, user_id, kind, model, r2_key, sha256, byte_size)
    values (p_id, p_user_id, p_kind, p_model, p_r2_key, p_sha256, p_byte_size)
    returning * into texture_row;

    if p_kind = 'skin' then
        update public.profiles
        set active_skin_id = p_id, skin_model = p_model
        where id = p_user_id
        returning * into profile_row;
    else
        update public.profiles
        set active_cosmetics = active_cosmetics || jsonb_build_object('cape_id', p_id)
        where id = p_user_id
        returning * into profile_row;
    end if;

    with retired as (
        delete from public.user_textures
        where user_id = p_user_id and kind = p_kind and id <> p_id
        returning r2_key
    )
    select coalesce(jsonb_agg(distinct r2_key), '[]'::jsonb)
    into retired_keys
    from retired
    where r2_key <> p_r2_key;

    return jsonb_build_object('profile', to_jsonb(profile_row), 'texture', to_jsonb(texture_row),
                              'retired_keys', retired_keys);
end;
$$;

create or replace function public.wisc_remove_texture(p_user_id uuid, p_id uuid)
returns jsonb
language plpgsql
set search_path = ''
as $$
declare
    profile_row public.profiles;
    removed_key text;
begin
    select * into profile_row from public.profiles where id = p_user_id for update;
    if not found or profile_row.is_banned then
        return null;
    end if;

    -- The active skin reference is cleared by the foreign key.
    delete from public.user_textures where user_id = p_user_id and id = p_id
    returning r2_key into removed_key;
    if not found then
        return null;
    end if;

    if profile_row.active_cosmetics ->> 'cape_id' = p_id::text then
        update public.profiles set active_cosmetics = active_cosmetics - 'cape_id' where id = p_user_id;
    end if;

    -- Older uploads of identical PNGs could share the same object key.
    if exists (select 1 from public.user_textures where r2_key = removed_key) then
        return jsonb_build_object('retired_keys', '[]'::jsonb);
    end if;
    return jsonb_build_object('retired_keys', jsonb_build_array(removed_key));
end;
$$;

revoke all on function public.wisc_replace_texture(uuid, uuid, text, text, text, text, integer)
    from public, anon, authenticated;
grant execute on function public.wisc_replace_texture(uuid, uuid, text, text, text, text, integer)
    to service_role;

revoke all on function public.wisc_remove_texture(uuid, uuid) from public, anon, authenticated;
grant execute on function public.wisc_remove_texture(uuid, uuid) to service_role;

commit;
