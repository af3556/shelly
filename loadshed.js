/* Shelly script to intelligently shed loads on a multi-channel switch.

Device: Pro4PM 1.4.4| 679fcca9

## Use Case

A "software circuit breaker": four loads are connected to each channel of a
Pro4PM; one is the primary load that ideally would never be disconnected, the
other three are lower priority and idle _most_ of the time. The circuit upstream
of the Pro4PM is not rated to handle all four loads on at full power draw at the
same time, and in the extreme can only supply the primary load. Whilst most of the
time the sum of all loads is well under the circuit capacity and all four can
happily operate, supervision is required to avoid tripping out the upstream breaker.

The Pro4PM has built-in software power/current limit controls but doesn't
offer any coordination between switches (would be a nice additional feature to
have this load-prioritisation function built-in, e.g. a "limit total load to X
W/A" toggle, with the four channels listed in priority order).

This script is intended as a convenience, not as a safety net; there will be
small delays in responding to load changes, and there may even be situations
where device hiccups prevent it from functioning as desired (no bugs here, of
course). The Shelly should always be protected by an appropriate hardware circuit
breaker.

An example, in numbers (all on a nominal 230V system):
- the upstream circuit breaker is rated to 16A
- the primary load varies from less than 0.5 to 8A, ~1-2A typical, but could in
  principle go to 15A
- the secondary loads are all water pumps: one that draws around 8A (a bore
  pump) and two that draw around 3-4A; there's no situation where more than one
  of these needs to be on at a time
- at most only the primary load, or primary load + one pump, should be on
 - note that in the worst case of the primary load reaching its maximum (15A)
   there is _no_ spare capacity for any of the pumps
- the task for this script is to manage the above so I don't have to ;-)
  - I could just let the circuit breaker "handle things" (as in, if the load
    becomes too high, the breaker will trip, but there are myriad problems with
    that approach; the breaker should only be relied upon as a safety net when
    the "smarts" fails)

This script does not deal with re-enabling loads; the presumption is that they'll
be turned back on manually or via timers/etc
  - turning loads back on automatically is troublesome as you'll need to ensure
    you can deal with the inevitable cycling that occurs; at a minimum some sort
    of hysteresis would be needed

## Script Design

1. tracks current out for all four switches in a global object that is updated as
   each new piece of information arrives (via Shelly notifications, see below)
2. when the total current out exceeds a given threshold, selects one or more
   secondary loads to turn off (shed) such that the total should drop to below
   the limit
3. posts a HTTP notification warning whenever more than one of the secondary
   loads is drawing any significant current

Working in current and not power as the limiting factor is, physically, current
draw (regardless of line voltage variations).

### Handling Shelly Notifications and RPC Calls

The periodic `delta.aenergy` "heartbeats" are not useful here as they don't
report output status or current (only "accumulated? energy"); you could work
things out from that but it's simpler to just use the delta output and current
status notifications. These status notifications can arrive at any time and
occasionally seem to be in quick succession. Simply firing off a Switch.Set in
response to each status - in addition to potentially multiple relatively-long-running
HTTP.Request calls - can result in exceeding the Shelly limit (5) and a "Too many
calls in progress" error that will halt the script. As such, all RPC calls need to
be queued up to be run at a managed pace and not at the mercy of status notifications.

Whilst it's not impossible for a number of status notifications to arrive in between
posting an RPC to set a Switch off and the device acting on that RPC, it doesn't do
any harm to post multiple 'offs'. Implementing a cooldown or similar raises at least
the possibility of race conditions for no benefit.

Conversely, whilst the Shelly doc says a notification is only posted whenever a
component's status changes, in practice one arrives every 60s (possibly due to the
minute_ts field changing?), though there's no guarantee it'll be fully populated.

Log messages also need to be queued and paced to avoid drops.

### Aside on Low Power Loads
- as of 1.4.4 Shelly's current value is reported to two decimal places, with
  what appears to be 0.02A resolution; power is reported with one decimal place
  and (presumably) 0.1W resolution
  - given that - at 230V - the 0.02A current resolution is 4.6W, current is a
    significantly coarser measure than the 0.1W power measure - but this is moot
    for any real-world application
  - the delta notifications only report _changes_: changes less than the
    resolution of the data field won't be 'seen' - for maximum resolution you'd
    want to ignore the reported current value and instead calculate the current
    from the measured power and voltage
    - corollary: for low power loads (under ~5W), the current will be considered
      "0" and unchanging (and thus, not reported)
  - for moderate loads (>10's of W), the above doesn't matter
*/

