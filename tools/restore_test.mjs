// Rebuilds the whole database from the SQL files and puts the exported readings back, then checks nothing changed.
//   node tools/restore_test.mjs path/to/node1_readings_per_minute.csv [runs]
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { makeDb } from './pg.mjs';
const rows = readFileSync(process.argv[2], 'utf8').trim().split('\n').slice(1).map(l => l.split(','));
const line = r => [r[0], ...r.slice(3).map(Number)].join('|');
const want = createHash('sha256').update(rows.map(line).join('\n')).digest('hex');
for (let k = 1; k <= Number(process.argv[3] || 3); k++) {
  const t0 = performance.now(), db = await makeDb(), t1 = performance.now();
  await db.exec(`insert into locations (id, name) values (2, 'Lekiu'); insert into devices (id, key_hash, location_id) values ('NODE-1', '', 2)`);
  for (let i = 0; i < rows.length; i += 1000)
    await db.query(`insert into readings (device_id, location_id, recorded_at, r1, r2, r3, r4, odour_index, level, temperature, humidity)
      select 'NODE-1', 2, (x->>0)::timestamptz, (x->>3)::real, (x->>4)::real, (x->>5)::real, (x->>6)::real, (x->>7)::real, private.level_of((x->>7)::real), (x->>8)::real, (x->>9)::real from jsonb_array_elements($1::jsonb) x`, [JSON.stringify(rows.slice(i, i + 1000))]);
  const got = (await db.query(`select recorded_at t, r1, r2, r3, r4, odour_index i, temperature tc, humidity h from readings order by recorded_at`)).rows;
  const have = createHash('sha256').update(got.map(g => [g.t.toISOString().replace('.000', ''), g.r1, g.r2, g.r3, g.r4, g.i, g.tc, g.h].map((v, n) => n ? Number(v) : v).join('|')).join('\n')).digest('hex');
  console.log(`run ${k}: schema ${((t1 - t0) / 1000).toFixed(1)} s, data ${((performance.now() - t1) / 1000).toFixed(1)} s, ${got.length} of ${rows.length} rows, ${have === want ? 'identical' : 'DIFFERENT'}`);
}
