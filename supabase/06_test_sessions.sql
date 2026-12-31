-- Smart Odour Monitoring System: raw sensor values, per-sensor averages, and controlled tests.
-- Run after 01 to 05. A controlled test (for example with a boiled egg) records 120 samples in each of
-- three phases: baseline, exposure and recovery. Its samples live in their own tables, so they never
-- mix with the public monitoring record.

-- ---------------------------------------------------------------- raw values and sensor names
alter table public.readings add column a1 real, add column a2 real, add column a3 real, add column a4 real;  -- ADC, 0 to 4095
alter table public.devices
  add column sensors jsonb not null default '["MQ-5","MQ-6","MQ-7 A","MQ-7 B"]'::jsonb,
  add column sensors_since timestamptz;      -- set when a sensor is swapped, so old and new are never averaged together

-- ---------------------------------------------------------------- test sessions
create table public.test_sessions (
  id          serial primary key,
  device_id   text not null references public.devices(id),
  location_id int not null references public.locations(id),
  name        text not null,
  sensors     jsonb not null,
  interval_s  int not null check (interval_s between 5 and 60),
  samples     int not null default 120 check (samples between 10 and 360),
  distance_cm real,
  notes       text,
  ref_label   text,                          -- channel on the reference meter, for example TVOC
  ref_unit    text,
  was_test_mode boolean not null,            -- the location's setting before the test, restored at the end
  phase       text check (phase in ('baseline','exposure','recovery')),
  created_at  timestamptz not null default now(),
  ended_at    timestamptz
);
create table public.test_samples (
  session_id  int not null references public.test_sessions(id) on delete cascade,
  phase       text not null check (phase in ('baseline','exposure','recovery')),
  n           int not null check (n between 1 and 360),
  recorded_at timestamptz,
  a1 real not null, a2 real not null, a3 real not null, a4 real not null,
  temperature real, humidity real,
  primary key (session_id, phase, n)         -- a resend is harmless
);
create table public.test_refs (
  id          bigserial primary key,
  session_id  int not null references public.test_sessions(id) on delete cascade,
  phase       text not null check (phase in ('baseline','exposure','recovery')),
  recorded_at timestamptz not null default now(),
  value       real not null
);
alter table public.test_sessions enable row level security;
alter table public.test_samples  enable row level security;
alter table public.test_refs     enable row level security;

-- ---------------------------------------------------------------- device side
-- As in 05, and it also stores raw values ("a" in each row) and the sensor names the device reports.
create or replace function public.ingest(p_device text, p_key text, p_rows jsonb, p_meta jsonb default '{}'::jsonb)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare v jsonb; x jsonb; v_cmd text; m jsonb := coalesce(p_meta, '{}'::jsonb);
begin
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

