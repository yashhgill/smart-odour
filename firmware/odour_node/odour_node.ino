/*
 * Smart Odour Monitoring System: sensor node
 * Board: ESP32 DevKit (ESP-WROOM-32) on a screw/pin expansion base
 *
 * Wiring
 *   GPIO32  MQ slot 1 AOUT through divider   (see docs/WIRING.md)
 *   GPIO33  MQ slot 2 AOUT through divider
 *   GPIO34  MQ slot 3 AOUT through divider
 *   GPIO35  MQ slot 4 AOUT through divider
 *   GPIO4   DHT11 data (3V3)
 *   GPIO21  LCD SDA, GPIO22 LCD SCL
 *   GPIO26  Fan relay IN, held on so the fan always runs (harmless if the fan is wired straight to 5V)
 * Slots in order: MQ-5, MQ-6, MQ-7, MQ-135, on the same pins as the PSM 1 prototype.
 * The PSM 1 prototype had a second MQ-7 (MQ-7 B) in slot 4. After the MQ-135 is fitted, choose
 * it on the admin page or send "SLOT4 MQ-135" over USB: the node renames the slot and learns
 * clean air again. Until then the slot is still called MQ-7 B, so old readings keep the right name.
 *
 * Controlled test: the admin page (or "TEST baseline 10 120" over USB) records a fixed number of
 * raw samples for one phase. Normal monitoring pauses until the test ends, so a test never
 * changes the clean-air reference or the public record.
 *
 * What it does, once a minute:
 *   read sensors -> work out Odour Index -> show on LCD -> queue -> send to Supabase
 * The LCD status never depends on the network. If the network is down readings wait in
 * the queue (12 hours worth) and are sent oldest first when it returns.
 *
 * Over USB it also prints one LIVE line every 5 seconds and one READING line a minute,
 * which tools/usb_node.py turns into plain English and a CSV file.
 */
#include <Wire.h>
#include <WiFi.h>
#include <WiFiClientSecure.h>
#include <ArduinoOTA.h>
#include <HTTPClient.h>
#include <Preferences.h>
#include <Update.h>
#include <ArduinoJson.h>
#include <mbedtls/sha256.h>
#include <DHT.h>
#include <LiquidCrystal_I2C.h>
#include <time.h>
#include "secrets.h"
#include "odour_index.h"

// Optional second built-in network, set in secrets.h (for example the campus IoT Wi-Fi).
#ifndef CAMPUS_SSID
#define CAMPUS_SSID     WIFI_SSID
#define CAMPUS_PASSWORD WIFI_PASSWORD
#endif

#define FIRMWARE "2.5.0"

// ---- hardware
const int MQ_PINS[odour::SENSORS] = {32, 33, 34, 35};
const int DHT_PIN = 4;
const int FAN_RELAY_PIN = 26;
const bool RELAY_ACTIVE_LOW = true;   // most 5V relay modules. If the fan will not run, set to false.
// AOUT reaches 5 V; the ESP32 input must stay below 3.3 V. A 10k/20k divider gives 2/3 of
// the voltage, so multiply back by 1.5. The PSM 1 prototype has no dividers: set this to
// true after adding them (docs/WIRING.md).
const bool HAS_DIVIDERS = false;
const float DIVIDER_GAIN = HAS_DIVIDERS ? 1.5f : 1.0f;
const float ADC_FULL_SCALE_VOLTS = 3.3f;

DHT dht(DHT_PIN, DHT11);
LiquidCrystal_I2C lcd(0x27, 16, 2);
Preferences store;

// ---- timing
const unsigned long SAMPLE_MS   = 60000UL;
const unsigned long SEND_MS     = 5000UL;
const unsigned long LCD_MS      = 3000UL;
const unsigned long LIVE_MS     = 5000UL;
const unsigned long WIFI_MS     = 20000UL;
const unsigned long WARMUP_MS   = 60000UL;        // 1 minute for heaters after power-on, then readings start
const unsigned long LEARNING_S  = 86400UL;        // 24 hours to learn clean air on a new node
const int           SEND_BATCH  = 20;

// ---- state
struct Reading {
  time_t t;
  float  index;
  float  r[odour::SENSORS];
  uint16_t a10[odour::SENSORS];   // raw ADC value x 10, the average of 16 reads
  float  tempC, humidity;   // NAN when the DHT11 read failed
  bool   learning;
};
odour::Fifo<Reading, 720> queue;     // 720 minutes = 12 hours

