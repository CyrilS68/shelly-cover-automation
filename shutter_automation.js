// ============================================================
// SHUTTER AUTOMATION V1.1 — Shelly 2PM Gen2 (Cover mode)
// ============================================================
// Handles in a single script:
//   1. Morning opening  (sunrise-based with minimum time constraint)
//   2. Evening closing  (sunset-based with configurable offset)
//   3. Solar heat protection (partial close when hot + sun-facing)
//
// State machine:
//   night     → cover closed, waiting for scheduled open time
//   idle      → cover open, monitoring for solar protection conditions
//   protected → cover at 25% open (75% closed): solar protection active
//   cooling   → conditions cleared, 30-min stability timer before reopening
//
// Per-device configuration — only two lines change between devices:
//   Volet_ChP → group: 1, facade_az: 40
//   Volet_ChF → group: 1, facade_az: 230
//   Volet_Bur → group: 2, facade_az: 230
//   Volet_SdB → group: 2, facade_az: 40
// ============================================================


// === Configuration =========================================
var CFG = {

  // --- Device-specific parameters (change these per device) ---
  facade_az: 230,   // Facade orientation in degrees (0=N, 90=E, 180=S, 270=W)
  group:     2,     // Scheduling group: 1 (ChP/ChF) or 2 (Bur/SdB)

  // --- Solar protection ---
  rad_threshold: 300,            // Direct radiation threshold (W/m²)
                                 // 300 W/m² ≈ partly cloudy with direct sun
                                 // 500 W/m² ≈ clear sky full sun
  temp_close:    27,             // Upper temperature threshold (°C): activate protection
  temp_open:     25,             // Lower temperature threshold (°C): allow reopening
  stability_ms:  30 * 60 * 1000, // Stability duration before reopening (ms)
  protect_pos:   25,             // Cover position during protection: 25% open = 75% closed

  // --- Group 1 schedule (ChP / ChF) ---
  // Opening: MAX(minimum_time, sunrise + offset)
  g1_open_weekday:   7 * 3600,           // Weekday minimum: 07:00
  g1_open_weekend:   9 * 3600 + 30 * 60, // Weekend minimum: 09:30
  g1_sunrise_offset: -15 * 60,           // Sunrise − 15 min
  g1_close_offset:   30 * 60,            // Sunset + 30 min

  // --- Group 2 schedule (Bur / SdB) ---
  // Opening: sunrise + offset (no minimum time constraint)
  g2_sunrise_offset: -15 * 60,           // Sunrise − 15 min
  g2_close_offset:   15 * 60,            // Sunset + 15 min

  // --- Check interval ---
  interval_ms:      15 * 60 * 1000, // 15 minutes in milliseconds (5 min for testing))

  // --- Open-Meteo API retry ---
  api_max_attempts: 3,              // Number of attempts before giving up (1 = no retry)
  api_retry_ms:     5000,           // Delay between attempts (ms)

  // --- Populated automatically at startup from device config ---
  lat:       null,  // Latitude
  lon:       null,  // Longitude
  utcOffset: null,  // UTC offset in seconds (e.g. 7200 for UTC+2 in summer)
};


// === Internal state ========================================
var STATE = {
  mode:         "night",  // "night" | "idle" | "protected" | "cooling"
  coolingSince: 0,        // Timestamp (ms) when cooling phase started (0 if inactive)
};


