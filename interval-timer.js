/* Shelly script to turn a switch on at an arbitrary interval.

Shelly's built-in Schedules cannot do a simple "every Nth day" interval; as with standard cron
it only supports every Nth day of the month. This doesn't work across month boundaries.

This script simply turns on an output, for a given period, every Nth day (or indeed, any period
from 1s).

The output's alignment to wall clock time - is fixed with respect to either:
1) Shelly's clock (unixtime), where the clock is valid, or
2) the script start time when the clock is not set (e.g. no network or NTP server)

An offset (phase) within the clock sync'd interval is configurable.  When the clock's available
this functions as a "time of day" offset, and is interpreted from midnight localtime. e.g. with an
interval of 3 days, an offset of 8 hours = 8 AM every 3rd day; an offset of 32 hours is 8 AM on
the 2nd of those 3 days. An offset of 0 is midnight localtime.  When the clock's not available the
offset is just a fixed delay from the script start time.  If no offset is given (null) then the
output is switched at whole intervals since the epoch (unixtime or script start time). e.g. for 24
hour intervals with the clock sync'd, this would be midnight UTC. An offset greater than the
interval is wrapped to the interval, e.g. a 60 minute interval + 70 min offset will trigger at a
10 min offset.

If the device acquires or updates the time of day at any point it'll align to the desired time of
day at the smaller of one hour or the interval time.

Power Outages/Reboots
When the clock is available things will simply pick up at the next interval. When there is no
clock there's no simple, reliable way to determine how long ago the last run was (and how long the
delay should be to provide a minimum or consistent interval). e.g. with a 2 day interval, rebooted
after 1.5 days: ideally would wait just 0.5 more days
- the simplest approach is to wait the full interval (w/ offset if configured) when starting from
  reboot (aside: when starting the script waits for a bit to see if the clock becomes available)
- a more sophisticated approach could periodically record to nonvolatile storage the interval
  remainder as it counts down; this involves trading off flash writes vs. resolution

*/


var CONFIG = {
  startTime: null,  // uptime at script start
  interval: 2*24*3600,  // (seconds)
  offset: 13*3600, // (seconds after localtime midnight); null=trigger at 00:00 UTC
  
  switchId: 2,    // switch to control
  switchSet: true,  // true: set on; false: set off: null: toggle

  // switchTime: after setting on/off, toggle state after this elapsed time (null/0 = none)
  // - the Shelly doc incorrectly refers to toggle_after as a "flip-back timer", however this
  //   *isn't* "toggle back to previous state", it is "toggle current state"
  //   - i.e. if a switch is on, and then set (on + toggle at 10s), the result is the switch being
  //     turned off at ~10s
  //   - set only: doesn't apply to switchSet: null, i.e. toggle mode
  // NOTE: when set this will override any switch Automation Timer (Auto On/Off will be ignored)
  switchTime: null,   // (seconds)

  timerId: null,  // track use of the timer (only using one at a time)
}

function _notnullish(v) {
  return v !== undefined && v !== null;
}

function _log() {
  // warning: calling log multiple times in succession will likely cause dropped messages
  console.log("[interval-timer " + CONFIG.switchId + "] ", arguments.join(''));
}

function _mod(n, d) {
  // ES5 % is remainder (takes sign of the dividend n); this does modulo (takes sign of divisor d):
  return ((n % d) + d) % d;
}

// return the delay required until the next run
function _secondsTillNextRun(config, sys, uptime) {

  // determine last even multiple of the interval since the start time
  // - start time is: UTC 0 or localtime 0 when the clock is available; script start time if not
  // - once we have the delta, factor in the offset

  var t;

  if (sys && _notnullish(sys.unixtime)) { // clock's available
    t = sys.unixtime;
    // when an offset's given, we're using localtime
    if (_notnullish(config.offset)) { t += sys.utc_offset };
  }
  else {
    t = uptime - config.startTime;
  }
  var dt = _mod(t, config.interval); // seconds since start of current period

  // remaining time to earliest of offset or next interval (offset expected to be < interval)
  var r = config.offset - dt;
  if (dt >= config.offset) { r += config.interval; }
  //console.log("t:", t, " dt: ", dt, " r: ", r);
  return r;
}