// ---- controlled test
struct TestSample { time_t t; uint8_t phase; uint16_t n; uint16_t a10[odour::SENSORS]; float tempC, humidity; };
odour::Fifo<TestSample, 400> testQueue;     // one full phase of 360, even with no network
const char* PHASES[] = {"baseline", "exposure", "recovery"};
const unsigned long TEST_IDLE_MS = 7200000UL;   // a forgotten test ends itself after 2 hours
const unsigned long TEST_POLL_MS = 10000UL;     // during a test the node asks for the next step this often
bool testOn = false;          // from the first phase until the test is ended
long testSession = 0;         // 0 means a USB test: printed, not uploaded
int  testPhase = -1, testDone = 0, testTotal = 0;
unsigned long testEvery = 10000UL, tTest = 0, tTestActive = 0, tTestPoll = 0;

String slotName[odour::SENSORS] = {"MQ-5", "MQ-6", "MQ-7 A", "MQ-7 B"};
void nameSlots(const String& fourth) {
  bool swapped = fourth == "MQ-135";
  slotName[2] = swapped ? "MQ-7" : "MQ-7 A";
  slotName[3] = swapped ? "MQ-135" : "MQ-7 B";
}

float baseline[odour::SENSORS] = {0, 0, 0, 0};
float lastIndex = 0, lastTemp = NAN, lastHum = NAN, lastRatio[odour::SENSORS] = {1, 1, 1, 1};
float noticeable = 30, strong = 60;  // replaced by the server's values on each reply
unsigned long learnedSeconds = 0;
bool haveReading = false;
int lcdPage = 0;

unsigned long tSample = 0, tSend = 0, tLcd = 0, tLive = 0, tWifi = 0, tSave = 0;
unsigned long failWait = SEND_MS;

// ---- helpers
// Reads the four sensors in turn, 16 times over, so all four values cover the same moment.
// The same averages feed the index, the database, the USB file and the test statistics.
void readSensors(uint16_t a10[odour::SENSORS]) {
  uint32_t sum[odour::SENSORS] = {0, 0, 0, 0};
  for (int k = 0; k < 16; k++) {
    for (int i = 0; i < odour::SENSORS; i++) sum[i] += analogRead(MQ_PINS[i]);
    delay(8);
  }
  for (int i = 0; i < odour::SENSORS; i++) a10[i] = (uint16_t)(sum[i] * 10 / 16);
}
float voltsOf(uint16_t a10) { return a10 / 40950.0f * ADC_FULL_SCALE_VOLTS * DIVIDER_GAIN; }

bool clockReady() { return time(nullptr) > 1735689600; }  // after 1 Jan 2025
bool saveBaseline = false;    // store the clean-air reference right after the next sample

// Some networks (UTeM-IOT) block internet time servers, so the clock can also come from the
// Date line in the database server's reply, for example "Mon, 21 Dec 2026 04:29:03 GMT".
void clockFromServer(const String& date) {
  struct tm g = {};
  if (!strptime(date.c_str(), "%a, %d %b %Y %H:%M:%S", &g)) return;
  time_t t = mktime(&g);                                 // the board runs on UTC
  if (t < 1735689600 || labs((long)(t - time(nullptr))) <= 3) return;
  struct timeval tv = { t, 0 };
  settimeofday(&tv, nullptr);
  Serial.println("CLOCK set from server");
}
void keepClock() {
  static unsigned long tTry = 0;
  if (clockReady() || WiFi.status() != WL_CONNECTED || millis() - tTry < 10000UL) return;
  tTry = millis();
  WiFiClientSecure tls; tls.setInsecure();
  HTTPClient http;
  http.setTimeout(8000);
  const char* want[] = { "Date" };
  http.begin(tls, String("https://") + SUPABASE_HOST + "/rest/v1/");
  http.collectHeaders(want, 1);
  int code = http.GET();                                 // any reply carries the time, even a refusal
  if (code > 0) clockFromServer(http.header("Date"));
  else Serial.printf("CLOCK server not reached (%d)\n", code);
  http.end();
}

// The LCD sits on long jumpers in the lid; a power dip can leave it showing junk.
// Re-initialising it every few minutes clears that without a reset.
const unsigned long LCD_REINIT_MS = 180000UL;
unsigned long tLcdInit = 0;
void lcdStart() {
  Wire.begin(21, 22);
  Wire.setClock(50000);
  lcd.init();
  lcd.backlight();
  lcd.clear();
}
void fanOn() { digitalWrite(FAN_RELAY_PIN, RELAY_ACTIVE_LOW ? LOW : HIGH); }

void lcdLine(int row, const String& s) {
  lcd.setCursor(0, row);
  String t = s;
  while (t.length() < 16) t += ' ';
  lcd.print(t.substring(0, 16));
}

// "4:32" or "23h"
String timeLeft(unsigned long seconds) {
  if (seconds >= 3600) return String(seconds / 3600 + 1) + "h";
  String sec = String(seconds % 60);
  return String(seconds / 60) + ":" + (sec.length() < 2 ? "0" : "") + sec;
}
// "MQ-5        1.1x": sensor name on the left, how many times clean air on the right.
String gasLine(const char* name, float ratio) {
  String v = String(ratio, 1) + "x", t = name;
  while (t.length() + v.length() < 16) t += ' ';
  return t + v;
}
String upper(String s) { s.toUpperCase(); return s; }

