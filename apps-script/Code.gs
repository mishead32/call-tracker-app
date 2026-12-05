/**
 * Telecaller Call Tracker  (Google Sheet + Apps Script)
 * Phones send call logs here (doPost) -> "Call Log" tab -> "Daily Summary" tab.
 *
 * Working time = shift start to shift end, MINUS lunch and tea breaks (set per caller in the Callers tab).
 * Productivity % = time actually on calls (inside working time) / working time.
 * Idle = no call for IDLE_MIN minutes or more, inside working time.
 */

// ---------- DEFAULT SETTINGS (a caller's own cells in the Callers tab override these) ----------
var CFG = {
  SHIFT_START: '09:00',
  SHIFT_END: '18:00',
  BREAK_MIN: 60,          // total break per day (lunch + tea together), no fixed times
  IDLE_MIN: 10,           // gap with no call that counts as idle
  PROD_GOOD: 0.40,        // productivity at or above this = green
  PROD_LOW: 0.20,         // productivity below this = red
  CONNECT_MIN: 60, STATUS_ONLY_IN_SHIFT: false         // phone not heard from for this many minutes = NOT CONNECTED
};
var IST = 330 * 60000; // India time = UTC + 5:30

// ---------- PURE HELPERS (no Google services, easy to test) ----------
function pad(n) { return n < 10 ? '0' + n : '' + n; }
function dayKey(ms) {
  var d = new Date(ms + IST);
  return d.getUTCFullYear() + '-' + pad(d.getUTCMonth() + 1) + '-' + pad(d.getUTCDate());
}
function dayStartMs(key) {
  var p = key.split('-');
  return Date.UTC(+p[0], +p[1] - 1, +p[2]) - IST;
}
function hmMs(s) { var p = s.split(':'); return (+p[0] * 60 + +p[1]) * 60000; }
function fmtTime(ms) {               // HH:MM
  var d = new Date(ms + IST);
  return pad(d.getUTCHours()) + ':' + pad(d.getUTCMinutes());
}
function fmtTimeS(ms) {              // HH:MM:SS
  var d = new Date(ms + IST);
  return pad(d.getUTCHours()) + ':' + pad(d.getUTCMinutes()) + ':' + pad(d.getUTCSeconds());
}
function fmtHMS(ms) {                // duration -> HH:MM:SS (hours can pass 24)
  var t = Math.round(ms / 1000), h = Math.floor(t / 3600), m = Math.floor((t % 3600) / 60), s = t % 60;
  return pad(h) + ':' + pad(m) + ':' + pad(s);
}
/** "9:00", "09:00", "9:00 AM", "6:00 PM", "18:00:00" -> "HH:MM". Blank/invalid -> fallback. */
function parseHM(v, fb) {
  var s = String(v == null ? '' : v).trim().toUpperCase();
  if (!s) return fb;
  var m = s.match(/^(\d{1,2})[:.](\d{2})(?::\d{2})?\s*(AM|PM)?$/);
  if (!m) return fb;
  var h = +m[1], mi = +m[2];
  if (m[3] === 'PM' && h < 12) h += 12;
  if (m[3] === 'AM' && h === 12) h = 0;
  if (h > 23 || mi > 59) return fb;
  return pad(h) + ':' + pad(mi);
}
/** Total break as typed in the Callers tab: "01:00" = 1 hour, "00:45" = 45 min, "60" = 60 min, "-" = none.
 *  Returns minutes, or null if blank/invalid (or more than 4 hours). */
function parseBreakMin(v) {
  var s = String(v == null ? '' : v).trim().toLowerCase();
  if (!s) return null;
  if (s === '-' || s === 'none' || s === 'no' || s === '0') return 0;
  var m = s.match(/^(\d{1,2}):(\d{2})(?::\d{2})?$/), min;
  if (m) { if (+m[2] > 59) return null; min = +m[1] * 60 + +m[2]; }
  else if (/^\d{1,3}$/.test(s)) min = +s;
  else return null;
  return min > 240 ? null : min;
}
/** Callers-tab row (as displayed text) -> shift. Columns: E = shift start, F = shift end, G = total break. */
function shiftFromRow(r) {
  var b = parseBreakMin(r[6]);
  return {
    start: parseHM(r[4], CFG.SHIFT_START),
    end: parseHM(r[5], CFG.SHIFT_END),
    breakMin: b === null ? CFG.BREAK_MIN : b
  };
}
/** True when the phone should be syncing: from 1 hour after shift start until 30 minutes after shift end (IST). */
function onDuty_(nowMs, shift) {
  var d = new Date(nowMs + IST), nowMin = d.getUTCHours() * 60 + d.getUTCMinutes();
  var a = hmMs(shift.start) / 60000, b = hmMs(shift.end) / 60000;
  if (b <= a) return true;                       // night shift crossing midnight: always judge
  return nowMin >= a + 60 && nowMin <= b + 30;
}
function defaultShift() { return { start: CFG.SHIFT_START, end: CFG.SHIFT_END, breakMin: CFG.BREAK_MIN }; }

/**
 * calls: [{start(ms), dur(sec), type}] for ONE caller on ONE day. nowMs cuts off today's working time.
 * Working time = shift so far minus the break allowance (full allowance once the shift is over; part of it
 * while the shift is still running). The break is assumed to be taken inside the longest no-call gaps, so
 * those minutes are NOT counted as idle.
 */
function computeDay(calls, key, nowMs, shift) {
  shift = shift || defaultShift();
  var base = dayStartMs(key);
  var s = base + hmMs(shift.start), e = base + hmMs(shift.end);
  var upto = Math.min(e, nowMs), elapsed = Math.max(0, upto - s), full = Math.max(1, e - s);
  var breakMs = Math.min(elapsed, shift.breakMin * 60000 * (elapsed / full));
  var workMs = Math.max(0, elapsed - breakMs);

  var busy = calls.filter(function (c) { return c.dur > 0; })
    .map(function (c) { return [c.start, c.start + c.dur * 1000]; })
    .sort(function (a, b) { return a[0] - b[0]; });

  var talkMs = 0, gaps = [], thr = CFG.IDLE_MIN * 60000, cur = s;
  if (elapsed > 0) {
    busy.forEach(function (b) {
      var bs = Math.max(b[0], s), be = Math.min(b[1], upto);
      if (be <= bs) return;
      talkMs += be - bs;
      if (bs > cur && bs - cur >= thr) gaps.push(bs - cur);
      cur = Math.max(cur, be);
    });
    if (upto > cur && upto - cur >= thr) gaps.push(upto - cur);
  }
  // the break allowance is taken out of the longest gaps first
  gaps.sort(function (a, b) { return b - a; });
  var left = breakMs, kept = [];
  gaps.forEach(function (g) {
    var use = Math.min(g, left); left -= use; g -= use;
    if (g >= thr) kept.push(g);
  });
  var idleMs = 0, longest = 0;
  kept.forEach(function (g) { idleMs += g; if (g > longest) longest = g; });

  var out = 0, inc = 0, missed = 0, outside = 0, first = null, last = null;
  var con = 0, dnc = 0, mis2 = 0, rej = 0;      // outcome buckets: every call lands in exactly one
  calls.forEach(function (c) {
    if (c.type === 'OUTGOING') { if (c.dur > 0) con++; else dnc++; }
    else if (c.type === 'INCOMING') { if (c.dur > 0) con++; else mis2++; }
    else if (c.type === 'REJECTED') rej++;
    else mis2++;                                    // MISSED / other
    if (c.type === 'OUTGOING') out++;
    else if (c.type === 'INCOMING') inc++;
    else missed++;                                  // MISSED / REJECTED
    if (c.start < s || c.start >= e) outside++;
    if (first === null || c.start < first) first = c.start;
    var end = c.start + c.dur * 1000;
    if (last === null || end > last) last = end;
  });
  return {
    total: calls.length, out: out, inc: inc, missed: missed, outside: outside, con: con, dnc: dnc, mis2: mis2, rej: rej,
    first: first, last: last,
    workMs: workMs, breakMs: breakMs, talkMs: talkMs, idleMs: idleMs, gaps: kept.length, longestMs: longest
  };
}

/** Fake but realistic calls for testing. Amanpreet = busy, Ashima = long idle stretches. */
function genTestCalls(key) {
  var base = dayStartMs(key);
  function t(hhmm) { return base + hmMs(hhmm); }
  var A = [], S = [];
  var tm = t('09:05'), i = 0, lunchS = t('13:10'), lunchE = t('13:50'), end = t('17:55');
  while (tm < end) {
    if (tm >= lunchS && tm < lunchE) { tm = lunchE + 120000; continue; }
    A.push({ start: tm, dur: 120 + (i * 37) % 120, type: i % 5 === 4 ? 'INCOMING' : 'OUTGOING' });
    tm += (6 + (i * 3) % 3) * 60000 + 60000 * 2; i++;
  }
  [['09:10', 3], ['09:14', 2], ['09:19', 4], ['10:05', 3], ['10:09', 5], ['11:40', 2], ['11:44', 3],
   ['11:50', 2], ['14:30', 4], ['14:34', 3], ['14:40', 2], ['16:30', 3], ['16:35', 4], ['17:10', 2]]
    .forEach(function (r, j) {
      S.push({ start: t(r[0]), dur: j === 6 ? 0 : r[1] * 60, type: j === 6 ? 'MISSED' : (j % 4 === 3 ? 'INCOMING' : 'OUTGOING') });
    });
  return { 'Amanpreet': A, 'Ashima': S };
}

// ---------- GOOGLE SHEET PART ----------
var HEAD_LOG = ['Caller', 'Date', 'Start time', 'Number', 'Direction', 'Duration (sec)', 'Key', 'StartMs'];
var HEAD_CALLERS = ['Caller', 'Phone number', 'Company / Vertical', 'Token (secret)',
  'Shift start', 'Shift end', 'Total break (hh:mm)', 'WhatsApp tracking (auto)', 'Status (Active / Inactive)', 'Call recording (auto)',
  'App status', 'Last seen', 'LastSeenMs (auto)', 'Call log permission (auto)', 'App version (auto)'];
var HEAD_REC = ['Caller', 'Date', 'Call start', 'Number', 'Direction', 'Call duration (sec)', 'Recording (click to listen)',
  'File name', 'Matched to a call?', 'Key', 'StartMs'];
