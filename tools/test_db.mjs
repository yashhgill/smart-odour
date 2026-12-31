import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { makeDb, rpc } from './pg.mjs';

let db, KEY, loc, loc2;
const ADMIN = '11111111-1111-1111-1111-111111111111';
const asAdmin = { role: 'authenticated', uid: ADMIN };
const iso = minsAgo => new Date(Math.floor(Date.now() / 60000) * 60000 - minsAgo * 60000).toISOString();
const row = (minsAgo, i, extra = {}) => ({ t: iso(minsAgo), i, r: Array(4).fill(4 ** (Math.min(100, Math.max(0, i)) / 100)), tc: 29, h: 80, ...extra });
const send = (rows, key = KEY, dev = 'NODE-1') => rpc(db, 'ingest', { p_device: dev, p_key: key, p_rows: rows, p_meta: { fw: 't', rssi: -60, q: 0 } });
const q1 = async (s, a) => (await db.query(s, a)).rows;
const reset = () => db.exec(`delete from alerts; delete from events; delete from readings; delete from smell_reports; delete from device_stats; delete from net.sent; delete from private.config;`);

before(async () => {
  db = await makeDb();
  await db.query('insert into app_admins values ($1)', [ADMIN]);
  loc = await rpc(db, 'admin_save_location', { p_id: null, p_name: 'Kolej Kediaman Lestari', p_kind: 'residence', p_active: true }, asAdmin);
  loc2 = await rpc(db, 'admin_save_location', { p_id: null, p_name: 'Kolej Kediaman Lekiu (Satria)', p_kind: 'residence', p_active: true }, asAdmin);
  KEY = (await rpc(db, 'admin_save_device', { p_id: 'NODE-1', p_location: loc }, asAdmin)).key;
});

test('wrong device key is refused with 401 and stores nothing', async () => {
  await reset();
  await assert.rejects(send([row(1, 10)], 'bad-key'), e => e.code === 'PT401');
  await assert.rejects(send([row(1, 10)], KEY, 'NOPE'), e => e.code === 'PT401');
  assert.equal((await q1('select count(*)::int c from readings'))[0].c, 0);
});

test('valid readings are stored and thresholds come back to the device', async () => {
  await reset();
  const r = await send([row(1, 10)]);
  assert.equal(r.accepted, 1); assert.equal(r.noticeable, 30); assert.equal(r.strong, 60);
});

test('retrying the same batch creates no duplicates (idempotent delivery)', async () => {
  await reset();
  const batch = [row(5, 10), row(4, 11), row(3, 12)];
  assert.equal((await send(batch)).accepted, 3);
  const again = await send(batch);
  assert.equal(again.accepted, 0); assert.equal(again.duplicates, 3);
  assert.equal((await q1('select count(*)::int c from readings'))[0].c, 3);
});

test('bad values are rejected, good rows in the same batch still store', async () => {
  await reset();
  const r = await send([row(3, 150), row(2, 10, { h: 140 }), { t: 'garbage', i: 5 }, { t: new Date(Date.now() + 36e5).toISOString(), i: 5 }, row(1, 10)]);
  assert.equal(r.accepted, 1); assert.equal(r.rejected, 4);
});

test('oversized batch is refused', async () => {
  await reset();
  await assert.rejects(send(Array.from({ length: 61 }, (_, i) => row(i + 1, 5))), e => e.code === 'PT400');
});

test('a short spike does not open an event or alert', async () => {
  await reset();
  await send([row(6, 10), row(5, 90), row(4, 10), row(3, 10)]);
  assert.equal((await q1('select count(*)::int c from events'))[0].c, 0);
  assert.equal((await q1('select count(*)::int c from alerts'))[0].c, 0);
});

test('sustained odour opens one event, escalates to strong, then clears', async () => {
  await reset();
  await send([row(40, 10), row(39, 35), row(38, 36), row(37, 40)]);
  let ev = await q1('select * from events');
  assert.equal(ev.length, 1); assert.equal(ev[0].ended_at, null);
  await send([row(36, 70), row(35, 72), row(34, 75)]);
  ev = await q1('select * from events');
  assert.equal(ev.length, 1); assert.ok(ev[0].strong_at); assert.equal(Math.round(ev[0].peak_index), 75);
  await send(Array.from({ length: 12 }, (_, k) => row(33 - k, 10)));
  ev = await q1('select * from events');
  assert.ok(ev[0].ended_at, 'event should be closed');
  const kinds = (await q1('select kind from alerts order by id')).map(a => a.kind);
  assert.deepEqual(kinds, []);   // 34+ minutes old, so backfilled: nothing is announced
  assert.equal(ev[0].backfilled, true);
});

