-- Apply after 003. Capes have their own ten slots, independent of skins.
begin;
update public.user_textures set name = 'Cape' where kind = 'cape' and name = 'Skin';

create or replace function public.wisc_save_cape(
    p_user_id uuid, p_id uuid, p_r2_key text, p_sha256 text,
    p_byte_size integer, p_name text,
    p_activate boolean default false, p_replace_id uuid default null
) returns jsonb language plpgsql set search_path = '' as $$
declare
    owner public.profiles;
    saved public.user_textures;
    old_key text;
    used integer;
begin
    select * into owner from public.profiles where id = p_user_id for update;
    if not found or owner.is_banned then return null; end if;
    if p_replace_id is not null then
        select r2_key into old_key from public.user_textures
        where id = p_replace_id and user_id = p_user_id and kind = 'cape';
        if not found then return jsonb_build_object('error', 'TEXTURE_NOT_FOUND'); end if;
        update public.user_textures set r2_key = p_r2_key, sha256 = p_sha256,
            byte_size = p_byte_size, name = p_name
        where id = p_replace_id returning * into saved;
    else
        select * into saved from public.user_textures where user_id = p_user_id
            and kind = 'cape' and sha256 = p_sha256 order by created_at limit 1;
        if found then
            old_key := p_r2_key;
        else
            select count(*) into used from public.user_textures
                where user_id = p_user_id and kind = 'cape';
            if used >= 10 then return jsonb_build_object('error', 'WARDROBE_FULL'); end if;
            insert into public.user_textures (id,user_id,kind,model,r2_key,sha256,byte_size,name)
                values (p_id,p_user_id,'cape',null,p_r2_key,p_sha256,p_byte_size,p_name)
                returning * into saved;
        end if;
    end if;
    if p_activate or owner.active_cosmetics ->> 'cape_id' = saved.id::text then
        update public.profiles set active_cosmetics = active_cosmetics || jsonb_build_object('cape_id',saved.id)
            where id = p_user_id returning * into owner;
    end if;
    if exists (select 1 from public.user_textures where r2_key = old_key) then old_key := null; end if;
    return jsonb_build_object('profile',to_jsonb(owner),'texture',to_jsonb(saved),
        'retired_keys',case when old_key is null then '[]'::jsonb else jsonb_build_array(old_key) end);
end;
$$;

create or replace function public.wisc_manage_texture(
    p_user_id uuid, p_id uuid, p_action text, p_name text default null
) returns jsonb language plpgsql set search_path = '' as $$
declare
    owner public.profiles;
    saved public.user_textures;
begin
    select * into owner from public.profiles where id = p_user_id for update;
    if not found or owner.is_banned then return null; end if;
    select * into saved from public.user_textures where id = p_id and user_id = p_user_id;
    if not found then return null; end if;
    if saved.kind = 'skin' then
        return public.wisc_manage_skin(p_user_id,p_id,p_action,p_name);
    end if;
    if p_action = 'activate' then
        update public.profiles set active_cosmetics = active_cosmetics || jsonb_build_object('cape_id',saved.id)
            where id = p_user_id returning * into owner;
    elsif p_action = 'rename' then
        update public.user_textures set name = p_name where id = saved.id returning * into saved;
    else raise exception 'Invalid texture action';
    end if;
    return jsonb_build_object('profile',to_jsonb(owner),'texture',to_jsonb(saved));
end;
$$;

-- Older clients equip uploads but must preserve the saved cape library too.
create or replace function public.wisc_replace_texture(
    p_user_id uuid,p_id uuid,p_kind text,p_model text,p_r2_key text,p_sha256 text,p_byte_size integer
) returns jsonb language plpgsql set search_path = '' as $$
begin
    if p_kind = 'skin' then
        return public.wisc_save_skin(p_user_id,p_id,p_model,p_r2_key,p_sha256,p_byte_size,'Skin',true,null);
    elsif p_kind = 'cape' then
        return public.wisc_save_cape(p_user_id,p_id,p_r2_key,p_sha256,p_byte_size,'Cape',true,null);
    else raise exception 'Invalid texture kind';
    end if;
end;
$$;

revoke all on function public.wisc_save_cape(uuid,uuid,text,text,integer,text,boolean,uuid) from public,anon,authenticated;
grant execute on function public.wisc_save_cape(uuid,uuid,text,text,integer,text,boolean,uuid) to service_role;
revoke all on function public.wisc_manage_texture(uuid,uuid,text,text) from public,anon,authenticated;
grant execute on function public.wisc_manage_texture(uuid,uuid,text,text) to service_role;
commit;
