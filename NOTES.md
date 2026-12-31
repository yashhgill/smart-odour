# Notes

## 2026-11-07: PSM 2 rebuild (branch psm2-rebuild, not yet committed)
Changed: replaced the Cloudflare stack with Supabase and a static dashboard; new Odour Index and events; glass dashboard with satellite map; plain-word LCD; USB recorder (tools/usb_node.py); parametric enclosure with STLs; PSM 2 report built from the PSM 1 docx by report/build_report.py from report/content.txt.
Verified: 19 database tests, firmware logic tests, USB tool tests on simulated lines, ESP32 compile, enclosure fit check.
Not verified: nothing has run on real hardware, on a real Supabase project, or been printed. Report page layout is not fully checked in Word.
Next: plug in the board and run tools/usb_node.py; confirm pin positions (Lestari is a guess); add dividers; deploy; 72-hour test; fill yellow blanks in the report.

## TV bridge and real map pins (2026-11-07)
Changed: map pins now come from OpenStreetMap and were checked on satellite imagery (farm-side pin and "main" cafeteria still need confirming with Azira); farm labelled on the map. tools/tv_bridge fixed so esptool works through the TV over rfc2217 (both reset lines switched together, one queued USB read, no hardware purge). usb_node.py accepts rfc2217:// URLs. The TV light app grabs the ESP32 if it is running, so force-stop it first.
Next: finish the flash backup (firmware/backup, ignored by git, may hold old Wi-Fi details), upload firmware, read live sensors. User must create Supabase with smartodour@gmail.com, add the admin user and supply the old bot's token via BotFather. Students use Telegram with no login; never share the admin login.

## Real database and firmware on the board (2026-11-07)
Changed: Supabase project nikdxqsardermmjkfudv has the schema, 5 locations, 1 admin (smartodour@gmail.com) and a healthy cron job. The public site is now in real-data mode, so it says no sensors online until a device reports. Firmware 2.2.0 is on the board through the TV; old flash saved in firmware/backup (local only). usb_node.py streams board readings to the local dashboard on 8788, which labels them as a local test.
Next: sign in once as admin (not yet tested). Add NODE-1 on the admin page when the board is at a real site, and do not assign bench readings to a campus location on the public site. Fill secrets.h with 2.4 GHz Wi-Fi and the device key, rebuild, upload. Set the Telegram token and channels in private.config and TELEGRAM_LINK in config.js. Afterwards uninstall the TV bridge (adb uninstall my.yashh.espbridge) and reopen the light app.

## Telegram bot, test mode, commands, story and walkthrough (2026-11-07)
Changed: supabase/04_bot_and_control.sql is applied to the live project: students press Start on @utem_odour_alert_bot (no channel), functions/api/telegram.js is the webhook and holds no secret, test mode labels a location and stops its public alerts, admin_send_command queues Re-learn or Restart for the next upload (firmware 2.3.0). Fixed the firmware reading thresholds from the reply. Public page has a Telegram button, story section and first-visit walkthrough (dashboard/tour.js). Lekiu (Satria) is in test mode because the board is in Sunway.
Next: user runs tools/set_secrets.py, adds NODE-1 on the admin page, revokes the shared bot token and runs select private.set_telegram('TOKEN'). Then build and upload firmware 2.3.0 through the TV. At Satria: Clear test readings, turn off test mode, press Re-learn. UTeM Wi-Fi must be plain WPA2 with no login page, or use a hotspot. report/content.txt still says Telegram channel in places.

## Board live on Wi-Fi, phone layout and checklist (2026-11-07)
Changed: the board runs firmware 2.3.1 on room Wi-Fi and uploads to the live database (Lekiu, test mode, first reading 02:51). The Wi-Fi name has a trailing space, so set_secrets.py no longer trims it. Bot token set and one subscriber joined. Phone layout fixed: header fits, 38 px header buttons, events as short cards, map labels flip inside the map, zoom buttons moved to the top right. docs/CHECKLIST.md lists what is built, tested and missing.
Next: add voltage dividers before Satria (docs/WIRING.md). Send /admin code to the bot and test a device alert. Remove the TV bridge when USB is no longer needed: the board only needs power. Enclosure redesign is waiting on measurements. Confirm cafeteria and farm-side pins with Azira.