test('live event sends noticeable, strong and cleared to subscribers once each', async () => {
  await reset();
  await db.exec(`insert into private.config values ('telegram_token','T'); delete from telegram_subscribers; insert into telegram_subscribers (chat_id) values (55)`);
  await send([row(15, 35), row(14, 36), row(13, 37)]);
  await send([row(12, 70), row(11, 72), row(10, 75)]);
  await send(Array.from({ length: 10 }, (_, k) => row(9 - k, 10)));
  const a = await q1('select kind, audience, status, message from alerts order by id');
  assert.deepEqual(a.map(x => x.kind), ['noticeable', 'strong', 'cleared']);
  assert.ok(a.every(x => x.status === 'sent' && x.audience === 'public'));
  assert.equal((await q1('select count(*)::int c from net.sent'))[0].c, 3);
  assert.match(a[0].message, /Kolej Kediaman Lestari/);
});

test('alerts are skipped, not stuck, when Telegram is not configured', async () => {
  await reset();
  await send([row(4, 35), row(3, 36), row(2, 37)]);
  assert.equal((await q1(`select status from alerts`))[0].status, 'skipped');
});

test('readings during learning never open events', async () => {
  await reset();
  await send([row(4, 80, { l: true }), row(3, 80, { l: true }), row(2, 80, { l: true })]);
  assert.equal((await q1('select count(*)::int c from events'))[0].c, 0);
});

test('offline device alerts the admin once, recovery alerts once', async () => {
  await reset();
  await db.exec(`update devices set last_seen = now() - interval '20 minutes', offline_alerted = false`);
  await db.exec('select private.housekeeping()'); await db.exec('select private.housekeeping()');
  let a = await q1('select kind, audience from alerts');
  assert.deepEqual(a, [{ kind: 'offline', audience: 'admin' }]);
  await send([row(1, 5)]);
  a = await q1('select kind from alerts order by id');
  assert.deepEqual(a.map(x => x.kind), ['offline', 'online']);
});

test('summary and hourly reports count frequency and time of day', async () => {
  await reset();
  await send([row(30, 35), row(29, 36), row(28, 37), ...Array.from({ length: 12 }, (_, k) => row(27 - k, 5))]);
  const s = await rpc(db, 'get_summary', { p_from: iso(60), p_to: iso(-5) });
  assert.equal(s.events, 1); assert.equal(s.days_with_odour, 1); assert.equal(s.by_location[0].location, 'Kolej Kediaman Lestari');
  const hr = await rpc(db, 'get_hourly', { p_days: 1 });
  assert.equal(hr.length, 24);
  assert.equal(hr.reduce((n, h) => n + Number(h.noticeable_min), 0), 3);
  const ev = await rpc(db, 'get_events', { p_from: iso(60), p_to: iso(-5) });
  assert.equal(ev[0].location, 'Kolej Kediaman Lestari');
});

test('public status shows level, location and online state', async () => {
  await reset();
  await send([row(1, 65)]);
  const s = await rpc(db, 'get_status');
  const l = s.locations.find(x => x.name === 'Kolej Kediaman Lestari');
  assert.equal(l.level, 2); assert.equal(l.online, true);
  assert.equal(s.settings.calibrated, false);
  assert.equal(s.locations.find(x => x.name === 'Kolej Kediaman Lekiu (Satria)').has_device, false);
});

test('anonymous users cannot read tables or call admin functions', async () => {
  await reset();
  for (const t of ['readings', 'devices', 'alerts', 'settings']) {
    await assert.rejects(db.transaction(async tx => { await tx.exec('set local role anon'); await tx.query(`select * from public.${t}`); }), /permission denied/);
  }
  await assert.rejects(rpc(db, 'admin_overview'), /permission denied/);
  await assert.rejects(rpc(db, 'admin_overview', {}, { role: 'authenticated', uid: '22222222-2222-2222-2222-222222222222' }), e => e.code === 'PT403');
  assert.ok((await rpc(db, 'admin_overview', {}, asAdmin)).devices.length === 1);
});