// configure these as desired:
// - switch IDs are 0-based (i.e. 0-3 for the Pro4PM) though they're labelled on
//   the device as 1-4
// - switchIds[] is in priority order: P0-P3, e.g. 1,3,0 means managing three
//   switches, with switch ID 1 (labelled 2 on the device) as the high-priority
//   ('always on') and switch ID 0 (label: 1) the first to be turned off
//   - if a switch is omitted it won't be considered in any part of the calcs
// - invalid switchIds will halt the script during init
var CONFIG = {
  switchPriority: [3, 1, 0, 2], // switches to monitor
  currentMax: 15,               // aim to keep the sum total below this level

  // update the path to your own ntfy topic:
  httpNtfyURL: 'https://ntfy.sh/shelly-loadshed',

  httpNtfyHeaders: {            // static headers, incl. auth if required
    'Content-Type': 'text/plain',
    // title: placeholders will be replaced by values from deviceConfig
    'Title': '${deviceName}: ${scriptName}',  // see _replaceTemplate()
    'Tags': 'zap'
  },
  log: true       // enable/disable logging
}
var _notifyCount = 0;

// device info (config) incl. name (if not set, id) and switch names (labels) to use in
// the HTTP notification
// - script and switch names are only available via RPC;
//   Shelly.getdeviceConfig() returns some info (e.g. name), but not the rest
// - Shelly uses the term 'device info' for hardware and firmware information,
//   and 'device config' for user-configurable information
var deviceConfig = {
  // these will be replaced with actual names/labels (ref. getDeviceConfigThenInit)
  deviceName: 'Shelly Pro4PM',
  scriptName: 'Load Shed',
  switchNames: ['S1', 'S2', 'S3', 'S4'],
}

// notifications for switch state changes (e.g. on/off, power) arrive
// independently and asynchronously; the state machine logic is greatly
// simplified by having all the necessary inputs in the one place/time
//
// this object is used to accumulate, via each Shelly notification, a complete
// view of the device's actual state as at the last change time
// - these arrays are in switch ID order, i.e. not switchPriority
//   iow, the output state of the 3rd-priority switch = output[switchPriority[2]]
//   an omitted switch will have current and output of undefined
var loadState = {
  current: [],  // last known `current` for each switch
  output: []    // ditto, for `output` (on/off)
}

// rate limit console.log messages to the given interval
var _logQueue = {
  queue: [],
  maxSize: 10,
}

// every RPC is sacred, every RPC is great
// use a queue to cap the number of Shelly.calls (Switch.Set and HTTP.Request) in flight
// none are explicitly dropped, queue depth is implicitly set via service rate
var _rpcQueue = {
  queueSooner: [],
  queueLater: [], // lower priority, e.g. HTTP notifications that could take some time
  maxInflight: 5, // limit on number of calls in flight (doc: SHELLY_SCRIPT_MAX_RPC_HANDLER_CALLS = 5)
  maxQueueLater: 10,  // cap the lower priority queue
  interval: 100   // interval (milliseconds)
}
_rpcQueue._inflight = 0;

function _rpcCallback(result, errorCode, errorMessage, userdata) {
  _rpcQueue._inflight--;
  if (errorCode != 0) {
    _log('WARN ', userdata.method, ' failed: [', errorCode, '] ', errorMessage);
  }
  if (typeof userdata.callback === "function") {
    userdata.callback(result, errorCode, errorMessage, userdata.userdata); // propagate callback
  }
}