-- POST /rest/v1/rpc/ingest_test. Rows: {"p":"baseline","n":1,"t":"..Z","a":[900,1900,547,210],"tc":29,"h":60}
create function public.ingest_test(p_device text, p_key text, p_session int, p_rows jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare s public.test_sessions; n_ok int; n_all int;
begin
  if not exists (select 1 from public.devices where id = p_device and key_hash = sha256(convert_to(coalesce(p_key,''), 'UTF8'))) then
    raise sqlstate 'PT401' using message = 'unknown device or wrong key';
  end if;
  select * into s from public.test_sessions where id = p_session and device_id = p_device;
  if s.id is null then raise sqlstate 'PT400' using message = 'unknown test'; end if;
  if jsonb_typeof(p_rows) <> 'array' or jsonb_array_length(p_rows) > 60 then
    raise sqlstate 'PT400' using message = 'rows must be an array of at most 60';
  end if;
  n_all := jsonb_array_length(p_rows);
  insert into public.test_samples (session_id, phase, n, recorded_at, a1, a2, a3, a4, temperature, humidity)
  select s.id, x->>'p', (x->>'n')::int, (x->>'t')::timestamptz, (x->'a'->>0)::real, (x->'a'->>1)::real, (x->'a'->>2)::real, (x->'a'->>3)::real,
         (x->>'tc')::real, (x->>'h')::real
  from jsonb_array_elements(p_rows) q(x)
  where (x->>'n')::int between 1 and s.samples and jsonb_array_length(x->'a') = 4
    and not exists (select 1 from jsonb_array_elements_text(x->'a') v where v::real not between 0 and 4095)
  on conflict do nothing;
  get diagnostics n_ok = row_count;
  return jsonb_build_object('accepted', n_ok, 'other', n_all - n_ok);
end $$;

-- ---------------------------------------------------------------- admin side
-- Tells the sensor to start a phase. It hears this at its next upload, within a minute.
create function private.send_test_phase(s public.test_sessions, p_phase text) returns void
language plpgsql security definer set search_path = '' as $$
begin
  update public.devices set pending_command = jsonb_build_object('cmd','test','session',s.id,'phase',p_phase,'every',s.interval_s,'n',s.samples)::text
  where id = s.device_id;
  update public.test_sessions set phase = p_phase where id = s.id;
end $$;

create function public.admin_test_start(p_device text, p_name text, p_interval int default 10, p_samples int default 120,
  p_distance real default null, p_notes text default null, p_ref_label text default null, p_ref_unit text default null) returns int
language plpgsql security definer set search_path = '' as $$
declare d public.devices; s public.test_sessions;
begin
  perform private.require_admin();
  select * into d from public.devices where id = p_device;
  if d.id is null then raise sqlstate 'PT400' using message = 'unknown device'; end if;
  if exists (select 1 from public.test_sessions where device_id = p_device and ended_at is null) then
    raise sqlstate 'PT400' using message = 'finish the test that is already open first';
  end if;
  if p_interval not between 5 and 60 or p_samples not between 10 and 360 then
    raise sqlstate 'PT400' using message = 'use 5 to 60 seconds and 10 to 360 samples';
  end if;
  insert into public.test_sessions (device_id, location_id, name, sensors, interval_s, samples, distance_cm, notes, ref_label, ref_unit, was_test_mode)
  values (d.id, d.location_id, coalesce(nullif(btrim(p_name), ''), 'Test'), d.sensors, p_interval, p_samples, p_distance, nullif(left(btrim(p_notes), 500), ''),
          nullif(btrim(p_ref_label), ''), nullif(btrim(p_ref_unit), ''), (select test_mode from public.locations where id = d.location_id))
  returning * into s;
  -- An egg next to the sensor is not campus odour: no public alerts until the test ends.
  update public.locations set test_mode = true where id = d.location_id;
  perform private.send_test_phase(s, 'baseline');
  return s.id;
end $$;

create function public.admin_test_phase(p_session int, p_phase text) returns void
language plpgsql security definer set search_path = '' as $$
declare s public.test_sessions;
begin
  perform private.require_admin();
  select * into s from public.test_sessions where id = p_session and ended_at is null;
  if s.id is null then raise sqlstate 'PT400' using message = 'this test is not open'; end if;
  if p_phase not in ('baseline','exposure','recovery') then raise sqlstate 'PT400' using message = 'unknown phase'; end if;
  -- A phase is recorded once. To repeat it, run a new test, so discarded runs stay on record.
  if exists (select 1 from public.test_samples where session_id = p_session and phase = p_phase) then
    raise sqlstate 'PT400' using message = 'this phase already has samples; start a new test to repeat it';
  end if;
  perform private.send_test_phase(s, p_phase);
end $$;

create function public.admin_test_end(p_session int) returns void
language plpgsql security definer set search_path = '' as $$
declare s public.test_sessions;
begin
  perform private.require_admin();
  update public.test_sessions set ended_at = now() where id = p_session and ended_at is null returning * into s;
  if s.id is null then raise sqlstate 'PT400' using message = 'this test is not open'; end if;
  update public.locations set test_mode = s.was_test_mode where id = s.location_id;
  update public.devices set pending_command = '{"cmd":"test_stop"}' where id = s.device_id;
end $$;

create function public.admin_test_ref(p_session int, p_phase text, p_value real) returns void
language plpgsql security definer set search_path = '' as $$
begin
  perform private.require_admin();
  insert into public.test_refs (session_id, phase, value) values (p_session, p_phase, p_value);
end $$;

-- Mean, sample SD (n - 1) and CV for each sensor in each phase, the same as AVERAGE and STDEV.S in Excel.
create function private.test_stats(p_session int) returns jsonb
language sql stable security definer set search_path = '' as $$
  select coalesce(jsonb_object_agg(phase, stats), '{}'::jsonb) from (
    select phase, jsonb_agg(jsonb_build_object('n', n, 'mean', round(m::numeric, 4), 'sd', round(sd::numeric, 4),
             'cv', case when m <> 0 then round((100 * sd / m)::numeric, 4) end, 'min', lo, 'max', hi, 'stuck', hi >= 4090 or hi <= 5) order by k) as stats
    from (select phase, k, count(*) n, avg(v) m, stddev_samp(v) sd, min(v) lo, max(v) hi
          from public.test_samples, lateral (values (1, a1::float8), (2, a2::float8), (3, a3::float8), (4, a4::float8)) x(k, v)
          where session_id = p_session group by 1, 2) q
    group by phase) z
$$;

create function public.admin_tests() returns jsonb
language plpgsql stable security definer set search_path = '' as $$
begin
  perform private.require_admin();
  return (select coalesce(jsonb_agg(to_jsonb(s) || jsonb_build_object('counts',
      (select coalesce(jsonb_object_agg(phase, c), '{}'::jsonb) from (select phase, count(*) c from public.test_samples where session_id = s.id group by 1) x))
      order by s.id desc), '[]'::jsonb) from public.test_sessions s);
end $$;

create function public.admin_test(p_session int) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
begin
  perform private.require_admin();
  return (select to_jsonb(s) || jsonb_build_object('stats', private.test_stats(s.id),
    'rows', (select coalesce(jsonb_agg(jsonb_build_object('p', phase, 'n', n, 't', recorded_at, 'a', jsonb_build_array(a1, a2, a3, a4), 'tc', temperature, 'h', humidity)
               order by array_position(array['baseline','exposure','recovery'], phase), n), '[]'::jsonb) from public.test_samples where session_id = s.id),
    'refs', (select coalesce(jsonb_agg(jsonb_build_object('p', phase, 't', recorded_at, 'v', value) order by id), '[]'::jsonb) from public.test_refs where session_id = s.id))
    from public.test_sessions s where id = p_session);
end $$;

-- After an MQ-7 is swapped for an MQ-135, the sensor must rename slot 4 and learn its clean air again.
create function public.admin_set_slot4(p_device text, p_name text) returns void
language plpgsql security definer set search_path = '' as $$
begin
  perform private.require_admin();
  if p_name not in ('MQ-7 B', 'MQ-135') then raise sqlstate 'PT400' using message = 'slot 4 is MQ-7 B or MQ-135'; end if;
  update public.devices set pending_command = jsonb_build_object('cmd', 'slot4', 'name', p_name)::text, last_report = null, last_report_at = null where id = p_device;
  if not found then raise sqlstate 'PT400' using message = 'unknown device'; end if;
end $$;

-- ---------------------------------------------------------------- public: average of each sensor over time
create function public.get_sensor_trend(p_location int, p_from timestamptz, p_to timestamptz, p_bucket_s int default 600) returns jsonb
language sql stable security definer set search_path = '' as $$
  with d as (select id, sensors, sensors_since from public.devices where location_id = p_location order by last_seen desc nulls last limit 1),
  b as (select greatest(60, p_bucket_s, ceil(extract(epoch from p_to - p_from) / 2000))::int as secs)
  select jsonb_build_object('sensors', (select sensors from d), 'sample', (select id like 'SAMPLE-%' from d), 'bucket_s', (select secs from b),
    'last', (select max(recorded_at) from public.readings r, d where r.device_id = d.id and r.location_id = p_location),
    'rows', coalesce((select jsonb_agg(jsonb_build_object('t', t, 'n', n, 'r', jsonb_build_array(r1, r2, r3, r4), 'a', jsonb_build_array(a1, a2, a3, a4), 'i', i, 'tc', tc, 'h', h) order by t)
      from (select to_timestamp(floor(extract(epoch from r.recorded_at) / b.secs) * b.secs) as t, count(*) as n,
              round(avg(r.r1)::numeric, 3) r1, round(avg(r.r2)::numeric, 3) r2, round(avg(r.r3)::numeric, 3) r3, round(avg(r.r4)::numeric, 3) r4,
              round(avg(r.a1)::numeric, 1) a1, round(avg(r.a2)::numeric, 1) a2, round(avg(r.a3)::numeric, 1) a3, round(avg(r.a4)::numeric, 1) a4,
              round(avg(r.odour_index)::numeric, 1) i, round(avg(r.temperature)::numeric, 1) tc, round(avg(r.humidity)::numeric, 0) h
            from public.readings r, d, b
            where r.device_id = d.id and r.location_id = p_location and r.recorded_at >= p_from and r.recorded_at < p_to
              and (d.sensors_since is null or r.recorded_at >= d.sensors_since)
            group by 1) q), '[]'::jsonb))
$$;

-- ---------------------------------------------------------------- odour alerts can be paused until the levels are validated
-- Offline, back-online, Wi-Fi and update messages to admins are not affected.
alter table public.settings add column odour_alerts boolean not null default true;
create or replace function private.flush_alerts() returns int
language plpgsql security definer set search_path = '' as $$
declare v_token text; a record; c record; n int := 0; v_sent int;
begin
  select value into v_token from private.config where key = 'telegram_token';
  for a in select al.id, al.audience, al.message, coalesce(l.test_mode, false) as test
           from public.alerts al left join public.locations l on l.id = al.location_id
           where al.status = 'pending' order by al.id limit 20 loop
    v_sent := 0;
    if v_token is not null and not (a.audience = 'public' and (a.test or not (select odour_alerts from public.settings where id = 1))) then
      for c in select chat_id from public.telegram_subscribers
               where active and (a.audience = 'public' or is_admin) loop
        perform net.http_post(
          url := 'https://api.telegram.org/bot' || v_token || '/sendMessage',
          body := jsonb_build_object('chat_id', c.chat_id, 'text', a.message),
          headers := '{"Content-Type":"application/json"}'::jsonb);
        v_sent := v_sent + 1;
      end loop;
    end if;
    if v_sent = 0 then
      update public.alerts set status = 'skipped' where id = a.id;
    else
      update public.alerts set status = 'sent', sent_at = now() where id = a.id;
      n := n + 1;
    end if;
  end loop;
  return n;
end $$;

create function public.admin_set_odour_alerts(p_on boolean) returns void
language plpgsql security definer set search_path = '' as $$
begin
  perform private.require_admin();
  update public.settings set odour_alerts = p_on where id = 1;
end $$;

-- ---------------------------------------------------------------- bot: say since when a sensor is offline, and a self-test
create or replace function private.status_text() returns text
language sql stable security definer set search_path = '' as $$
  select coalesce(string_agg(t.line, E'\n' order by t.name), 'No locations set up yet.') from (
    select l.name, l.name || ': ' || case
        when d.id is null or d.id like 'SAMPLE-%' then 'no sensor yet'
        when d.last_seen is null then 'sensor not switched on yet'
        when d.last_seen <= now() - make_interval(secs => s.sample_seconds * 3) then 'sensor switched off since ' || to_char(d.last_seen at time zone 'Asia/Kuala_Lumpur', 'FMDD Mon HH24:MI')
        when r.learning then 'learning clean air'
        when r.odour_index >= s.strong then 'STRONG'
        when r.odour_index >= s.noticeable then 'Noticeable'
        when r.id is null then 'waiting for a reading'
        else 'Normal' end
      || case when l.test_mode then ' (test sensor, not campus air)' else '' end as line
    from public.locations l
    cross join public.settings s
    left join lateral (select * from public.devices x where x.location_id = l.id order by x.last_seen desc nulls last limit 1) d on true
    left join lateral (select * from public.readings x where x.location_id = l.id order by x.recorded_at desc limit 1) r on true
    where l.active and s.id = 1
  ) t
$$;

alter function public.telegram_update(text, jsonb) rename to telegram_core;
alter function public.telegram_core(text, jsonb) set schema private;
create function public.telegram_update(p_secret text, p_update jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare v jsonb; v_text text := lower(btrim(coalesce(p_update #>> '{message,text}', '')));
begin
  v := private.telegram_core(p_secret, p_update);          -- refuses a wrong secret, ignores groups
  if v is null then return v; end if;
  if split_part(split_part(v_text, ' ', 1), '@', 1) = '/test' then
    -- Goes out the same way a real alert does, so it proves that alerts reach this phone.
    perform net.http_post(
      url := 'https://api.telegram.org/bot' || (select value from private.config where key = 'telegram_token') || '/sendMessage',
      body := jsonb_build_object('chat_id', (v->>'chat_id')::bigint, 'text', 'TEST ONLY: this is how an odour alert reaches you. No odour was measured.'),
      headers := '{"Content-Type":"application/json"}'::jsonb);
    return v || jsonb_build_object('text', case when exists (select 1 from public.telegram_subscribers where chat_id = (v->>'chat_id')::bigint and active)
      then 'You are subscribed. A test alert is on its way.' else 'A test alert is on its way. You are not subscribed yet: send /start to get real alerts.' end);
  end if;
  if v->>'text' like 'Commands:%' then v := v || jsonb_build_object('text', (v->>'text') || E'\n/test  send me a test alert'); end if;
  return v;
end $$;

-- ---------------------------------------------------------------- access
revoke all on all tables in schema public from anon, authenticated;
revoke all on function private.send_test_phase(public.test_sessions, text), private.test_stats(int), private.telegram_core(text, jsonb), private.status_text(), private.flush_alerts() from public, anon, authenticated;
revoke all on function public.ingest(text, text, jsonb, jsonb), public.ingest_test(text, text, int, jsonb), public.telegram_update(text, jsonb),
  public.get_sensor_trend(int, timestamptz, timestamptz, int) from public;
revoke all on function public.admin_test_start(text, text, int, int, real, text, text, text), public.admin_test_phase(int, text), public.admin_test_end(int),
  public.admin_test_ref(int, text, real), public.admin_tests(), public.admin_test(int), public.admin_set_slot4(text, text), public.admin_set_odour_alerts(boolean) from public, anon;
grant execute on function public.ingest(text, text, jsonb, jsonb), public.ingest_test(text, text, int, jsonb), public.telegram_update(text, jsonb),
  public.get_sensor_trend(int, timestamptz, timestamptz, int) to anon, authenticated;
grant execute on function public.admin_test_start(text, text, int, int, real, text, text, text), public.admin_test_phase(int, text), public.admin_test_end(int),
  public.admin_test_ref(int, text, real), public.admin_tests(), public.admin_test(int), public.admin_set_slot4(text, text), public.admin_set_odour_alerts(boolean) to authenticated;