test('smell reports are validated and rate limited', async () => {
  await reset();
  assert.equal((await rpc(db, 'submit_report', { p_location: loc, p_level: 1, p_note: 'x'.repeat(500) })).ok, true);
  assert.equal((await q1('select length(note) n from smell_reports'))[0].n, 200);
  await assert.rejects(rpc(db, 'submit_report', { p_location: loc, p_level: 7 }), e => e.code === 'PT400');
  for (let i = 0; i < 29; i++) await rpc(db, 'submit_report', { p_location: loc, p_level: 0 });
  await assert.rejects(rpc(db, 'submit_report', { p_location: loc, p_level: 0 }), e => e.code === 'PT429');
});

test('calibration suggests thresholds that separate smell reports', async () => {
  await reset();
  const rows = []; const reports = [];
  for (let k = 0; k < 30; k++) {
    const level = k % 3; const i = level === 0 ? 10 + (k % 5) : level === 1 ? 42 + (k % 5) : 75 + (k % 5);
    rows.push(row(30 * k + 20, i, { l: true }));
    reports.push([loc, level, iso(30 * k + 20)]);
  }
  await send(rows.slice(0, 30));
  for (const [a, b, c] of reports) await db.query('insert into smell_reports (location_id, level, created_at) values ($1,$2,$3)', [a, b, c]);
  await db.exec('update readings set learning = false');
  const c = await rpc(db, 'admin_calibration', { p_days: 30 }, asAdmin);
  assert.equal(c.pairs, 30);
  assert.ok(c.suggest_noticeable > 14 && c.suggest_noticeable <= 42, `noticeable ${c.suggest_noticeable}`);
  assert.ok(c.suggest_strong > 46 && c.suggest_strong <= 75, `strong ${c.suggest_strong}`);
  assert.equal(c.agreement_at_current, 100);
});

test('reliability report computes delivery rate, replays and gaps', async () => {
  await reset();
  // 60 expected minutes. 50 delivered; a 10-minute gap was then replayed; retry adds duplicates.
  const all = Array.from({ length: 60 }, (_, k) => row(k + 3, 5));
  const live = all.filter((_, k) => k < 20 || k >= 30);
  await send(live.slice(0, 50));
  const replay = all.slice(20, 30);
  await send(replay); await send(replay);
  const from = iso(62), to = iso(2);
  const r = await rpc(db, 'admin_reliability', { p_device: 'NODE-1', p_from: from, p_to: to }, asAdmin);
  assert.equal(r.stored, 60); assert.equal(r.duplicates_in_table, 0);
  assert.equal(r.duplicates_rejected, 10); assert.ok(r.replayed >= 58 - 3);
  assert.equal(r.delivery_pct, 100);
});

test('moving a device to a new location closes its open event and keeps its key', async () => {
  await reset();
  await send([row(4, 35), row(3, 36), row(2, 37)]);
  const res = await rpc(db, 'admin_save_device', { p_id: 'NODE-1', p_location: loc2 }, asAdmin);
  assert.equal(res.key, null);
  assert.ok((await q1('select ended_at from events'))[0].ended_at);
  assert.equal((await send([row(1, 5)])).accepted, 1);
  assert.equal((await q1('select location_id from readings order by recorded_at desc limit 1'))[0].location_id, loc2);
  await rpc(db, 'admin_save_device', { p_id: 'NODE-1', p_location: loc }, asAdmin);
});

test('map positions are saved, shown publicly, kept on a rename and range checked', async () => {
  await rpc(db, 'admin_save_location', { p_id: loc2, p_name: 'Kolej Kediaman Lekiu (Satria)', p_kind: 'residence', p_active: true, p_lat: 2.31108, p_lng: 102.3137 }, asAdmin);
  await rpc(db, 'admin_save_location', { p_id: loc2, p_name: 'Kolej Kediaman Lekiu (Satria)', p_kind: 'residence', p_active: true }, asAdmin);
  const l = (await rpc(db, 'get_status', {})).locations.find(x => x.id === loc2);
  assert.equal(l.lat, 2.31108); assert.equal(l.lng, 102.3137);
  await assert.rejects(rpc(db, 'admin_save_location', { p_id: loc2, p_name: 'x', p_kind: 'residence', p_active: true, p_lat: 95, p_lng: 102 }, asAdmin), /out of range/);
});

