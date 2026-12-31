-- Odour Index: two sensors must agree. Run after 07_bot_alerts.sql.
-- Before, the index was the geometric mean of the two highest ratios, so one drifting sensor (MQ-7 B)
-- could raise it past Noticeable alone. Now it is the second-highest ratio on the same scale:
-- 0 = clean air, 50 = two sensors at 2x, 100 = two sensors at 4x or more.
-- On the 7.4-day run away from the farm, time at 30 or more falls from 22.2% to 7.7% and events from 32 to 10.
-- Calculated here from the ratios each node sends, so it does not depend on the firmware version.
-- Readings stored before this change keep the index they were stored with.
create function private.odour_index(p_r jsonb) returns real
language sql immutable set search_path = '' as $$
  select case when jsonb_typeof(p_r) = 'array' and jsonb_array_length(p_r) = 4
      and not exists (select 1 from jsonb_array_elements(p_r) e where jsonb_typeof(e) <> 'number') then
    (select round((100 * ln(least(4, greatest(1, v))) / ln(4.0))::numeric, 1)::real
     from (select (e #>> '{}')::numeric v from jsonb_array_elements(p_r) e order by 1 desc offset 1 limit 1) t) end
$$;

create or replace function public.ingest(p_device text, p_key text, p_rows jsonb, p_meta jsonb default '{}'::jsonb)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare v jsonb; x jsonb; v_cmd text; m jsonb := coalesce(p_meta, '{}'::jsonb);
begin
  if jsonb_typeof(p_rows) = 'array' then
    select coalesce(jsonb_agg(case when jsonb_typeof(q.x->'i') = 'number' and (q.x->>'i')::numeric between 0 and 100
        then q.x || jsonb_build_object('i', coalesce(private.odour_index(q.x->'r'), (q.x->>'i')::real)) else q.x end order by q.n), '[]'::jsonb)
      into p_rows from jsonb_array_elements(p_rows) with ordinality q(x, n);
  end if;
  v := private.ingest_core(p_device, p_key, p_rows, m);   -- refuses a wrong key
  -- One indexed update per row; rows the server refused simply match nothing.
  for x in select value from jsonb_array_elements(p_rows) loop
    if jsonb_typeof(x->'a') = 'array' and x->>'t' ~ '^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?Z$' then
      update public.readings set a1 = (x->'a'->>0)::real, a2 = (x->'a'->>1)::real, a3 = (x->'a'->>2)::real, a4 = (x->'a'->>3)::real
      where device_id = p_device and recorded_at = (x->>'t')::timestamptz and a1 is null;
    end if;
  end loop;
  update public.devices set
    wifi_ssid      = coalesce(m->>'ssid', wifi_ssid),
    wifi_saved     = coalesce(m->'saved', wifi_saved),
    wifi_scan      = case when m ? 'scan' then m->'scan' else wifi_scan end,
    wifi_scan_at   = case when m ? 'scan' then now() else wifi_scan_at end,
    last_report    = case when m ? 'report' then left(m->>'report', 200) else last_report end,
    last_report_at = case when m ? 'report' then now() else last_report_at end,
    sensors_since  = case when jsonb_array_length(m->'sensors') = 4 and m->'sensors' <> sensors then now() else sensors_since end,
    sensors        = case when jsonb_array_length(m->'sensors') = 4 then m->'sensors' else sensors end
  where id = p_device;
  update public.devices d set pending_command = null
  from (select id, pending_command from public.devices where id = p_device) o
  where d.id = o.id returning o.pending_command into v_cmd;
  if v_cmd is null then return v; end if;
  return v || jsonb_build_object('command', case when left(v_cmd, 1) = '{' then v_cmd::jsonb else to_jsonb(v_cmd) end);
end $$;

revoke all on function private.odour_index(jsonb) from public, anon, authenticated;
