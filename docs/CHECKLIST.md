# Smart Odour Monitor: what is built and what works

Checked 31 December 2026. "Tested" means it was actually run on the real system, not only written.

## Fix first: sensor voltage

The MQ modules run at 5 V and their output can rise close to 5 V, but ESP32 inputs are rated for about 3.3 V. There are no voltage dividers yet, so a strong smell could read wrong or damage the board. Add one divider per sensor as described in `docs/WIRING.md`, then set `HAS_DIVIDERS = true` and upload again. Do this before the sensor goes to Satria.

## Working and tested

| Part | How it was checked |
|---|---|
| ESP32 firmware 2.4.5 | On the board, back online 31 Dec 10:35. Reads 4 gas sensors, temperature and humidity |
| Room Wi-Fi | Board reports connected |
| Upload to the database | Board log: `accepted: 1, rejected: 0`. Reading seen on the live database |
| Live website | smart-odour.pages.dev answers and shows Lekiu (Satria) online, labelled as a test sensor |
| Test mode | Lekiu is in test mode, so bench readings do not count as campus air and do not alert the public |
| Database rules | 37 automated tests pass |
| Telegram odour alerts | 21 and 22 Dec: accepted by Telegram during real events. `/test` sends one at any time |
| Load | 31 Dec: 50 simulated users, 95% of requests within 272 ms, none failed |
| Admin sign-in | smartodour@gmail.com signs in, and NODE-1 is linked to Lekiu |
| Telegram bot sign-up | Checked again 31 Dec: webhook connected, no error. Two phones have pressed Start |
| Bot security | The webhook refuses a request with the wrong secret (403) |
| Map pins | Moved to OpenStreetMap positions and checked on satellite |
| Update over Wi-Fi (OTA) | 14 Nov: firmware 2.3.1 replaced by 2.3.2 over Wi-Fi in 20 s; the database shows fw=2.3.2. See docs/OTA.md |
| Update from the admin page (from anywhere) | 14 Nov: firmware 2.4.0 downloaded 2.4.1 from private storage, checked its SHA-256, installed it and reported "Updated from 2.4.0 to 2.4.1." |
| Change Wi-Fi from the admin page | 14 Nov: Scan listed 15 networks; joining a wrong network fell back to the old one with "Could not join ... Not saved." |
| Live readings from boot | Warm-up is 1 minute; readings show at once, with no "sensor in test" wait |
| Sample data at every location | SAMPLE- devices, 6 days each. **Remove with `select private.clear_sample();` before collecting report results** |
| UTeM Wi-Fi (`UTeM-IOT`) | 21 Dec: the board joined it, set its clock from the database server (time servers are blocked there) and the live database accepted its readings |
| Phone layout | Checked at 375 px: public page, admin page, map, event list and all 7 guide steps. No sideways scrolling, no clipped labels |

## Built, not yet tested for real

| Part | What is left |
|---|---|
| Firmware 2.5.0 | Compiles and its logic tests pass. Not installed on the node yet |
| Controlled odour test | Works with a simulated node. Needs 2.5.0 on the real node, then the boiled-egg test |
| 72-hour availability | Running on the Mac until 3 January 2027, about 10:16 |
| Telegram device alert | Send the `/admin` code to the bot, then unplug the board and wait for the offline message |
| Re-learn and Restart buttons | Built and covered by database tests. Not yet pressed against the real board |
| Real odour readings | The board is on campus Wi-Fi, but no farm smell has been confirmed yet. After it is placed at its final spot, press Re-learn and leave it on for 24 hours |
| Odour levels (30 and 60) | Starting values only. They need calibrating from real smell reports at UTeM |
| Phone layout on real phones | Tested in a phone-sized browser view. Open it once on an iPhone and an Android |

## Not built yet

| Part | What is needed |
|---|---|
| Enclosure, compact version | Designed for the Bambu A1: 122 x 92 x 72 mm, passes the fit check (enclosure/compact). Measure the parts, print the lid first, then the body |
| Haze and particle readings | Needs a PMS5003 sensor. The MQ sensors cannot measure particles |
| Sensors at Lestari, cafeteria and other sites | More boards. The website already has their places on the map |

## To confirm

- Main Cafeteria pin: Kafeteria Pelajar 1 was assumed. Ask Azira.
- North Perimeter pin: chosen from satellite images. Ask Azira.
- Sensor models: the design is MQ-5, MQ-6, MQ-7 and MQ-135 (GPIO32, 33, 34, 35). Check the labels on the actual modules. The firmware calls slot 4 MQ-7 B until MQ-135 is chosen on the admin page.

## When the sensor moves to Satria

1. Connect it to Wi-Fi there. This needs a plain name and password, so use a hotspot or room Wi-Fi.
2. On the admin page, press Clear test readings.
3. Turn Test mode off for Lekiu.
4. Press Re-learn while the air is clean.
5. Check that the site shows it as online with no test label.