const update = (chat, text, type = 'private') => ({ message: { chat: { id: chat, type }, text } });
const bot = async (text, chat = 101) => rpc(db, 'telegram_update', { p_secret: 'hook', p_update: update(chat, text) });
const setBot = () => db.exec(`select private.set_telegram('TKN'); update private.config set value = 'hook' where key = 'telegram_webhook_secret'; update private.config set value = 'CODE1' where key = 'telegram_admin_code'; delete from net.sent; delete from telegram_subscribers;`);

test('bot refuses a wrong secret, ignores groups, and handles start, status and stop', async () => {
  await reset(); await setBot();
  await assert.rejects(rpc(db, 'telegram_update', { p_secret: 'nope', p_update: update(101, '/start') }), e => e.code === 'PT401');
  assert.equal(await rpc(db, 'telegram_update', { p_secret: 'hook', p_update: update(-5, '/start', 'group') }), null);
  const hi = await bot('/start');
  assert.equal(hi.method, 'sendMessage'); assert.equal(hi.chat_id, 101); assert.match(hi.text, /Kolej Kediaman Lestari/);
  assert.equal((await q1('select active from telegram_subscribers where chat_id = 101'))[0].active, true);
  assert.match((await bot('/status')).text, /Lekiu/);
  await bot('/stop');
  assert.equal((await q1('select active from telegram_subscribers where chat_id = 101'))[0].active, false);
  assert.match((await bot('hello')).text, /Commands/);
});

test('public alerts reach every active subscriber, device alerts only admins', async () => {
  await reset(); await setBot();
  await bot('/start', 201); await bot('/start', 202); await bot('/start', 203); await bot('/stop', 203);
  assert.match((await bot('/admin WRONG', 202)).text, /not right/);
  assert.match((await bot('/admin CODE1', 202)).text, /device alerts/);
  await db.exec(`select private.queue_alert('strong', 'public', ${loc}, null, 'pub'); select private.queue_alert('offline', 'admin', ${loc}, null, 'adm'); select private.flush_alerts();`);
  const sent = await q1(`select body->>'chat_id' c, body->>'text' t from net.sent order by 1, 2`);
  assert.deepEqual(sent.map(x => x.c + x.t), ['201pub', '202adm', '202pub']);
  assert.ok((await q1(`select 1 from net.sent where url like '%botTKN/sendMessage'`)).length);
});

test('a location in test mode sends no public alert but keeps device alerts, and is labelled', async () => {
  await reset(); await setBot(); await bot('/start', 301); await bot('/admin CODE1', 301);
  await assert.rejects(rpc(db, 'admin_set_test_mode', { p_location: loc, p_on: true }), e => e.code !== undefined);
  await rpc(db, 'admin_set_test_mode', { p_location: loc, p_on: true }, asAdmin);
  await db.exec(`select private.queue_alert('strong', 'public', ${loc}, null, 'pub'); select private.queue_alert('offline', 'admin', ${loc}, null, 'adm'); select private.flush_alerts();`);
  assert.deepEqual((await q1(`select body->>'text' t from net.sent`)).map(x => x.t), ['adm']);
  assert.equal((await q1(`select status from alerts where message = 'pub'`))[0].status, 'skipped');
  assert.equal((await rpc(db, 'get_status')).locations.find(l => l.id === loc).test_mode, true);
  assert.match((await bot('/status', 301)).text, /test sensor/);
  await rpc(db, 'admin_set_test_mode', { p_location: loc, p_on: false }, asAdmin);
});