function _trigger() {
  var logmsg = "triggered";
  if (_notnullish(CONFIG.switchId)) {
    var attr = { id: CONFIG.switchId, tag: "interval-timer" }
    // Shelly.call is asynchronous; would need to mess with callbacks to get the response
    // poll before we change (and accept the race condition)
    var componentStatus = Shelly.getComponentStatus("switch", CONFIG.switchId);
    var prevState = _notnullish(componentStatus) ? componentStatus.output : null;
    logmsg += ", was " + (prevState ? "on" : (_notnullish(prevState) ? "off" : "?"));
    if (CONFIG.switchSet === null) {
      Shelly.call("Switch.Toggle", attr);
      logmsg += ", toggled"
    }
    else {
      attr.on = CONFIG.switchSet;
      logmsg += ", switched " + (CONFIG.switchSet ? "on" : "off");
      if (CONFIG.switchTime) {
        attr.toggle_after = CONFIG.switchTime;
        logmsg += " for: " + CONFIG.switchTime;
      }
      Shelly.call("Switch.Set", attr);
    }
    logmsg += "; ";
  }
  // take the opportunity to sync the script start time to this current interval time in the event
  // clock sync is lost
  // aside: Shelly don't document this behaviour, it's likely the RTC just keeps on truckin'
  // in which case so will we (with a little drift ¯\_(ツ)_/¯); this uptime sync handles the case
  // if Shelly set unixtime back to null
  CONFIG.startTime = Shelly.getUptimeMs()/1000;

  return logmsg;
}

function _timer(prevRemaining) {
  var logmsg = ""; 
  // rather than do one large wait to get to the trigger time, do a maximum of one hour; in turn
  // break the intermediate waits into periods of one hour
  // Shelly's Timer limit (longest timer) is not documented (based on the underlying hardware and
  // timer resolution (1ms) it's probably 2^32 (49 days)); it definitely should be more than one
  // hour; this will also follow clock incl. TZ offset (DST) changes more closely
  // aside: another approach would be to subscribe to Shelly status events and update when the time
  // sync state changes; overkill here
  // want to only trigger on the trailing edge of the cycle, i.e. at the end of the interval
  // beware the timing conditions: need to call _trigger at the expire of the last hour or part
  // thereof, however after the initial sync this callback will be (im)precisely aligned to 3600s
  // increments; it's possible to get remaining behave something like
  //   86400, ... 7200, 3600 <slightly longer callback delay>, 86400, ...
  // a simple test such as (remaining <= 3600) is not reliable; instead trigger based on when
  // remaining resets (i.e. increases)
  var remaining = _secondsTillNextRun(CONFIG, Shelly.getComponentStatus('sys'), Shelly.getUptimeMs()/1000);
  logmsg += "remaining: " + remaining;

  Timer.clear(CONFIG.timerId); // ensure only one timer (>1 "shouldn't happen" hahahaha)

  if (remaining >= prevRemaining) { // we've clocked over (or precisely hit) a whole interval
    logmsg += _trigger();
  }
  var period = remaining > 3600 ? 3600 : remaining;
  CONFIG.timerId = Timer.set(period*1000, false, _timer, remaining);
  _log(logmsg);
}

function waitForClockSync(callback, timeout) {
  CONFIG.timerId = Timer.set(1000, true, function () {
    timeout--;

    if (_notnullish(Shelly.getComponentStatus('sys').unixtime)) {
      _log("clock is synced ", Date());
      Timer.clear(CONFIG.timerId);
      callback();
      return;
    }
    if (timeout < 0) {
      Timer.clear(CONFIG.timerId);
      _log("clock not synced, startTime=", CONFIG.startTime);
      callback();
      return;
    }
    _log("waiting for clock sync... ", timeout);
  });
}


