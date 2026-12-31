-- High readings while cold sensors warm up are not odour. Run after 08_two_sensors_agree.sql.
-- The event and its readings are kept, but marked, and left out of the history, reports and 24-hour strip.
alter table public.events add column warmup boolean not null default false;
create function private.mark_warmup() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  new.warmup := private.warming_since(new.device_id, new.last_above_at) is not null;
  return new;
end $$;
create trigger events_mark_warmup before insert on public.events for each row execute function private.mark_warmup();
update public.events e set warmup = true where private.warming_since(e.device_id, e.started_at + interval '1 minute') is not null;

create or replace function public.get_trend(p_location int, p_hours int default 24) returns jsonb
language sql stable security definer set search_path = '' as $$
  select coalesce(jsonb_agg(jsonb_build_object('t', b, 'i', round(i::numeric,1), 'max', round(m::numeric,1), 'tc', round(tc::numeric,1), 'h', round(h::numeric,0)) order by b), '[]'::jsonb)
  from (
    select to_timestamp(floor(extract(epoch from recorded_at) / (w.secs)) * w.secs) as b,
           avg(odour_index) as i, max(odour_index) as m, avg(temperature) as tc, avg(humidity) as h
    from public.readings,
         lateral (select greatest(60, least(p_hours, 720) * 15)::int as secs) w
    where location_id = p_location and not learning and not exists (select 1 from public.events w where w.warmup and w.location_id = public.readings.location_id
        and public.readings.recorded_at between w.started_at and coalesce(w.ended_at, w.last_above_at))
      and recorded_at > now() - make_interval(hours => least(p_hours, 720))
    group by 1
  ) q
$$;

create or replace function public.get_hourly(p_location int default null, p_days int default 30) returns jsonb
language sql stable security definer set search_path = '' as $$
  with s as (select noticeable, strong, sample_seconds from public.settings where id = 1)
  select jsonb_agg(jsonb_build_object('hour', h, 'noticeable_min', coalesce(n,0), 'strong_min', coalesce(st,0)) order by h)
  from generate_series(0,23) h
  left join (
    select extract(hour from r.recorded_at at time zone 'Asia/Kuala_Lumpur')::int as hr,
           round(count(*) filter (where r.odour_index >= s.noticeable and r.odour_index < s.strong) * s.sample_seconds / 60.0) as n,
           round(count(*) filter (where r.odour_index >= s.strong) * s.sample_seconds / 60.0) as st
    from public.readings r, s
    where not r.learning and not exists (select 1 from public.events w where w.warmup and w.location_id = r.location_id
        and r.recorded_at between w.started_at and coalesce(w.ended_at, w.last_above_at))
      and r.recorded_at > now() - make_interval(days => least(p_days, 365))
      and (p_location is null or r.location_id = p_location)
    group by 1, s.sample_seconds
  ) x on x.hr = h
$$;

create or replace function public.get_summary(p_from timestamptz, p_to timestamptz, p_location int default null) returns jsonb
language sql stable security definer set search_path = '' as $$
  with e as (
    select ev.*, extract(epoch from coalesce(ev.ended_at, ev.last_above_at) - ev.started_at) / 60 as mins
    from public.events ev
    where not ev.warmup and ev.started_at >= p_from and ev.started_at < p_to
      and (p_location is null or ev.location_id = p_location)
  ), per_day as (
    select (started_at at time zone 'Asia/Kuala_Lumpur')::date as d, count(*) c,
           count(*) filter (where strong_at is not null) sc from e group by 1
  )
  select jsonb_build_object(
    'events', (select count(*) from e),
    'strong_events', (select count(*) from e where strong_at is not null),
    'total_minutes', (select coalesce(round(sum(mins)),0) from e),
    'avg_minutes', (select coalesce(round(avg(mins)),0) from e),
    'days_with_odour', (select count(*) from per_day),
    'peak_index', (select max(peak_index) from e),
    'by_day', (select coalesce(jsonb_agg(jsonb_build_object('d', d, 'events', c, 'strong', sc) order by d), '[]'::jsonb) from per_day),
    'by_location', (select coalesce(jsonb_agg(jsonb_build_object('location', l.name, 'events', x.c, 'strong', x.sc, 'minutes', x.m) order by x.c desc), '[]'::jsonb)
       from (select location_id, count(*) c, count(*) filter (where strong_at is not null) sc, round(sum(mins)) m from e group by 1) x
       join public.locations l on l.id = x.location_id))
$$;

create or replace function public.get_events(p_from timestamptz, p_to timestamptz, p_location int default null, p_limit int default 100)
returns jsonb language sql stable security definer set search_path = '' as $$
  select coalesce(jsonb_agg(row_to_json(t) order by t.started_at desc), '[]'::jsonb) from (
    select e.id, l.name as location, e.started_at, e.ended_at, round(e.peak_index::numeric,1) as peak_index,
           e.strong_at is not null as strong, e.backfilled,
           round(extract(epoch from coalesce(e.ended_at, e.last_above_at) - e.started_at) / 60) as minutes
    from public.events e join public.locations l on l.id = e.location_id
    where not e.warmup and e.started_at >= p_from and e.started_at < p_to
      and (p_location is null or e.location_id = p_location)
    order by e.started_at desc limit least(p_limit, 1000)
  ) t
$$;

revoke all on function private.mark_warmup() from public, anon, authenticated;