test('test readings can only be cleared in test mode', async () => {
  await reset();
  await send([row(1, 5)]);
  await assert.rejects(rpc(db, 'admin_clear_test_data', { p_location: loc }, asAdmin), e => e.code === 'PT400');
  assert.equal((await q1('select count(*)::int n from readings'))[0].n, 1);
  await rpc(db, 'admin_set_test_mode', { p_location: loc, p_on: true }, asAdmin);
  assert.equal(await rpc(db, 'admin_clear_test_data', { p_location: loc }, asAdmin), 1);
  assert.equal((await q1('select count(*)::int n from readings'))[0].n, 0);
  await rpc(db, 'admin_set_test_mode', { p_location: loc, p_on: false }, asAdmin);
});

test('a command from the admin reaches the device once, and needs an admin', async () => {
  await reset();
  await assert.rejects(rpc(db, 'admin_send_command', { p_device: 'NODE-1', p_command: 'relearn' }), e => e.code !== undefined);
  await assert.rejects(rpc(db, 'admin_send_command', { p_device: 'NODE-1', p_command: 'format' }, asAdmin), e => e.code === 'PT400');
  await rpc(db, 'admin_send_command', { p_device: 'NODE-1', p_command: 'relearn' }, asAdmin);
  assert.equal((await send([row(2, 5)])).command, 'relearn');
  const again = await send([row(1, 5)]);
  assert.equal(again.command, undefined); assert.equal(again.accepted, 1);
  await rpc(db, 'admin_send_command', { p_device: 'NODE-1', p_command: 'restart' }, asAdmin);
  await assert.rejects(send([row(0, 5)], 'bad-key'), e => e.code === 'PT401');
  assert.equal((await q1(`select pending_command c from devices where id = 'NODE-1'`))[0].c, 'restart');
  await db.exec(`update devices set pending_command = null`);
});

test('anon cannot reach the private ingest or bot setup directly', async () => {
  await assert.rejects(db.transaction(async tx => { await tx.exec('set local role anon'); await tx.query(`select private.set_telegram('x')`); }));
  await assert.rejects(db.transaction(async tx => { await tx.exec('set local role anon'); await tx.query(`select private.ingest_core('a','b','[]'::jsonb,'{}'::jsonb)`); }));
});

test('Wi-Fi commands reach the device as JSON, and the admin never sees the password', async () => {
  await reset();
  await assert.rejects(rpc(db, 'admin_device_command', { p_device: 'NODE-1', p_command: { cmd: 'scan' } }), e => e.code !== undefined);
  await assert.rejects(rpc(db, 'admin_device_command', { p_device: 'NODE-1', p_command: { cmd: 'wifi_add', ssid: 'Hotspot', pass: 'short' } }, asAdmin), e => e.code === 'PT400');
  await rpc(db, 'admin_device_command', { p_device: 'NODE-1', p_command: { cmd: 'wifi_add', ssid: 'Satria Hotspot ', pass: 'secret123', now: true } }, asAdmin);
  const ov = await rpc(db, 'admin_overview', {}, asAdmin);
  assert.equal(ov.devices.find(d => d.id === 'NODE-1').pending_command, 'wifi_add');
  assert.ok(!JSON.stringify(ov).includes('secret123'));
  const got = await send([row(1, 5)]);
  assert.deepEqual(got.command, { cmd: 'wifi_add', ssid: 'Satria Hotspot ', pass: 'secret123', now: true });
  assert.equal((await q1(`select pending_command c from devices where id = 'NODE-1'`))[0].c, null);
});

test('the device reports its networks and command results', async () => {
  await reset();
  await rpc(db, 'ingest', { p_device: 'NODE-1', p_key: KEY, p_rows: [], p_meta: { fw: 't', ssid: 'Home', saved: ['Home', 'Hotspot'], scan: [{ s: 'Home', r: -50, e: true }], report: 'Connected to Hotspot' } });
  const d = (await rpc(db, 'admin_overview', {}, asAdmin)).devices.find(x => x.id === 'NODE-1');
  assert.equal(d.wifi_ssid, 'Home'); assert.deepEqual(d.wifi_saved, ['Home', 'Hotspot']);
  assert.equal(d.wifi_scan[0].s, 'Home'); assert.equal(d.last_report, 'Connected to Hotspot');
  await send([row(1, 5)]);   // a normal upload keeps what was reported
  assert.equal((await rpc(db, 'admin_overview', {}, asAdmin)).devices.find(x => x.id === 'NODE-1').wifi_ssid, 'Home');
});