CONFIG.startTime = Shelly.getUptimeMs()/1000;
if (_notnullish(CONFIG.offset)) {
    CONFIG.offset = _mod(CONFIG.offset, CONFIG.interval);
}

waitForClockSync(function () { _timer(Infinity); }, 300);

/* ********************************************************************************************** */

var RUNTESTS = false;

// a simple forEach, with no delay, blows the Shelly console log buffer
// _tests.forEach(function(v, i) {_log(v, " got:", _secondsTillNextRun(v, v));});
function runTestsRateLimited(tests, fn, callback) {
  var i = 0;
  var testTimerId = Timer.set(500, true, function () {  // needs its own timer
    if (i >= tests.length) {
      Timer.clear(testTimerId);
      if (_notnullish(callback)) { callback(); }
      return;
    }
    fn(tests[i], i, tests.length);
    i++;
  });
  return testTimerId;
}
if (RUNTESTS) { runTestsRateLimited(
  [
    {desc: "no clock / no offset / started at boot and 0s elapsed",
      unixtime: null, interval: 999, offset: null, startTime: 0, uptime: 0, result: 999},
    {desc: "no clock / no offset / started at 100s +10s elapsed",
      unixtime: null, interval: 999, offset: null, startTime: 100, uptime: 110, result: 999-10},
    {desc: "no clock / no offset / started at 100s +1010s elapsed",
      unixtime: null, interval: 999, offset: null, startTime: 100, uptime: 1110, result: 2*999-1010},

    {desc: "no clock / offset 10s / started at boot and 0s elapsed",  // current interval
      unixtime: null, interval: 999, offset: 10, startTime: 0, uptime: 0, result: 10},
    {desc: "no clock / offset 10s / started at boot and 20s elapsed", // next interval
      unixtime: null, interval: 999, offset: 10, startTime: 0, uptime: 20, result: (999-20)+10},
    {desc: "no clock / offset 33s / started at 100s +1010s elapsed",  // current interval (1010%999=11)
      unixtime: null, interval: 999, offset: 33, startTime: 100, uptime: 1110, result: 33-_mod(1010, 999)},
    {desc: "no clock / offset 33s / started at 100s +1050s elapsed",  // next interval (1050%999=51)
      unixtime: null, interval: 999, offset: 33, startTime: 100, uptime: 1150, result: 999-_mod(1050, 999)+33},

    {desc: "no clock / offset 998s / started at 10e4s +55s elapsed",
      unixtime: null, interval: 999, offset: 998, startTime: 10e4, uptime: 10e4+55, result: 998-55},
    {desc: "no clock / offset 555s / started at 55s +10e4s elapsed", // current interval
      unixtime: null, interval: 999, offset: 555, startTime: 55, uptime: 10e4+55, result: 555-_mod(10e4,999)},
    {desc: "no clock / offset 66s / started at 55s +10e4s elapsed", // next interval
      unixtime: null, interval: 999, offset: 66, startTime: 55, uptime: 10e4+55, result: 999-_mod(10e4,999)+66},

    // 1 hr interval @ T=01:23:20 UTC: expected trigger @ T=02:00:00 / +00:36:40 (+2200s)
    {desc: "clock 5000 UTC / hourly / no offset",
      unixtime: 5000, utc_offset: 0, interval: 3600, offset: null, result: 3600-_mod(5000, 3600)},
    {desc: "clock t=5000 UTC / hourly / offset=0",
      unixtime: 5000, utc_offset: 0, interval: 3600, offset: 0, result: 3600-_mod(5000, 3600)},
    {desc: "clock t=5000 UTC+10 (11:23:20) / hourly / offset=0",  // +36m40s
      unixtime: 5000, utc_offset: 10*3600, interval: 3600, offset: 0, result: 36*60+40},
    {desc: "clock 13:01:00 UTC+11 / daily / offset=0", // 10 hrs 59 min
      unixtime: 1769911260, utc_offset: 11*3600, interval: 86400, offset: 0, result: (10*60+59)*60},
    {desc: "clock 13:01:00 UTC+11 / daily / offset=14h", // 59 min
      unixtime: 1769911260, utc_offset: 11*3600, interval: 86400, offset: 14*3600, result: 59*60},
    {desc: "clock 13:01:00 UTC-11 / daily / offset=14h", // 59 min
      unixtime: 1769911260+(22*3600), utc_offset: -11*3600, interval: 86400, offset: 14*3600, result: 59*60},
    {desc: "clock 13:01:00 UTC+11 / daily / offset=9h", // 19 hrs 59 min
      unixtime: 1769911260, utc_offset: 11*3600, interval: 86400, offset: 9*3600, result: (19*60+59)*60},

    {desc: "clock 15:00:00 UTC / 12h interval, 6am offset -> next trigger 6pm same day",
      unixtime: 54000, utc_offset: 0, interval: 43200, offset: 6*3600, result: _mod(54000, 43200)},

    {desc: "clock 00:04:59 UTC / 5min interval, 1min offset",
      unixtime: 299, utc_offset: 0, interval: 300, offset: 60, result: 61},

    // exact boundary
    {desc: "clock 00:30:00 UTC / hourly / offset 30m",
      unixtime: 1800, utc_offset: 0, interval: 3600, offset: 1800, result: 3600},
    {desc: "clock 00:30:00 UTC / hourly / offset 29m",
      unixtime: 1800, utc_offset: 0, interval: 3600, offset: 29*60, result: (30+29)*60},

    {desc: "clock 00:00:00 UTC / 3-day interval / offset 32h -> '8AM day 2'",
      unixtime: 0, utc_offset: 0, interval: 3*24*3600, offset: 32*3600, result: 32*3600},
    {desc: "clock +1T03:46:40 UTC / 3-day interval / offset 32h -> '8AM day 2'",
      unixtime: 100000, utc_offset: 0, interval: 3*24*3600, offset: 32*3600, result: (4*60+13)*60+20},

    // Claude's tests
    // --- clock available, offset given: dt<offset / ==offset / >offset ---
    // all three share t=100+36000=36100, dt=_mod(36100,3600)=100; only offset varies
    {desc: "clock, offset given, dt < offset (no wrap)",
      unixtime: 100, utc_offset: 36000, interval: 3600, offset: 1800, result: 1700},

    {desc: "clock, offset given, dt > offset (wraps to next interval)",
      unixtime: 100, utc_offset: 36000, interval: 3600, offset: 50, result: 3550},

    {desc: "clock, dt exactly equals offset (boundary: full interval, not 0)",
      unixtime: 100, utc_offset: 36000, interval: 3600, offset: 100, result: 3600},

    // --- offset=null vs offset=0: same unixtime/utc_offset/interval, must differ ---
    {desc: "clock, offset=null: ignores utc_offset entirely (UTC-epoch alignment)",
      unixtime: 90000, utc_offset: 36000, interval: 86400, offset: null, result: 82800},

    {desc: "clock, offset=0 (midnight localtime): utc_offset DOES apply - contrast w/ above",
      unixtime: 90000, utc_offset: 36000, interval: 86400, offset: 0, result: 46800},

    // --- no clock, offset given: dt<offset / dt>offset ---
    {desc: "no clock, offset given, dt < offset",
      startTime: 1000, uptime: 1500, interval: 3600, offset: 800, result: 300},

    {desc: "no clock, offset given, dt > offset (wraps)",
      startTime: 1000, uptime: 4550, interval: 3600, offset: 100, result: 150},

    // --- negative elapsed time: exercises _mod's negative-dividend correction ---
    {desc: "no clock, uptime < startTime (negative elapsed): verifies _mod sign handling",
      startTime: 5000, uptime: 4900, interval: 360, offset: 50, result: 150},

    // --- multi-day interval + offset selecting a specific day/time within the cycle ---
    // (this is the "8am on day 2 of 3" case from the docstring - now correctly supported)
    {desc: "3-day interval, offset=32h ('8am day 2'): dt before target this cycle",
      unixtime: 100000, utc_offset: 0, interval: 259200, offset: 115200, result: 15200},

    {desc: "3-day interval, offset=32h: dt past target, wraps into next 3-day cycle",
      unixtime: 200000, utc_offset: 0, interval: 259200, offset: 115200, result: 174400},

    // --- fractional-day interval per docstring ("0.5 will run every 12 hours") ---
    {desc: "12h (0.5 day) interval, 6h offset",
      unixtime: 10000, utc_offset: 0, interval: 43200, offset: 21600, result: 11600},

    // --- sanity check against the actual CONFIG defaults ---
    {desc: "matches script's default CONFIG (interval=300, offset=60)",
      unixtime: 250, utc_offset: 0, interval: 300, offset: 60, result: 110},

    // --- unixtime=0 is a valid epoch value, must NOT be treated as "no clock" ---
    {desc: "unixtime=0 edge case: falsy but valid - must still take clock-available branch",
      unixtime: 0, utc_offset: 500, interval: 100, offset: 10, result: 10},

    // gemini's
    // --- 1. No Clock (Uptime-based) ---
    {
      desc: "no clock / no offset / started at boot and 0s elapsed",
      unixtime: null, interval: 999, offset: null, startTime: 0, uptime: 0, result: 999
    },
    {
      desc: "no clock / no offset / mid-interval elapsed",
      unixtime: null, interval: 300, offset: null, startTime: 100, uptime: 250, result: 150
    },
    {
      desc: "no clock / offset present / elapsed before offset",
      unixtime: null, interval: 300, offset: 60, startTime: 100, uptime: 120, result: 40
    },
    {
      desc: "no clock / offset present / elapsed after offset",
      unixtime: null, interval: 300, offset: 60, startTime: 100, uptime: 200, result: 260
    },

    // --- 2. Clock Available (Unixtime & Timezone) ---
    {
      desc: "clock sync / no offset / exactly on interval edge",
      unixtime: 1200, interval: 300, offset: null, utc_offset: 0, uptime: 500, result: 300
    },
    {
      desc: "clock sync / no offset / mid-interval (UTC)",
      unixtime: 1000, interval: 300, offset: null, utc_offset: 0, uptime: 500, result: 200
    },
    {
      desc: "clock sync / offset active / current local time before offset",
      // Local time = 1000 + 3600 = 4600. 4600 % 300 = 100 dt. offset 150 > 100 dt -> r = 50
      unixtime: 1000, interval: 300, offset: 150, utc_offset: 3600, uptime: 500, result: 50
    },
    {
      desc: "clock sync / offset active / current local time past offset",
      // Local time = 1000 + 3600 = 4600. 4600 % 300 = 100 dt. offset 50 < 100 dt -> r = 50 - 100 + 300 = 250
      unixtime: 1000, interval: 300, offset: 50, utc_offset: 3600, uptime: 500, result: 250
    },

    // --- 3. Edge Cases & Boundary Conditions ---
    {
      desc: "clock sync / negative UTC offset / past offset",
      // Local time = 10000 - 18000 = -8000. _mod(-8000, 300) = 100 dt. offset 0 -> r = 0 - 100 + 300 = 200
      unixtime: 10000, interval: 300, offset: 0, utc_offset: -18000, uptime: 500, result: 200
    },
    {
      desc: "fractional interval & offset / clock sync",
      // 0.5 day (43200s) interval, 1200s dt, offset 600s -> past offset, r = 600 - 1200 + 43200 = 42600
      unixtime: 86400 + 1200, interval: 43200, offset: 600, utc_offset: 0, uptime: 0, result: 42600
    }
  ],
  function (v, i, total) {
    var r = _secondsTillNextRun(v, v, v.uptime);
    console.log(i + (v.result == r ? " ✅" : " ❌") + " [" + v.desc + "]", v.result == r ? "" : (" expected: " + v.result + " got:" + r));
  }
)};