function _rpcService() {
  if (_rpcQueue._inflight < _rpcQueue.maxInflight) {
    var q = _rpcQueue.queueSooner; // prefer sooner over later
    if (q.length <= 0) q = _rpcQueue.queueLater;
    if (q.length > 0) {
      // Shelly doesn't do array.shift (!), splice instead
      var call = q.splice(0, 1)[0];
      _rpcQueue._inflight++;
      // pass the "upper" callback info via userdata
      Shelly.call(call.method, call.params, _rpcCallback, call);
    }
  }

  // piggyback logs off this same timer
  _logWrite();
}

function _shellyCallSooner(method, params, callback, userdata) {
  _rpcQueue.queueSooner.push({ method: method, params: params, callback: callback, userdata: userdata});
}

function _shellyCallLater(method, params, callback, userdata) {
  // this will drop most recent callbacks rather than oldest, but is a simpler implementation
  if (_rpcQueue.queueLater.length < _rpcQueue.maxQueueLater) {
    _rpcQueue.queueLater.push({ method: method, params: params, callback: callback, userdata: userdata});
  } else {
    _log('WARN _shellyCallLater overflow');
  }
}

// dequeue one message; intended to be called via a Timer
function _logWrite() {
  // Shelly doesn't do array.shift (!), splice instead
  if (_logQueue.queue.length > 0) {
    // include a 'tag' in the log messages for easier filtering
    console.log('[loadshed]', _logQueue.queue.splice(0, 1)[0]);
  }
}

function _log() {
  if (!CONFIG.log) return;
  var m = arguments.join('');
  if (_logQueue.queue.length < _logQueue.maxSize) {
    _logQueue.queue.push(m);
  } else {
    console.log('_log: overflow!! ', m); // you may or may not actually get to see this
  }
}

function _round(x) {
  return Math.round((x||0) * 10) / 10;
}

function _notify() {
  var message = arguments.join(' ');
  _log('notify: ', JSON.stringify(message));

  if (!CONFIG.httpNtfyURL) return;  // no-op if no notification URL

  var params = {
    'method': 'POST',
    'url': CONFIG.httpNtfyURL,
    'headers': CONFIG.httpNtfyHeaders,
    'body': message + '\n' + Shelly.getUptimeMs() + ' ' + _notifyCount++, // timestamp + count as a crude "drop indicator"
    'timeout': 5
  }
  _shellyCallLater('HTTP.Request', params);
}

function _notnullish(v) {
  return v !== undefined && v !== null;
}

// helper to avoid barfing on a TypeError when object properties are missing
function _get(obj, path) {
  var parts = path.split('.');
  var current = obj;

  for (var i = 0; i < parts.length; i++) {
    if (current && current[parts[i]] !== undefined && current[parts[i]] !== null) {
      current = current[parts[i]];
    } else {
      return undefined;
    }
  }
  return current;
}

// 'hard sync' a specific switch (on RPC failures)
function _getloadStateForSwitch(switchId) {
  var status = Shelly.getComponentStatus('Switch', switchId);
  loadState.current[switchId] = status.current;
  loadState.output[switchId] = status.output;
}

// 'hard sync' all switches (required when the script is starting up)
function _getloadState() {
  // to kick off, populate loadState based on what's defined in switchPriority
  for (var i = 0; i < CONFIG.switchPriority.length; i++) {
    var switchId = CONFIG.switchPriority[i];
    _getloadStateForSwitch(switchId);
    _log('_getloadState priority=' + i, ' sw ID=' + switchId,
        ' output=' + loadState.output[switchId],
        ' current=' + loadState.current[switchId]);
  }
}

function _updateLoadStateCurrent(notifyStatus) {
  var switchId = notifyStatus.id;
  var current = _get(notifyStatus, 'delta.current');
  //_log('_updateLoadStateCurrent ', switchId, ' ', JSON.stringify(current));
  if (_notnullish(current)) {
    loadState.current[switchId] = current;
    // current measurement can have an offset error, not totally unexpected
    // for a device to be off yet still report a _small_ current; however
    // anything not-small is a problem
    if (current > 0.1 && !loadState.output[switchId]) {
      _log('WARN output ', switchId, ' is off yet current='+current);
    }
  }
}

