-- Bot: the same picture for every subscriber, and no false alarm when a node is switched on.
-- MQ sensors read far too high while their heaters are cold. Run after 06_test_sessions.sql.

-- When did this device last come on after being off for more than 10 minutes, if it has not settled yet?
-- Settled = 5 readings below Noticeable since then, or 24 hours of running. Null = settled.
-- Readings stored during a network failure are sent later, so only a real power-off leaves a gap.
create function private.warming_since(p_device text, p_at timestamptz) returns timestamptz
language sql stable security definer set search_path = '' as $$
  with w as (
    select recorded_at t, odour_index i,
      coalesce(lag(recorded_at) over (order by recorded_at),
        (select max(o.recorded_at) from public.readings o where o.device_id = p_device and o.recorded_at <= p_at - interval '24 hours')) p
    from public.readings where device_id = p_device and recorded_at > p_at - interval '24 hours' and recorded_at <= p_at),
  s as (select max(t) t from w where t - p > interval '10 minutes')
  select s.t from s where s.t is not null
    and (select count(*) from w, public.settings c where c.id = 1 and w.t >= s.t and w.i < c.noticeable) < 5
$$;

-- An event that opens while the sensors warm up gets one honest message instead of an odour alert.
create or replace function private.queue_alert(p_kind text, p_audience text, p_location int, p_event bigint, p_message text)
returns void language plpgsql security definer set search_path = '' as $$
declare e public.events; v_loc text; v_since timestamptz; v_status text := 'pending'; v_msg text := p_message;
begin
  if p_audience = 'public' and p_event is not null then
    select * into e from public.events where id = p_event;
    select name into v_loc from public.locations where id = p_location;
    if p_kind in ('noticeable', 'strong') then
      v_since := private.warming_since(e.device_id, now());
      if v_since is not null then
        v_msg := 'The sensor at ' || v_loc || ' was switched on at ' || private.klt(v_since)
          || ' and is warming up. High readings are normal until it settles, so this is not an odour alert.';
        if exists (select 1 from public.alerts where event_id = p_event) then v_status := 'skipped'; end if;
      end if;
    elsif p_kind = 'cleared' and exists (select 1 from public.alerts where event_id = p_event and message like '%is warming up.%')
      and not exists (select 1 from public.alerts where event_id = p_event and message like 'STRONG%') then
      v_msg := 'The sensor at ' || v_loc || ' has settled. Odour alerts are on.';
    end if;
  end if;
  -- Noticeable and Strong at the same moment: send only Strong. Telegram may deliver two in either order.
  if p_kind = 'strong' and v_status = 'pending' then
    update public.alerts set status = 'skipped' where event_id = p_event and kind = 'noticeable' and status = 'pending';
  end if;
  insert into public.alerts (kind, audience, location_id, event_id, message, status)
  values (p_kind, p_audience, p_location, p_event, v_msg, v_status);
end $$;

create or replace function private.status_text() returns text
language sql stable security definer set search_path = '' as $$
  select coalesce(string_agg(t.line, E'\n' order by t.name), 'No locations set up yet.') from (
    select l.name, l.name || ': ' || case
        when d.id is null or d.id like 'SAMPLE-%' then 'no sensor yet'
        when d.last_seen is null then 'sensor not switched on yet'
        when d.last_seen <= now() - make_interval(secs => s.sample_seconds * 3) then 'sensor switched off since ' || to_char(d.last_seen at time zone 'Asia/Kuala_Lumpur', 'FMDD Mon HH24:MI')
        when r.learning then 'learning clean air'
        when r.id is null then 'waiting for a reading'
        when r.odour_index >= s.noticeable and w.since is not null then 'sensor warming up since ' || private.klt(w.since) || ', reading not reliable yet'
        when r.odour_index >= s.strong then 'STRONG'
        when r.odour_index >= s.noticeable then 'Noticeable'
        else 'Normal' end
      || case when l.test_mode then ' (test sensor, not campus air)' else '' end as line
    from public.locations l
    cross join public.settings s
    left join lateral (select * from public.devices x where x.location_id = l.id order by x.last_seen desc nulls last limit 1) d on true
    left join lateral (select * from public.readings x where x.location_id = l.id order by x.recorded_at desc limit 1) r on true
    left join lateral (select private.warming_since(d.id, now()) as since) w on true
    where l.active and s.id = 1
  ) t