var HEAD_WA = ['Caller', 'Date', 'Time', 'Type', 'Voice / Video', 'Duration (sec)', 'Count', 'Key', 'StartMs'];
var HEAD_WA_DAY = ['Date', 'Caller', 'WhatsApp calls made', 'WhatsApp calls received', 'WhatsApp missed calls',
  'WhatsApp talk time (approx.)', 'WhatsApp messages received (approx.)'];
var WA_TYPE = { CALL_OUT: 'Call made', CALL_IN: 'Call received', MISSED: 'Missed call', MSG_IN: 'Message received' };
var HEAD_SUM = ['Date', 'Caller', 'Company', 'Shift timing',
  'Total calls (Dialled + Received)', 'Connected calls', 'Dialled but not connected', 'Missed calls', 'Rejected calls', 'Calls outside shift timing',
  'Calls per working hour', 'Working time (excl. breaks)', 'Total talk time on calls (SIM + WhatsApp)', 'Productivity %',
  'Total idle time (10+ min gaps with no call)', 'No. of times idle (10+ min gap)', 'Longest single idle gap',
  'First call', 'Last call ended'];
var NOTES_SUM = [
  'Day of the calls.', 'Telecaller name (Callers tab).', 'Company / vertical (Callers tab).',
  'Shift start to shift end for this caller (set in the Callers tab).',
  'Every call that day, SIM + WhatsApp: calls the caller dialled + calls that came in (answered, missed or rejected). Total = Connected + Dialled but not connected + Missed + Rejected.',
  'Calls that actually connected (talk time above 0 seconds): dialled calls that were picked up + incoming calls the caller answered.',
  'Calls the caller dialled that were NOT connected: no answer, switched off, busy or cut by the customer (0 seconds).',
  'Incoming calls the caller did not answer (also incoming calls that show 0 seconds, and any call type the phone marks as other).',
  'Incoming calls the caller cut / declined.',
  'Calls that started before the shift start or after the shift end.',
  'Calls made inside working time divided by working hours.',
  'Shift length minus the total break time (lunch + tea). Today: only up to the current time, with the break counted in proportion.',
  'Time actually spent talking on calls, inside working time (hh:mm:ss).',
  'Time on calls divided by working time. Green = good, red = low.',
  'Add up every gap of 10 minutes or more in which the caller made no call. The break time is taken out of the longest gaps first, so lunch and tea are not counted as idle.',
  'How many separate times the caller sat idle for 10 minutes or more with no call. Example: 5 means five different long gaps.',
  'The biggest single gap with no call that day. Example: 00:42:42 means the longest time without a call in one go was 42 minutes 42 seconds.',
  'Start time of the first call of the day.', 'Time the last call of the day ended.'];

function ss_() { return SpreadsheetApp.getActiveSpreadsheet(); }
function sheet_(name, header) {
  var sh = ss_().getSheetByName(name) || ss_().insertSheet(name);
  if (sh.getLastRow() === 0) {
    sh.getRange(1, 1, 1, header.length).setValues([header]).setFontWeight('bold').setBackground('#d9ead3');
    sh.setFrozenRows(1);
  }
  return sh;
}
var MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
var WDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
function serialDate(key) {            // Google Sheets date number for a yyyy-mm-dd key
  var p = key.split('-');
  return Math.round((Date.UTC(+p[0], +p[1] - 1, +p[2]) - Date.UTC(1899, 11, 30)) / 86400000);
}
function prettyDay(key) {
  var d = new Date(dayStartMs(key) + IST);
  return WDAYS[d.getUTCDay()] + ' ' + pad(d.getUTCDate()) + '-' + MONTHS[d.getUTCMonth()] + '-' + d.getUTCFullYear();
}

/** Run this ONCE. Creates the tabs and adds two test callers. */
function setup() {
  var c = ss_().getSheetByName('Callers') || ss_().insertSheet('Callers');
  if (c.getLastRow() === 0) {
    c.getRange(1, 1, 1, 4).setValues([HEAD_CALLERS.slice(0, 4)]);
    c.getRange(2, 1, 2, 4).setValues([
      ['Amanpreet', '', 'Test', Utilities.getUuid().slice(0, 8)],
      ['Ashima', '', 'Test', Utilities.getUuid().slice(0, 8)]
    ]);
  }
  sheet_('Call Log', HEAD_LOG);
  sheet_('Daily Summary', HEAD_SUM);
  updateCallersTab();
  SpreadsheetApp.getUi().alert('Setup done. Tabs: Callers, Call Log, Daily Summary.');
}

/** Adds the shift / break columns to the Callers tab and fills blanks with defaults. Safe to run again. */
function updateCallersTab() {
  var c = ss_().getSheetByName('Callers');
  var n = HEAD_CALLERS.length;
  c.getRange(1, 1, 1, n).setValues([HEAD_CALLERS]).setFontWeight('bold').setBackground('#d9ead3')
    .setWrap(true).setHorizontalAlignment('center');
  c.setFrozenRows(1);
  var last = Math.max(c.getLastRow(), 2);
  c.getRange(2, 5, 200, 3).setNumberFormat('@');                       // keep times as plain text like 09:00
  var vals = c.getRange(2, 1, last - 1, n).getDisplayValues();
  var fill = vals.map(function (r) {
    if (!r[0]) return [r[4], r[5], r[6]];
    return [parseHM(r[4], '') || CFG.SHIFT_START, parseHM(r[5], '') || CFG.SHIFT_END,
      parseBreakMin(r[6]) === null ? '01:00' : r[6]];
  });
  c.getRange(2, 5, fill.length, 3).setValues(fill);
  // Status column (I): dropdown Active / Inactive, blank = Active
  var stat = vals.map(function (r) { return [!r[0] ? '' : (String(r[8]).trim().toLowerCase() === 'inactive' ? 'Inactive' : 'Active')]; });
  c.getRange(2, 9, stat.length, 1).setValues(stat);
  c.getRange(2, 9, 200, 1).setDataValidation(SpreadsheetApp.newDataValidation().requireValueInList(['Active', 'Inactive'], true).setAllowInvalid(false).build())
    .setHorizontalAlignment('center').setFontWeight('bold');
  c.setColumnWidths(9, 1, 110);
  c.getRange(1, 9).setNote('Active = counted in reports. Inactive = employee left: hidden from Daily Summary, Dashboard and WhatsApp Daily (old call data stays in Call Log). Change the dropdown any time.');
  c.setConditionalFormatRules(c.getConditionalFormatRules().filter(function (r) { return r.getRanges().every(function (g) { return g.getColumn() !== 9; }); })
    .concat([SpreadsheetApp.newConditionalFormatRule().whenTextEqualTo('Inactive').setBackground('#d9d9d9').setFontColor('#666666').setRanges([c.getRange(2, 9, 200, 1)]).build()]));
  c.getRange(1, 5, 1, 3).setNotes([['Shift start, e.g. 09:00', 'Shift end, e.g. 18:00',
    'Total break per day (lunch + tea together), e.g. 01:00 = 1 hour, 00:45 = 45 minutes. Type - if none.']]);
  c.setColumnWidths(5, 3, 85);
  c.getRange(2, 5, 200, 3).setHorizontalAlignment('center');
  c.showColumns(10, 1); c.setColumnWidths(10, 1, 130); c.getRange(2, 10, 200, 1).setHorizontalAlignment('center');
  c.setColumnWidths(8, 1, 110); c.getRange(2, 8, 200, 1).setHorizontalAlignment('center');
  c.setColumnWidths(11, 1, 230); c.setColumnWidths(12, 1, 140);
  c.hideColumns(13);
  c.getRange(1, 11, 1, 5).setNotes([['CONNECTED = this caller\'s phone sent data recently. NOT CONNECTED = during the shift, no signal for over an hour (app deleted, phone off, or no internet). OFF DUTY = outside shift hours, so no signal is expected.',
    'Last time the phone contacted the Sheet.', 'Automatic - do not edit.', 'Automatic - OFF means the caller switched off call log permission.', 'Automatic.']]);
}

/** A caller is Active unless the Status cell (Callers tab, column I) says Inactive. */
function isActiveRow_(r) { return String(r[8] == null ? '' : r[8]).trim().toLowerCase() !== 'inactive'; }
function inactiveSet_() {
  var c = ss_().getSheetByName('Callers'), m = {};
  if (!c || c.getLastRow() < 2) return m;
  c.getRange(2, 1, c.getLastRow() - 1, 9).getValues().forEach(function (r) {
    if (String(r[0]).trim() && !isActiveRow_(r)) m[String(r[0]).trim()] = 1;
  });
  return m;
}

function tokenMap_() {
  var v = ss_().getSheetByName('Callers').getDataRange().getValues(), m = {};
  for (var i = 1; i < v.length; i++) if (v[i][3]) m[String(v[i][3]).trim()] = v[i][0];
  return m;
}

/** Phones POST here. action = login | enroll (admin only) | sync (default, with caller token). */
function doPost(e) {
  var lock = LockService.getScriptLock(); lock.waitLock(20000);
  try {
    var body = JSON.parse(e.postData.contents);
    var action = body.action || 'sync';
    if (action === 'login' || action === 'enroll') return adminAction_(action, body);
    if (action === 'rec') return recAction_(body);
    return syncAction_(body);
  } catch (err) {
    return json_({ ok: false, error: 'bad request' });
  } finally { lock.releaseLock(); }
}