// One idea per screen, in words. Each screen shows for 3 seconds.
void updateLcd() {
  unsigned long up = millis();
  if (up < WARMUP_MS) {
    lcdLine(0, "Warming up");
    lcdLine(1, "Ready in " + timeLeft((WARMUP_MS - up) / 1000));
    return;
  }
  if (testOn) {
    bool running = testPhase >= 0 && testDone < testTotal;
    String name = testPhase >= 0 ? String(PHASES[testPhase]) : String("Test");
    if (name.length()) name.setCharAt(0, toupper(name[0]));
    lcdLine(0, testPhase < 0 ? "Test mode" : name + " " + String(testDone) + "/" + String(testTotal));
    lcdLine(1, running ? "Every " + String(testEvery / 1000) + "s, keep on"
                       : testQueue.count() ? "To send: " + String(testQueue.count()) : "Phase finished");
    return;
  }
  if (!haveReading) { lcdLine(0, "First reading..."); lcdLine(1, ""); return; }
  bool learning = learnedSeconds < LEARNING_S;
  switch (lcdPage) {
    case 0:
      if (learning) { lcdLine(0, "Learning air"); lcdLine(1, "Done in " + timeLeft(LEARNING_S - learnedSeconds)); }
      else { lcdLine(0, "Air: " + upper(odour::levelName(lastIndex, noticeable, strong))); lcdLine(1, "Odour " + String(lastIndex, 0) + " of 100"); }
      break;
    case 1:
      lcdLine(0, isnan(lastTemp) ? "Temp: no reading" : "Temperature " + String(lastTemp, 0) + "C");
      lcdLine(1, isnan(lastHum) ? "Check DHT11" : "Humidity " + String(lastHum, 0) + "%");
      break;
    case 2:
      lcdLine(0, "Sensor response");
      lcdLine(1, "1.0x = clean air");
      break;
    // Sensor names, not gas names: MQ sensors react to many gases, so the screen must not
    // claim which gas is present. The farm smell is a mix, not fuel gas or carbon monoxide.
    case 3:
      lcdLine(0, gasLine(slotName[0].c_str(), lastRatio[0]));
      lcdLine(1, gasLine(slotName[1].c_str(), lastRatio[1]));
      break;
    case 4:
      lcdLine(0, gasLine(slotName[2].c_str(), lastRatio[2]));
      lcdLine(1, gasLine(slotName[3].c_str(), lastRatio[3]));
      break;
    default:
      lcdLine(0, WiFi.status() == WL_CONNECTED ? "WiFi connected" : "No WiFi");
      lcdLine(1, queue.count() ? "To send: " + String(queue.count()) : (clockReady() ? "All data sent" : "Clock not set"));
  }
  lcdPage = (lcdPage + 1) % 6;
}

// For the USB tool. Raw values too, so a wiring fault shows up straight away.
void printLive() {
  int adc[odour::SENSORS];
  for (int i = 0; i < odour::SENSORS; i++) adc[i] = (int)analogRead(MQ_PINS[i]);
  float t = dht.readTemperature(), h = dht.readHumidity();
  String names;
  for (int i = 0; i < odour::SENSORS; i++) { if (i) names += ','; names += slotName[i]; }
  names.replace(' ', '_');
  Serial.printf("LIVE fw=%s up=%lu warm=%lu adc=%d,%d,%d,%d t=%.1f h=%.0f wifi=%d clock=%d sensors=%s\n", FIRMWARE, millis() / 1000,
                millis() < WARMUP_MS ? (WARMUP_MS - millis()) / 1000 : 0UL, adc[0], adc[1], adc[2], adc[3], t, h,
                WiFi.status() == WL_CONNECTED, clockReady(), names.c_str());
}
void startTest(long session, const String& phase, int everyS, int total);
void stopTest();
void setSlot4(const String& name);
// The USB tool sends "T1793984719" so readings can be time-stamped with no internet.
void readUsbCommands() {
  while (Serial.available()) {
    String line = Serial.readStringUntil('\n');
    if (line.startsWith("T")) {
      struct timeval tv = { (time_t)line.substring(1).toInt(), 0 };
      if (tv.tv_sec > 1735689600) { settimeofday(&tv, nullptr); Serial.println("CLOCK set from USB"); }
    }
    if (line.startsWith("TEST ")) {                        // TEST baseline 10 120
      char phase[12] = ""; int every = 10, total = 120;
      sscanf(line.c_str() + 5, "%11s %d %d", phase, &every, &total);
      startTest(0, phase, every, total);
    }
    if (line.startsWith("STOP")) stopTest();
    if (line.startsWith("SLOT4 ")) { String n = line.substring(6); n.trim(); setSlot4(n); }
    // Take the air right now as clean, without the 24 hours of learning. Use it in fresh air,
    // after the MQ sensors have been on for a while.
    if (line.startsWith("BASELINE")) {
      for (int i = 0; i < odour::SENSORS; i++) baseline[i] = 0;
      learnedSeconds = LEARNING_S;
      saveBaseline = true;
      Serial.println("BASELINE set from the next sample");
    }
  }
}