// === Sunrise and sunset calculation ========================
// Returns { sunrise, sunset } in seconds since local midnight
// Algorithm based on J2000.0 epoch — accuracy ±2 min, sufficient for shutter scheduling
function getSunTimes() {
  var unixSec = Math.floor(Date.now() / 1000);

  // Days since J2000.0 (Jan 1 2000, 12:00 UTC = Unix timestamp 946728000)
  var n = (unixSec - 946728000) / 86400;

  // Ecliptic longitude of the Sun
  var L = (280.460 + 0.9856474 * n) % 360;
  var g = ((357.528 + 0.9856003 * n) % 360) * Math.PI / 180;
  var lambda = (L + 1.915 * Math.sin(g) + 0.020 * Math.sin(2 * g)) * Math.PI / 180;

  // Solar declination: angle between the equator and the Sun's direction
  // Ranges from −23.45° (winter solstice) to +23.45° (summer solstice)
  var epsilon = 23.439 * Math.PI / 180; // obliquity of the ecliptic
  var decl = Math.asin(Math.sin(epsilon) * Math.sin(lambda));

  // Equation of time: difference between solar noon and civil noon (minutes)
  var B = 2 * Math.PI * (((n % 365) + 365) % 365 - 81) / 365;
  var eot = 9.87 * Math.sin(2*B) - 7.53 * Math.cos(B) - 1.5 * Math.sin(B);

  var latRad = CFG.lat * Math.PI / 180;

  // Hour angle at sunrise/sunset: when solar elevation = 0°
  var cosHa = -Math.tan(latRad) * Math.tan(decl);
  cosHa = Math.max(-1, Math.min(1, cosHa)); // clamp for polar regions
  var ha = Math.acos(cosHa) * 180 / Math.PI; // degrees

  // Solar noon in UTC minutes (720 = 12:00 UTC)
  var solarNoon = 720 - 4 * CFG.lon - eot;

  // Convert UTC minutes to local seconds since midnight
  var offsetMin = CFG.utcOffset / 60;
  return {
    sunrise: Math.round((solarNoon - ha * 4 + offsetMin) * 60),
    sunset:  Math.round((solarNoon + ha * 4 + offsetMin) * 60)
  };
}


// === Solar position calculation ============================
// Returns { az, el }:
//   az: azimuth in degrees (0=N, clockwise: 90=E, 180=S, 270=W)
//   el: elevation in degrees (0=horizon, 90=zenith)
function getSunPosition() {
  var unixSec = Math.floor(Date.now() / 1000);
  var utcH = (unixSec % 86400) / 3600; // UTC decimal hours
  var n = (unixSec - 946728000) / 86400;

  var L = (280.460 + 0.9856474 * n) % 360;
  var g = ((357.528 + 0.9856003 * n) % 360) * Math.PI / 180;
  var lambda = (L + 1.915 * Math.sin(g) + 0.020 * Math.sin(2*g)) * Math.PI / 180;
  var epsilon = 23.439 * Math.PI / 180;
  var decl = Math.asin(Math.sin(epsilon) * Math.sin(lambda));

  // Equation of time in hours
  var B = 2 * Math.PI * (((n % 365) + 365) % 365 - 81) / 365;
  var eot = (9.87 * Math.sin(2*B) - 7.53 * Math.cos(B) - 1.5 * Math.sin(B)) / 60;

  // Hour angle: H < 0 = morning (sun to the East), H > 0 = afternoon (sun to the West)
  var solarTime = utcH + CFG.lon / 15 + eot;
  var H = (solarTime - 12) * 15 * Math.PI / 180;

  var latRad = CFG.lat * Math.PI / 180;

  // Solar elevation
  var sinEl = Math.sin(latRad)*Math.sin(decl) + Math.cos(latRad)*Math.cos(decl)*Math.cos(H);
  sinEl = Math.max(-1, Math.min(1, sinEl)); // clamp to prevent NaN in asin
  var elRad = Math.asin(sinEl);

  // Azimuth (guard against division by zero when sun is near zenith)
  var cosEl = Math.cos(elRad);
  if (cosEl < 0.001) return { az: 0, el: 90 };

  var cosAz = (Math.sin(decl) - Math.sin(elRad)*Math.sin(latRad)) / (cosEl * Math.cos(latRad));
  cosAz = Math.max(-1, Math.min(1, cosAz));
  var az = Math.acos(cosAz) * 180 / Math.PI; // result is in [0°, 180°]

  // acos returns values in [0°, 180°] (Eastern half only)
  // In the afternoon (H > 0), the sun is to the West: az = 360° − az
  if (H > 0) az = 360 - az;

  return {
    az: Math.round(az),
    el: Math.round(elRad * 180 / Math.PI * 10) / 10
  };
}