test('firmware updates only come from the project storage, with a checksum', async () => {
  const sha = 'a'.repeat(64), url = 'https://nikdxqsardermmjkfudv.supabase.co/storage/v1/object/sign/firmware/fw.bin?token=x';
  await assert.rejects(rpc(db, 'admin_device_command', { p_device: 'NODE-1', p_command: { cmd: 'update', url: 'https://evil.example/fw.bin', sha256: sha } }, asAdmin), e => e.code === 'PT400');
  await assert.rejects(rpc(db, 'admin_device_command', { p_device: 'NODE-1', p_command: { cmd: 'update', url } }, asAdmin), e => e.code === 'PT400');
  await rpc(db, 'admin_device_command', { p_device: 'NODE-1', p_command: { cmd: 'update', url, sha256: sha, version: '2.4.0' } }, asAdmin);
  assert.equal((await send([row(1, 5)])).command.cmd, 'update');
});

test('raw values and sensor names are stored, and a swap never mixes two sensors in one average', async () => {
  await reset();
  await send([row(3, 5, { r: [1.1, 1, 1.2, 1], a: [900, 1900, 547, 210] }), row(2, 5, { r: [1.1, 1, 1.2, 1], a: [902, 1904, 549, 212] })]);
  const from = iso(10), to = iso(-1);
  let t = await rpc(db, 'get_sensor_trend', { p_location: loc, p_from: from, p_to: to, p_bucket_s: 3600 });
  assert.equal(t.sensors[3], 'MQ-7 B');
  assert.equal(t.rows.reduce((n, r) => n + r.n, 0), 2);
  assert.ok(t.rows[0].a[0] >= 900 && t.rows[0].a[0] <= 902); assert.equal(t.rows[0].r[0], 1.1);
  await rpc(db, 'ingest', { p_device: 'NODE-1', p_key: KEY, p_rows: [], p_meta: { sensors: ['MQ-5', 'MQ-6', 'MQ-7', 'MQ-135'] } });
  t = await rpc(db, 'get_sensor_trend', { p_location: loc, p_from: from, p_to: to });
  assert.equal(t.sensors[3], 'MQ-135'); assert.equal(t.rows.length, 0);
  await db.exec(`update devices set sensors = default, sensors_since = null`);
});

test('a controlled test records three phases apart from public data, and matches Excel statistics', async () => {
  await reset();
  await assert.rejects(rpc(db, 'admin_test_start', { p_device: 'NODE-1', p_name: 'Egg' }), e => e.code !== undefined);
  const id = await rpc(db, 'admin_test_start', { p_device: 'NODE-1', p_name: 'Egg', p_interval: 10, p_samples: 120, p_distance: 10, p_notes: 'boiled', p_ref_label: 'TVOC', p_ref_unit: 'mg/m3' }, asAdmin);
  await assert.rejects(rpc(db, 'admin_test_start', { p_device: 'NODE-1', p_name: 'Two' }, asAdmin), e => e.code === 'PT400');
  assert.deepEqual((await send([row(1, 5)])).command, { cmd: 'test', session: id, phase: 'baseline', every: 10, n: 120 });
  assert.equal((await q1(`select test_mode t from locations where id = ${loc}`))[0].t, true);
  // Ten sample values; the expected SD divides by n - 1, as STDEV.S does in Excel.
  const v = [138, 138, 140, 138, 139, 138, 139, 140, 139, 139];
  const rows = v.map((x, i) => ({ p: 'baseline', n: i + 1, t: iso(5), a: [x, 200, 0, 4095], tc: 29, h: 60 }));
  const sendT = (r, k = KEY) => rpc(db, 'ingest_test', { p_device: 'NODE-1', p_key: k, p_session: id, p_rows: r });
  await assert.rejects(sendT(rows, 'bad'), e => e.code === 'PT401');
  assert.equal((await sendT(rows)).accepted, 10);
  assert.equal((await sendT(rows)).accepted, 0);                                     // a resend adds nothing
  assert.equal((await sendT([{ p: 'baseline', n: 121, a: [1, 1, 1, 1] }, { p: 'baseline', n: 11, a: [5000, 1, 1, 1] }])).accepted, 0);
  const s = (await rpc(db, 'admin_test', { p_session: id }, asAdmin)).stats.baseline;
  assert.equal(s[0].n, 10); assert.equal(s[0].mean, 138.8);
  const mean = v.reduce((a, b) => a + b) / 10, sd = Math.sqrt(v.reduce((a, b) => a + (b - mean) ** 2, 0) / 9);
  assert.ok(Math.abs(s[0].sd - sd) < 1e-4); assert.ok(Math.abs(s[0].cv - 100 * sd / mean) < 1e-4);
  assert.equal(s[2].cv, null); assert.equal(s[3].stuck, true); assert.equal(s[1].stuck, false);
  await assert.rejects(rpc(db, 'admin_test_phase', { p_session: id, p_phase: 'baseline' }, asAdmin), e => e.code === 'PT400');
  await rpc(db, 'admin_test_phase', { p_session: id, p_phase: 'exposure' }, asAdmin);
  assert.equal((await send([row(0, 5)])).command.phase, 'exposure');
  await rpc(db, 'admin_test_ref', { p_session: id, p_phase: 'exposure', p_value: 0.42 }, asAdmin);
  await rpc(db, 'admin_test_end', { p_session: id }, asAdmin);
  assert.equal((await q1(`select test_mode t from locations where id = ${loc}`))[0].t, false);
  assert.equal((await rpc(db, 'admin_test', { p_session: id }, asAdmin)).refs.length, 1);
  assert.equal((await q1('select count(*)::int c from readings'))[0].c, 2);          // only the two monitoring rows
  await db.exec('delete from test_sessions; update devices set pending_command = null');
});