// Wireless updates, so the node needs no USB once it is inside the enclosure. It only listens
// on the local network, needs the password, and stays off while the password is the placeholder.
bool otaOn = false;
void keepOta() {
  if (otaOn) { ArduinoOTA.handle(); return; }
  if (WiFi.status() != WL_CONNECTED || String(OTA_PASSWORD) == "CHANGE_ME") return;
  ArduinoOTA.setHostname("odour-node");
  ArduinoOTA.setPassword(OTA_PASSWORD);
  ArduinoOTA.onStart([]() { lcdLine(0, "Updating code"); lcdLine(1, "Do not unplug"); });
  ArduinoOTA.onError([](ota_error_t e) { Serial.printf("OTA failed (%u)\n", e); });
  ArduinoOTA.begin();
  otaOn = true;
  Serial.printf("OTA ready at %s\n", WiFi.localIP().toString().c_str());
}

bool restartAfterSend = false;
void relearn();
// ---- Wi-Fi: the built-in network from secrets.h plus up to 6 more saved from the admin page.
// When the connection drops, the node joins the strongest saved network it can see.
JsonDocument savedNets;          // [{"s": name, "p": password}]
String pendingReport, pendingScan;
bool forceSend = false;

void loadNets() {
  if (deserializeJson(savedNets, store.getString("nets", "[]")) || !savedNets.is<JsonArray>()) savedNets.to<JsonArray>();
  pendingReport = store.getString("report", "");
}
void saveNets() { String out; serializeJson(savedNets, out); store.putString("nets", out); }
String passwordFor(const String& ssid) {
  if (ssid == WIFI_SSID) return WIFI_PASSWORD;
  if (ssid == CAMPUS_SSID) return CAMPUS_PASSWORD;
  for (JsonObject n : savedNets.as<JsonArray>()) if (ssid == n["s"].as<const char*>()) return n["p"].as<String>();
  return String();
}
bool isKnown(const String& ssid) {
  if (ssid == WIFI_SSID || ssid == CAMPUS_SSID) return true;
  for (JsonObject n : savedNets.as<JsonArray>()) if (ssid == n["s"].as<const char*>()) return true;
  return false;
}
void report(const String& msg) {           // sent with the next upload, kept across a restart
  pendingReport = msg; store.putString("report", msg); forceSend = true;
  Serial.println("REPORT " + msg);
}
bool joinNow(const String& ssid, const String& pass, unsigned long waitMs) {
  WiFi.disconnect();
  delay(200);
  WiFi.begin(ssid.c_str(), pass.c_str());
  unsigned long t0 = millis();
  while (WiFi.status() != WL_CONNECTED && millis() - t0 < waitMs) { delay(250); }
  return WiFi.status() == WL_CONNECTED;
}

void keepWifi() {
  if (WiFi.status() == WL_CONNECTED) return;
  if (millis() - tWifi < WIFI_MS) return;
  tWifi = millis();
  // Join the strongest known network in range. Take turns among them, so one with a wrong
  // password cannot block the others.
  static int turn = 0;
  WiFi.disconnect();            // a scan fails (-2) while a join attempt is still running
  delay(100);
  int found = WiFi.scanNetworks();
  String names[8]; int count = 0;
  for (int i = 0; i < found && count < 8; i++) {          // scan results come strongest first
    String s = WiFi.SSID(i);
    bool dup = false;
    for (int k = 0; k < count; k++) if (names[k] == s) dup = true;
    if (!dup && isKnown(s)) names[count++] = s;
  }
  WiFi.scanDelete();
  static int blind = 0;           // nothing known in sight (or scan failed): alternate the built-ins
  String pick = count ? names[turn++ % count] : String((blind++ % 2) ? CAMPUS_SSID : WIFI_SSID);
  Serial.printf("WIFI known_in_range=%d networks=%d joining=%s\n", count, found, pick.c_str());
  WiFi.disconnect();
  WiFi.begin(pick.c_str(), passwordFor(pick).c_str());   // non-blocking: sensing carries on while it connects
}

