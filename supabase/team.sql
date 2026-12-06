-- WhoDrives Tým – kluby a firmy (spusť po schema.sql, plus.sql a push.sql; jde pustit opakovaně)
--
-- Jediná změna v databázi: wd_push přijímá dva nové druhy dokumentů.
--   e:<id akce>                 – akce klubu / svoz firmy (kam a v kolik)
--   a:<id akce><id člena>       – docházka jednoho člověka (jede / nejede, může vzít auto)
-- Obojí je šifrované v prohlížeči jako všechno ostatní, server vidí jen šifru.
-- POZOR: tohle musí být v databázi DŘÍV, než se nasadí appka 3.9 – jinak celý zápis skončí chybou bad_key.
create or replace function public.wd_push(p_secret text, p_docs jsonb)
returns jsonb
language plpgsql security definer set search_path = public, pg_temp
as $$
declare
  gid uuid := wd_group_id(p_secret);
  item jsonb;
  v_key text;
  total int;
begin
  if jsonb_typeof(p_docs) <> 'array' or jsonb_array_length(p_docs) > 100 then
    raise exception 'bad_payload' using errcode = '22023';
  end if;
  -- zápisy do jedné skupiny jdou postupně, aby čísla revizí odpovídala pořadí commitů
  perform pg_advisory_xact_lock(hashtextextended(gid::text, 0));

  for item in select * from jsonb_array_elements(p_docs) loop
    v_key := item->>'k';
    if v_key is null or length(v_key) > 64
       or v_key !~ '^(settings|(m|pr|r|p|c|t|loc|e|a):[a-z0-9]{1,24}|off:[0-9]{4}-[0-9]{2}-[0-9]{2}:[a-z0-9]{1,24})$' then
      raise exception 'bad_key' using errcode = '22023';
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
  return jsonb_build_object('ok', true);
end $$;
revoke all on function public.wd_push(text, jsonb) from public;
grant execute on function public.wd_push(text, jsonb) to anon, authenticated;