function syncAction_(body) {
  var token = String(body.token || '').trim();
  var c = ss_().getSheetByName('Callers'), cv = c.getDataRange().getValues(), rowIdx = -1, caller = '';
  for (var i = 1; i < cv.length; i++) if (token && String(cv[i][3]).trim() === token) { rowIdx = i + 1; caller = cv[i][0]; break; }
  if (rowIdx < 0) return json_({ ok: false, error: 'bad token' });

  var sh = sheet_('Call Log', HEAD_LOG);
  var existing = {};
  if (sh.getLastRow() > 1) sh.getRange(2, 7, sh.getLastRow() - 1, 1).getValues().forEach(function (r) { existing[r[0]] = 1; });
  var rows = [];
  (body.calls || []).forEach(function (x) {
    var key = caller + '|' + x.time + '|' + x.number;
    if (existing[key]) return;
    rows.push([caller, dayKey(x.time), fmtTimeS(x.time), x.number, x.type, x.duration, key, x.time]);
  });
  if (rows.length) sh.getRange(sh.getLastRow() + 1, 1, rows.length, HEAD_LOG.length).setValues(rows);

  // WhatsApp events (notification-based: calls, missed calls, incoming message counts)
  if (body.wa && body.wa.length) {
    var wl = sheet_('WhatsApp Log', HEAD_WA), wex = {};
    if (wl.getLastRow() > 1) wl.getRange(2, 8, wl.getLastRow() - 1, 1).getValues().forEach(function (r) { wex[r[0]] = 1; });
    var wrows = [];
    body.wa.forEach(function (x) {
      var k = caller + '|' + x.time + '|' + x.kind; if (wex[k] || !WA_TYPE[x.kind]) return;
      wex[k] = 1;
      wrows.push([caller, dayKey(x.time), fmtTimeS(x.time), WA_TYPE[x.kind], x.kind === 'MSG_IN' ? '' : (x.video ? 'Video' : 'Voice'),
        Number(x.duration) || 0, Number(x.count) || 1, k, x.time]);
    });
    if (wrows.length) wl.getRange(wl.getLastRow() + 1, 1, wrows.length, HEAD_WA.length).setValues(wrows);
  }
  if (body.recOn !== undefined) c.getRange(rowIdx, 10).setValue(body.recOn ? 'ON' : 'OFF - choose recording folder in app');
  if (body.waAccess !== undefined) c.getRange(rowIdx, 8).setValue(body.waAccess ? 'ON' : 'OFF - ask caller to allow');

  // heartbeat: proves the app is installed and running on this caller's phone
  c.getRange(rowIdx, 13, 1, 3).setValues([[Date.now(), body.perm === false ? 'OFF' : 'OK', String(body.ver || '')]]);
  return json_({ ok: true, added: rows.length });
}

// ----- Call recordings: the phone's own recorder makes the file; the app uploads it here -----
var REC_MIME = { m4a: 'audio/mp4', mp3: 'audio/mpeg', aac: 'audio/aac', amr: 'audio/amr', wav: 'audio/wav',
  '3gp': 'audio/3gpp', ogg: 'audio/ogg', opus: 'audio/ogg', awb: 'audio/amr-wb', '3ga': 'audio/3gpp' };