test('an odour during a controlled test never alerts the public', async () => {
  await reset();
  await db.exec(`insert into private.config values ('telegram_token','T') on conflict (key) do nothing; insert into telegram_subscribers (chat_id) values (77) on conflict do nothing`);
  const id = await rpc(db, 'admin_test_start', { p_device: 'NODE-1', p_name: 'Egg' }, asAdmin);
  for (let m = 6; m >= 0; m--) await send([row(m, 80)]);
  assert.equal((await q1(`select count(*)::int c from alerts where audience = 'public' and status = 'sent'`))[0].c, 0);
  await rpc(db, 'admin_test_end', { p_session: id }, asAdmin);
  await db.exec('delete from test_sessions; delete from telegram_subscribers; update devices set pending_command = null');
});

test('the bot can send a phone a test alert, and says since when a sensor is off', async () => {
  await reset();
  await db.exec(`insert into private.config values ('telegram_token','T'), ('telegram_webhook_secret','S')`);
  const say = text => rpc(db, 'telegram_update', { p_secret: 'S', p_update: { message: { text, chat: { id: 55, type: 'private' } } } });
  await assert.rejects(rpc(db, 'telegram_update', { p_secret: 'no', p_update: {} }), e => e.code === 'PT401');
  assert.match((await say('/test')).text, /not subscribed yet/);
  assert.match((await q1('select body from net.sent'))[0].body.text, /^TEST ONLY/);
  await say('/start');
  assert.match((await say('/test')).text, /You are subscribed/);
  await db.exec(`update devices set last_seen = now() - interval '1 day' where id = 'NODE-1'`);
  assert.match((await say('/status')).text, /switched off since/);
  assert.match((await say('hello')).text, /\/test/);
  await db.exec('delete from telegram_subscribers');
});

test('odour alerts can be paused while device alerts still go out', async () => {
  await reset();
  await db.exec(`insert into private.config values ('telegram_token','T'); insert into telegram_subscribers (chat_id, is_admin) values (9, true)`);
  const push = () => db.exec(`select private.queue_alert('strong', 'public', ${loc}, null, 'pub'); select private.queue_alert('offline', 'admin', ${loc}, null, 'adm'); select private.flush_alerts();`);
  await assert.rejects(rpc(db, 'admin_set_odour_alerts', { p_on: false }), e => e.code !== undefined);
  await rpc(db, 'admin_set_odour_alerts', { p_on: false }, asAdmin); await push();
  assert.deepEqual((await q1(`select body->>'text' t from net.sent`)).map(x => x.t), ['adm']);
  await rpc(db, 'admin_set_odour_alerts', { p_on: true }, asAdmin); await push();
  assert.deepEqual((await q1(`select body->>'text' t from net.sent`)).map(x => x.t), ['adm', 'pub', 'adm']);
  await db.exec('delete from telegram_subscribers');
});

