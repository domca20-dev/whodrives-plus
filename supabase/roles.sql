-- WhoDrives – role: správce vs. člen (spusť po team.sql; jde pustit opakovaně)
--
-- Skupina může mít klíč správce (192 bitů náhody, v databázi jen jeho SHA-256). Kdo ho má v telefonu, je správce;
-- předává se jen zvláštním odkazem pro správce. Server podle něj hlídá zápis dokumentů, které smí měnit jen správce:
--   settings   – název, typ, sazby, u firmy sazba náhrady a „proplaceno do“
--   e:<id>     – akce / svozy včetně potvrzeného rozdělení do aut
-- Ostatní (docházka, karty členů, jízdy, platby) zapisuje dál kdokoli ze skupiny – server neví, kdo je kdo,
-- obsah je šifrovaný. Tam role hlídá jen appka.
-- Skupina bez klíče správce (všechny dosavadní) se chová jako dřív: všichni smí všechno.
-- POZOR: spusť celé najednou a DŘÍV, než se nasadí appka 3.10. Starší appka funguje dál (třetí parametr je nepovinný).
begin;

alter table public.wd_groups add column if not exists admin_hash text;

-- ---------------------------------------------------------------------
-- Nastaví klíč správce, pokud skupina ještě žádný nemá. Vrací true, když volající správcem je (nebo se jím právě stal).
create or replace function public.wd_set_admin(p_secret text, p_admin text)
returns boolean
language plpgsql security definer set search_path = public, pg_temp
as $$
declare
  gid uuid := wd_group_id(p_secret);
  h   text;
  cur text;
begin
  if p_admin is null or p_admin !~ '^[A-Za-z0-9_-]{32}$' then
    raise exception 'bad_admin' using errcode = '22023';
  end if;
  h := encode(sha256(convert_to(p_admin, 'UTF8')), 'hex');
  update wd_groups set admin_hash = h where id = gid and admin_hash is null;
  select admin_hash into cur from wd_groups where id = gid;
  return cur = h;
end $$;
revoke all on function public.wd_set_admin(text, text) from public;
grant execute on function public.wd_set_admin(text, text) to anon, authenticated;

-- ---------------------------------------------------------------------
-- wd_push: třetí nepovinný parametr = klíč správce. Chráněné dokumenty od ne-správce se přeskočí
-- a jejich klíče se vrátí v poli "denied" (zbytek dávky se uloží normálně).
drop function if exists public.wd_push(text, jsonb);
create or replace function public.wd_push(p_secret text, p_docs jsonb, p_admin text default null)
returns jsonb
language plpgsql security definer set search_path = public, pg_temp
as $$
declare
  gid uuid := wd_group_id(p_secret);
  item jsonb;
  v_key text;
  total int;
  v_hash text;
  is_admin boolean;
  denied jsonb := '[]'::jsonb;
begin
  if jsonb_typeof(p_docs) <> 'array' or jsonb_array_length(p_docs) > 100 then
    raise exception 'bad_payload' using errcode = '22023';
  end if;
  -- zápisy do jedné skupiny jdou postupně, aby čísla revizí odpovídala pořadí commitů
  perform pg_advisory_xact_lock(hashtextextended(gid::text, 0));

  select admin_hash into v_hash from wd_groups where id = gid;
  is_admin := v_hash is null
    or (p_admin is not null and p_admin ~ '^[A-Za-z0-9_-]{32}$' and v_hash = encode(sha256(convert_to(p_admin, 'UTF8')), 'hex'));

  for item in select * from jsonb_array_elements(p_docs) loop
    v_key := item->>'k';
    if v_key is null or length(v_key) > 64
       or v_key !~ '^(settings|(m|pr|r|p|c|t|loc|e|a):[a-z0-9]{1,24}|off:[0-9]{4}-[0-9]{2}-[0-9]{2}:[a-z0-9]{1,24})$' then
      raise exception 'bad_key' using errcode = '22023';
    end if;
    if not is_admin and v_key ~ '^(settings$|e:)' then
      denied := denied || to_jsonb(v_key);
      continue;
    end if;
    if pg_column_size(item->'d') > 4096 then
      raise exception 'doc_too_large' using errcode = '22023';
    end if;
    insert into wd_docs (group_id, k, d, del, rev, updated_at)
    values (gid, v_key,
            case when coalesce((item->>'del')::boolean, false) then null else item->'d' end,
            coalesce((item->>'del')::boolean, false),
            nextval('wd_rev_seq'), now())
    on conflict (group_id, k) do update
      set d = excluded.d, del = excluded.del, rev = excluded.rev, updated_at = excluded.updated_at;
  end loop;

  select count(*) into total from wd_docs where group_id = gid;
  if total > 20000 then
    raise exception 'group_full' using errcode = '53400';
  end if;
  update wd_groups set last_seen = now() where id = gid;
  return jsonb_build_object('ok', true, 'denied', denied);
end $$;
revoke all on function public.wd_push(text, jsonb, text) from public;
grant execute on function public.wd_push(text, jsonb, text) to anon, authenticated;

-- ---------------------------------------------------------------------
-- wd_pull navíc vrací, jestli má skupina správce (starší verze appky to pole ignorují)
create or replace function public.wd_pull(p_secret text, p_since bigint default 0)
returns jsonb
language plpgsql security definer set search_path = public, pg_temp
as $$
declare
  gid uuid := wd_group_id(p_secret);
  v_rows jsonb;
  cnt int;
  max_rev bigint;
  v_until timestamptz;
  v_admin boolean;
begin
  perform pg_advisory_xact_lock_shared(hashtextextended(gid::text, 0));

  select coalesce(jsonb_agg(jsonb_build_object('k', k, 'd', d, 'del', del, 'rev', rev) order by rev), '[]'::jsonb),
         count(*), max(rev)
    into v_rows, cnt, max_rev
    from (select k, d, del, rev from wd_docs
           where group_id = gid and rev > coalesce(p_since, 0)
           order by rev limit 1000) t;

  select plan_until, admin_hash is not null into v_until, v_admin from wd_groups where id = gid;

  return jsonb_build_object('docs', v_rows, 'rev', coalesce(max_rev, p_since, 0), 'more', cnt = 1000,
                            'plan_until', v_until, 'has_admin', v_admin);
end $$;
revoke all on function public.wd_pull(text, bigint) from public;
grant execute on function public.wd_pull(text, bigint) to anon, authenticated;

commit;