function _updateLoadStateOutput(notifyStatus) {
  var switchId = notifyStatus.id;
  var output = _get(notifyStatus, 'delta.output');
  //_log('_updateLoadStateOutput', switchId, ' ', JSON.stringify(output));
  if (_notnullish(output)) loadState.output[switchId] = output;
}

// warn on more than one 'secondary' outlets being on at once
var _warnMultipleNotificationPosted = false;
function _warnMultipleSecondaries() {
  // counting the number of devices that are on (without =>):
  // loadState.output.filter(function(n) {return n !== 0}).length
  // but we want to only consider the switches switchPriority, and it's helpful to know _which_ are on...
  var switchesOn = [];
  for (var i = 1; i < CONFIG.switchPriority.length; i++) { // skip primary
    var switchId = CONFIG.switchPriority[i];
    if (loadState.output[switchId]) switchesOn.push(switchId);
  }
  var switchNames = [];
  for (var i = 0; i < switchesOn.length; i++) {
    var switchId = switchesOn[i];
    switchNames.push(deviceConfig.switchNames[switchId] + ' (' + _round(loadState.current[switchId]) + 'A)');
  }
  //_log('_warnMultipleSecondaries ', switchesOn);
  if (switchesOn.length > 1) {
    if (!_warnMultipleNotificationPosted) _notify('Multiple secondary devices are on:', switchNames.join(', '));
    _warnMultipleNotificationPosted = true;
  } else if (_warnMultipleNotificationPosted) {
    _notify('Multiple secondary devices cleared; on:', switchNames.join(', '));
    _warnMultipleNotificationPosted = false;
  }
}


function _sumCurrents() {
  var sum = 0;
  for (var i = 0; i < loadState.current.length; i++) {
    // only sum switches that are defined and on (ignoring omitted switches and any small 'off' current offset)
    if (loadState.output[i]) {
      //_log('_sumCurrents ', i, ' current=' + loadState.current[i]);
      sum += loadState.current[i] || 0;
    }
  }
  return sum;
}

function _doChecks() {
  var totalCurrent = _sumCurrents();
  if (totalCurrent > CONFIG.currentMax) _shedLoad(totalCurrent);
  return totalCurrent;
}

function _shedLoadCallback(result, errorCode, errorMessage, switchId) {
  // successful or not, assume nothing; get the current state from the device
  // don't call _doChecks(), doing so will result in a fast loop in the face of
  // persistent RPC failures
  // - the check will happen at the next notification, max. ~60s
  _getloadStateForSwitch(switchId);
}

function _shedLoad(totalCurrent) {
  // load shedding is a non-trivial problem in the general case for a large
  // number of loads, as would be applied by an electricity supplier
  // for three loads it's much simpler; in the extreme you could simply specify
  // all the possible combinations in preferential order... (3 binary switches =
  // 2^3 = 8 combinations)
  // about the simplest and most "predictable" approach is just to start with
  // the lowest priority and keep turning them off until you're under the threshold
  // (or you run out of devices to turn off ;-))

  var totalCurrentPrev = totalCurrent;
  var hitlist = []; // note knocked off loads, for notification

  // iterate through the switch priority list, from the end
  // load ID switchIds[0] is never a candidate (i.e. stop at p == 1)
  var p = CONFIG.switchPriority.length - 1;
  while (p > 0 && totalCurrent > CONFIG.currentMax) {  // (ref. comparison in _doChecks)
    var switchId = CONFIG.switchPriority[p];
    if (loadState.output[switchId]) { // on?
      hitlist.push(switchId);
      _shellyCallSooner('Switch.Set', { id: switchId, on: false }, _shedLoadCallback, switchId);
      // assuming the load is gone, deduct it from the total
      // (if the current's not yet known, assume 0; recall this script isn't a safety breaker)
      totalCurrent -= loadState.current[switchId] || 0;
      // don't change our view of the load state here, let the callback do that
      // i.e. we'll keep retrying to shed load until we have confirmation from the device
    }
    p--;
  }

  if (hitlist.length > 0) {
    var switchNames = [];
    for (var i = 0; i < hitlist.length; i++) {
      var switchId = hitlist[i];
      switchNames.push(deviceConfig.switchNames[switchId] + ' (' + _round(loadState.current[switchId]) + 'A)');
    }
    _notify('Shed load (was ' + _round(totalCurrentPrev) +'A): turned off switch(es)', switchNames.join(', '));
  }

  _rpcService();  // jump the gun on the next timer interval
}

