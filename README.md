# Shelly 2PM Gen2 — Intelligent Cover Automation V1.1

Automated shutter control for **Shelly 2PM Gen2** devices running in Cover mode.  
No extra hardware. No cloud dependency for scheduling. Pure on-device mJS scripting.

\---



## What it does

This project replaces the native Shelly scheduler with a fully autonomous script that handles:

* **Smart morning opening** — opens at `MAX(fixed\_time, sunrise − offset)`, preventing shutters from opening before sunrise in winter while respecting a minimum hour in the morning
* **Sunset-based closing** — closes automatically at sunset ± a configurable offset
* **Solar heat protection** — partially closes to 75% when direct solar radiation and outdoor temperature exceed thresholds, then reopens automatically once conditions improve
* **Anti-oscillation logic** — a stability timer prevents the shutter from repeatedly opening and closing around the temperature threshold

Everything runs **on the device itself**. The only external dependency is a single HTTP call to [Open-Meteo](https://open-meteo.com/) (free, no API key required) every 15 minutes for outdoor temperature and solar radiation data.

\---



## Why script instead of the native scheduler?

The native Shelly scheduler handles fixed times and basic sunrise/sunset offsets well. However, it cannot express conditional logic such as:

> \*"Open at 7:00 AM on weekdays, but not before sunrise — whichever is later"\*

> \*"Close the shutter partially if the sun is hitting this facade AND it's hot outside, then reopen once it cools down"\*

These use cases require a script.

\---



## Hardware requirements

* **Shelly 2PM Gen2** configured in **Cover mode** (motor wired, end stops calibrated)
* Device connected to Wi-Fi with internet access (for Open-Meteo API)
* Location configured in device settings (*Settings → Location*) — used for lat/lon

\---



## Architecture



### Scheduling groups

Two scheduling profiles are supported:

|Group|Devices|Open|Close|
|-|-|-|-|
|**Group 1**|Bedroom shutters|`MAX(07:00 weekdays / 09:30 weekends, sunrise − 15 min)`|sunset + 30 min|
|**Group 2**|Office / Bathroom|sunrise − 15 min|sunset + 15 min|

Only two lines need to change between devices: `facade\_az` and `group`.



### State machine

The script runs a 4-state machine, evaluated every 15 minutes synchronized to clock boundaries (all devices check at :00, :15, :30, :45).

```
                              ┌──────┐
  ┌──────────────────────────►│ open │◄───────────────────(Yes)──────────────┐
  │         Scheduled Open    └──────┘                                       │
  │                               │                                          │
  │                               ▼                                  ┌────────────────────┐
┌───────┐                     ┌──────┐◄─────(No - stays at 75%)──────│>30min before NIGHT │
│ NIGHT │       ┌─────────────│ IDLE │───────────────────────────┐   └────────────────────┘
└───────┘       │ Scheduled   └──────┘             T°ext > 28°C  │           ▲
  ▲             │    Close                     \&\& rad > 300 W/m² │         │
  │             │                              \&\& sun on facade  ▼         │
  │             │                                          ┌──────────┐      │
  │             │                                          │close 75% │      │
  │             │                                          └──────────┘      │
  │             ▼                                                ▼           │
  │       ┌──────────┐                Scheduled Close     ┌─────────────┐    │
  └───────│close 100%│ ◄──────────────────────────────────│  PROTECTED  │    │
          └──────────┘                                    └─────────────┘    │
               ▲                               T°ext < 25°C      │           │
               │                        \&\& no sun on facade      ▼         │
               │                                           ┌──────────┐      │
               │                                           │ timer 30'│      │
               │                                           └──────────┘      │
               │                                                 ▼     Timer │
               │   Scheduled Close               ┌─────────────────────┐over │
               └─────────────────────────────────│      COOLING        │─────┘
                                                 └─────────────────────┘
```

**NIGHT** — Cover is closed (100%). Script waits for the scheduled open time.  
**IDLE** — Cover is open (25% or 100%). Script monitors for solar protection conditions.  
**PROTECTED** — Cover is at 25% open (75% closed). Activated when the facade is sun-facing, outdoor temperature exceeds the upper threshold, and direct radiation exceeds the radiation threshold. Maintained as long as temperature stays above the lower threshold, even after the sun moves away.  
**COOLING** — Conditions have cleared. Cover stays at 25% for 30 minutes as a stability buffer. Once the timer elapses, two outcomes:

* **More than 30 minutes before night** → cover reopens to 100%, returns to IDLE.
* **30 minutes or less before night** → cover holds at 75% closed, no motor movement. The scheduled close then brings it to 100% at the right time.



### Solar position calculation

Rather than relying on the device's internal scheduler (which computes sunrise/sunset internally but does not expose these values via RPC), the script implements a compact astronomical algorithm based on the **J2000.0 epoch**.

Given latitude, longitude, and current UTC time, it computes:

* **Sunrise and sunset times** (seconds since local midnight) for daily scheduling
* **Sun azimuth and elevation** for determining whether the sun is currently facing a given facade

Accuracy is approximately ±2° for azimuth and ±2 minutes for sunrise/sunset times — sufficient for shutter automation.



### Facade exposure detection

A facade oriented at angle α is considered sun-facing when the solar azimuth is within ±90° of α and the sun is at least 5° above the horizon:

```javascript
var diff = ((sunAzimuth - facadeAngle) + 540) % 360 - 180; // normalize to \[-180°, +180°]
var exposed = Math.abs(diff) < 90 \&\& sunElevation > 5;
```

This correctly handles wrap-around cases (e.g., a NE-facing facade at 40° exposed to a sun at 350°).



### Weather data

Outdoor temperature and direct solar radiation are fetched from Open-Meteo:

```
GET https://api.open-meteo.com/v1/forecast
    ?latitude={lat}\&longitude={lon}
    \&current=temperature\_2m,direct\_radiation
```

`direct\_radiation` (W/m²) is the instantaneous direct solar irradiance on a horizontal surface:

|Range|Conditions|
|-|-|
|0 W/m²|Night or fully overcast|
|50–150 W/m²|Overcast, diffuse light only|
|200–400 W/m²|Partly cloudy|
|500–700 W/m²|Clear sky, direct sun|
|800–1000+ W/m²|Peak summer sun at solar noon|

The default threshold of 300 W/m² targets conditions where direct sun exposure causes noticeable indoor heat buildup. Adjust to taste.

\---



## Files

```
shelly-cover-automation/
├── README.md
└── shutter\_automation.js   ← deploy this script on each Shelly device
```

\---



## Deployment



### 1\. Configure device location

In the Shelly web interface: *Settings → Location → Set manually*  
Enter your actual coordinates (the auto-detected location uses IP geolocation and may be inaccurate).



### 2\. Calibrate the cover

Ensure the cover component is calibrated with working end-stop detection.  
`Cover.GetStatus` should return `pos\_control: true` and `current\_pos` between 0 and 100.

> \*\*Important:\*\* `Cover.GoToPosition` (used for solar protection) only works on a \*\*calibrated\*\* cover. Without calibration, the command is silently ignored and the cover will not partially close. Calibration procedure is described in the \[Shelly 2PM Gen2 documentation](https://kb.shelly.cloud/knowledge-base/shelly-2pm-gen2).



### 3\. Deploy the script

Open the Shelly web interface → *Scripts → Create script*  
Paste the full contents of `shutter\_automation.js`.

Edit the two device-specific lines at the top of `CFG`:

```javascript
facade\_az: 230,   // facade orientation in degrees (0=N, 90=E, 180=S, 270=W)
group:     2,     // 1 = Group 1 schedule | 2 = Group 2 schedule
```

Save and enable the script. It will start at the next 15-minute boundary.



### 4\. Verify console output

The script logs every evaluation cycle (5 min between cycles for testing purpose):

```
=== Shutter automation started ===
Group 2 | Facade 230°
Coords: 48.xxxx / 7.xxxx | UTC+2
Thresholds: close >27°C | open <25°C | rad >300W/m²
First check in 347s

  night         | 06:30 \[06:33-21:21] t=14.2°C rad=0W/m²   az=58°  facade=no
→ OPEN (day)    | 06:45 \[06:33-21:21] t=14.3°C rad=12W/m²  az=65°  facade=no
  idle          | 10:00 \[06:33-21:21] t=22.1°C rad=280W/m² az=148° facade=no
  idle          | 12:05 \[06:33-21:21] t=24.5°C rad=684W/m² az=142° facade=YES
→ PROTECTED ON  | 13:00 \[06:33-21:21] t=27.2°C rad=749W/m² az=167° facade=YES
  protected     | 13:15 \[06:33-21:21] t=27.6°C rad=757W/m² az=174° facade=YES
  protected hot | 18:30 \[06:33-21:21] t=26.8°C rad=120W/m² az=274° facade=YES | t > 25°C, holding
→ COOLING start | 20:15 \[06:33-21:21] t=24.9°C rad=39W/m²  az=292° facade=YES | waiting 30min
  cooling       | 20:30 \[06:33-21:21] t=24.3°C rad=19W/m²  az=295° facade=no  | reopening in \~15min
  hold 75%      | 20:50 \[06:33-21:21] t=23.7°C rad=6W/m²   az=299° facade=no  | <=30min before night, holding for close
→ CLOSE (night) | 21:25 \[06:33-21:21] t=22.7°C rad=0W/m²   az=305° facade=no
  night         | 21:30 \[06:33-21:21] t=22.4°C rad=0W/m²   az=306° facade=no
```

\---



## Configuration reference

```javascript
var CFG = {
  // Per-device parameters
  facade\_az:     230,             // Facade orientation in degrees
  group:           2,             // Scheduling group (1 or 2)

  // Solar protection thresholds
  rad\_threshold:  300,            // W/m² — direct radiation trigger
  temp\_close:      27,            // °C   — upper temperature threshold (close)
  temp\_open:       25,            // °C   — lower temperature threshold (reopen)
  stability\_ms: 30 \* 60 \* 1000,  // ms   — stability duration before reopening
  protect\_pos:     25,            // %    — cover open position during protection

  // Group 1 schedule offsets
  g1\_open\_weekday:   7 \* 3600,           // 07:00 weekdays minimum
  g1\_open\_weekend:   9 \* 3600 + 30 \* 60, // 09:30 weekends minimum
  g1\_sunrise\_offset: -15 \* 60,           // sunrise − 15 min
  g1\_close\_offset:    30 \* 60,           // sunset + 30 min

  // Group 2 schedule offsets
  g2\_sunrise\_offset: -15 \* 60,           // sunrise − 15 min
  g2\_close\_offset:    15 \* 60,           // sunset + 15 min

  interval\_ms: 15 \* 60 \* 1000,           // check interval (ms) (5 min for testing)

  // Open-Meteo API retry
  api\_max\_attempts: 3,                    // attempts before giving up (1 = no retry)
  api\_retry\_ms:     5000,                 // delay between attempts (ms)
};
```

\---



## Known limitations

* **15-minute granularity** — scheduling precision is ±7 minutes. Acceptable for shutter automation; not suitable for precise time-triggered actions.
* **Single timezone** — `utc\_offset` is read once at startup. If DST changes while the script is running (twice a year), restart the script to pick up the new offset.
* **Open-Meteo availability** — the script retries up to `api\_max\_attempts` times with `api\_retry\_ms` delay between each attempt. If all attempts fail, the current state is preserved until the next cycle. In practice this covers the vast majority of transient failures.
* **No position memory** — the script does not track the cover position before protection was activated. It always reopens to 100% after the cooling phase.

\---



## License

MIT — free to use, modify, and redistribute.  
Attribution appreciated but not required.

\---



## Author

Shelly automation scripting — consulting and custom development available.  
Issues and pull requests welcome.