void scanForAdmin() {
  int found = WiFi.scanNetworks();
  JsonDocument doc; JsonArray a = doc.to<JsonArray>();
  for (int i = 0; i < found && a.size() < 15; i++) {
    bool dup = false;
    for (JsonObject o : a) if (WiFi.SSID(i) == o["s"].as<const char*>()) dup = true;
    if (dup || WiFi.SSID(i).length() == 0) continue;
    JsonObject o = a.add<JsonObject>();
    o["s"] = WiFi.SSID(i); o["r"] = WiFi.RSSI(i); o["e"] = WiFi.encryptionType(i) != WIFI_AUTH_OPEN;
  }
  WiFi.scanDelete();
  pendingScan = ""; serializeJson(doc, pendingScan);
  forceSend = true;
  Serial.printf("SCAN %d networks\n", (int)a.size());
}

void addNetwork(const String& ssid, const String& pass, bool now) {
  if (now) {
    String was = WiFi.SSID();
    lcdLine(0, "Trying Wi-Fi"); lcdLine(1, ssid);
    if (!joinNow(ssid, pass, 20000)) {
      joinNow(was, passwordFor(was), 20000);   // back to the network that worked
      report("Could not join " + ssid + ". Check the name and password, and that it is 2.4 GHz and in range. Not saved.");
      return;
    }
  }
  if (ssid != WIFI_SSID) {
    JsonArray a = savedNets.as<JsonArray>();
    for (size_t i = 0; i < a.size(); i++) if (ssid == a[i]["s"].as<const char*>()) { a.remove(i); break; }
    if (a.size() >= 6) a.remove(0);
    JsonObject n = a.add<JsonObject>(); n["s"] = ssid; n["p"] = pass;
    saveNets();
  }
  report(now ? "Connected to " + ssid + " and saved it." : "Saved " + ssid + ". It will be used when it is in range.");
}

void forgetNetwork(const String& ssid) {
  JsonArray a = savedNets.as<JsonArray>();
  for (size_t i = 0; i < a.size(); i++) if (ssid == a[i]["s"].as<const char*>()) { a.remove(i); saveNets(); report("Forgot " + ssid + "."); return; }
  report(ssid == WIFI_SSID || ssid == CAMPUS_SSID ? ssid + " is built into the firmware and cannot be removed." : ssid + " was not saved.");
}

// Downloads new firmware into the spare app slot, checks its SHA-256, and restarts into it.
// If anything fails, the running firmware stays.
void updateFrom(const String& url, const String& sha, const String& version) {
  lcdLine(0, "Updating code"); lcdLine(1, "Do not unplug");
  WiFiClientSecure tls; tls.setInsecure();
  WiFiClient plain;
  HTTPClient http;
  http.setTimeout(15000);
  if (url.startsWith("https://")) http.begin(tls, url); else http.begin(plain, url);
  int code = http.GET();
  int size = http.getSize();
  if (code != 200 || size <= 0) { http.end(); report("Update failed: download error " + String(code) + "."); return; }
  if (!Update.begin(size)) { http.end(); report("Update failed: too big for the update slot."); return; }
  mbedtls_sha256_context ctx; mbedtls_sha256_init(&ctx); mbedtls_sha256_starts(&ctx, 0);
  WiFiClient* in = http.getStreamPtr();
  uint8_t buf[1024]; int got = 0; unsigned long last = millis();
  while (got < size && millis() - last < 15000) {
    int n = in->readBytes(buf, min((int)sizeof(buf), size - got));
    if (n <= 0) continue;
    last = millis();
    mbedtls_sha256_update(&ctx, buf, n);
    if (Update.write(buf, n) != (size_t)n) break;
    got += n;
    if (got % 65536 < 1024) lcdLine(1, String(got * 100 / size) + "% of " + String(size / 1024) + " KB");
  }
  http.end();
  uint8_t digest[32]; mbedtls_sha256_finish(&ctx, digest); mbedtls_sha256_free(&ctx);
  char hex[65]; for (int i = 0; i < 32; i++) sprintf(hex + i * 2, "%02x", digest[i]);
  if (got != size) { Update.abort(); report("Update failed: download stopped at " + String(got) + " of " + String(size) + " bytes."); return; }
  if (sha != hex) { Update.abort(); report("Update failed: checksum did not match, so nothing was installed."); return; }
  if (!Update.end(true)) { report("Update failed: " + String(Update.errorString())); return; }
  store.putString("report", "Updated from " FIRMWARE " to " + (version.length() ? version : String("new firmware")) + ".");
  lcdLine(0, "Update done"); lcdLine(1, "Restarting");
  delay(500);
  ESP.restart();
}