function updateStatus(notifyStatus) {
  if (notifyStatus.name !== 'switch') return;
  // don't filter out delta.aenergy updates: there's no useful data in them but they are useful for
  // enforcing a limit between _doChecks()

  //_log('updateStatus ', JSON.stringify(notifyStatus));

  // pull out all available info
  _updateLoadStateOutput(notifyStatus);
  _updateLoadStateCurrent(notifyStatus);
  //_log('loadState ', JSON.stringify(loadState));

  _warnMultipleSecondaries();
  var totalCurrent = _doChecks();

  if (_notnullish(_get(notifyStatus, 'delta.aenergy'))) return;
  _log('totalCurrent=' + totalCurrent);
}


/* ************************************************************************** */

// would like to have the device name and other details before kicking off
// - these are only available via (async) RPC
// init is split into two stages:
// 1 - make the asynchronous call and poll for it to complete
// 2 - called by stage 1; carry on with setup and kick off
// note that the _log queue does not kick off until step 2

var _gotDeviceConfig = false;
function _getConfigCallback(result, errorCode, errorMessage) {
  _gotDeviceConfig = true;
  if (errorCode == 0) {
    // success, copy over the bits we want
    //console.log('_callbackGetConfig', JSON.stringify(result));
    // Logical OR assignment (||=) is ES12 (!)
    deviceConfig.deviceName = _get(result, 'sys.device.name') || deviceConfig.deviceName;
    deviceConfig.scriptName = _get(result, 'script:' + Shelly.getCurrentScriptId() + '.name') || deviceConfig.scriptName;
    for (var i = 0; i < CONFIG.switchPriority.length; i++) {
      var switchId = CONFIG.switchPriority[i];
      deviceConfig.switchNames[switchId] =
        _get(result, 'switch:' + switchId + '.name') || 'Switch ' + (switchId + 1);
    }
    //console.log('_callbackGetConfig:', JSON.stringify(deviceConfig));
  } else {
    console.log('WARN GetConfig failed: ', errorCode, errorMessage);
  }
  //console.log('_getConfigCallback:', JSON.stringify(deviceConfig));
}

function getDeviceConfigThenInit(poll) {
  if (!poll) {  // kick-off
    //console.log('getDeviceConfigThenInit call');
    Shelly.call("Shelly.GetConfig", null, _getConfigCallback); // NOT _shellyCall, the RPC queue timer isn't running yet
  }
  if (!_gotDeviceConfig) {  // waiting, waiting...
    //console.log('getDeviceConfigThenInit setting timer');
    Timer.set(200, false, getDeviceConfigThenInit, true); // non-repeating, userdata: poll=true
  } else {
    //console.log('getDeviceConfigThenInit done');
    init();
  }
}

// helper to sub in values from deviceConfig; note: no regexes in Shelly...
// no replaceAll(), only first instance is replaced...
function _replaceTemplate(template, config) {
  var keys = Object.keys(config);
  for (var i = 0; i < keys.length; i++) {
    var key = keys[i];
    template = template.replace('${' + key + '}', config[key]);
  }
  return template;
}

function init() {
  CONFIG.httpNtfyHeaders.Title =
    _replaceTemplate(CONFIG.httpNtfyHeaders.Title, deviceConfig);
  CONFIG.httpNtfyHeaders.Title =
    _replaceTemplate(CONFIG.httpNtfyHeaders.Title, deviceConfig);

  // set up the RPC queue timer (also shared by logger)
  Timer.set(_rpcQueue.interval, true, _rpcService);

  _getloadState();
  _log('loadState ', JSON.stringify(loadState));
  _doChecks();  // in the event of an overload at startup
  Shelly.addStatusHandler(updateStatus);
  _notify('script start');
}

getDeviceConfigThenInit();
