-- Apply after 002. Cloud skin slots are serialized on the profile row.
begin;
alter table public.user_textures add column if not exists name text not null default 'Skin';
alter table public.user_textures add constraint user_textures_name_length
    check (char_length(name) between 1 and 32);

create or replace function public.wisc_save_skin(
    p_user_id uuid, p_id uuid, p_model text, p_r2_key text,
    p_sha256 text, p_byte_size integer, p_name text,
    p_activate boolean default true, p_replace_id uuid default null
) returns jsonb language plpgsql set search_path = '' as $$
declare
    owner public.profiles;
    saved public.user_textures;
    old_key text;
    used integer;
begin
    select * into owner from public.profiles where id = p_user_id for update;
    if not found or owner.is_banned then return null; end if;
    if p_model not in ('classic', 'slim') or p_model is null then
        raise exception 'Invalid model';
    end if;
    if p_replace_id is not null then
        select r2_key into old_key from public.user_textures
        where id = p_replace_id and user_id = p_user_id and kind = 'skin';
        if not found then return jsonb_build_object('error', 'TEXTURE_NOT_FOUND'); end if;
        update public.user_textures set model = p_model, r2_key = p_r2_key,
            sha256 = p_sha256, byte_size = p_byte_size, name = p_name
        where id = p_replace_id returning * into saved;
    else
        -- Same image and arm model reuses a slot, including at capacity.
        select * into saved from public.user_textures where user_id = p_user_id
            and kind = 'skin' and sha256 = p_sha256 and model = p_model
            order by created_at limit 1;
        if found then
            old_key := p_r2_key;
        else
            select count(*) into used from public.user_textures
                where user_id = p_user_id and kind = 'skin';
            if used >= 10 then return jsonb_build_object('error', 'WARDROBE_FULL'); end if;
            insert into public.user_textures (id,user_id,kind,model,r2_key,sha256,byte_size,name)
                values (p_id,p_user_id,'skin',p_model,p_r2_key,p_sha256,p_byte_size,p_name)
                returning * into saved;
        end if;
    end if;
    if p_activate or owner.active_skin_id = saved.id then
        update public.profiles set active_skin_id = saved.id, skin_model = saved.model
            where id = p_user_id returning * into owner;
    end if;
    if exists (select 1 from public.user_textures where r2_key = old_key) then old_key := null; end if;
    return jsonb_build_object('profile',to_jsonb(owner),'texture',to_jsonb(saved),
        'retired_keys',case when old_key is null then '[]'::jsonb else jsonb_build_array(old_key) end);
end;
$$;

create or replace function public.wisc_manage_skin(
    p_user_id uuid, p_id uuid, p_action text, p_name text default null
) returns jsonb language plpgsql set search_path = '' as $$
declare
    owner public.profiles;
    saved public.user_textures;
begin
    select * into owner from public.profiles where id = p_user_id for update;
    if not found or owner.is_banned then return null; end if;
    select * into saved from public.user_textures
        where id = p_id and user_id = p_user_id and kind = 'skin';
    if not found then return null; end if;
    if p_action = 'activate' then
        update public.profiles set active_skin_id = saved.id, skin_model = saved.model
            where id = p_user_id returning * into owner;
    elsif p_action = 'rename' then
        update public.user_textures set name = p_name where id = saved.id returning * into saved;
    else raise exception 'Invalid skin action';
    end if;
    return jsonb_build_object('profile',to_jsonb(owner),'texture',to_jsonb(saved));
end;
$$;

-- Older servers/clients still activate uploads, but must retain saved skins.
create or replace function public.wisc_replace_texture(
    p_user_id uuid,p_id uuid,p_kind text,p_model text,p_r2_key text,p_sha256 text,p_byte_size integer
) returns jsonb language plpgsql set search_path = '' as $$
declare
    owner public.profiles;
    saved public.user_textures;
    retired jsonb;
begin
    if p_kind = 'skin' then
        return public.wisc_save_skin(p_user_id,p_id,p_model,p_r2_key,p_sha256,p_byte_size,'Skin',true,null);
    end if;
    select * into owner from public.profiles where id = p_user_id for update;
    if not found or owner.is_banned then return null; end if;
    insert into public.user_textures(id,user_id,kind,model,r2_key,sha256,byte_size)
        values(p_id,p_user_id,p_kind,p_model,p_r2_key,p_sha256,p_byte_size) returning * into saved;
    update public.profiles set active_cosmetics = active_cosmetics || jsonb_build_object('cape_id',p_id)
        where id = p_user_id returning * into owner;
    with removed as (delete from public.user_textures
        where user_id = p_user_id and kind = 'cape' and id <> p_id returning r2_key)
    select coalesce(jsonb_agg(distinct r2_key),'[]'::jsonb) into retired from removed
        where r2_key <> p_r2_key;
    return jsonb_build_object('profile',to_jsonb(owner),'texture',to_jsonb(saved),'retired_keys',retired);
end;
$$;

revoke all on function public.wisc_save_skin(uuid,uuid,text,text,text,integer,text,boolean,uuid) from public,anon,authenticated;
grant execute on function public.wisc_save_skin(uuid,uuid,text,text,text,integer,text,boolean,uuid) to service_role;
revoke all on function public.wisc_manage_skin(uuid,uuid,text,text) from public,anon,authenticated;
grant execute on function public.wisc_manage_skin(uuid,uuid,text,text) to service_role;
commit;