// === Facade sun exposure check =============================
// A facade at orientation α receives direct sun when solar azimuth
// is within ±90° of α and the sun is at least 5° above the horizon
function isSunOnFacade(sunAz, sunEl) {
  if (sunEl < 5) return false; // Sun too low (dawn/dusk grazing light)

  // Angular difference normalized to [−180°, +180°]
  // +540 ensures a positive value before modulo regardless of direction
  // Example: facade at 40°, sun at 350° → diff = (350−40+540)%360−180 = −50° → exposed
  var diff = ((sunAz - CFG.facade_az) + 540) % 360 - 180;
  return Math.abs(diff) < 90;
}


// === Daily schedule calculation ============================
// Returns { openTime, closeTime } in seconds since local midnight
function getDaySchedule(sunTimes) {
  var unixSec = Math.floor(Date.now() / 1000);

  // Local day of week (0=Mon, 1=Tue, ..., 5=Sat, 6=Sun)
  // Jan 1 1970 was a Thursday → +3 shifts the epoch to Monday=0
  var localDay = (Math.floor((unixSec + CFG.utcOffset) / 86400) + 3) % 7;
  var isWeekend = localDay >= 5; // 5=Sat, 6=Sun

  var openTime, closeTime;

  if (CFG.group === 1) {
    // Group 1: MAX(minimum_time, sunrise − 15 min)
    // Prevents opening before sunrise in winter while enforcing a morning minimum
    var minOpen = isWeekend ? CFG.g1_open_weekend : CFG.g1_open_weekday;
    openTime  = Math.max(minOpen, sunTimes.sunrise + CFG.g1_sunrise_offset);
    closeTime = sunTimes.sunset + CFG.g1_close_offset;
  } else {
    // Group 2: open at sunrise − 15 min, no minimum time constraint
    openTime  = sunTimes.sunrise + CFG.g2_sunrise_offset;
    closeTime = sunTimes.sunset  + CFG.g2_close_offset;
  }

  return { openTime: openTime, closeTime: closeTime };
}


// === Utility: format seconds-since-midnight as "HH:MM" =====
var pad = function(n) { return (n < 10 ? "0" : "") + n; };
function secToTime(sec) {
  return pad(Math.floor(sec / 3600)) + ":" + pad(Math.floor((sec % 3600) / 60));
}


