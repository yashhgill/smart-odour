# Reading the LCD

Each screen shows for 3 seconds.

| The screen says | What it means | What to do |
|---|---|---|
| `Warming up` / `Ready in 0:45` | Gas sensors are heating. No readings yet. | Wait 1 minute after power-on. |
| `Learning air` / `Done in 23h` | First 24 hours: the node is learning what clean air looks like. | Leave it running in normal air. |
| `Air: NORMAL` / `Odour 12 of 100` | **The main result.** | Under 30 is fine. |
| `Air: NOTICEABLE` / `Odour 44 of 100` | You may smell it. 30 to 59. | |
| `Air: STRONG` / `Odour 75 of 100` | Close windows if you can. 60 and above. | |
| `Temperature 29C` / `Humidity 81%` | Air around the node. | `Check DHT11` means that sensor is not answering. |
| `Sensor response` / `1.0x = clean air` | Heading for the next two screens. | |
| `MQ-5 1.1x` / `MQ-6 1.0x` | How strongly each sensor reacts compared with clean air. 2.0x means its resistance has halved, not twice the gas. It does not name the gas. | |
| `MQ-7 1.2x` / `MQ-135 1.0x` | The same for the MQ-7 and the MQ-135. Before MQ-135 is chosen on the admin page this shows `MQ-7 A` and `MQ-7 B`. | |
| `WiFi connected` / `All data sent` | Everything has reached the cloud. | |
| `No WiFi` / `To send: 12` | 12 readings are saved and will send when WiFi returns (12 hours maximum). | Check the hotspot. |

The old numbers such as `MQ7_1(CO):634` were raw electrical readings from 0 to 4095. They have no meaning on their own, so they now appear only in the USB tool's log.

Thresholds of 30 and 60 are starting values until smell reports calibrate them.