void runCommand(JsonVariant c) {
  if (c.is<const char*>()) {
    String w = c.as<String>();
    if (w == "relearn") relearn();
    else if (w == "restart") restartAfterSend = true;
    return;
  }
  String cmd = c["cmd"] | "";
  if (cmd == "scan") scanForAdmin();
  else if (cmd == "wifi_add") addNetwork(c["ssid"] | "", c["pass"] | "", c["now"] | false);
  else if (cmd == "wifi_forget") forgetNetwork(c["ssid"] | "");
  else if (cmd == "test") startTest(c["session"] | 0L, c["phase"] | "", c["every"] | 10, c["n"] | 120);
  else if (cmd == "test_stop") stopTest();
  else if (cmd == "slot4") setSlot4(c["name"] | "");
  else if (cmd == "update") updateFrom(c["url"] | "", c["sha256"] | "", c["version"] | "");
}

void takeSample() {
  float t = dht.readTemperature();
  float h = dht.readHumidity();
  bool climateOk = !(isnan(t) || isnan(h));
  lastTemp = climateOk ? t : NAN;
  lastHum  = climateOk ? h : NAN;
  float factor = odour::climateFactor(t, h, climateOk);

  Reading rd;
  readSensors(rd.a10);
  for (int i = 0; i < odour::SENSORS; i++) {
    float rs = odour::rsFromVolts(voltsOf(rd.a10[i])) * factor;
    baseline[i] = odour::updateBaseline(baseline[i], rs);
    rd.r[i] = odour::ratioOf(baseline[i], rs);
    lastRatio[i] = rd.r[i];
  }
  rd.index = odour::indexFromRatios(rd.r);
  rd.tempC = lastTemp;
  rd.humidity = lastHum;
  rd.learning = learnedSeconds < LEARNING_S;
  rd.t = time(nullptr);
  lastIndex = rd.index;
  haveReading = true;
  learnedSeconds += SAMPLE_MS / 1000;

  // A reading cannot be stored without a real time: time is the duplicate-proof key.
  if (clockReady()) queue.push(rd);

  // Save the learned baseline hourly so a power cut does not restart learning.
  if (saveBaseline || millis() - tSave > 3600000UL) {
    saveBaseline = false;
    tSave = millis();
    store.putBytes("base", baseline, sizeof(baseline));
    store.putULong("learned", learnedSeconds);
  }

  Serial.printf("READING index=%.1f level=%s ratios=%.2f,%.2f,%.2f,%.2f adc=%.1f,%.1f,%.1f,%.1f t=%.1f h=%.0f queued=%d dropped=%lu learning=%d\n",
                rd.index, odour::levelName(rd.index, noticeable, strong), rd.r[0], rd.r[1], rd.r[2], rd.r[3],
                rd.a10[0] / 10.0, rd.a10[1] / 10.0, rd.a10[2] / 10.0, rd.a10[3] / 10.0, rd.tempC, rd.humidity, queue.count(), queue.drops(), rd.learning);
}

// ---- controlled test
void startTest(long session, const String& phase, int everyS, int total) {
  int p = -1;
  for (int i = 0; i < 3; i++) if (phase == PHASES[i]) p = i;
  if (p < 0 || everyS < 5 || everyS > 60 || total < 10 || total > 360) { Serial.println("TEST refused: check the phase, seconds and number of samples"); return; }
  if (testQueue.count() && session != testSession) testQueue.pop(testQueue.count());
  testOn = true; testSession = session; testPhase = p; testDone = 0; testTotal = total;
  testEvery = everyS * 1000UL;
  tTestActive = millis();
  tTest = millis() - testEvery;                          // first sample now
  store.putLong("test", session);                        // stay in test mode after a power cut
  Serial.printf("TEST started session=%ld phase=%s every=%d of=%d\n", session, PHASES[p], everyS, total);
}
void stopTest() {
  testOn = false; testPhase = -1; testDone = testTotal = 0;
  store.remove("test");
  tSample = millis() - SAMPLE_MS;                         // monitoring carries on straight away
  Serial.println("TEST ended");
}
void setSlot4(const String& name) {
  if (name != "MQ-135" && name != "MQ-7 B") { report("Slot 4 can be MQ-7 B or MQ-135."); return; }
  store.putString("slot4", name);
  nameSlots(name);
  relearn();                                              // the old sensor's clean air means nothing to the new one
  report("Slot 4 is now " + name + ". Learning clean air again for 24 hours.");
}
void takeTestSample() {
  TestSample s;
  readSensors(s.a10);
  s.tempC = dht.readTemperature(); s.humidity = dht.readHumidity();
  if (isnan(s.tempC) || isnan(s.humidity)) s.tempC = s.humidity = NAN;
  s.t = clockReady() ? time(nullptr) : 0;
  s.phase = testPhase; s.n = ++testDone;
  tTestActive = millis();
  if (testSession) testQueue.push(s);
  Serial.printf("SAMPLE phase=%s n=%d of=%d adc=%.1f,%.1f,%.1f,%.1f t=%.1f h=%.0f\n", PHASES[testPhase], testDone, testTotal,
                s.a10[0] / 10.0, s.a10[1] / 10.0, s.a10[2] / 10.0, s.a10[3] / 10.0, s.tempC, s.humidity);
  if (testDone == testTotal) Serial.printf("TEST phase done phase=%s n=%d\n", PHASES[testPhase], testDone);
}
void runTest() {
  if (testPhase >= 0 && testDone < testTotal && millis() - tTest >= testEvery) {
    // Keep an even spacing; after a long upload carry on from now instead of bunching samples up.
    tTest = millis() - tTest >= 2 * testEvery ? millis() : tTest + testEvery;
    takeTestSample();
  }
  if (millis() - tTestActive > TEST_IDLE_MS) stopTest();
}