// === Main state machine ====================================
function evaluate(tExt, radiation) {
  var unixSec  = Math.floor(Date.now() / 1000);
  var localSec = (unixSec + CFG.utcOffset) % 86400; // seconds since local midnight

  var sunTimes = getSunTimes();
  var schedule = getDaySchedule(sunTimes);
  var sunPos   = getSunPosition();
  var now      = Math.floor(Date.now());

  // Derived conditions
  var isDaytime   = localSec >= schedule.openTime && localSec < schedule.closeTime;
  var onFacade    = isSunOnFacade(sunPos.az, sunPos.el);
  var hotAndSunny = isDaytime && tExt > CFG.temp_close && radiation > CFG.rad_threshold && onFacade;
  var coolEnough  = tExt < CFG.temp_open;

  // Contextual log line
  var info = secToTime(localSec)
    + " [" + secToTime(schedule.openTime) + "-" + secToTime(schedule.closeTime) + "]"
    + " t=" + tExt + "°C"
    + " rad=" + radiation + "W/m²"
    + " az=" + sunPos.az + "°"
    + " facade=" + (onFacade ? "YES" : "no");

  // ----------------------------------------------------------
  // SCHEDULING TRANSITIONS (highest priority)
  // ----------------------------------------------------------

  // Night → Day: scheduled open time reached
  // Check hotAndSunny before deciding which Cover command to send.
  // Sending Cover.Open immediately followed by Cover.GoToPosition in the
  // same cycle causes a conflict: the Cover component may complete the Open
  // (100%) before processing GoToPosition, resulting in the cover reopening.
  if (isDaytime && STATE.mode === "night") {
    STATE.mode = "idle";
    if (hotAndSunny) {
      // Protection conditions already met at wake-up: skip full open,
      // go straight to protected with a single Cover command
      STATE.mode = "protected";
      Shelly.call("Cover.GoToPosition", { id: 0, pos: CFG.protect_pos }, null);
      print("→ PROTECTED ON  | " + info + " | direct from night");
    } else {
      Shelly.call("Cover.Open", { id: 0 }, null);
      print("→ OPEN (day)    | " + info);
    }
    return; // one Cover command per cycle — return restored
  }

  // Day → Night: scheduled close time reached (overrides protection and cooling)
  if (!isDaytime && STATE.mode !== "night") {
    STATE.mode = "night";
    STATE.coolingSince = 0;
    Shelly.call("Cover.Close", { id: 0 }, null);
    print("→ CLOSE (night) | " + info);
    return;
  }

  // ----------------------------------------------------------
  // NIGHT: nothing to do
  // ----------------------------------------------------------
  if (STATE.mode === "night") {
    print("  night         | " + info);
    return;
  }

  // ----------------------------------------------------------
  // DAYTIME: solar protection state machine
  // ----------------------------------------------------------

  // IDLE: cover open, monitoring for heat protection trigger
  if (STATE.mode === "idle") {
    if (hotAndSunny) {
      STATE.mode = "protected";
      Shelly.call("Cover.GoToPosition", { id: 0, pos: CFG.protect_pos }, null);
      print("→ PROTECTED ON  | " + info);
    } else {
      print("  idle          | " + info);
    }

  // PROTECTED: cover at 25%, monitoring for exit conditions
  } else if (STATE.mode === "protected") {
    if (hotAndSunny) {
      // Conditions unchanged → maintain protection
      print("  protected     | " + info);
    } else if (coolEnough) {
      // No longer hot and sunny + temperature below threshold → start stability timer
      // Note: cover remains at 25% throughout the cooling phase
      STATE.mode = "cooling";
      STATE.coolingSince = now;
      print("→ COOLING start | " + info + " | waiting " + (CFG.stability_ms / 60000) + "min");
    } else {
      // Sun gone but temperature still too high → keep protection
      // Heat stored in the room justifies keeping the shutter down
      print("  protected hot | " + info + " | t > " + CFG.temp_open + "°C, holding");
    }

  // COOLING: stability timer running, cover still at 25%
  // Simplified: no early exit for temperature rebound or sun return.
  // If conditions become hot again after reopening, idle → protected
  // will trigger at the next 15-minute cycle.
  } else if (STATE.mode === "cooling") {
    if (now - STATE.coolingSince >= CFG.stability_ms) {

      // Time remaining before scheduled close (seconds → ms)
      var timeToClose = (schedule.closeTime - localSec) * 1000;

      if (timeToClose <= CFG.stability_ms) {
        // <=30min before night: no need to reopen
        // Cover stays at 25% open (75% closed) — the night transition
        // will call Cover.Close to reach 100% closed at the right time
        STATE.mode = "idle";
        STATE.coolingSince = 0;
        print("  hold 75%      | " + info + " | <=30min before night, holding for close");
      } else {
        // Enough time remaining: reopen normally
        STATE.mode = "idle";
        STATE.coolingSince = 0;
        Shelly.call("Cover.Open", { id: 0 }, null);
        print("→ IDLE reopen   | " + info + " | stability reached");
      }

    } else {
      var remaining = Math.round((CFG.stability_ms - (now - STATE.coolingSince)) / 60000);
      print("  cooling       | " + info + " | reopening in ~" + remaining + "min");
    }
  }
}