## OTA proven and compact enclosure (2026-11-14)
Changed: OTA tested for real. Firmware 2.3.2 went over home Wi-Fi with espota (the board is odour-node on mDNS); flash 4 MB with two 1,280 KB app slots, sketch at 87%. See docs/OTA.md. espota needs the sandbox off, because the board connects back to the laptop. New enclosure/build_compact.mjs makes a 122 x 92 x 72 mm box for the Bambu A1: LCD, MQ cans and DHT11 in the lid, fan in the floor, USB at the back, no supports. The base size (80 x 64 x 40) is estimated from a photo.
Next: the user measures the parts, edits P and reruns, then prints the lid as a fit test. Option: pull OTA from the admin page, so updates work off-network.

## Remote Wi-Fi and firmware updates, sample data (2026-11-14)
Changed: supabase/05_wifi_and_updates.sql (applied live) adds Wi-Fi state, command reports and JSON commands (scan, wifi_add, wifi_forget, update) plus a private firmware bucket. Firmware 2.4.1 keeps saved networks in NVS, falls back if a join fails, and pulls signed firmware over HTTPS with a SHA-256 check. Admin page has a Wi-Fi and updates tab. Tested on the board: scan, failed-join fallback, and a remote update 2.4.0 to 2.4.1. supabase/sample_data.sql seeded SAMPLE- readings at the 4 other locations (17,280 rows); Lekiu test mode is off. 28 database tests pass. Older drafts and code copied from Downloads into archive/ (local only).
Next: run select private.clear_sample(); before collecting report results. Add the UTeM network with Save for later before moving the box. Delete firmware files from Storage after each update (they hold secrets). Voltage dividers are still needed.

## Wrong firmware on the board, now 2.4.4 on campus Wi-Fi (2026-12-21)
Changed: another Claude on Azira's Windows laptop had put the old Cloudflare firmware (odour_node_d1) on the board, so every upload got HTTP 500 and the site had no data. Firmware 2.4.4 went back on over Wi-Fi with espota. It merges that laptop's 2.4.2 (campus network, LCD refresh, fan held on), with campus details now in secrets.h (CAMPUS_SSID, CAMPUS_PASSWORD). UTeM-IOT gives no NTP, so the clock is set from the server's Date header. Sending BASELINE over USB takes the current air as clean without 24 h of learning; this was done indoors on 21 Dec, after one sensor read 31x its old baseline. The project is copied to Documents\smart-odour on the laptop (SSH over Tailscale). USB flashing from that laptop needs the BOOT button held; Wi-Fi updates work.
Next: only upload firmware/odour_node, never odour_node_d1 or odour_node_v1x. Voltage dividers are still missing. The other 4 locations hold sample data from November. Remove laptop access with archive/laptop-access/undo.ps1 when finished.