String jsonNum(float v, int dp) { return isnan(v) ? String("null") : String(v, dp); }

String buildBody(int n) {
  String rows = "[";
  for (int i = 0; i < n; i++) {
    const Reading& rd = queue.peek(i);
    char ts[24];
    struct tm g;
    gmtime_r(&rd.t, &g);
    strftime(ts, sizeof(ts), "%Y-%m-%dT%H:%M:%SZ", &g);
    if (i) rows += ",";
    rows += "{\"t\":\"" + String(ts) + "\",\"i\":" + String(rd.index, 1) + ",\"r\":[";
    for (int k = 0; k < odour::SENSORS; k++) {
      if (k) rows += ",";
      rows += String(rd.r[k], 2);
    }
    rows += "],\"a\":[";
    for (int k = 0; k < odour::SENSORS; k++) {
      if (k) rows += ",";
      rows += String(rd.a10[k] / 10.0, 1);
    }
    rows += "],\"tc\":" + jsonNum(rd.tempC, 1) + ",\"h\":" + jsonNum(rd.humidity, 0) +
            ",\"l\":" + (rd.learning ? "true" : "false") + "}";
  }
  rows += "]";
  JsonDocument meta;
  meta["fw"] = FIRMWARE; meta["rssi"] = WiFi.RSSI(); meta["q"] = queue.count(); meta["ssid"] = WiFi.SSID();
  JsonArray names = meta["sensors"].to<JsonArray>();
  for (int k = 0; k < odour::SENSORS; k++) names.add(slotName[k]);
  JsonArray saved = meta["saved"].to<JsonArray>();
  saved.add(WIFI_SSID);
  if (String(CAMPUS_SSID) != WIFI_SSID) saved.add(CAMPUS_SSID);
  for (JsonObject n : savedNets.as<JsonArray>()) saved.add(n["s"].as<const char*>());
  if (pendingScan.length()) meta["scan"] = serialized(pendingScan);
  if (pendingReport.length()) meta["report"] = pendingReport;
  String m; serializeJson(meta, m);
  return "{\"p_device\":\"" DEVICE_ID "\",\"p_key\":\"" DEVICE_KEY "\",\"p_rows\":" + rows + ",\"p_meta\":" + m + "}";
}

float jsonField(const String& s, const char* name, float fallback) {
  int at = s.indexOf(String("\"") + name + "\"");
  if (at < 0) return fallback;
  int colon = s.indexOf(':', at);      // the database writes a space after the colon
  return colon < 0 ? fallback : s.substring(colon + 1).toFloat();
}

// Forget the clean-air reference, for when the node has moved to its real location.
void relearn() {
  for (int i = 0; i < odour::SENSORS; i++) baseline[i] = 0;
  learnedSeconds = 0;
  store.remove("base");
  store.putULong("learned", 0);
  Serial.println("RELEARN started");
}

// A batch leaves the queue only after the server confirms it. If the reply is
// lost and the batch is sent again, the server counts those rows as duplicates.
void sendBatch() {
  if ((queue.count() == 0 && !forceSend) || WiFi.status() != WL_CONNECTED) return;
  int n = queue.count() < SEND_BATCH ? queue.count() : SEND_BATCH;

  WiFiClientSecure tls;
  tls.setInsecure();       // Encrypted. Certificate pinning would break the node when the cert rotates.
  HTTPClient http;
  http.setTimeout(10000);
  http.begin(tls, String("https://") + SUPABASE_HOST + "/rest/v1/rpc/ingest");
  http.addHeader("Content-Type", "application/json");
  http.addHeader("apikey", SUPABASE_ANON);
  const char* want[] = { "Date" };
  http.collectHeaders(want, 1);
  int code = http.POST(buildBody(n));
  if (code == 200) {
    String reply = http.getString();
    clockFromServer(http.header("Date"));
    queue.pop(n);
    noticeable = jsonField(reply, "noticeable", noticeable);
    strong = jsonField(reply, "strong", strong);
    failWait = SEND_MS;
    Serial.printf("sent %d: %s\n", n, reply.c_str());
    // What was reported has arrived, so it is not sent again.
    forceSend = false; pendingScan = "";
    if (pendingReport.length()) { pendingReport = ""; store.remove("report"); }
    // The website queues a command, and it arrives in the reply to the next upload.
    JsonDocument doc;
    if (!deserializeJson(doc, reply) && !doc["command"].isNull()) { http.end(); runCommand(doc["command"]); if (restartAfterSend) { Serial.println("RESTART requested"); delay(200); ESP.restart(); } return; }
  } else {
    // Wait a little longer after each failure, but never above 15 s: the target is to deliver
    // again within 30 s of the network coming back.
    failWait = min(failWait * 2, 15000UL);
    Serial.printf("send failed (%d), retry in %lus\n", code, failWait / 1000);
  }
  http.end();
  if (restartAfterSend) { Serial.println("RESTART requested"); delay(200); ESP.restart(); }
}