// === Weather data fetch with retry =========================
// Fetches temperature and direct radiation from Open-Meteo.
// Number of attempts and retry delay are controlled by CFG.api_max_attempts
// and CFG.api_retry_ms. Calls evaluate() on success, scheduleNext() in all
// cases to keep the check cycle running regardless of API availability.
function fetchWeather(attempt) {
  var url = "https://api.open-meteo.com/v1/forecast"
    + "?latitude="  + CFG.lat
    + "&longitude=" + CFG.lon
    + "&current=temperature_2m,direct_radiation";

  Shelly.call("HTTP.GET", { url: url, timeout: 15 }, function(res) {

    // Detect failure conditions:
    //   - res is null         → network error or timeout
    //   - res.code !== 200    → HTTP error
    //   - body starts with '<' → HTML error page returned instead of JSON
    //     (Open-Meteo CDN occasionally returns an HTML 5xx page with HTTP 200)
    var isError = !res
      || res.code !== 200
      || !res.body
      || res.body.charAt(0) !== '{';

    if (isError) {
      if (attempt < CFG.api_max_attempts) {
        // Not yet at max attempts: wait then retry
        print("  API error (" + attempt + "/" + CFG.api_max_attempts + "), retry in " + (CFG.api_retry_ms / 1000) + "s | state=" + STATE.mode);
        Timer.set(CFG.api_retry_ms, false, function() { fetchWeather(attempt + 1); });
        return; // scheduleNext() will be called after the final attempt
      } else {
        // All attempts exhausted: log and preserve current state
        // Better to do nothing than to act on missing data
        print("  API error (" + attempt + "/" + CFG.api_max_attempts + ") | state=" + STATE.mode);
      }
    } else {
      // Success: parse and evaluate
      var data = JSON.parse(res.body);
      evaluate(data.current.temperature_2m, data.current.direct_radiation);
    }

    // Resynchronize to the next 15-minute boundary after each completed cycle
    // (whether successful or failed after all retries)
    scheduleNext();
  });
}

// Entry point for each check cycle
function check() {
  fetchWeather(1);
}


// === Clock resynchronization ===============================
// Replaces a fixed repeating timer with a one-shot timer recalculated
// from the real clock after each cycle. Prevents timestamp drift over
// long runtimes (observed ~1s drift per 12h with a fixed setInterval).
function scheduleNext() {
  // Re-read Date.now() each time so each cycle starts from the real clock,
  // not from an internal counter that drifts
  var now   = Math.floor(Date.now()); // Math.floor: Date.now() returns float on Shelly mJS
  var delay = CFG.interval_ms - (now % CFG.interval_ms);
  Timer.set(delay, false, check);
}


// === Startup ===============================================
function start() {
  // Read lat/lon and UTC offset from device configuration
  Shelly.call("Sys.GetConfig", {}, function(cfg) {
    Shelly.call("Sys.GetStatus", {}, function(sys) {
      CFG.lat       = cfg.location.lat;
      CFG.lon       = cfg.location.lon;
      CFG.utcOffset = sys.utc_offset; // automatically accounts for DST

      print("=== Shutter automation started ===");
      print("Group " + CFG.group + " | Facade " + CFG.facade_az + "°");
      print("Coords: " + CFG.lat + " / " + CFG.lon + " | UTC+" + (CFG.utcOffset / 3600));
      print("Thresholds: close >" + CFG.temp_close + "°C | open <" + CFG.temp_open + "°C | rad >" + CFG.rad_threshold + "W/m²");

      // Synchronize to the next 15-minute clock boundary for first check
      var now   = Math.floor(Date.now());
      var delay = CFG.interval_ms - (now % CFG.interval_ms);
      print("First check in " + Math.round(delay / 1000) + "s");

      // One-shot timer to the first boundary; scheduleNext() takes over after that
      Timer.set(delay, false, function() {
        check();
      });
    });
  });
}

start();