$$;

-- What was sent in the last 24 hours, so a phone that joins late sees what the others saw.
create function private.recent_alerts() returns text
language sql stable security definer set search_path = '' as $$
  select E'\n\nAlerts in the last 24 hours:\n' || string_agg(q.line, E'\n' order by q.id) from (
    select a.id, to_char(a.created_at at time zone 'Asia/Kuala_Lumpur', 'FMDD Mon HH24:MI') || '  ' || a.message as line
    from public.alerts a join public.events e on e.id = a.event_id
    where a.audience = 'public' and a.status = 'sent' and a.created_at > now() - interval '24 hours'
      and not ((a.message like 'STRONG%' or a.message like 'Odour noticed%') and private.warming_since(e.device_id, a.created_at) is not null)
    order by a.id desc limit 3) q
$$;

create or replace function public.telegram_update(p_secret text, p_update jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare v jsonb; v_cmd text := split_part(split_part(lower(btrim(coalesce(p_update #>> '{message,text}', ''))), ' ', 1), '@', 1);
begin
  v := private.telegram_core(p_secret, p_update);          -- refuses a wrong secret, ignores groups
  if v is null then return v; end if;
  if v_cmd = '/test' then
    -- Goes out the same way a real alert does, so it proves that alerts reach this phone.
    perform net.http_post(
      url := 'https://api.telegram.org/bot' || (select value from private.config where key = 'telegram_token') || '/sendMessage',
      body := jsonb_build_object('chat_id', (v->>'chat_id')::bigint, 'text', 'TEST ONLY: this is how an odour alert reaches you. No odour was measured.'),
      headers := '{"Content-Type":"application/json"}'::jsonb);
    return v || jsonb_build_object('text', case when exists (select 1 from public.telegram_subscribers where chat_id = (v->>'chat_id')::bigint and active)
      then 'You are subscribed. A test alert is on its way.' else 'A test alert is on its way. You are not subscribed yet: send /start to get real alerts.' end);
  end if;
  if v_cmd in ('/start', '/status') then v := v || jsonb_build_object('text', (v->>'text') || coalesce(private.recent_alerts(), '')); end if;
  if v->>'text' like 'Commands:%' then v := v || jsonb_build_object('text', (v->>'text') || E'\n/test  send me a test alert'); end if;
  return v;
end $$;

-- The website shows a raised reading as warming up, not as an odour level.
create or replace function public.get_status() returns jsonb
language sql stable security definer set search_path = '' as $$
  select jsonb_build_object(
    'settings', (select jsonb_build_object('noticeable', noticeable, 'strong', strong,
                  'calibrated', calibrated_at is not null, 'sample_seconds', sample_seconds)
                 from public.settings where id = 1),
    'server_time', now(),
    'locations', coalesce(jsonb_agg(row_to_json(t) order by t.kind = 'farm' desc, t.name), '[]'::jsonb))
  from (
    select l.id, l.name, l.kind, l.lat, l.lng, l.test_mode, r.recorded_at, r.odour_index, r.level, r.temperature, r.humidity, r.learning,
           case when r.level > 0 then private.warming_since(d.id, now()) end as warming_since,
           d.id is not null as has_device,
           coalesce(d.last_seen > now() - make_interval(secs => (select sample_seconds * 3 from public.settings)), false) as online,
           e.started_at as event_started_at, e.strong_at as event_strong_at
    from public.locations l
    left join lateral (select * from public.devices x where x.location_id = l.id order by x.last_seen desc nulls last limit 1) d on true
    left join lateral (select * from public.readings x where x.location_id = l.id order by x.recorded_at desc limit 1) r on true
    left join public.events e on e.location_id = l.id and e.ended_at is null
    where l.active
  ) t
$$;

revoke all on function private.warming_since(text, timestamptz), private.recent_alerts(),
  private.queue_alert(text, text, int, bigint, text), private.status_text() from public, anon, authenticated;