function recFolder_() {
  var props = PropertiesService.getScriptProperties(), id = props.getProperty('REC_FOLDER');
  if (id) { try { return DriveApp.getFolderById(id); } catch (e) { /* folder deleted: make a new one */ } }
  var f = DriveApp.createFolder('Call Recordings (GCS Call Tracker)');
  props.setProperty('REC_FOLDER', f.getId());
  return f;
}
/** Menu item 8: run once so Google asks your permission to save recordings in your Drive. */
function authorizeRecordings() {
  var f = recFolder_();
  var log = sheet_('Call Log', HEAD_LOG);
  log.getRange(1, 9).setValue('Recording').setFontWeight('bold').setBackground('#d9ead3');
  log.setColumnWidth(9, 110);
  sheet_('Call Recordings', HEAD_REC);
  SpreadsheetApp.getUi().alert('Done. Recordings will be saved in your Google Drive folder:\n' + f.getName() +
    '\n\nOnly you can open them unless you share the folder.');
}
function recAction_(body) {
  var token = String(body.token || '').trim();
  var c = ss_().getSheetByName('Callers'), cv = c.getDataRange().getValues(), caller = '';
  for (var i = 1; i < cv.length; i++) if (token && String(cv[i][3]).trim() === token) { caller = String(cv[i][0]); break; }
  if (!caller) return json_({ ok: false, error: 'bad token' });
  var mtime = Number(body.mtime), name = String(body.name || 'recording').replace(/[\\\/:*?"<>|]/g, '_');
  if (!mtime || !body.data) return json_({ ok: false, error: 'empty' });

  var rs = sheet_('Call Recordings', HEAD_REC), key = caller + '|' + mtime + '|' + name;
  if (rs.getLastRow() > 1) {
    var keys = rs.getRange(2, 10, rs.getLastRow() - 1, 1).getValues();
    for (var k = 0; k < keys.length; k++) if (keys[k][0] === key) return json_({ ok: true, dup: true });
  }

  // find the call that ended just before the recording file was finished
  var log = sheet_('Call Log', HEAD_LOG), last = log.getLastRow(), best = null, bestRow = 0, bestDiff = 1e12;
  if (last > 1) {
    var first = Math.max(2, last - 2999);
    var v = log.getRange(first, 1, last - first + 1, 8).getValues();
    for (var j = 0; j < v.length; j++) {
      if (String(v[j][0]).trim() !== caller) continue;
      var st = Number(v[j][7]), dur = Number(v[j][5]) || 0;
      if (!st || dur <= 0) continue;
      var end = st + dur * 1000;
      if (mtime < st || mtime > end + 120000) continue;
      var diff = Math.abs(mtime - end);
      if (diff < bestDiff) { bestDiff = diff; best = v[j]; bestRow = first + j; }
    }
  }
  var ext = (name.split('.').pop() || 'm4a').toLowerCase();
  var when = best ? Number(best[7]) : mtime;
  var num = best ? String(best[3]) : '';
  var fname = caller + '_' + dayKey(when) + '_' + fmtTimeS(when).replace(/:/g, '') + (num ? '_' + num.replace(/[^0-9+]/g, '') : '') + '.' + ext;
  var blob = Utilities.newBlob(Utilities.base64Decode(String(body.data)), REC_MIME[ext] || 'audio/mp4', fname);
  var file = recFolder_().createFile(blob);
  var url = file.getUrl();
  var row = [caller, dayKey(when), fmtTimeS(when), num, best ? String(best[4]) : '', best ? Number(best[5]) : '',
    '=HYPERLINK("' + url + '","Listen")', fname, best ? 'Yes' : 'No (could not match a call)', key, mtime];
  rs.getRange(rs.getLastRow() + 1, 1, 1, HEAD_REC.length).setValues([row]);
  if (best) {
    if (!log.getRange(1, 9).getValue()) log.getRange(1, 9).setValue('Recording').setFontWeight('bold').setBackground('#d9ead3');
    log.getRange(bestRow, 9).setFormula('=HYPERLINK("' + url + '","Listen")');
  }
  return json_({ ok: true, matched: !!best });
}

// ----- Admin login (ID + password are stored only as hashes in Script Properties) -----
function hash_(salt, v) {
  var bytes = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, salt + '|' + String(v));
  return bytes.map(function (b) { return ('0' + (b < 0 ? b + 256 : b).toString(16)).slice(-2); }).join('');
}
/** Menu item 6: you type an admin ID and password. Only you will know them. */
function setAdminLogin() {
  var ui = SpreadsheetApp.getUi();
  var a = ui.prompt('Admin ID', 'Type the admin ID you want to use (example: rajinder):', ui.ButtonSet.OK_CANCEL);
  if (a.getSelectedButton() !== ui.Button.OK || !a.getResponseText().trim()) return;
  var p = ui.prompt('Admin password', 'Type a strong password (8+ characters). Do not share it with callers:', ui.ButtonSet.OK_CANCEL);
  if (p.getSelectedButton() !== ui.Button.OK || p.getResponseText().length < 8) { ui.alert('Password must be 8 or more characters. Nothing saved.'); return; }
  var props = PropertiesService.getScriptProperties();
  var salt = Utilities.getUuid();
  props.setProperties({ SALT: salt, ADMIN_ID_HASH: hash_(salt, a.getResponseText().trim().toLowerCase()),
    ADMIN_PASS_HASH: hash_(salt, p.getResponseText()), FAILS: '0', LOCK_UNTIL: '0' });
  ui.alert('Admin login saved. Use this ID and password inside the app on each phone, once.');
}
function adminAction_(action, body) {
  var props = PropertiesService.getScriptProperties();
  if (!props.getProperty('ADMIN_PASS_HASH')) return json_({ ok: false, error: 'not_set', msg: 'Admin login is not set yet. In the Sheet click Call Tracker > 6. Set admin login.' });
  if (Date.now() < Number(props.getProperty('LOCK_UNTIL') || 0)) return json_({ ok: false, error: 'locked', msg: 'Too many wrong attempts. Try again after 15 minutes.' });
  var salt = props.getProperty('SALT');
  var ok = hash_(salt, String(body.adminId || '').trim().toLowerCase()) === props.getProperty('ADMIN_ID_HASH') &&
           hash_(salt, body.adminPass || '') === props.getProperty('ADMIN_PASS_HASH');
  if (!ok) {
    var f = Number(props.getProperty('FAILS') || 0) + 1;
    if (f >= 5) { props.setProperties({ FAILS: '0', LOCK_UNTIL: String(Date.now() + 15 * 60000) }); }
    else props.setProperty('FAILS', String(f));
    return json_({ ok: false, error: 'wrong', msg: 'Wrong admin ID or password.' });
  }
  props.setProperty('FAILS', '0');
  var cv = ss_().getSheetByName('Callers').getDataRange().getValues().slice(1)
    .filter(function (r) { return String(r[0]).trim() && String(r[3]).trim() && isActiveRow_(r); });
  if (action === 'login') return json_({ ok: true, callers: cv.map(function (r) { return String(r[0]).trim(); }) });
  for (var i = 0; i < cv.length; i++) if (String(cv[i][0]).trim() === String(body.caller || '').trim()) return json_({ ok: true, token: String(cv[i][3]).trim() });
  return json_({ ok: false, error: 'no_caller', msg: 'Caller not found in the Callers tab.' });
}

/** Writes CONNECTED / NOT CONNECTED into the Callers tab (App status + Last seen). */
function refreshConnection_() {
  var c = ss_().getSheetByName('Callers'); if (!c || c.getLastRow() < 2) return;
  var n = c.getLastRow() - 1, v = c.getRange(2, 1, n, 15).getValues(), now = Date.now(), out = [];
  v.forEach(function (r) {
    if (!String(r[0]).trim()) { out.push(['', '']); return; }
    if (!isActiveRow_(r)) { out.push(['INACTIVE (employee left)', String(r[11] || '-')]); return; }
    var last = Number(r[12]) || 0;
    if (!last) { out.push(['NOT CONNECTED (app never connected)', '-']); return; }
    var seen = dayKey(last) + ' ' + fmtTimeS(last);
    var recent = now - last <= CFG.CONNECT_MIN * 60000;
    var st = recent ? (String(r[13]) === 'OFF' ? 'PERMISSION OFF (call log not allowed)' : 'CONNECTED')
      : (!CFG.STATUS_ONLY_IN_SHIFT || onDuty_(now, shiftFromRow(r.map(String)))
        ? 'NOT CONNECTED (app deleted, phone off or no internet)'
        : 'OFF DUTY (not expected to sync now)');
    out.push([st, seen]);
  });
  var kr = c.getRange(2, 11, n, 2);
  kr.setNumberFormat('@'); kr.setValues(out);
  var col = c.getRange(2, 11, n, 1);
  c.setConditionalFormatRules([
    SpreadsheetApp.newConditionalFormatRule().whenTextStartsWith('NOT CONNECTED').setBackground('#f4cccc').setFontColor('#990000').setRanges([col]).build(),
    SpreadsheetApp.newConditionalFormatRule().whenTextStartsWith('PERMISSION').setBackground('#fce5cd').setFontColor('#b45f06').setRanges([col]).build(),
    SpreadsheetApp.newConditionalFormatRule().whenTextEqualTo('CONNECTED').setBackground('#d9ead3').setFontColor('#274e13').setRanges([col]).build(),
    SpreadsheetApp.newConditionalFormatRule().whenTextStartsWith('INACTIVE').setBackground('#d9d9d9').setFontColor('#666666').setRanges([col]).build(),
    SpreadsheetApp.newConditionalFormatRule().whenTextStartsWith('OFF DUTY').setBackground('#fff2cc').setFontColor('#7f6000').setRanges([col]).build(),
    SpreadsheetApp.newConditionalFormatRule().whenTextEqualTo('Inactive').setBackground('#d9d9d9').setFontColor('#666666').setRanges([c.getRange(2, 9, 200, 1)]).build()
  ]);
}
function doGet() { return json_({ ok: true, msg: 'Call tracker is running' }); }
function json_(o) { return ContentService.createTextOutput(JSON.stringify(o)).setMimeType(ContentService.MimeType.JSON); }

/** Rebuilds Daily Summary (newest day first, callers A-Z). Also tidies Date/Time in Call Log to dd-Mon-yyyy and hh:mm:ss. */
/** Builds the 'WhatsApp Daily' tab from 'WhatsApp Log' (newest day first). */
function rebuildWa_() {
  var wl = ss_().getSheetByName('WhatsApp Log');
  if (!wl || wl.getLastRow() < 2) return;
  var v = wl.getRange(2, 1, wl.getLastRow() - 1, 9).getValues(), agg = {}, gone = inactiveSet_();
  v.forEach(function (r) {
    var ms = Number(r[8]); if (!ms || gone[String(r[0]).trim()]) return;
    var d = dayKey(ms), k = d + '|' + r[0];
    var a = agg[k] = agg[k] || { d: d, who: r[0], out: 0, inn: 0, miss: 0, sec: 0, msg: 0 };
    var t = String(r[3]);
    if (t === WA_TYPE.CALL_OUT) { a.out++; a.sec += Number(r[5]) || 0; }
    else if (t === WA_TYPE.CALL_IN) { a.inn++; a.sec += Number(r[5]) || 0; }
    else if (t === WA_TYPE.MISSED) a.miss++;
    else if (t === WA_TYPE.MSG_IN) a.msg += Number(r[6]) || 1;
  });
  var list = Object.keys(agg).map(function (k) { return agg[k]; });
  list.sort(function (x, y) { return x.d < y.d ? 1 : x.d > y.d ? -1 : (x.who < y.who ? -1 : 1); });
  var sh = ss_().getSheetByName('WhatsApp Daily') || ss_().insertSheet('WhatsApp Daily');
  sh.clear();
  sh.getRange(1, 1, 1, HEAD_WA_DAY.length).setValues([HEAD_WA_DAY]).setFontWeight('bold').setBackground('#d9ead3')
    .setWrap(true).setHorizontalAlignment('center').setVerticalAlignment('middle');
  sh.getRange(1, 1, 1, HEAD_WA_DAY.length).setNotes([['Day.', 'Telecaller.', 'WhatsApp calls the caller started (calling a customer).',
    'WhatsApp calls the caller received and answered.', 'WhatsApp calls that rang and were not answered.',
    'Total time in WhatsApp calls (hh:mm:ss). Approximate: measured from WhatsApp\'s call notification.',
    'Incoming WhatsApp messages only (notification count). Messages the caller sends cannot be counted. Approximate.']]);
  sh.setFrozenRows(1); sh.setRowHeight(1, 48);
  if (list.length) {
    var rows = list.map(function (a) { return [prettyDay(a.d), a.who, a.out, a.inn, a.miss, fmtHMS(a.sec * 1000), a.msg]; });
    sh.getRange(2, 1, rows.length, 6).setNumberFormat('@');
    sh.getRange(2, 1, rows.length, HEAD_WA_DAY.length).setValues(rows).setHorizontalAlignment('center');
  }
  sh.setColumnWidths(1, 2, 120); sh.setColumnWidths(3, 5, 130);
}

function rebuildSummary() {
  refreshConnection_();
  rebuildWa_();
  var log = sheet_('Call Log', HEAD_LOG), sum = sheet_('Daily Summary', HEAD_SUM);
  var v = log.getLastRow() > 1 ? log.getRange(2, 1, log.getLastRow() - 1, 8).getValues() : [];

  // tidy Call Log date + time columns from the exact timestamp
  if (v.length) {
    var bc = v.map(function (r) {
      var ms = Number(r[7]);
      return ms ? [prettyDay(dayKey(ms)), fmtTimeS(ms)] : [r[1], r[2]];
    });
    var tr = log.getRange(2, 2, v.length, 2);
    tr.setNumberFormat('@'); tr.setValues(bc);
  }

  var groups = {}, days = {};
  v.forEach(function (r) {
    var startMs = Number(r[7]);
    if (!startMs) return;
    var d = dayKey(startMs);
    var k = d + '|' + String(r[0]).trim();
    (groups[k] = groups[k] || []).push({ start: startMs, dur: Number(r[5]) || 0, type: String(r[4]) });
    days[d] = 1;
  });
  // WhatsApp calls count exactly like SIM calls (made / received / missed). WhatsApp messages are not calls and are skipped.
  var wlog = ss_().getSheetByName('WhatsApp Log');
  if (wlog && wlog.getLastRow() > 1) {
    var WMAP = {}; WMAP[WA_TYPE.CALL_OUT] = 'OUTGOING'; WMAP[WA_TYPE.CALL_IN] = 'INCOMING'; WMAP[WA_TYPE.MISSED] = 'MISSED';
    wlog.getRange(2, 1, wlog.getLastRow() - 1, 9).getValues().forEach(function (r) {
      var ty = WMAP[String(r[3])], ms = Number(r[8]);
      if (!ty || !ms) return;
      var d2 = dayKey(ms), k2 = d2 + '|' + String(r[0]).trim();
      (groups[k2] = groups[k2] || []).push({ start: ms, dur: Number(r[5]) || 0, type: ty });
      days[d2] = 1;
    });
  }
  var now = Date.now(); days[dayKey(now)] = 1;

  var callerRows = ss_().getSheetByName('Callers').getDataRange().getDisplayValues().slice(1)
    .filter(function (r) { return String(r[0]).trim() && isActiveRow_(r); })
    .sort(function (a, b) { return String(a[0]).trim() < String(b[0]).trim() ? -1 : 1; });

  var out = [], bg = [], helper = [], band = 0;
  Object.keys(days).sort().reverse().forEach(function (d) {
    callerRows.forEach(function (cr) {
      var name = String(cr[0]).trim(), shift = shiftFromRow(cr);
      var gl = groups[d + '|' + name] || [];
      var x = computeDay(gl, d, now, shift);
      var hrs = x.workMs / 3600000;
      out.push([prettyDay(d), name, cr[2], shift.start + ' to ' + shift.end + ' (break ' + fmtHMS(shift.breakMin * 60000).slice(0, 5) + ')',
        x.total, x.con, x.dnc, x.mis2, x.rej, x.outside,
        hrs ? Math.round(10 * (x.total - x.outside) / hrs) / 10 : 0,
        fmtHMS(x.workMs), fmtHMS(x.talkMs), x.workMs ? x.talkMs / x.workMs : '',
        fmtHMS(x.idleMs), x.gaps, fmtHMS(x.longestMs),
        x.first ? fmtTimeS(x.first) : '-', x.last ? fmtTimeS(x.last) : '-']);
      helper.push([serialDate(d), Math.round(x.talkMs / 1000), Math.round(x.idleMs / 1000), Math.round(x.workMs / 1000), Math.round(x.longestMs / 1000),
        x.first ? Math.round(((x.first + IST) % 86400000) / 1000) : '', x.last ? Math.round(((x.last + IST) % 86400000) / 1000) : '']);
      bg.push(HEAD_SUM.map(function () { return band % 2 ? '#f3f3f3' : '#ffffff'; }));
    });
    band++;
  });

  var n = HEAD_SUM.length;
  var maxRows = sum.getMaxRows();
  if (sum.getMaxColumns() < n) sum.insertColumnsAfter(sum.getMaxColumns(), n - sum.getMaxColumns());
  sum.getRange(1, 1, maxRows, Math.max(n, sum.getMaxColumns())).clear();
  sum.clearConditionalFormatRules();
  sum.getRange(1, 1, 1, n).setValues([HEAD_SUM]).setFontWeight('bold').setBackground('#d9ead3')
    .setWrap(true).setHorizontalAlignment('center').setVerticalAlignment('middle');
  sum.getRange(1, 1, 1, n).setNotes([NOTES_SUM]);
  sum.setFrozenRows(1);
  sum.setFrozenColumns(2);
  if (!out.length) return;

  var body = sum.getRange(2, 1, out.length, n);
  if (sum.getMaxColumns() < 26) sum.insertColumnsAfter(sum.getMaxColumns(), 26 - sum.getMaxColumns());
  sum.getRange(1, 20, 1, 7).setValues([['(helper) date', '(helper) talk sec', '(helper) idle sec', '(helper) work sec', '(helper) longest idle sec', '(helper) first call sec', '(helper) last call end sec']]);
  sum.getRange(2, 20, out.length, 7).setValues(helper);
  sum.getRange(2, 20, out.length, 1).setNumberFormat('dd/mm/yyyy');
  sum.hideColumns(20, 7);
  [1, 2, 3, 4, 12, 13, 15, 17, 18, 19].forEach(function (c) { sum.getRange(2, c, out.length, 1).setNumberFormat('@'); });
  body.setValues(out);
  body.setBackgrounds(bg).setVerticalAlignment('middle');
  sum.getRange(2, 5, out.length, n - 4).setHorizontalAlignment('center');
  sum.getRange(2, 11, out.length, 1).setNumberFormat('0.0');
  sum.getRange(2, 14, out.length, 1).setNumberFormat('0%');
  sum.getRange(2, 1, out.length, 2).setFontWeight('bold');
  sum.getRange(2, 1, out.length, n).setBorder(null, null, true, null, null, null, '#cccccc', SpreadsheetApp.BorderStyle.SOLID);

  var prod = sum.getRange(2, 14, out.length, 1);
  sum.setConditionalFormatRules([
    SpreadsheetApp.newConditionalFormatRule().whenNumberGreaterThanOrEqualTo(CFG.PROD_GOOD).setBackground('#d9ead3').setFontColor('#274e13').setRanges([prod]).build(),
    SpreadsheetApp.newConditionalFormatRule().whenNumberLessThan(CFG.PROD_LOW).setBackground('#f4cccc').setFontColor('#990000').setRanges([prod]).build()
  ]);
  sum.setColumnWidths(1, 1, 120); sum.setColumnWidths(2, 1, 100); sum.setColumnWidths(3, 1, 100);
  sum.setColumnWidths(4, 1, 105); sum.setColumnWidths(5, n - 4, 95);
  sum.setRowHeight(1, 60);
  try { ensureDashboard_(false); } catch (err) { /* dashboard problems must never break the summary */ }
}


// ---------- DASHBOARD TAB (pick dates in A1 and B1) ----------
var DASH_CHARTS = 1;   // one chart only: calls by hour of the day
var DASH_HEAD = ['Date', 'Caller name', 'Company', 'Shift timing', 'Total calls (Dialled + Received)', 'Connected calls', 'Dialled but not connected',
  'Missed calls', 'Rejected calls', 'Total talk time on calls (SIM + WhatsApp)', 'Total idle time (10+ min gaps with no call)',
  'No. of times idle (10+ min gap)', 'Longest single idle gap', 'First call', 'Last call ended'];
var DASH_NOTES = ['Day of the calls.', 'Telecaller name.', 'Company / vertical.', 'Shift start to end, and the total break that is deducted.',
  'Every call that day, SIM + WhatsApp: calls the caller dialled + calls that came in (answered, missed or rejected). Total = Connected + Dialled but not connected + Missed + Rejected.',
  'Calls that actually connected (talk time above 0 seconds): dialled calls that were picked up + incoming calls the caller answered.',
  'Calls the caller dialled that were NOT connected: no answer, switched off, busy or cut by the customer (0 seconds).',
  'Incoming calls the caller did not answer (also incoming calls that show 0 seconds, and any call type the phone marks as other).',
  'Incoming calls the caller cut / declined.',
  'Total time spent talking on connected calls (hh:mm:ss).',
  'Add up every gap of 10+ minutes with no call. Break time is taken out of the longest gaps first.',
  'How many separate times the caller sat idle for 10+ minutes.',
  'The biggest single gap with no call that day.', 'Time the first call started.', 'Time the last call ended.'];
var HEAT_FIRST_HOUR = 6, HEAT_HOURS = 17;           // hour columns 06:00 to 22:00 (22:00 = 10:00-10:59 PM); calls outside go in "Other hours"
var PAL = { blue: '#1a73e8', green: '#188038', red: '#d93025', amber: '#f9ab00' };

function ensureDashboard_(force) {
  var callers = ss_().getSheetByName('Callers').getDataRange().getDisplayValues().slice(1)
    .filter(isActiveRow_).map(function (r) { return String(r[0]).trim(); }).filter(String).sort();
  var props = PropertiesService.getScriptProperties();
  var sh = ss_().getSheetByName('Dashboard');
  var key = 'v9|' + callers.join('|');
  if (sh && !force && props.getProperty('DASH_KEY') === key && sh.getCharts().length === (callers.length ? DASH_CHARTS : 0)) return;
  buildDashboard_(callers);
  props.setProperty('DASH_KEY', key);
}

/** Menu item 7: builds (or rebuilds) the Dashboard tab. */
function buildDashboard() {
  ensureDashboard_(true);
  ss_().setActiveSheet(ss_().getSheetByName('Dashboard'));
}

function hourLabel_(h) { return pad(h) + ':00'; }
function colL_(i) { return String.fromCharCode(64 + i); }   // 1 = A (only used below column Z)

function buildDashboard_(callers) {
  var sh = ss_().getSheetByName('Dashboard');
  var isNew = !sh;
  if (isNew) { sh = ss_().insertSheet('Dashboard', 0); }
  var keepFrom = sh.getRange('A1').getValue(), keepTo = sh.getRange('B1').getValue();
  sh.getCharts().forEach(function (c) { sh.removeChart(c); });
  if (sh.getMaxColumns() < 48) sh.insertColumnsAfter(sh.getMaxColumns(), 48 - sh.getMaxColumns());
  sh.getRange(2, 1, Math.max(sh.getMaxRows() - 1, 1), sh.getMaxColumns()).clear();
  sh.clearConditionalFormatRules();
  sh.setHiddenGridlines(true);

  var DS = "'Daily Summary'!", LOG = "'Call Log'!";
  function rng(col) { return DS + '$' + col + '$2:$' + col + '$1000'; }
  var between = rng('T') + ',">="&$AI$1,' + rng('T') + ',"<="&$AI$2';
  var n = callers.length;

  // ===== A1 / B1: the two dates you choose =====
  var today = serialDate(dayKey(Date.now()));
  sh.setRowHeight(1, 34); sh.setRowHeight(2, 42);
  sh.getRange('A1:B1').setNumberFormat('dd/mm/yyyy').setBackground('#fff2cc').setFontWeight('bold').setFontSize(14)
    .setHorizontalAlignment('center').setBorder(true, true, true, true, true, true, '#bf9000', SpreadsheetApp.BorderStyle.SOLID_MEDIUM);
  sh.getRange('A1').setValue(keepFrom || today);
  sh.getRange('B1').setValue(keepTo || today);
  var dv = SpreadsheetApp.newDataValidation().requireDate().setAllowInvalid(false).setHelpText('Type or pick a date, dd/mm/yyyy').build();
  sh.getRange('A1:B1').setDataValidation(dv);
  sh.getRange('A1').setNote('FROM date (dd/mm/yyyy). Click the cell and type or pick a date.');
  sh.getRange('B1').setNote('TO date (dd/mm/yyyy). For a single day, use the same date as A1 (or leave B1 empty).');
  sh.getRange('C1').setValue('<-- Choose FROM date in A1 and TO date in B1. Everything below updates by itself.')
    .setFontColor('#7f6000').setFontStyle('italic').setFontSize(12);

  // helper cells (dates actually used)
  sh.getRange('AH1').setValue('From date used'); sh.getRange('AI1').setFormula('=IF($A$1="",TODAY(),$A$1)');
  sh.getRange('AH2').setValue('To date used'); sh.getRange('AI2').setFormula('=IF($B$1="",$AI$1,MAX($B$1,$AI$1))');
  sh.getRange('AI1:AI2').setNumberFormat('dd/mm/yyyy');
  sh.getRange('AJ1').setValue('From (ms)'); sh.getRange('AK1').setFormula('=($AI$1-25569)*86400000-19800000');
  sh.getRange('AJ2').setValue('To, end of day (ms)'); sh.getRange('AK2').setFormula('=($AI$2-25569+1)*86400000-19800000');
  sh.getRange('AK1:AK2').setNumberFormat('0');
  sh.getRange('AH1:AK2').setFontColor('#999999');

  // ===== title + KPI cards =====
  sh.getRange('A2').setFormula('="TELECALLER REPORT  |  "&TEXT($AI$1,"dd/mm/yyyy")&IF($AI$2<>$AI$1," to "&TEXT($AI$2,"dd/mm/yyyy"),"")')
    .setFontSize(22).setFontWeight('bold').setFontColor('#174ea6');
  sh.getRange('A3:E3').setValues([['Total calls (SIM + WhatsApp)', 'Total talk time', 'Total idle time', 'Overall productivity', 'Days selected']])
    .setFontWeight('bold').setFontSize(13).setFontColor('#ffffff').setBackground('#1a73e8').setHorizontalAlignment('center').setWrap(true).setVerticalAlignment('middle');
  sh.getRange('A4').setFormula('=SUMIFS(' + rng('E') + ',' + between + ')');
  sh.getRange('B4').setFormula('=TEXT(SUMIFS(' + rng('U') + ',' + between + ')/86400,"[h]:mm:ss")');
  var bw = between + ',' + rng('E') + ',">0"';              // only days on which the caller had at least one call
  sh.getRange('C4').setFormula('=TEXT(SUMIFS(' + rng('V') + ',' + bw + ')/86400,"[h]:mm:ss")');
  sh.getRange('D4').setFormula('=IFERROR(SUMIFS(' + rng('U') + ',' + between + ')/SUMIFS(' + rng('W') + ',' + bw + '),0)');
  sh.getRange('C3:D3').setNotes([['Idle time on the days the caller had at least one call (off days with no calls are not counted).', 'Talk time divided by working time, on the days the caller had at least one call.']]);
  sh.getRange('E4').setFormula('=$AI$2-$AI$1+1');
  sh.getRange('A4:E4').setFontSize(26).setFontWeight('bold').setHorizontalAlignment('center').setVerticalAlignment('middle')
    .setBackground('#e8f0fe').setFontColor('#174ea6').setBorder(true, true, true, true, true, true, '#c6dafc', SpreadsheetApp.BorderStyle.SOLID);
  sh.getRange('A4').setNumberFormat('0'); sh.getRange('D4').setNumberFormat('0%'); sh.getRange('E4').setNumberFormat('0');
  sh.setRowHeight(3, 54); sh.setRowHeight(4, 64);

  // ===== CALL OUTCOMES table (per caller, for the chosen dates) =====
  // Every call is put in exactly ONE bucket, so: Total = Connected + Dialled-not-connected + Missed + Rejected.
  var OC = 6, OT = OC + 2 + n, H0 = OT + 3;
  sheet_('WhatsApp Log', HEAD_WA);                       // make sure this tab exists (WhatsApp calls are counted too)
  var OC_HEAD = ['Caller', 'Total calls (Dialled + Received)', 'Connected calls', 'Dialled but not connected', 'Missed calls', 'Rejected calls',
    'Connected % (of total)', 'Check (Total = the four columns)'];
  var OC_NOTES = ['Telecaller name.',
    'Every call in the chosen dates, SIM + WhatsApp: calls the caller dialled + calls that came in (answered, missed or rejected).',
    'Calls that actually connected (talk time above 0 seconds): dialled calls that were picked up + incoming calls the caller answered.',
    'Calls the caller dialled that were NOT connected: no answer, switched off, busy or cut by the customer (0 seconds).',
    'Incoming calls the caller did not answer (also incoming calls that show 0 seconds, and any call type the phone marks as other).',
    'Incoming calls the caller cut / declined.',
    'Connected calls divided by Total calls.',
    'Total is counted separately from the four columns. A tick means Total = Connected + Dialled but not connected + Missed + Rejected. On the TOTAL row it must also equal the Total calls card.'];
  sh.getRange(OC, 1).setValue('CALL OUTCOMES  (Total = Connected + Dialled but not connected + Missed + Rejected)')
    .setFontWeight('bold').setFontSize(16).setFontColor('#174ea6');
  sh.getRange(OC + 1, 1, 1, OC_HEAD.length).setValues([OC_HEAD]).setNotes([OC_NOTES]).setFontWeight('bold').setFontSize(13)
    .setFontColor('#ffffff').setBackground('#1a73e8').setHorizontalAlignment('center').setWrap(true).setVerticalAlignment('middle');
  sh.setRowHeight(OC + 1, 64);
  if (n) {
    var LA = LOG + '$A$2:$A$20000', LE = LOG + '$E$2:$E$20000', LF = LOG + '$F$2:$F$20000', LH = LOG + '$H$2:$H$20000';
    var WL = "'WhatsApp Log'!", WA2 = WL + '$A$2:$A$20000', WD = WL + '$D$2:$D$20000', WF = WL + '$F$2:$F$20000', WI = WL + '$I$2:$I$20000';
    var WMADE = '(' + WD + '="' + WA_TYPE.CALL_OUT + '")', WRECV = '(' + WD + '="' + WA_TYPE.CALL_IN + '")', WMISS = '(' + WD + '="' + WA_TYPE.MISSED + '")';
    var of = [], onames = [];
    for (var oi = 0; oi < n; oi++) {
      var r = OC + 2 + oi;
      var sb = '(' + LA + '=$A' + r + ')*(' + LH + '>=$AK$1)*(' + LH + '<$AK$2)';
      var wb = '(' + WA2 + '=$A' + r + ')*(' + WI + '>=$AK$1)*(' + WI + '<$AK$2)';
      var OUT = '(' + LE + '="OUTGOING")', INC = '(' + LE + '="INCOMING")', MIS = '(' + LE + '="MISSED")', REJ = '(' + LE + '="REJECTED")';
      of.push([
        '=SUMPRODUCT(' + sb + ')+SUMPRODUCT(' + wb + '*(' + WMADE + '+' + WRECV + '+' + WMISS + '))',
        '=SUMPRODUCT(' + sb + '*(' + OUT + '+' + INC + ')*(' + LF + '>0))+SUMPRODUCT(' + wb + '*(' + WMADE + '+' + WRECV + ')*(' + WF + '>0))',
        '=SUMPRODUCT(' + sb + '*' + OUT + '*(' + LF + '<=0))+SUMPRODUCT(' + wb + '*' + WMADE + '*(' + WF + '<=0))',
        '=SUMPRODUCT(' + sb + '*(' + MIS + '+' + INC + '*(' + LF + '<=0)+(1-' + OUT + ')*(1-' + INC + ')*(1-' + MIS + ')*(1-' + REJ + ')))' +
          '+SUMPRODUCT(' + wb + '*(' + WMISS + '+' + WRECV + '*(' + WF + '<=0)))',
        '=SUMPRODUCT(' + sb + '*' + REJ + ')',
        '=IFERROR(C' + r + '/B' + r + ',0)',
        '=IF(B' + r + '=C' + r + '+D' + r + '+E' + r + '+F' + r + ',"✓ matches","✗ CHECK")'
      ]);
      onames.push([callers[oi]]);
    }
    sh.getRange(OC + 2, 1, n, 1).setValues(onames).setFontWeight('bold');
    sh.getRange(OC + 2, 2, n, 7).setFormulas(of);
    var tf2 = [];
    ['B', 'C', 'D', 'E', 'F'].forEach(function (L) { tf2.push('=SUM(' + L + (OC + 2) + ':' + L + (OT - 1) + ')'); });
    tf2.push('=IFERROR(C' + OT + '/B' + OT + ',0)');
    tf2.push('=IF(AND(B' + OT + '=C' + OT + '+D' + OT + '+E' + OT + '+F' + OT + ',B' + OT + '=$A$4),"✓ matches","✗ CHECK")');
    sh.getRange(OT, 1).setValue('TOTAL (all callers)');
    sh.getRange(OT, 2, 1, 7).setFormulas([tf2]);
    sh.getRange(OC + 2, 1, n + 1, 8).setFontSize(14).setHorizontalAlignment('center').setVerticalAlignment('middle')
      .setBorder(true, true, true, true, true, true, '#dadce0', SpreadsheetApp.BorderStyle.SOLID);
    sh.getRange(OC + 2, 1, n, 1).setHorizontalAlignment('left');
    sh.getRange(OT, 1, 1, 8).setFontWeight('bold').setBackground('#d2e3fc');
    sh.getRange(OC + 2, 2, n + 1, 5).setNumberFormat('0');
    sh.getRange(OC + 2, 7, n + 1, 1).setNumberFormat('0%');
    sh.getRange(OC + 2, 3, n + 1, 1).setFontColor('#188038').setFontWeight('bold');
    sh.getRange(OC + 2, 4, n + 1, 1).setFontColor('#b06000').setFontWeight('bold');
    sh.getRange(OC + 2, 5, n + 1, 2).setFontColor('#d93025').setFontWeight('bold');
    sh.setRowHeights(OC + 2, n + 1, 38);
  }
  // four extra cards next to the first five, tied to the TOTAL row of this table
  sh.getRange('F3:I3').setValues([['Connected calls', 'Dialled but not connected', 'Missed calls', 'Rejected calls']])
    .setFontWeight('bold').setFontSize(13).setFontColor('#ffffff').setBackground('#188038').setHorizontalAlignment('center').setWrap(true).setVerticalAlignment('middle');
  sh.getRange('F4:I4').setFormulas([n ? ['=C' + OT, '=D' + OT, '=E' + OT, '=F' + OT] : [0, 0, 0, 0]])
    .setFontSize(26).setFontWeight('bold').setHorizontalAlignment('center').setVerticalAlignment('middle')
    .setBackground('#e6f4ea').setFontColor('#137333').setNumberFormat('0')
    .setBorder(true, true, true, true, true, true, '#ceead6', SpreadsheetApp.BorderStyle.SOLID);

  // ===== heatmap: calls by hour of day =====

  sh.getRange(H0, 1).setValue('TIME-WISE CALLS  (calls per hour of the day for each caller; darker green = more calls, white = none)')
    .setFontWeight('bold').setFontSize(16).setFontColor('#174ea6');
  var hh = ['Caller']; for (var h = 0; h < HEAT_HOURS; h++) hh.push(hourLabel_(HEAT_FIRST_HOUR + h)); hh.push('Other hours (before ' + hourLabel_(HEAT_FIRST_HOUR) + ' / after ' + hourLabel_(HEAT_FIRST_HOUR + HEAT_HOURS) + ')'); hh.push('Total');
  var NH = HEAT_HOURS + 3;                       // table width: Caller + hours + Other + Total
  sh.getRange(H0 + 1, 1, 1, NH).setNumberFormat('@');
  sh.getRange(H0 + 1, 1, 1, hh.length).setValues([hh]).setFontWeight('bold').setFontSize(13).setFontColor('#ffffff').setBackground('#1a73e8')
    .setHorizontalAlignment('center').setWrap(true).setVerticalAlignment('middle');
  sh.setRowHeight(H0 + 1, 64);
  if (n) {
    var hf = [], names = [];
    var Hc = LOG + '$H$2:$H$20000', hr = 'MOD(' + Hc + '/3600000+5.5,24)';
    for (var i2 = 0; i2 < n; i2++) {
      var rr = H0 + 2 + i2, row = [];
      var base = '(' + LOG + '$A$2:$A$20000=$A' + rr + ')*(' + Hc + '>=$AK$1)*(' + Hc + '<$AK$2)';
      for (var h2 = 0; h2 < HEAT_HOURS; h2++) {
        var hv = HEAT_FIRST_HOUR + h2;
        row.push('=SUMPRODUCT(' + base + '*(' + hr + '>=' + hv + ')*(' + hr + '<' + (hv + 1) + '))');
      }
      row.push('=SUMPRODUCT(' + base + '*((' + hr + '<' + HEAT_FIRST_HOUR + ')+(' + hr + '>=' + (HEAT_FIRST_HOUR + HEAT_HOURS) + ')))');
      row.push('=SUM(B' + rr + ':' + colL_(HEAT_HOURS + 2) + rr + ')');
      hf.push(row); names.push([callers[i2]]);
    }
    sh.getRange(H0 + 2, 1, n, 1).setValues(names).setFontWeight('bold');
    sh.getRange(H0 + 2, 2, n, HEAT_HOURS + 2).setFormulas(hf).setHorizontalAlignment('center');
    sh.getRange(H0 + 2, 1, n, NH).setBorder(true, true, true, true, true, true, '#dadce0', SpreadsheetApp.BorderStyle.SOLID);
    sh.getRange(H0 + 2, NH, n, 1).setFontWeight('bold').setBackground('#e8f0fe');
    // last row: total of all callers
    var tr = H0 + 2 + n, tf = [];
    for (var c4 = 0; c4 < HEAT_HOURS + 2; c4++) { var L4 = colL_(2 + c4); tf.push('=SUM(' + L4 + (H0 + 2) + ':' + L4 + (H0 + 1 + n) + ')'); }
    sh.getRange(tr, 1).setValue('TOTAL (all callers)');
    sh.getRange(tr, 2, 1, HEAT_HOURS + 2).setFormulas([tf]);
    sh.getRange(tr, 1, 1, NH).setFontWeight('bold').setBackground('#d2e3fc').setHorizontalAlignment('center')
      .setBorder(true, true, true, true, true, true, '#dadce0', SpreadsheetApp.BorderStyle.SOLID);
  }

  sh.getRange(H0 + 2, 1, n + 1, NH).setFontSize(14).setVerticalAlignment('middle');
  sh.setRowHeights(H0 + 2, n + 1, 38);

  // ===== time-wise chart data (visible grey helper from column U): hours down, one column per caller =====
  sh.getRange(H0 + 1, 40, 1, n + 1).setNumberFormat('@');
  sh.getRange(H0 + 1, 40).setValue('Hour').setFontColor('#999999').setFontWeight('bold');
  if (n) sh.getRange(H0 + 1, 41, 1, n).setValues([callers]).setFontColor('#999999').setFontWeight('bold');
  for (var h3 = 0; h3 < HEAT_HOURS; h3++) {
    var colL = colL_(2 + h3), fr = [];
    sh.getRange(H0 + 2 + h3, 40).setNumberFormat('@').setValue(hourLabel_(HEAT_FIRST_HOUR + h3));
    for (var c3 = 0; c3 < n; c3++) fr.push('=' + colL + (H0 + 2 + c3));
    if (n) sh.getRange(H0 + 2 + h3, 41, 1, n).setFormulas([fr]);
  }
  sh.getRange(H0 + 2, 40, HEAT_HOURS, n + 1).setFontColor('#999999');
  if (n) sh.getRange(H0 + 2, 41, HEAT_HOURS, n).setNumberFormat('0');   // plain numbers (not dates) so the chart axis shows 0, 5, 10...
  sh.setColumnWidth(40, 70);

  // ===== PERIOD REPORTS (whole selected period, per caller): TOTAL and DAILY AVERAGE =====
  var P1 = H0 + 2 + n + 3 + 33;                        // title row of the TOTAL table (room above for the big hourly chart)
  var P2 = P1 + n + 5;                                 // title row of the AVERAGE table
  var DT = P2 + n + 5;                                 // title row of the day-wise detail
  var T = DT + 1;                                      // header row of the day-wise detail
  var PH = ['Caller name', 'Company', 'Days with calls', 'Total calls (Dialled + Received)', 'Connected calls', 'Dialled but not connected', 'Missed calls',
    'Rejected calls', 'Calls outside shift timing', 'Calls per working hour', 'Working time (excl. breaks)', 'Total talk time on calls', 'Productivity %',
    'Total idle time (10+ min gaps with no call)', 'No. of times idle (10+ min gap)', 'Longest single idle gap', 'Average first call', 'Average last call ended'];
  var PH_AVG = ['Caller name', 'Company', 'Days with calls', 'Avg calls per day', 'Avg connected per day', 'Avg dialled but not connected per day', 'Avg missed per day',
    'Avg rejected per day', 'Avg calls outside shift per day', 'Calls per working hour', 'Avg working time per day', 'Avg talk time per day', 'Productivity %',
    'Avg idle time per day', 'Avg no. of times idle per day', 'Avg longest idle gap per day', 'Average first call', 'Average last call ended'];
  var PN = 'Only days on which the caller had at least one call are counted, so off days (Sundays, leave, phone off) do not pull the numbers down.';
  var PH_NOTES = ['Telecaller name.', 'Company / vertical.', 'Number of days in the chosen dates on which the caller had at least one call. ' + PN,
    'Sum of all calls in the chosen dates (SIM + WhatsApp): dialled + received. Total = Connected + Dialled but not connected + Missed + Rejected.',
    'Calls that connected (talk time above 0 seconds).', 'Calls the caller dialled that were not picked up.', 'Incoming calls the caller did not answer.',
    'Incoming calls the caller cut / declined.', 'Calls that started before the shift start or after the shift end.',
    'Calls made inside working time divided by total working hours.', 'Total working time (shift minus breaks) over the counted days.',
    'Total time spent talking on calls.', 'Total talk time divided by total working time.',
    'Total of all idle gaps of 10+ minutes over the counted days.', 'Total number of separate 10+ minute idle gaps.',
    'The biggest single gap with no call in the whole period.', 'Average time of the first call of the day.', 'Average time the last call of the day ended.'];
  var PA_NOTES = PH_NOTES.slice(); PA_NOTES[3] = 'Average calls per counted day (total calls divided by days with calls).';
  PA_NOTES[4] = 'Average connected calls per day.'; PA_NOTES[5] = 'Average dialled-but-not-connected calls per day.'; PA_NOTES[6] = 'Average missed calls per day.';
  PA_NOTES[7] = 'Average rejected calls per day.'; PA_NOTES[8] = 'Average calls outside shift timing per day.'; PA_NOTES[10] = 'Average working time per counted day.';
  PA_NOTES[11] = 'Average talk time per counted day.'; PA_NOTES[13] = 'Average idle time per counted day.'; PA_NOTES[14] = 'Average number of 10+ minute idle gaps per day.';
  PA_NOTES[15] = 'Average of each day\'s longest idle gap.';
  var PCOLS = PH.length;
  var dateTxt = '"  |  "&TEXT($AI$1,"dd/mm/yyyy")&IF($AI$2<>$AI$1," to "&TEXT($AI$2,"dd/mm/yyyy"),"")';
  function hms_(x) { return 'TEXT((' + x + ')/86400,"[h]:mm:ss")'; }
  function periodRow_(who, avg, name, rowNo) {          // who: '$A<row>' for a caller, '' for all callers
    var crit = (who ? rng('B') + ',' + who + ',' : '') + rng('T') + ',">="&$AI$1,' + rng('T') + ',"<="&$AI$2,' + rng('E') + ',">0"';
    function S(c) { return 'SUMIFS(' + rng(c) + ',' + crit + ')'; }
    var D = 'COUNTIFS(' + crit + ')';
    function V(c) { return avg ? 'IFERROR(' + S(c) + '/' + D + ',0)' : S(c); }
    function T2(c) { return '=' + hms_(avg ? 'IFERROR(' + S(c) + '/' + D + ',0)' : S(c)); }
    function AT(c) { return '=IFERROR(TEXT(AVERAGEIFS(' + rng(c) + ',' + crit + ')/86400,"hh:mm:ss"),"-")'; }
    return [name, who ? '=IFERROR(INDEX(Callers!$C$2:$C$200,MATCH(' + who + ',Callers!$A$2:$A$200,0)),"")' : '',
      '=' + D, '=' + V('E'), '=' + V('F'), '=' + V('G'), '=' + V('H'), '=' + V('I'), '=' + V('J'),
      '=IFERROR((' + S('E') + '-' + S('J') + ')/(' + S('W') + '/3600),0)',
      T2('W'), T2('U'), '=IFERROR(' + S('U') + '/' + S('W') + ',0)', T2('V'), '=' + V('P'),
      avg ? '=' + hms_('IFERROR(AVERAGEIFS(' + rng('X') + ',' + crit + '),0)') : '=' + hms_('MAXIFS(' + rng('X') + ',' + crit + ')'),
      AT('Y'), AT('Z')];
  }
  function periodTable_(titleRow, titleFormula, head, notes, avg) {
    sh.getRange(titleRow, 1).setFormula(titleFormula).setFontWeight('bold').setFontSize(16).setFontColor('#174ea6');
    sh.getRange(titleRow + 1, 1, 1, PCOLS).setValues([head]).setNotes([notes]).setFontWeight('bold').setFontSize(13).setFontColor('#ffffff')
      .setBackground('#1a73e8').setWrap(true).setHorizontalAlignment('center').setVerticalAlignment('middle');
    sh.setRowHeight(titleRow + 1, 80);
    var rows = [];
    for (var i = 0; i < n; i++) rows.push(periodRow_('$A' + (titleRow + 2 + i), avg, callers[i], titleRow + 2 + i));
    rows.push(periodRow_('', avg, 'ALL CALLERS', titleRow + 2 + n));
    var first = titleRow + 2, cnt = n + 1;
    var body = sh.getRange(first, 1, cnt, PCOLS);
    body.setFontSize(14).setHorizontalAlignment('center').setVerticalAlignment('middle')
      .setBorder(true, true, true, true, true, true, '#dadce0', SpreadsheetApp.BorderStyle.SOLID);
    sh.getRange(first, 1, n, 1).setValues(callers.map(function (c) { return [c]; }));
    sh.getRange(first, 2, cnt, PCOLS - 1).setFormulas(rows.map(function (r) { return r.slice(1); }));
    sh.getRange(first + n, 1).setValue('ALL CALLERS');
    sh.getRange(first, 1, cnt, 1).setFontWeight('bold').setHorizontalAlignment('left');
    sh.getRange(first + n, 1, 1, PCOLS).setFontWeight('bold').setBackground('#d2e3fc');
    sh.getRange(first, 3, cnt, 1).setNumberFormat('0');
    sh.getRange(first, 4, cnt, 6).setNumberFormat(avg ? '0.0' : '0');
    sh.getRange(first, 10, cnt, 1).setNumberFormat('0.0');
    sh.getRange(first, 13, cnt, 1).setNumberFormat('0%');
    sh.getRange(first, 15, cnt, 1).setNumberFormat(avg ? '0.0' : '0');
    sh.getRange(first, 5, cnt, 1).setFontColor('#188038');
    sh.getRange(first, 6, cnt, 1).setFontColor('#b06000');
    sh.getRange(first, 7, cnt, 2).setFontColor('#d93025');
    sh.setRowHeights(first, cnt, 38);
    return sh.getRange(first, 13, cnt, 1);
  }
  var prodRanges = [];
  if (n) {
    prodRanges.push(periodTable_(P1, '="PERIOD REPORT - TOTAL FOR THE SELECTED DATES"&' + dateTxt, PH, PH_NOTES, false));
    prodRanges.push(periodTable_(P2, '="PERIOD REPORT - DAILY AVERAGE (per day on which the caller had calls)"&' + dateTxt, PH_AVG, PA_NOTES, true));
  }

  // ===== day-wise detail (one row per day per caller) =====
  sh.getRange(DT, 1).setValue('DAY-WISE DETAIL  (each day separately)').setFontWeight('bold').setFontSize(16).setFontColor('#174ea6');
  sh.getRange(T, 1, 1, DASH_HEAD.length).setValues([DASH_HEAD]).setFontWeight('bold').setFontSize(13).setFontColor('#ffffff').setBackground('#1a73e8')
    .setWrap(true).setHorizontalAlignment('center').setVerticalAlignment('middle');
  sh.getRange(T, 1, 1, DASH_HEAD.length).setNotes([DASH_NOTES]);
  sh.setRowHeight(T, 80);
  sh.getRange(T + 1, 1).setFormula('=IFERROR(FILTER({' + DS + 'A2:I1000,' + DS + 'M2:M1000,' + DS + 'O2:S1000},' +
    '(' + rng('T') + '>=$AI$1)*(' + rng('T') + '<=$AI$2)*(' + rng('T') + '<>"")),"No calls found for these dates")');
  sh.getRange(T + 1, 1, 400, DASH_HEAD.length).setHorizontalAlignment('center').setVerticalAlignment('middle').setFontSize(13);
  sh.setRowHeights(T + 1, 400, 34);
  sh.getRange(T + 1, 1, 400, 2).setFontWeight('bold');
  var widths = [160, 130, 120, 190, 140, 140, 135, 125, 140, 140, 160, 190, 145, 150, 140, 150, 140, 140];
  widths.forEach(function (w, i) { sh.setColumnWidth(i + 1, w); });
  sh.hideColumns(34, 4);

  var rules = [
    SpreadsheetApp.newConditionalFormatRule()
      .whenFormulaSatisfied('=AND($A' + (T + 1) + '<>"",ISEVEN(ROW()))').setBackground('#f1f3f4')
      .setRanges([sh.getRange(T + 1, 1, 400, DASH_HEAD.length)]).build()];
  if (n) {
    rules.push(SpreadsheetApp.newConditionalFormatRule()
      .setGradientMinpoint('#ffffff').setGradientMaxpoint('#34a853')
      .setRanges([sh.getRange(H0 + 2, 2, n, HEAT_HOURS)]).build());
  }
  prodRanges.forEach(function (pr) {
    rules.push(SpreadsheetApp.newConditionalFormatRule().whenNumberGreaterThanOrEqualTo(CFG.PROD_GOOD).setBackground('#d9ead3').setFontColor('#274e13').setRanges([pr]).build());
    rules.push(SpreadsheetApp.newConditionalFormatRule().whenNumberLessThan(CFG.PROD_LOW).setBackground('#f4cccc').setFontColor('#990000').setRanges([pr]).build());
  });
  sh.setConditionalFormatRules(rules);

  if (n) {
    var pal = [PAL.blue, PAL.green, PAL.amber, PAL.red, '#9334e6', '#12b5cb', '#e8710a', '#5f6368'];
    var cols = []; for (var k = 0; k < n; k++) cols.push(pal[k % pal.length]);
    var ser = {}; for (var k2 = 0; k2 < n; k2++) ser[k2] = {};
    addChartSafe_(sh, { type: Charts.ChartType.COLUMN, title: 'Time-wise calls by caller',
      ranges: [sh.getRange(H0 + 1, 40, HEAT_HOURS + 1, n + 1)],
      colors: cols, series: ser, hTitle: 'Hour of the day', vTitle: 'Number of calls', width: 1900, height: 640, row: H0 + 2 + n + 2, col: 1 });
  }
  if (isNew) ss_().setActiveSheet(sh);
}

/** One chart. Tries the full professional styling; if Sheets rejects an option, falls back to a plain chart. */
function addChart_(sh, spec, fancy) {
  var b = sh.newChart().setChartType(spec.type);
  spec.ranges.forEach(function (r) { b.addRange(r); });
  b.setNumHeaders(1).setPosition(spec.row, spec.col, 0, 0)
    .setOption('title', spec.title).setOption('width', spec.width || 480).setOption('height', spec.height || 330)
    .setOption('colors', spec.colors).setOption('legend', { position: 'bottom' });
  if (fancy) {
    b.setOption('fontName', 'Arial')
      .setOption('titleTextStyle', { color: '#202124', fontSize: 22, bold: true })
      .setOption('backgroundColor', { fill: '#ffffff', stroke: '#dadce0', strokeWidth: 1 })
      .setOption('legend', { position: 'bottom', textStyle: { color: '#5f6368', fontSize: 16 } })
      .setOption('hAxis', { textStyle: { color: '#5f6368', fontSize: 15 }, title: spec.hTitle || '', titleTextStyle: { color: '#5f6368', italic: false, fontSize: 15 } })
      .setOption('vAxis', spec.vAxis || { textStyle: { color: '#5f6368', fontSize: 15 }, gridlines: { color: '#e8eaed' }, minValue: 0, format: '0', title: spec.vTitle || '', titleTextStyle: { color: '#5f6368', italic: false, fontSize: 15 } })
      .setOption('bar', { groupWidth: '75%' });
    if (spec.vAxes) b.setOption('vAxes', spec.vAxes);
    if (spec.series) b.setOption('series', spec.series);
  }
  if (spec.stacked) {
    try { b = b.asColumnChart(); b.setStacked(); }       // stacked bars need the column-chart builder
    catch (e) { b.setOption('isStacked', true); }
  }
  sh.insertChart(b.build());
}
function addChartSafe_(sh, spec) {
  try { addChart_(sh, spec, true); } catch (e) { addChart_(sh, spec, false); }
}

function buildDashCharts_(sh, n) {
  function cc(c) { return sh.getRange(4, c, n + 1, 1); }          // caller-block column (header + n rows)
  function tr(c) { return sh.getRange(4, c, 15, 1); }             // trend-block column (header + 14 days)
  var P = cc(16), COL = Charts.ChartType.COLUMN, COMBO = Charts.ChartType.COMBO;
  var lbl = { dataLabel: 'value' };
  var dash = { lineDashStyle: [6, 3], pointSize: 0 };
  var lineAx = { textStyle: { color: '#5f6368' }, gridlines: { color: '#e8eaed' }, minValue: 0 };

  addChartSafe_(sh, { type: COL, title: 'Total calls by caller', ranges: [P, cc(17)], colors: [PAL.blue],
    series: { 0: lbl }, hTitle: 'Caller', row: 6, col: 1 });
  addChartSafe_(sh, { type: COMBO, title: 'Productivity % vs target', ranges: [P, cc(23), cc(24), cc(25)],
    colors: [PAL.blue, PAL.green, PAL.red], hTitle: 'Caller',
    series: { 0: { type: 'bars', dataLabel: 'value' }, 1: { type: 'line', lineDashStyle: [6, 3], pointSize: 0 }, 2: { type: 'line', lineDashStyle: [6, 3], pointSize: 0 } },
    vAxis: { format: '0%', textStyle: { color: '#5f6368' }, gridlines: { color: '#e8eaed' }, minValue: 0 }, row: 6, col: 5 });
  addChartSafe_(sh, { type: COL, title: 'Talk time vs idle time (hours)', ranges: [P, cc(21), cc(22)],
    colors: [PAL.green, PAL.red], series: { 0: lbl, 1: lbl }, hTitle: 'Caller', row: 6, col: 10 });
  addChartSafe_(sh, { type: COL, title: 'Call mix: outgoing / incoming / missed-rejected', ranges: [P, cc(18), cc(19), cc(20)],
    colors: [PAL.blue, PAL.green, PAL.red], stacked: true, hTitle: 'Caller', row: 22, col: 1 });
  addChartSafe_(sh, { type: COMBO, title: 'Idle stretches and longest idle gap', ranges: [P, cc(26), cc(27)],
    colors: [PAL.amber, PAL.red], hTitle: 'Caller',
    series: { 0: { type: 'bars', dataLabel: 'value' }, 1: { type: 'line', targetAxisIndex: 1, pointSize: 6, dataLabel: 'value' } },
    vAxes: { 0: { title: 'No. of times idle', minValue: 0, gridlines: { color: '#e8eaed' } }, 1: { title: 'Longest gap (min)', minValue: 0 } }, row: 22, col: 5 });
  addChartSafe_(sh, { type: COMBO, title: 'Daily trend (last 14 days up to the "to" date)', ranges: [tr(29), tr(30), tr(31)],
    colors: [PAL.blue, PAL.green],
    series: { 0: { type: 'bars' }, 1: { type: 'line', targetAxisIndex: 1, pointSize: 5 } },
    vAxes: { 0: { title: 'Total calls', minValue: 0, gridlines: { color: '#e8eaed' } }, 1: { title: 'Productivity %', format: '0%', minValue: 0 } }, row: 22, col: 10 });
}

/** TEST: fills two sample days for Amanpreet and Ashima, then builds the summary. */
function addTestData() {
  var log = sheet_('Call Log', HEAD_LOG), rows = [], now = Date.now();
  [dayKey(now - 86400000), dayKey(now - 2 * 86400000)].forEach(function (d) {
    var t = genTestCalls(d);
    Object.keys(t).forEach(function (name) {
      t[name].forEach(function (c, i) {
        rows.push([name, d, fmtTimeS(c.start), '98' + (10000000 + i * 7919 % 89999999), c.type, c.dur, 'TEST|' + name + '|' + c.start, c.start]);
      });
    });
  });
  log.getRange(log.getLastRow() + 1, 1, rows.length, HEAD_LOG.length).setValues(rows);
  rebuildSummary();
}

/** Run ONCE: refreshes the summary every 10 minutes automatically. */
function installTrigger() {
  ScriptApp.getProjectTriggers().forEach(function (t) { ScriptApp.deleteTrigger(t); });
  ScriptApp.newTrigger('rebuildSummary').timeBased().everyMinutes(10).create();
}

function onOpen() {
  SpreadsheetApp.getUi().createMenu('Call Tracker')
    .addItem('1. Setup (run once)', 'setup')
    .addItem('2. Add test data', 'addTestData')
    .addItem('3. Rebuild summary now', 'rebuildSummary')
    .addItem('4. Auto-refresh every 10 min', 'installTrigger')
    .addItem('5. Update Callers tab (shift & breaks)', 'updateCallersTab')
    .addItem('6. Set admin login (ID + password)', 'setAdminLogin')
    .addItem('7. Build / refresh Dashboard tab', 'buildDashboard')
    .addItem('8. Allow call recordings (run once)', 'authorizeRecordings')
    .addToUi();
}