const botSetup = async (...chats) => { await reset(); await db.exec(`delete from telegram_subscribers; insert into private.config values ('telegram_token','T'), ('telegram_webhook_secret','hook')`); for (const c of chats) await bot('/start', c); await db.exec('delete from net.sent'); };
const texts = async () => (await q1(`select body->>'text' t from net.sent`)).map(x => x.t);

test('a sensor that was just switched on reports warming up, not an odour, and alerts work once it settles', async () => {
  await botSetup(61);
  await send([row(3000, 5)]);                                            // last reading before it was switched off, two days ago
  await send([row(14, 100), row(13, 98), row(12, 95)]);
  let t = await texts();
  assert.equal(t.length, 1); assert.match(t[0], /warming up.*not an odour alert/);
  assert.match((await bot('/status', 61)).text, /Lestari: sensor warming up since/);
  const site = async () => (await rpc(db, 'get_status')).locations.find(l => l.id === loc).warming_since;
  assert.ok(await site());
  await send(Array.from({ length: 11 }, (_, k) => row(11 - k, 10)));
  t = await texts();
  assert.equal(t.length, 2); assert.match(t[1], /has settled/);
  assert.equal(await site(), null);
  assert.equal((await q1(`select private.warming_since('NODE-1', now()) w`))[0].w, null);
  await db.exec(`update alerts set created_at = created_at - interval '40 minutes'`);
  await send([row(-1, 70), row(-2, 71)]);
  assert.match((await texts()).at(-1), /^STRONG/);
  // Only the real event counts in the history; the warm-up event is kept but marked.
  assert.deepEqual((await q1('select warmup from events order by id')).map(x => x.warmup), [true, false]);
  const range = { p_from: iso(60), p_to: iso(-5) };
  assert.equal((await rpc(db, 'get_summary', range)).events, 1);
  assert.equal((await rpc(db, 'get_events', range)).length, 1);
  assert.equal((await rpc(db, 'get_hourly', { p_days: 1 })).reduce((n, h) => n + h.strong_min + h.noticeable_min, 0), 2);
  await db.exec('delete from telegram_subscribers');
});

test('a network failure without a power cut does not count as warming up', async () => {
  await botSetup(62);
  await send(Array.from({ length: 60 }, (_, k) => row(63 - k, 5)));      // queued rows sent late, no gap in time
  await send([row(3, 70), row(2, 71), row(1, 72)]);
  assert.deepEqual((await texts()).map(x => x.slice(0, 6)), ['STRONG']); // Noticeable at the same moment is not sent as well
  await db.exec('delete from telegram_subscribers');
});

test('a phone that subscribes late sees the alerts others already got', async () => {
  await botSetup(63);
  assert.doesNotMatch((await bot('/start', 64)).text, /last 24 hours/);
  await send([row(3, 70), row(2, 71), row(1, 72)]);
  const late = (await bot('/start', 65)).text, early = (await bot('/status', 63)).text;
  assert.match(late, /last 24 hours:\n.*STRONG odour at Kolej Kediaman Lestari/);
  assert.equal(late.split('last 24 hours:')[1], early.split('last 24 hours:')[1]);
  await db.exec('delete from telegram_subscribers');
});

test('two sensors must agree: one drifting sensor alone never raises the index', async () => {
  await reset();
  const at = async (m, r) => { await send([row(m, 99, { r })]); return (await q1('select odour_index i, level from readings order by recorded_at desc limit 1'))[0]; };
  assert.deepEqual(await at(9, [1.03, 1.06, 1, 4]), { i: 4.2, level: 0 });      // MQ-7 B alone, whatever index the node sent
  assert.deepEqual(await at(8, [1, 1, 1, 50]), { i: 0, level: 0 });
  assert.deepEqual(await at(7, [2, 1, 2, 1]), { i: 50, level: 1 });
  assert.deepEqual(await at(6, [4, 9, 1, 1]), { i: 100, level: 2 });
  const bad = await send([row(5, 500)]); assert.equal(bad.rejected, 1);        // an impossible index is still refused
});