## PSM 2 presentation slides (2026-12-21)
Changed: made a 20-slide deck with a speaker script (Claude Slides, private link; PDFs and source in report/slides-psm2, local only; PDFs also on the laptop's Desktop and in Documents\smart-odour\slides). Facts follow the 23 Nov report. New slides explain how MQ sensors react to farm odour after rain (Liu et al. 2007, Moufid et al. 2021) and how to separate smell from humidity (DHT11 correction, smell reports within 5 minutes, rain-without-smell check). Fan checked: firmware switches it on at boot and never off.
Not verified: field results, rain test, fan seen spinning, live deck view in Chrome (checked as a local render).
Next: report still says Telegram channel, 174 x 147 x 78 mm box, dividers fitted and 19 tests; the slides say bot, 122 x 92 x 72 mm, dividers planned and 28 tests. Fix the report to match and add the two references. The compact box needs shelter from rain.

## Farm gases, metric logic and report update (2026-12-21)

- Firmware 2.4.5 is on the board (sent over Wi-Fi). The LCD shows sensor names (MQ-5, MQ-6, MQ-7 A/B) instead of "Fuel gas", "Butane gas" and "CO gas", because the sensors cannot name a gas. USB tool, test and docs/LCD.md match. CSV columns are now `mq5_x`, `mq6_x`, `mq7a_x`, `mq7b_x`.
- Truth to keep: farm odour is mainly ammonia, hydrogen sulphide and organic vapours. MQ-5/6/7 are not made for these. The node shows change from clean air. Its response to the real smell is untested. Best upgrade: MQ-137 in place of one MQ-7.
- Slides: 22 now (new: farm gases, meaning of every number), with real box photo and credited stock photos. Sources in `report/slides-psm2/` (local only): `build.py` runs `v2.py`.
- Report: new file `report/Smart Odour Monitoring Platform (21 Dec).docx` and PDF; the 23 Nov file is unchanged. Added Tables 4.7 and 4.8, Figures 1.1 and 5.5, four references, 28 tests. References were added by hand inside the Mendeley list, so a Mendeley refresh may drop them.
- The printed box matches the 174 x 147 x 78 mm design, judged from photos (LCD window and screw spacing).
- Next: Azira fills the yellow notes (field results, dates, prices), dividers, MQ-137, field test.
- Website: "Can you smell it now?" now starts on a location with a working sensor (Lekiu today) instead of the first in the list. Put live with wrangler. Cloudflare Pages also builds from GitHub: a push to `main` replaces the live site, so keep `main` current.

## Azira's testing request (2026-12-31)
Asked: check the Telegram bot, follow Panduan_Ujian_SOMP_Azira.pdf with the testing spreadsheet, rewrite the report to BITA_PSM_Writing_Guide_2026 v7.

- **Telegram bot:** no fault found. Only one phone had pressed Start, and the node has been off since 22 Dec 10:30, so there was nothing to send. Added `/test`, a "sensor off since" line in `/status`, and a switch to pause public odour alerts (still ON).
- **Controlled test:** `supabase/06_test_sessions.sql` is live in the database. The admin page has a new Controlled test tab (baseline, exposure, recovery, 120 samples each, mean/SD/CV) and the public page a chart of each sensor. Both are only live after a push to `main`.
- **Firmware 2.5.0:** raw values, controlled test, retry wait at most 15 s. Compiles and passes the logic tests. **Not on the node, not tested on hardware.**
- **USB route:** `tools/usb_node.py --test NAME --every 10 --samples 120` records a test without the website.
- **Report (local, git-ignored):** `report/build_v7.py` + `content_v7.py` build `Smart Odour Monitoring Platform (31 Dec).docx`. Refresh fields in Word, then run the builder twice so appendix page numbers settle. Yellow notes mark every result not yet measured. `report/Azira Testing Workbook.xlsx` is ready to fill; its EXAMPLE sheet is not this project's data.
- **Measured:** delivery 99.93% (9 to 16 Nov), 94.2% if the 25 h outage before it is counted; no duplicates; p95 272 ms at 50 users. The index was 30 or more for 22.2% of the time away from the farm, so 30/60 give false events. MQ-7 B drifted from 1.09 to 1.77.
- **Running:** `tools/probe.py` on the Mac since 31 Dec 10:16 MYT, 72 h, ends 3 Jan 2027 about 10:16. Output `tools/out/availability.csv`. The Mac must stay awake and online; sleep leaves gaps.

Next: power the node, install 2.5.0, fit the MQ-135 on GPIO35 and warm it 24 h, recovery test x5, boiled-egg test x3, 30 smell reports, user test, prices and print time, then fill the yellow notes. Never fill in results that were not measured. Clear the sample rows (`select private.clear_sample();`) before the field evaluation.

### Bot differences between phones, false STRONG alerts (2026-12-31, later)
- The node came back on at 10:35 on 31 Dec (firmware 2.4.5). Azira's phone subscribed at 10:52, so it missed the 10:36 alerts; the older messages in that chat are from the PSM 1 bot.
- Every STRONG alert in December came within two minutes of power-on: cold MQ sensors read high. `supabase/07_bot_alerts.sql` (live in the database, 36 tests pass) reports "warming up" until 5 readings are below Noticeable or 24 h have passed, sends only Strong when both levels start together, and shows the last 24 h of alerts on /start and /status.
- The website says SENSOR WARMING UP too: `get_status` returns `warming_since` while a raised reading is not settled, and the page shows the number without a level. MQ-7 B reads about 9x its baseline, so if Lekiu is still high after 24 h in clean air, use Re-learn on the admin page (no levels for 24 h).

## 31 December 2026, afternoon: false warnings in clean air
- Cause: MQ-7 B alone read 2.05x while the other three read clean, and the old index (geometric mean of the top two) let it reach 30.7, Noticeable.
- `supabase/08_two_sensors_agree.sql` (live): the database recalculates the index from the ratios as the second-highest ratio. One sensor alone cannot raise it. On the recorded 7.4 days, time at 30 or more falls from 22.2% to 7.7% and events from 32 to 10 (a recalculation, not a field test). Stored readings keep their old index.
- `supabase/09_warmup_events.sql` (live): events that start while the sensors warm up are marked `warmup` and left out of history, reports, hourly chart and strip. Three December events marked; nothing deleted.
- 37 database tests, 9 USB tool tests and the device logic tests pass. Report (146 pages) and slides 9, 12, 13, 19 and 22 follow the new rule.
- The LCD calculates its own index with the installed firmware 2.4.5, so it can still show the old score. `tools/out/odour_node_2.4.6.bin` is 2.4.5 with only the new rule (compiled, not installed; contains Wi-Fi details, never commit). The 2.5.0 source also has the new rule.
- Limit: a gas that affects only one sensor is now missed. The boiled-egg test must show that two sensors respond.
- Next: install 2.4.6 when approved, controlled test, MQ-135 in place of MQ-7 B, and EV1 results on 3 January.
- Handover folder for Azira: `/Volumes/Ugreen/Smart Odour PSM2 - LATEST (31 Dec 2026)` and a zip beside it (the drive is APFS, so Windows needs the zip sent another way). Holds the report, editable slides, a 6-slide "what is left" deck, workbook, test data, guides, STL files and a code zip without secrets.
- Still open: 17,280 sample readings and 15 sample events (SAMPLE- devices, 9 to 14 Nov) are in the live database. Run `select private.clear_sample();` when Yashh agrees. Box still on 2.4.5.

## 1 January 2027: MQ-135 is the fourth sensor
- Azira asked for an MQ-135 in place of the second MQ-7 (slot 4, GPIO35). Code comments, WIRING, LCD, SETUP, CHECKLIST, admin hint and the simulated data now use MQ-5, MQ-6, MQ-7, MQ-135. The firmware still calls slot 4 MQ-7 B until MQ-135 is chosen on the admin page. That choice needs firmware **2.5.0** and starts a new 24 h of learning.
- Website: the sensor chart is now first on the public page, stops at 5x and names any sensor above that. Committed locally, **not pushed**.
- `tools/out/odour_node_2.5.0.bin` is compiled (90% flash). Never run on hardware. It contains Wi-Fi details, so never commit or share it. Use it instead of 2.4.6.
- **Live finding:** slot 4 read 1.00 when the node went off on 31 Dec 18:33, and about 262x at 21:54 when it came back (peak 307, 23 by 01:09). Newly fitted MQ-135 or a wiring fault: ask Azira. The index stayed Normal after warm-up because two sensors must agree. Node offline since 1 Jan 01:09.
- **Limit:** ammonia that moves only the MQ-135 does not raise the index. The boiled-egg test decides whether the MQ-135 needs its own threshold. Do not change the rule without that evidence.
- **Availability test is not valid:** the Mac slept 23 times, 347 of about 1,273 checks made by 07:29 on 1 Jan. Stopped. Rerun `tools/probe.py` for 72 h on a computer that never sleeps.
- Report (local, git-ignored): `report/build_v8.py` + `content_v8.py` + `harvard.py` build `Smart Odour Monitoring Platform (1 Jan 2027).docx`, 151 pages, main text ends on page 113. Adds the sensor change, classification test (EV11), user journey and Harvard references. Workbook sheet 7 calculates the confusion matrix. All test results not measured stay yellow.
- Checks: 37 database tests, 9 USB tool tests and the index logic tests pass.
- Handover: `/Volumes/Ugreen/Smart Odour PSM2 - LATEST (1 Jan 2027)` and a zip beside it. The 31 Dec folder is kept but old.
- Next: approve the push to `main`; confirm the MQ-135 fitting; power the node; install 2.5.0 from the admin page; choose MQ-135; 48 h on; then EV1, EV3, EV10, EV11, smell reports and user test.