// Test samples go to their own table. Like readings, they leave the queue only once confirmed.
bool sendTest() {
  if (!testQueue.count() || WiFi.status() != WL_CONNECTED) return false;
  int n = testQueue.count() < SEND_BATCH ? testQueue.count() : SEND_BATCH;
  JsonDocument doc;
  doc["p_device"] = DEVICE_ID; doc["p_key"] = DEVICE_KEY; doc["p_session"] = testSession;
  JsonArray rows = doc["p_rows"].to<JsonArray>();
  for (int i = 0; i < n; i++) {
    const TestSample& s = testQueue.peek(i);
    JsonObject o = rows.add<JsonObject>();
    o["p"] = PHASES[s.phase]; o["n"] = s.n;
    if (s.t) { char ts[24]; struct tm g; gmtime_r(&s.t, &g); strftime(ts, sizeof(ts), "%Y-%m-%dT%H:%M:%SZ", &g); o["t"] = ts; }
    JsonArray a = o["a"].to<JsonArray>();
    for (int k = 0; k < odour::SENSORS; k++) a.add(serialized(String(s.a10[k] / 10.0, 1)));
    if (!isnan(s.tempC)) { o["tc"] = serialized(String(s.tempC, 1)); o["h"] = serialized(String(s.humidity, 0)); }
  }
  String body; serializeJson(doc, body);
  WiFiClientSecure tls; tls.setInsecure();
  HTTPClient http; http.setTimeout(5000);
  http.begin(tls, String("https://") + SUPABASE_HOST + "/rest/v1/rpc/ingest_test");
  http.addHeader("Content-Type", "application/json"); http.addHeader("apikey", SUPABASE_ANON);
  int code = http.POST(body);
  // 400 means this test no longer exists, so its samples can never be accepted.
  if (code == 200 || code == 400) testQueue.pop(n);
  Serial.printf("test upload %d samples: %d\n", n, code);
  http.end();
  return code == 200;
}

void setup() {
  Serial.begin(115200);
  Serial.setTimeout(50);
  digitalWrite(FAN_RELAY_PIN, RELAY_ACTIVE_LOW ? LOW : HIGH);   // fan on
  pinMode(FAN_RELAY_PIN, OUTPUT);
  lcdStart();
  lcdLine(0, "Smart Odour");
  lcdLine(1, "Monitoring " FIRMWARE);
  dht.begin();
  analogReadResolution(12);
  for (int p : MQ_PINS) analogSetPinAttenuation(p, ADC_11db);

  store.begin("odour", false);
  store.getBytes("base", baseline, sizeof(baseline));
  learnedSeconds = store.getULong("learned", 0);
  loadNets();
  nameSlots(store.getString("slot4", "MQ-7 B"));
  testSession = store.getLong("test", 0);
  testOn = store.isKey("test");
  tTestActive = millis();

  WiFi.mode(WIFI_STA);
  WiFi.setAutoReconnect(true);
  WiFi.begin(WIFI_SSID, WIFI_PASSWORD);
  configTime(0, 0, "pool.ntp.org", "time.google.com");
}

void loop() {
  unsigned long now = millis();
  keepWifi();
  keepOta();
  keepClock();
  readUsbCommands();
  if (now - tLive >= LIVE_MS) { tLive = now; printLive(); }
  if (now - tLcdInit >= LCD_REINIT_MS) { tLcdInit = now; lcdStart(); }
  if (now - tLcd >= LCD_MS) { tLcd = now; updateLcd(); }
  fanOn();                      // the fan always runs
  if (testOn && now >= WARMUP_MS) runTest();
  if (!testOn && now >= WARMUP_MS && now - tSample >= SAMPLE_MS) { tSample = now; takeSample(); }   // first sample right after warm-up
  if (testOn && now - tTestPoll >= TEST_POLL_MS) { tTestPoll = now; forceSend = true; sendTest(); }
  else if (!testOn && testQueue.count() && now - tTestPoll >= SEND_MS) { tTestPoll = now; sendTest(); }
  if (now - tSend >= failWait) { tSend = now; sendBatch(); }
  delay(20);
}
