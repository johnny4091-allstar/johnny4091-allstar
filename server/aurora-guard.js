#!/usr/bin/env node
/*
 * Aurora Guard: enforces per-account device limits and expiration dates on the Emby server.
 *
 * Runs on the Emby server PC (see README.md). It has three jobs:
 *  1. Keeps the limits store (data/limits.json): per-user device limit and expiration date. Only this
 *     program reads or writes it; Emby users can't reach it.
 *  2. Serves the admin endpoints Aurora's Admin → Users page uses. Every request carries the caller's own
 *     Emby token, and the guard checks with Emby that the token belongs to an administrator before
 *     anything is read or changed. Ordinary users' tokens are rejected.
 *  3. Every minute, with its own Emby API key: disables accounts past their expiration date, re-enables
 *     ones it disabled whose date was extended, and signs out devices over an account's limit. This is
 *     the real enforcement, and it covers Emby's own apps as well as Aurora.
 *
 * Also (1.2.0): sends an alert to a webhook (Discord, ntfy.sh, or any JSON webhook) when it signs a device out or
 * hits a certificate problem; GET /status/users (admins) gives live device counts per account; GET /status (public)
 * is a two-line "is it up" page.
 *
 * No packages to install: plain Node.js 18 or newer.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const http = require('http');
const https = require('https');
const crypto = require('crypto');
const os = require('os');
const dns = require('dns');
const zlib = require('zlib');
const net = require('net');

// ---------- Keep-alive (guard 1.17.0) ----------
// Run as `node aurora-guard.js`, this process only watches over the real Guard (a child of itself). That lets the Guard restart
// itself after an update, and start again by itself if it ever crashes, whatever the Windows task or Linux service does.
// Anything else (--check, --test-alert, a copy started with AURORA_GUARD_SUPERVISE=0) runs the Guard directly.
const SUPERVISED_CHILD = process.env.AURORA_GUARD_CHILD === '1';
if (require.main === module && !SUPERVISED_CHILD && process.env.AURORA_GUARD_SUPERVISE !== '0' && !process.argv.slice(2).some((a) => /^--(check|test-)/.test(a))) {
  const { fork } = require('child_process');
  let child = null, stopping = false, starts = [];
  const note = (m) => console.log(`${new Date().toISOString()} ${m}`);
  const launch = () => {
    child = fork(__filename, process.argv.slice(2), { env: { ...process.env, AURORA_GUARD_CHILD: '1' }, stdio: 'inherit' });
    child.on('exit', (code) => {
      child = null;
      if (stopping) process.exit(0);
      if (code === 3) { note('Restarting the guard (an update or a restore).'); setTimeout(launch, 500); return; }
      starts = starts.filter((t) => Date.now() - t < 10 * 60000); starts.push(Date.now());
      if (starts.length > 8) { note(`The guard keeps stopping (last code ${code}). Giving up so the problem is easy to see: fix it, then start the guard again.`); process.exit(code || 1); }
      note(`The guard stopped (code ${code}). Starting it again in 5 seconds.`);
      setTimeout(launch, 5000);
    });
  };
  for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => { stopping = true; if (child) child.kill(sig); else process.exit(0); });
  launch();
  return; // nothing else in this file runs in the watching process
}
if (SUPERVISED_CHILD) {
  // If the watching process is gone (the task was stopped), don't carry on alone holding the port.
  const parent = process.ppid;
  setInterval(() => { try { process.kill(parent, 0); } catch { process.exit(0); } }, 5000).unref();
}

const VERSION = '1.102.3';
const DIR = __dirname;
const CONFIG_FILE = process.env.AURORA_GUARD_CONFIG || path.join(DIR, 'config.json');

// ---------- Config ----------
function loadConfig() {
  let raw;
  try { raw = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8')); } catch (e) {
    console.error(`Can't read ${CONFIG_FILE}: ${e.message}. Copy config.example.json to config.json and fill it in.`);
    process.exit(1);
  }
  const cfg = {
    embyUrl: 'http://127.0.0.1:8096',
    apiKey: '',
    port: 8922,
    host: '0.0.0.0',
    pfxPath: '',
    pfxPassphrase: '',
    allowInsecureHttp: false,
    exitOnCertError: false,
    intervalSeconds: 60,
    activeWindowMinutes: 5,
    // Paused too long (guard 1.45.0): a movie or TV show left paused this many minutes is stopped and the device is signed out, which frees
    // the connection for someone else. 120 = 2 hours. 0 switches it off. Live TV and administrators are never touched.
    pausedKillMinutes: 120,
    // Gone-quiet playback (guard 1.74.0): a movie or TV show that Emby still lists as playing but has not heard from for this many minutes
    // (the app closed or lost its connection without saying it stopped) is told to stop and its conversion is ended, so it no longer
    // sits in the Now watching list and holds a stream. Nobody is signed out. 0 switches it off. Paused, live TV and administrators are left alone.
    staleSessionMinutes: 30,
    // Stricter rules (guard 1.49.0)
    loginLockTries: 5, loginLockMinutes: 15, // website sign-in for one account locks for a while after this many wrong passwords in a row
    idleDeviceDays: 30, // a customer's device not used for this many days is signed out (0 = off)
    resellerWarningsMax: 3, resellerWarningDays: 90, // warnings that may be active at once, and how long one counts; one more suspends the reseller
    resellerTrialLinkPerIpPerDay: 3, // reseller trial links (guard 1.50.0): most trials from one internet address in a day
    liveRelay: true, liveRelayPerUser: 4, liveRelayMax: 120, // Live TV in a web browser or the Windows app (guard 1.52.0): on or off, streams per person, streams in all
    omdbApiKey: '', omdbDailyLimit: 900, // Rotten Tomatoes critics scores (guard 1.80.0): a free key from omdbapi.com, and the most lookups a day (the free key allows 1000)
    libFixMax: 60, libFixPauseMs: 1500, // the library fixer (guard 1.81.0): most titles it works on in one night, and the pause between them so Emby stays fast
    requestsForResellerCustomers: false, // movie and show Requests (Seerr) for customers who belong to a reseller (guard 1.78.0): off unless this is true
    siteUrl: 'https://aurora-streaming.org', checkoutCurrency: 'USD', // paying on the account page (guard 1.77.0): where PayPal sends the customer back to, and the currency charged
    resellerRulesRequired: true, // a reseller must agree to the rules and regulations before changing anything
    // Set to true (and restart the guard) to remove a forgotten Reseller PIN. Then set it back to false.
    resetResellerPin: false,
    // Set to true (and restart the guard) to remove a forgotten Dangerous-tab PIN. Then set it back to false.
    resetDangerPin: false,
    // Admin -> Sharing: flag an account seen on this many different networks in a week, or watching from two networks at once.
    sharingNetworks: 4,
    sharingSimultaneousMinutes: 10,
    // Admin -> Server: drives to show free space for (blank = the drive the guard is on), and the free-space level that sends an alert.
    diskPaths: [],
    diskAlertPercent: 10,
    // Resellers: a reseller is warned when their credits are at or under this, and can start this many free 2-day trials a day.
    resellerLowCredits: 3,
    resellerTrialsPerDay: 5,
    // Refer a friend: free days for both people (0 switches it off), and the most friends one customer can bring a year.
    referralDays: 7,
    referralMaxPerYear: 10,
    // Website sign-up (guard 1.16.0): anyone can make a free trial account from the Aurora website. OFF until you set "signupEnabled": true.
    // SABnzbd downloader page (guard 1.42.0): the website's /sabnzbd/ page (administrators only) talks to your SABnzbd through the Guard, so the address
    // and the API key stay here and never reach a web page. Example: "sabnzbdUrl": "http://192.168.1.20:8080", "sabnzbdApiKey": "..." (SABnzbd -> Config -> General).
    sabnzbdUrl: '',
    sabnzbdApiKey: '',
    signupEnabled: false,
    signupTrialDays: 2,
    signupTrialConnections: 1,
    signupMaxPerDay: 30,      // most new accounts in one day, in total
    signupPerIpPerDay: 3,     // most from one internet address in one day
    // Updates (guard 1.17.0): the Guard looks for a newer version in the Aurora releases once a day and offers it in Admin -> Server.
    // It only ever installs one when an administrator taps Update. "updateCheck": false switches the looking off.
    updateCheck: true,
    updateRepo: 'johnny4091-allstar/johnny4091-allstar',
    // Daily summary (guard 1.18.0): one message each morning to the alert webhook about the day before. On whenever alertWebhookUrl is set;
    // "dailySummary": false turns it off. The hour is the PC's local time. "dailySummaryMoney": false leaves the plans-sold amount out.
    dailySummary: true,
    dailySummaryHour: 8,
    dailySummaryMoney: true,
    updateApi: 'https://api.github.com',
    // Sports scores (Live TV -> Sports): ESPN's public scoreboard feed. It is not an official, documented API and ESPN can change or
    // stop it at any time. Set "scoresEnabled": false to switch it off, or "scoresBase" to point at another server with the same shape.
    scoresEnabled: true,
    scoresBase: 'https://site.api.espn.com',
    defaultLimit: 2,
    dryRun: false,
    // Where to send alerts (Discord webhook, ntfy.sh topic, or any web address that takes JSON). Blank = no alerts.
    alertWebhookUrl: '',
    alertFormat: 'auto', // auto | discord | ntfy | json | telegram
    // Requests (Seerr, guard 1.24.0): every customer added by the admin, a reseller or a sub-reseller is imported into Seerr so they can use
    // Requests at once. Needs Seerr's API key (Seerr -> Settings -> General -> API Key). requestsUrl is optional: blank uses the address
    // set in Admin -> Requests, or aurora-config.json. Blank key = this is switched off.
    requestsUrl: '',
    requestsApiKey: '',
    dataDir: path.join(DIR, 'data'),
    ...raw,
  };
  cfg.alertWebhookUrl = String(cfg.alertWebhookUrl || '').trim();
  cfg.requestsUrl = String(cfg.requestsUrl || '').trim().replace(/\/+$/, '');
  cfg.requestsApiKey = String(cfg.requestsApiKey || '').trim();
  if (cfg.alertWebhookUrl && !/^https?:\/\/[^\s]+$/i.test(cfg.alertWebhookUrl)) {
    console.error('config.json: "alertWebhookUrl" must start with https:// or http://. Alerts are switched off.');
    cfg.alertWebhookUrl = '';
  }
  cfg.embyUrl = String(cfg.embyUrl).replace(/\/+$/, '');
  if (!/\/emby$/i.test(cfg.embyUrl)) cfg.embyUrl += '/emby';
  if (!cfg.apiKey) { console.error('config.json needs "apiKey": an Emby API key (Emby dashboard → Advanced → API Keys).'); process.exit(1); }
  cfg.intervalSeconds = Math.max(20, Number(cfg.intervalSeconds) || 60);
  cfg.defaultLimit = Math.max(1, Number(cfg.defaultLimit) || 2);
  return cfg;
}
const cfg = loadConfig();
fs.mkdirSync(cfg.dataDir, { recursive: true });
const STORE_FILE = path.join(cfg.dataDir, 'limits.json');
const LOG_FILE = path.join(cfg.dataDir, 'guard.log');
const PROVIDER_FILE = path.join(cfg.dataDir, 'provider.json');

// ---------- Log ----------
function log(...parts) {
  const line = `${new Date().toISOString()} ${parts.join(' ')}`;
  try { console.log(line); } catch { /* nowhere to print (the window is gone): the log file below still gets it */ }
  try {
    if (fs.existsSync(LOG_FILE) && fs.statSync(LOG_FILE).size > 2 * 1024 * 1024) fs.renameSync(LOG_FILE, LOG_FILE + '.old');
    fs.appendFileSync(LOG_FILE, line + '\n');
  } catch { /* logging is best effort */ }
}

// ---------- Alerts ----------
// A short message to a webhook when the guard actually signs someone out (never in dry run) or can't load its
// certificate. It must never get in the way: every call is fire-and-forget, has a hard time limit, can't throw, and
// is rate limited. The address is never written to the log (webhook addresses contain a secret).
function alertFormat() {
  const f = String(cfg.alertFormat || 'auto').toLowerCase();
  if (['discord', 'ntfy', 'json', 'telegram'].includes(f)) return f;
  try {
    const u = new URL(cfg.alertWebhookUrl);
    if (/(^|\.)discord(app)?\.com$/i.test(u.hostname) && /\/api\/webhooks\//.test(u.pathname)) return 'discord';
    if (/(^|\.)ntfy(\.|$)/i.test(u.hostname)) return 'ntfy';
    if (u.hostname === 'api.telegram.org' && /^\/bot[^/]+\/sendMessage$/.test(u.pathname)) return 'telegram';
  } catch { /* fall through */ }
  return 'json';
}
// Resolves {ok, status, error}. Never rejects, never takes longer than 10 s.
function postAlert(title, text, urgent, embed) {
  return new Promise((resolve) => {
    let settled = false, req = null, deadline = null;
    const done = (r) => { if (settled) return; settled = true; clearTimeout(deadline); try { req && req.destroy(); } catch {} resolve(r); };
    try {
      if (!cfg.alertWebhookUrl) return done({ ok: false, status: 0, error: 'no alertWebhookUrl is set' });
      const target = new URL(cfg.alertWebhookUrl), fmt = alertFormat();
      const headers = { 'User-Agent': `AuroraGuard/${VERSION}` };
      let body;
      if (fmt === 'discord' && embed) {
        body = JSON.stringify({ username: 'Aurora Guard', embeds: [embed] });
        headers['Content-Type'] = 'application/json';
      } else if (fmt === 'discord') {
        body = JSON.stringify({ username: 'Aurora Guard', content: `**${title}**\n${text}`.slice(0, 1900) });
        headers['Content-Type'] = 'application/json';
      } else if (fmt === 'telegram') {
        // https://api.telegram.org/bot<TOKEN>/sendMessage?chat_id=<ID>
        body = JSON.stringify({ chat_id: target.searchParams.get('chat_id') || '', text: `${title}\n${text}`.slice(0, 4000), disable_web_page_preview: true });
        headers['Content-Type'] = 'application/json';
      } else if (fmt === 'ntfy') {
        body = text;
        headers['Content-Type'] = 'text/plain; charset=utf-8';
        headers.Title = title.replace(/[^\x20-\x7e]/g, ''); // header values must be plain ASCII
        headers.Priority = urgent ? 'high' : 'default';
        headers.Tags = urgent ? 'warning' : 'shield';
      } else {
        // "text", "content" and "message" so Slack-style, Discord-style and generic receivers all find the words.
        body = JSON.stringify({ title, text: `${title}\n${text}`, content: `**${title}**\n${text}`, message: text, urgent: !!urgent, host: os.hostname(), version: VERSION, time: new Date().toISOString() });
        headers['Content-Type'] = 'application/json';
      }
      headers['Content-Length'] = Buffer.byteLength(body);
      deadline = setTimeout(() => done({ ok: false, status: 0, error: 'timed out' }), 10000);
      const lib = target.protocol === 'https:' ? https : http;
      req = lib.request(target, { method: 'POST', headers, timeout: 8000 }, (r) => {
        r.resume();
        r.on('end', () => done({ ok: r.statusCode >= 200 && r.statusCode < 300, status: r.statusCode, error: '' }));
        r.on('error', (e) => done({ ok: false, status: 0, error: e.message }));
      });
      req.on('timeout', () => done({ ok: false, status: 0, error: 'timed out' }));
      req.on('error', (e) => done({ ok: false, status: 0, error: e.message }));
      req.end(body);
    } catch (e) { done({ ok: false, status: 0, error: String((e && e.message) || e) }); }
  });
}
let alertFailLogged = 0, alertWindow = [];
function noteAlertFailure(r) {
  if (Date.now() - alertFailLogged < 10 * 60000) return;
  alertFailLogged = Date.now();
  let host = '';
  try { host = new URL(cfg.alertWebhookUrl).host; } catch { /* none */ }
  log(`Alert NOT delivered to ${host}:`, r.status ? `it answered ${r.status}` : r.error, '(the guard carries on; this is logged at most every 10 minutes)');
}
// Sends now (still without waiting for it), at most 12 a hour.
function sendAlert(title, text, urgent) {
  if (!cfg.alertWebhookUrl) return;
  const now = Date.now();
  alertWindow = alertWindow.filter((t) => now - t < 3600000);
  if (alertWindow.length >= 12) { noteAlertFailure({ status: 0, error: 'too many alerts in the last hour, this one was skipped' }); return; }
  alertWindow.push(now);
  postAlert(title, text, urgent).then((r) => { if (!r.ok) noteAlertFailure(r); }).catch(() => {});
}
// Actions taken during one pass are sent together a moment later as one message.
let alertQueue = [], alertTimer = null;
function queueAlert(line) {
  if (!cfg.alertWebhookUrl) return;
  alertQueue.push(line);
  if (!alertTimer) { alertTimer = setTimeout(flushAlerts, 2000); alertTimer.unref(); }
}
function flushAlerts() {
  alertTimer = null;
  const items = alertQueue.splice(0);
  if (!items.length) return;
  const lines = items.slice(0, 10).map((l) => '- ' + l);
  if (items.length > 10) lines.push(`...and ${items.length - 10} more (see guard.log)`);
  sendAlert(items.length === 1 ? 'Aurora Guard took action' : `Aurora Guard took ${items.length} actions`, lines.join('\n'), false);
}

// ---------- Store ----------
// { users: { userId: { limit, expires: "YYYY-MM-DD" | null, name, updated, updatedBy } },
//   disabledByGuard: { userId: true }, firstSeen: { userId: { deviceId: ms } }, actions: [...] }
// The two starter plans, added once on first run (a store that already has a "plans" list, even an empty one, is left alone).
const STARTER_PLANS = [
  { id: 'starter-1m-2c', name: '1 Month · 2 Connections', price: 35, length: 1, unit: 'month', connections: 2, categories: null, active: true },
  { id: 'starter-2m-4c', name: '2 Months · 4 Connections', price: 55, length: 2, unit: 'month', connections: 4, categories: null, active: true },
];
function emptyStore() { return { users: {}, disabledByGuard: {}, firstSeen: {}, actions: [], audit: [], usage: {}, sharing: {}, reports: [], extensions: [], plans: STARTER_PLANS.map((p) => ({ ...p })), subscriptions: [], discounts: [], signups: [] }; }
let store = emptyStore();
try { store = { ...emptyStore(), ...JSON.parse(fs.readFileSync(STORE_FILE, 'utf8')) }; } catch (e) {
  if (e.code !== 'ENOENT') { log('Could not read', STORE_FILE, '-', e.message, '(starting with an empty store; the old file is kept as limits.json.bad)'); try { fs.copyFileSync(STORE_FILE, STORE_FILE + '.bad'); } catch {} }
}
function saveStore() {
  const tmp = STORE_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(store, null, 1));
  // Atomic, so a crash never leaves half a file. On Windows an antivirus or backup program can hold the file for a moment, so try again.
  for (let i = 0; ; i++) {
    try { fs.renameSync(tmp, STORE_FILE); return; } catch (e) {
      if (i >= 4 || !['EPERM', 'EBUSY', 'EACCES'].includes(e.code)) throw e;
      const until = Date.now() + 60 * (i + 1); while (Date.now() < until) { /* wait briefly */ }
    }
  }
}
// ---------- Reseller PIN (guard 1.34.0) ----------
// A 4-digit PIN in front of Admin -> Resellers, Users and the credit requests, so another administrator you add can't open them.
// It is tied to each administrator's own sign-in (their Emby token), is asked again after 30 quiet minutes, and 5 wrong tries lock it for 15 minutes.
if (cfg.resetResellerPin && store.resellerPin) { delete store.resellerPin; saveStore(); log('The Reseller PIN was removed (resetResellerPin is on in config.json: set it back to false).'); }
const PIN_IDLE_MS = 30 * 60000, pinUnlocked = new Map(), pinTries = new Map();
const tokenKey = (token) => crypto.createHash('sha256').update(String(token || '')).digest('hex').slice(0, 32);
function pinHash(pin, salt) { return crypto.scryptSync(String(pin), salt, 32).toString('hex'); }
function pinIsUnlocked(token) {
  if (!store.resellerPin) return true;
  const k = tokenKey(token), until = pinUnlocked.get(k);
  if (!until || until < Date.now()) { pinUnlocked.delete(k); return false; }
  pinUnlocked.set(k, Date.now() + PIN_IDLE_MS); // each use keeps it open
  return true;
}
// Checks a PIN with the try limit: 5 wrong tries per sign-in, 10 per internet address and 30 in all, then 15 minutes of waiting
// (signing in again gives a new token, so the address and the overall count matter too). Returns { ok } or { error, wait, wrong }.
function pinCheck(token, pin, ip, which) {
  const ns = which === 'danger' ? 'd:' : '', now = Date.now(), keys = [[ns + tokenKey(token), 5], [ns + 'ip:' + String(ip || ''), 10], [ns + 'all', 30]];
  for (const [k] of keys) { const t = pinTries.get(k); if (t && t.until > now) return { error: `Too many wrong tries. Wait ${Math.ceil((t.until - now) / 60000)} minute${Math.ceil((t.until - now) / 60000) === 1 ? '' : 's'}.`, wait: true }; }
  const rec = which === 'danger' ? store.dangerPin : store.resellerPin;
  let good = false;
  if (rec && (which === 'danger' ? /^\d{6}$/ : /^\d{4}$/).test(String(pin))) { try { good = crypto.timingSafeEqual(Buffer.from(pinHash(pin, rec.salt), 'hex'), Buffer.from(rec.hash, 'hex')); } catch { good = false; } }
  if (good) { pinTries.delete(ns + tokenKey(token)); return { ok: true }; }
  let lockedNow = false;
  for (const [k, max] of keys) {
    const t = pinTries.get(k) && pinTries.get(k).since > now - 3600000 ? pinTries.get(k) : { n: 0, until: 0, since: now };
    t.n++; if (t.n >= max) { t.until = now + 15 * 60000; t.n = 0; t.since = now; lockedNow = true; }
    pinTries.set(k, t);
  }
  if (pinTries.size > 500) pinTries.delete(pinTries.keys().next().value);
  return { error: lockedNow ? 'Too many wrong tries. Wait 15 minutes.' : 'That PIN is not right.', wrong: true };
}
// The Dangerous tab's own 6-digit PIN (guard 1.65.0). Until one is set the tab stays shut. Asked again after 15 quiet minutes.
if (cfg.resetDangerPin && store.dangerPin) { delete store.dangerPin; saveStore(); log('The Dangerous-tab PIN was removed (resetDangerPin is on in config.json: set it back to false).'); }
const DANGER_IDLE_MS = 15 * 60000, dangerUnlocked = new Map();
function dangerIsUnlocked(token) {
  if (!store.dangerPin) return false;
  const k = tokenKey(token), until = dangerUnlocked.get(k);
  if (!until || until < Date.now()) { dangerUnlocked.delete(k); return false; }
  dangerUnlocked.set(k, Date.now() + DANGER_IDLE_MS);
  return true;
}
const PIN_LOCKED_PATH = /^\/(gifts(\/|$)|resellers(\/|$)|reseller-apps(\/|$)|credit-requests(\/|$)|limits(\/|$)|vod\/all$|remind-default$)/; // Resellers, credit requests, and the Users tab's data

// ---------- Devices' app logs (guard 1.67.0) ----------
// Each device sends its recent app log (errors, warnings and notable events) now and then, so an administrator can read any customer's log in
// Admin, App log without asking them to send it. Kept in its own file (data/applogs.json): a few days, a few devices per account, a few dozen lines each.
const APPLOG_FILE = path.join(cfg.dataDir, 'applogs.json');
const APPLOG_KEEP = 80, APPLOG_DEVICES = 3, APPLOG_DAYS = 14, APPLOG_USERS = 3000;
let appLogs = {}; // userId -> { name, devices: { key: { device, version, at, entries: [{ t, level, msg }] } } }
try { appLogs = JSON.parse(fs.readFileSync(APPLOG_FILE, 'utf8')) || {}; } catch (e) { if (e.code !== 'ENOENT') log('Could not read', APPLOG_FILE, '-', e.message); }
let appLogsDirty = false;
function saveAppLogs() {
  if (!appLogsDirty) return;
  appLogsDirty = false;
  try { const tmp = APPLOG_FILE + '.tmp'; fs.writeFileSync(tmp, JSON.stringify(appLogs)); fs.renameSync(tmp, APPLOG_FILE); } catch (e) { appLogsDirty = true; log('Could not save', APPLOG_FILE, '-', e.message); }
}
setInterval(saveAppLogs, 60000).unref();
// Keys, tokens and passwords must never be kept in a log, even one that slipped into a message.
const scrubLog = (t) => String(t || '').replace(/([?&;\s"'](?:api_?key|apikey|token|access_?token|x-emby-token|pw|password|pin)[=:]\s*)[^&\s"'<>]+/gi, '$1…').replace(/\b[0-9a-f]{32}\b/gi, '…');
function noteAppLog(me, body) {
  const device = cleanText(body.device, 40) || 'Device', key = String(body.deviceId || device).replace(/[^\w-]/g, '').slice(0, 40) || 'device';
  const entries = (Array.isArray(body.entries) ? body.entries : []).slice(-APPLOG_KEEP).map((e) => ({
    t: Math.min(Date.now() + 60000, Math.max(0, Number(e && e.t) || 0)), level: e && (e.level === 'error' || e.level === 'warn') ? e.level : 'info', msg: scrubLog(cleanText(e && e.msg, 400)),
  })).filter((e) => e.t && e.msg);
  if (!entries.length) return 0;
  const u = appLogs[me.Id] = appLogs[me.Id] || { name: '', devices: {} };
  u.name = me.Name || u.name;
  const d = u.devices[key] = u.devices[key] || { device, version: '', at: 0, entries: [] };
  d.device = device; d.version = cleanText(body.version, 20); d.at = Date.now();
  const seen = new Set(d.entries.map((e) => e.t + '|' + e.msg));
  for (const e of entries) if (!seen.has(e.t + '|' + e.msg)) d.entries.push(e);
  const cutoff = Date.now() - APPLOG_DAYS * 86400000;
  d.entries = d.entries.filter((e) => e.t > cutoff).sort((a, b) => a.t - b.t).slice(-APPLOG_KEEP);
  const keys = Object.keys(u.devices).sort((a, b) => u.devices[b].at - u.devices[a].at);
  for (const k of keys.slice(APPLOG_DEVICES)) delete u.devices[k];
  const ids = Object.keys(appLogs);
  if (ids.length > APPLOG_USERS) { ids.sort((a, b) => Math.max(0, ...Object.values(appLogs[a].devices).map((x) => x.at)) - Math.max(0, ...Object.values(appLogs[b].devices).map((x) => x.at))); for (const id of ids.slice(0, ids.length - APPLOG_USERS)) delete appLogs[id]; }
  appLogsDirty = true;
  return entries.length;
}
const appLogSummary = () => Object.entries(appLogs).map(([userId, u]) => {
  const devs = Object.values(u.devices || {});
  const week = Date.now() - 7 * 86400000, all = devs.flatMap((d) => d.entries || []);
  return { userId, name: u.name || '', devices: devs.map((d) => ({ device: d.device, version: d.version, at: d.at })), errors: all.filter((e) => e.level === 'error' && e.t > week).length, warnings: all.filter((e) => e.level === 'warn' && e.t > week).length, at: Math.max(0, ...devs.map((d) => d.at)) };
}).filter((x) => x.devices.length).sort((a, b) => (b.errors + b.warnings > 0) - (a.errors + a.warnings > 0) || b.at - a.at);

// ---------- Channel reports and the TV provider's API ----------
// The provider's API key is set from Aurora's Admin screen and kept ONLY here (data/provider.json, readable by the
// administrators of this PC). It is never sent back to any app: Admin sees whether a key is set and its last 4 characters.
const PROVIDER_DEFAULTS = { enabled: false, url: '', method: 'POST', keyIn: 'header', keyName: 'X-API-Key', key: '', body: '', updated: 0, mode: 'api', site: 'https://reports.shadowstream.org', loginUser: '', loginPass: '' };
let provider = { ...PROVIDER_DEFAULTS };
try { provider = { ...PROVIDER_DEFAULTS, ...JSON.parse(fs.readFileSync(PROVIDER_FILE, 'utf8')) }; } catch (e) {
  if (e.code !== 'ENOENT') log('Could not read', PROVIDER_FILE, '-', e.message);
}
function saveProvider() {
  const tmp = PROVIDER_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(provider, null, 1), { mode: 0o600 });
  fs.renameSync(tmp, PROVIDER_FILE);
}
// ---------- Content Manager: Radarr (movies) and Sonarr (TV) (guard 1.98.0) ----------
// The website's Content Manager page (content.aurora-streaming.org, administrators only) works Radarr and Sonarr through the Guard. Their
// addresses and API keys are pasted once in the page's setup screen and kept ONLY here (data/arr.json, like provider.json): never sent back to
// a browser, only the last 4 characters of a key. The Guard passes on only what the page needs (the library, adding, editing, searching and
// grabbing, the queue, history, blocklist, wanted, calendar and system status); settings such as indexers and download clients stay in Radarr
// and Sonarr. Every change is written to the Audit log with the administrator's name. Deleting a movie, a show or a file, and the setup, first ask the
// administrator for their own Emby username and password again (guard 1.98.1; it was the Admin PIN), then stay open for 15 quiet minutes.
const ARR_FILE = path.join(cfg.dataDir, 'arr.json');
const ARR_NAME = { radarr: 'Radarr', sonarr: 'Sonarr' };
let arrCfg = { radarr: { url: '', key: '' }, sonarr: { url: '', key: '' } };
try {
  const j = JSON.parse(fs.readFileSync(ARR_FILE, 'utf8'));
  for (const a of Object.keys(ARR_NAME)) if (j && j[a]) arrCfg[a] = { url: String(j[a].url || ''), key: String(j[a].key || '') };
} catch (e) { if (e.code !== 'ENOENT') log('Could not read', ARR_FILE, '-', e.message); }
function saveArr() {
  const tmp = ARR_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(arrCfg, null, 1), { mode: 0o600 });
  fs.renameSync(tmp, ARR_FILE);
}
const arrUrlOk = (u) => /^https?:\/\/[a-z0-9.\-[\]:]{1,100}(\/[\w\-./]{0,60})?$/i.test(u);
const arrClean = (u) => String(u || '').trim().replace(/\/+$/, '');
const arrBase = (app, over) => { const a = over || arrCfg[app] || {}; const u = arrClean(a.url); return arrUrlOk(u) && a.key ? u : ''; };
const arrScrub = (t, key) => { let o = String(t || ''); for (const k of [key, arrCfg.radarr.key, arrCfg.sonarr.key]) if (k) o = o.split(k).join('***'); return o.slice(0, 200); };
const arrPublic = (app) => ({ url: arrClean(arrCfg[app].url), keySet: !!arrCfg[app].key, keyLast4: arrCfg[app].key ? arrCfg[app].key.slice(-4) : '', connected: !!arrBase(app) });
// What the page may ask for. Reads of these (and of one item by number):
const ARR_GET = /^(?:movie|series|episode|moviefile|episodefile|credit|rename|release|queue|queue\/details|history|history\/movie|history\/series|blocklist|calendar|wanted\/missing|wanted\/cutoff|qualityprofile|rootfolder|tag|languageprofile|system\/status|health|diskspace|system\/task|command|movie\/lookup|series\/lookup)(?:\/\d{1,9})?$/;
// and these changes:
const ARR_WRITE = [['POST', /^(?:movie|series)$/], ['PUT', /^(?:movie|series)\/\d{1,9}$/], ['PUT', /^episode\/monitor$/], ['POST', /^release$/], ['POST', /^command$/],
  ['DELETE', /^(?:queue|blocklist)\/\d{1,9}$/], ['DELETE', /^(?:movie|series|moviefile|episodefile)\/\d{1,9}$/]];
const ARR_PIN = /^(?:movie|series|moviefile|episodefile)\/\d{1,9}$/; // deleting these needs the administrator's password again
const ARR_CONFIRM_MS = 15 * 60000, arrConfirmed = new Map();
function arrIsConfirmed(token) {
  const k = tokenKey(token), until = arrConfirmed.get(k);
  if (!until || until < Date.now()) { arrConfirmed.delete(k); return false; }
  arrConfirmed.set(k, Date.now() + ARR_CONFIRM_MS); // each use keeps it open
  return true;
}
const arrNeedConfirm = (res) => send(res, 423, { error: 'Enter your Aurora username and password to continue.', confirmRequired: true });
const ARR_COMMANDS = new Set(['RefreshMovie', 'RescanMovie', 'MoviesSearch', 'MissingMoviesSearch', 'CutoffUnmetMoviesSearch', 'RenameFiles', 'RenameMovie', 'DownloadedMoviesScan',
  'RefreshSeries', 'RescanSeries', 'SeriesSearch', 'SeasonSearch', 'EpisodeSearch', 'MissingEpisodeSearch', 'CutoffUnmetEpisodeSearch', 'RenameSeries', 'DownloadedEpisodesScan',
  'RssSync', 'RefreshMonitoredDownloads', 'CheckHealth', 'Housekeeping', 'Backup', 'ImportListSync', 'CleanUpRecycleBin']);
function arrNote(by, app, what) {
  const line = `Content Manager, ${ARR_NAME[app]}: ${what}`.slice(0, 200);
  recordAudit(by, line);
  store.arrLog = [{ at: Date.now(), by, app, what: String(what).slice(0, 160) }, ...(store.arrLog || [])].slice(0, 300);
  saveStore();
}
// Passes one request on to Radarr or Sonarr and streams the answer straight back (a big library is many megabytes, more than plainRequest keeps).
function arrForward(res, app, method, sub, search, bodyBuf, timeoutMs, onStatus) {
  return new Promise((resolve) => {
    let finished = false;
    const finish = () => { if (!finished) { finished = true; resolve(); } };
    const fail = (status, msg) => { if (!res.headersSent) send(res, status, { error: msg }); else { try { res.end(); } catch { /* gone */ } } finish(); };
    let u;
    try { u = new URL(arrBase(app) + '/api/v3/' + sub + (search || '')); } catch { return fail(400, 'That address is not valid.'); }
    const h = { 'X-Api-Key': arrCfg[app].key, Accept: 'application/json', 'Accept-Encoding': 'gzip', 'User-Agent': `AuroraGuard/${VERSION}` };
    if (bodyBuf) { h['Content-Type'] = 'application/json'; h['Content-Length'] = bodyBuf.length; }
    const up = (u.protocol === 'https:' ? https : http).request(u, { method, headers: h, timeout: timeoutMs }, (r) => {
      if (r.statusCode === 401) { r.resume(); return fail(502, `${ARR_NAME[app]} refused the API key. Paste it again in Content Manager, Settings.`); }
      if (onStatus) { try { onStatus(r.statusCode); } catch { /* a note must never stop the answer */ } }
      res.writeHead(r.statusCode, { 'Content-Type': r.headers['content-type'] || 'application/json', ...(r.headers['content-encoding'] ? { 'Content-Encoding': r.headers['content-encoding'] } : {}),
        'Cache-Control': 'no-store', 'Access-Control-Allow-Origin': '*' });
      r.pipe(res);
      r.on('end', finish);
      r.on('error', () => { try { res.end(); } catch { /* gone */ } finish(); });
    });
    up.on('timeout', () => up.destroy(new Error('it did not answer in time')));
    up.on('error', (e) => fail(502, `Could not reach ${ARR_NAME[app]}: ${arrScrub(e.message)}.`));
    res.on('close', () => { if (!finished) { try { up.destroy(); } catch { /* gone */ } finish(); } });
    up.end(bodyBuf || undefined);
  });
}
// The setup screen's Test: can the Guard reach it with this key, and what is there.
async function arrTest(app, url, key) {
  const base = arrClean(url);
  if (!arrUrlOk(base)) return { ok: false, text: 'Type the address the way you open it in a browser at home, like http://192.168.4.31:7878.' };
  if (!key) return { ok: false, text: 'Paste the API key.' };
  const get = async (p) => { const r = await plainRequest(`${base}/api/v3/${p}`, { headers: { 'X-Api-Key': key }, timeoutMs: 10000 }); let j = null; try { j = JSON.parse(r.text); } catch { /* not JSON */ } return { status: r.status, j, error: r.error }; };
  const st = await get('system/status');
  if (!st.status) return { ok: false, text: `Could not reach it at ${base}: ${arrScrub(st.error, key)}. Check the address, and that it is running on the PC.` };
  if (st.status === 401) return { ok: false, text: 'It answered, but refused that API key. Copy it again from Settings, General, Security.' };
  if (st.status !== 200 || !st.j || !st.j.version) return { ok: false, text: `Something answered at ${base}, but not ${ARR_NAME[app]} (status ${st.status}). Check the port.` };
  const want = app === 'radarr' ? 'radarr' : 'sonarr';
  if (st.j.appName && String(st.j.appName).toLowerCase() !== want) return { ok: false, text: `That is ${st.j.appName}, not ${ARR_NAME[app]}. Check the port.` };
  const [rf, qp] = await Promise.all([get('rootfolder'), get('qualityprofile')]);
  const folders = Array.isArray(rf.j) ? rf.j.map((f) => String(f.path || '')).filter(Boolean).slice(0, 6) : [];
  return { ok: true, version: String(st.j.version), folders, profiles: Array.isArray(qp.j) ? qp.j.length : 0,
    text: `It works. ${ARR_NAME[app]} ${st.j.version} answered: ${folders.length ? folders.join(', ') : 'no root folder yet'}, ${Array.isArray(qp.j) ? qp.j.length : 0} quality profiles.` };
}

// ---------- Fix the file (guard 1.101.0) ----------
// In the Aurora app, an administrator can fix a movie or an episode that has the wrong or a bad file from its own page ("Fix the file"),
// through the same Radarr and Sonarr connection as Content Manager. Replace deletes the file, blocks the release it came from (Radarr or
// Sonarr mark it as failed, so it is never picked again) and searches for a better copy at once. Pick a copy grabs the copy the
// administrator chose from the list, then deletes and blocks the old one. Delete removes the movie or show with its files, or an
// episode's or a season's files. These ask for the administrator's password first, like deleting in Content Manager, and each one is
// written to the Audit log. Emby is told about the old file at once (so nobody is offered a file that is gone), and the Guard watches the
// new copy until it is in, then tells Emby about it and leaves a note in the administrator's bell.
const FIX_WATCH_MS = 3 * 86400000;
const fixPid = (it, k) => { for (const [n, v] of Object.entries(it?.ProviderIds || {})) if (n.toLowerCase() === k && v) return String(v); return ''; };
const fixNorm = (s) => String(s || '').toLowerCase().replace(/&/g, 'and').replace(/[^a-z0-9]+/g, '');
const fixBase = (p) => String(p || '').split(/[\\/]/).pop();
const fixList = (j) => (Array.isArray(j) ? j : j && Array.isArray(j.records) ? j.records : []);
const arrPeekConfirmed = (token) => (arrConfirmed.get(tokenKey(token)) || 0) > Date.now(); // without keeping it open longer
// One call to Radarr or Sonarr whose answer the Guard reads itself (Content Manager's calls are passed straight through instead).
async function arrJson(app, method, sub, { body, timeoutMs = 30000 } = {}) {
  if (!arrBase(app)) throw httpErr(409, `${ARR_NAME[app]} is not connected yet. Connect it in Content Manager, Settings.`);
  const r = await plainRequest(`${arrBase(app)}/api/v3/${sub}`, { method, headers: { 'X-Api-Key': arrCfg[app].key }, body, timeoutMs });
  if (!r.status) throw httpErr(502, `Could not reach ${ARR_NAME[app]}: ${arrScrub(r.error)}. Check that it is running on the server PC.`);
  if (r.status === 401) throw httpErr(502, `${ARR_NAME[app]} refused the API key. Paste it again in Content Manager, Settings.`);
  let j = null;
  try { j = r.text ? JSON.parse(r.text) : null; } catch { j = null; }
  if (r.status >= 400) {
    const said = Array.isArray(j) ? j.map((x) => x && x.errorMessage).filter(Boolean).join(' ') : j && (j.message || j.errorMessage || j.description);
    const e = httpErr(r.status === 404 ? 404 : 502, `${ARR_NAME[app]} said: ${arrScrub(said || `status ${r.status}`)}`);
    e.arrStatus = r.status;
    throw e;
  }
  return j;
}
// What the sheet shows about one file.
const fixFile = (f) => (f ? {
  id: f.id, name: fixBase(f.relativePath || f.path), quality: f.quality?.quality?.name || '', size: Number(f.size) || 0, added: Date.parse(f.dateAdded) || 0,
  video: [f.mediaInfo?.resolution, f.mediaInfo?.videoCodec].filter(Boolean).join(' '),
  audio: [f.mediaInfo?.audioCodec, f.mediaInfo?.audioChannels ? `${f.mediaInfo.audioChannels} ch` : '', f.mediaInfo?.audioLanguages].filter(Boolean).join(' · '),
  group: f.releaseGroup || '',
} : null);
const fixCode = (e) => `S${String(e.seasonNumber).padStart(2, '0')}E${String(e.episodeNumber).padStart(2, '0')}`;
// Which movie, or which show, season or episodes, an Aurora title is in Radarr or Sonarr: by its TMDB or TVDB number first, then by its
// IMDb number, its file or folder name, and its title and year.
async function fixResolve(itemId, seasonIn) {
  if (!/^[\w-]{1,64}$/.test(String(itemId || ''))) throw httpErr(400, 'Say which title.');
  const getItem = async (id) => (await emby('GET', '/Items', { query: { Ids: id, Fields: 'ProviderIds,Path,ProductionYear', Limit: 1 } }))?.Items?.[0] || null;
  let it;
  try { it = await getItem(itemId); } catch (e) { throw httpErr(502, `Could not ask Emby about it: ${e.message}`); }
  if (!it) throw httpErr(404, 'That title is not on the server any more.');
  if (it.Type === 'Movie') {
    const app = 'radarr';
    if (!arrBase(app)) return { app, kind: 'movie', title: it.Name, notConnected: true };
    const tmdb = fixPid(it, 'tmdb'), imdb = fixPid(it, 'imdb'), fname = fixBase(it.Path).toLowerCase();
    let list = [];
    if (/^\d{1,9}$/.test(tmdb)) list = fixList(await arrJson(app, 'GET', `movie?tmdbId=${tmdb}`));
    let m = list.find((x) => String(x.tmdbId) === tmdb) || null;
    if (!m) {
      if (list.length < 2) list = fixList(await arrJson(app, 'GET', 'movie', { timeoutMs: 60000 })); // an older Radarr answers with every movie already
      m = list.find((x) => imdb && x.imdbId === imdb) || list.find((x) => fname && x.movieFile && fixBase(x.movieFile.relativePath || x.movieFile.path).toLowerCase() === fname)
        || list.find((x) => fixNorm(x.title) === fixNorm(it.Name) && (!it.ProductionYear || !x.year || Math.abs(x.year - it.ProductionYear) <= 1)) || null;
    }
    if (!m) return { app, kind: 'movie', title: it.Name, notIn: true };
    const files = fixList(await arrJson(app, 'GET', `moviefile?movieId=${m.id}`));
    return { app, kind: 'movie', it, arr: m, title: `${m.title}${m.year ? ` (${m.year})` : ''}`, files, episodes: [], season: null };
  }
  if (!['Episode', 'Season', 'Series'].includes(it.Type)) throw httpErr(400, 'Only movies and TV shows can be fixed here.');
  const app = 'sonarr';
  const show = it.Type === 'Series' ? it : await getItem(it.SeriesId).catch(() => null);
  if (!show) throw httpErr(404, 'Could not find the show this belongs to.');
  const kind = it.Type === 'Episode' ? 'episode' : it.Type === 'Season' || seasonIn != null ? 'season' : 'series';
  if (!arrBase(app)) return { app, kind, title: show.Name, notConnected: true };
  const tvdb = fixPid(show, 'tvdb'), imdb = fixPid(show, 'imdb'), folder = fixBase(show.Path).toLowerCase();
  let list = [];
  if (/^\d{1,9}$/.test(tvdb)) list = fixList(await arrJson(app, 'GET', `series?tvdbId=${tvdb}`));
  let s = list.find((x) => String(x.tvdbId) === tvdb) || null;
  if (!s) {
    if (list.length < 2) list = fixList(await arrJson(app, 'GET', 'series', { timeoutMs: 60000 }));
    s = list.find((x) => imdb && x.imdbId === imdb) || list.find((x) => folder && fixBase(x.path).toLowerCase() === folder)
      || list.find((x) => fixNorm(x.title) === fixNorm(show.Name) && (!show.ProductionYear || !x.year || Math.abs(x.year - show.ProductionYear) <= 1)) || null;
  }
  if (!s) return { app, kind, title: show.Name, notIn: true };
  const season = it.Type === 'Episode' ? it.ParentIndexNumber : it.Type === 'Season' ? it.IndexNumber : seasonIn;
  if (kind !== 'series' && !Number.isInteger(season)) throw httpErr(400, 'Could not tell which season this is.');
  const [eps, allFiles] = await Promise.all([arrJson(app, 'GET', `episode?seriesId=${s.id}${kind === 'series' ? '' : `&seasonNumber=${season}`}`), arrJson(app, 'GET', `episodefile?seriesId=${s.id}`)]);
  let episodes = fixList(eps).filter((e) => kind === 'series' || e.seasonNumber === season);
  if (kind === 'episode') {
    const a = it.IndexNumber, b = it.IndexNumberEnd || it.IndexNumber;
    episodes = episodes.filter((e) => e.episodeNumber >= a && e.episodeNumber <= b);
    if (!episodes.length) return { app, kind, title: `${s.title} ${season != null && a != null ? fixCode({ seasonNumber: season, episodeNumber: a }) : ''}`.trim(), notIn: true, episodeMissing: true };
  }
  const fileIds = new Set(episodes.map((e) => e.episodeFileId).filter((x) => x > 0));
  const files = fixList(allFiles).filter((f) => fileIds.has(f.id));
  const last = episodes[episodes.length - 1];
  const title = kind === 'episode' ? `${s.title} ${fixCode(episodes[0])}${episodes.length > 1 ? `-E${String(last.episodeNumber).padStart(2, '0')}` : ''}`
    : kind === 'season' ? `${s.title}, ${season === 0 ? 'Specials' : `Season ${season}`}` : s.title;
  return { app, kind, it, arr: s, title, files, episodes, season: kind === 'series' ? null : season };
}
const fixJobs = () => (store.fixJobs = (store.fixJobs || []).filter((j) => Date.now() - j.at < 7 * 86400000));
function fixJobFor(r) {
  const ids = new Set(r.episodes.map((e) => e.id));
  return fixJobs().find((j) => j.app === r.app && j.arrId === r.arr.id && (r.app === 'radarr' || j.episodeIds.some((x) => ids.has(x))) && (!j.done || Date.now() - j.done < 3600000)) || null;
}
// What the Fix the file sheet is told about a title.
function fixView(r) {
  if (r.notConnected) return { app: r.app, kind: r.kind, title: r.title, connected: false };
  if (r.notIn) return { app: r.app, kind: r.kind, title: r.title, connected: true, notIn: true, episodeMissing: !!r.episodeMissing };
  const size = r.files.reduce((n, f) => n + (Number(f.size) || 0), 0);
  const out = { app: r.app, kind: r.kind, title: r.title, connected: true, arrId: r.arr.id, season: r.season, file: fixFile(r.files[0]), files: r.files.length, size,
    qualities: [...new Set(r.files.map((f) => f.quality?.quality?.name).filter(Boolean))].slice(0, 4), episodes: r.episodes.length, job: null };
  if (r.kind === 'series') {
    const by = new Map();
    for (const e of r.episodes) { const x = by.get(e.seasonNumber) || { n: e.seasonNumber, episodes: 0, files: 0 }; x.episodes++; if (e.episodeFileId > 0) x.files++; by.set(e.seasonNumber, x); }
    out.seasons = [...by.values()].sort((a, b) => (a.n === 0) - (b.n === 0) || a.n - b.n).slice(0, 60);
  }
  const j = fixJobFor(r);
  if (j) out.job = fixJobView(j);
  return out;
}
// The releases the files came from, found in the history by the file's name or by when it was brought in, so they can be marked as failed.
async function fixBlockList(r) {
  const h = fixList(await arrJson(r.app, 'GET', r.app === 'radarr' ? `history/movie?movieId=${r.arr.id}` : `history/series?seriesId=${r.arr.id}${r.season != null ? `&seasonNumber=${r.season}` : ''}`).catch(() => []));
  const out = new Map();
  for (const f of r.files) {
    const name = fixBase(f.relativePath || f.path).toLowerCase(), orig = fixBase(f.originalFilePath).toLowerCase(), scene = fixNorm(f.sceneName), added = Date.parse(f.dateAdded) || 0;
    const epIds = r.app === 'sonarr' ? new Set(r.episodes.filter((e) => e.episodeFileId === f.id).map((e) => e.id)) : null;
    const imports = h.filter((x) => x.eventType === 'downloadFolderImported' && x.downloadId && (!epIds || epIds.has(x.episodeId))).sort((a, b) => (Date.parse(b.date) || 0) - (Date.parse(a.date) || 0));
    const hit = imports.find((x) => { const d = x.data || {}; return (name && fixBase(d.importedPath).toLowerCase() === name) || (orig && fixBase(d.droppedPath).toLowerCase() === orig) || (scene && fixNorm(x.sourceTitle) === scene); })
      || imports.find((x) => added && Math.abs((Date.parse(x.date) || 0) - added) < 15 * 60000);
    if (!hit || out.has(hit.downloadId)) continue;
    const grabs = h.filter((x) => x.eventType === 'grabbed' && x.downloadId === hit.downloadId), grab = grabs.find((x) => !epIds || epIds.has(x.episodeId)) || grabs[0];
    out.set(hit.downloadId, { id: (grab || hit).id, title: String(hit.sourceTitle || grab?.sourceTitle || '').slice(0, 160) });
  }
  return [...out.values()];
}
// Marking a release as failed puts it on the blocklist, so Radarr and Sonarr never pick it again.
async function fixMarkFailed(app, id) {
  try { await arrJson(app, 'POST', `history/failed/${id}`); return true; } catch (e) {
    if (e.arrStatus !== 404 && e.arrStatus !== 405) return false;
    try { await arrJson(app, 'POST', 'history/failed', { body: { id } }); return true; } catch { return false; } // an older version takes the number in the body
  }
}
async function fixRemoveFiles(r) {
  const gone = [], failed = [];
  for (const f of r.files) {
    try { await arrJson(r.app, 'DELETE', `${r.app === 'radarr' ? 'moviefile' : 'episodefile'}/${f.id}`); gone.push(f); } catch (e) { failed.push(e.message); }
  }
  return { gone, failed };
}
// Deleting a file can unmonitor it ("Unmonitor deleted movies/episodes"), and then the new copy would never come by itself.
async function fixMonitor(r, on, episodeIds) {
  if (r.app === 'radarr') {
    const m = await arrJson('radarr', 'GET', `movie/${r.arr.id}`);
    if (m && !!m.monitored !== on) await arrJson('radarr', 'PUT', `movie/${r.arr.id}`, { body: { ...m, monitored: on } });
  } else if (episodeIds.length) await arrJson('sonarr', 'PUT', 'episode/monitor', { body: { episodeIds, monitored: on } });
}
// Emby is told about a file or folder that changed, the way Radarr's and Sonarr's own Emby connection does it.
function fixTellEmby(paths, type) {
  const ups = [...new Set(paths.filter(Boolean).map(String))].slice(0, 40).map((p) => ({ Path: p, UpdateType: type }));
  if (ups.length) emby('POST', '/Library/Media/Updated', { body: { Updates: ups } }).catch((e) => log('Fix the file: could not tell Emby about', ups[0].Path, '-', e.message));
}
const fixReplaced = (r) => r.episodes.filter((e) => r.kind === 'episode' || e.episodeFileId > 0).map((e) => e.id);
function fixNewJob(r, by, userId, extra) {
  const j = { id: crypto.randomBytes(5).toString('hex'), at: Date.now(), by, userId, app: r.app, kind: r.kind, title: r.title, arrId: r.arr.id, season: r.season,
    episodeIds: r.app === 'sonarr' ? fixReplaced(r) : [], oldFiles: r.files.map((f) => f.id), ...extra };
  store.fixJobs = [j, ...fixJobs()].slice(0, 60);
  saveStore();
  return j;
}
const fixCount = (n, one) => `${n} ${one}${n === 1 ? '' : 's'}`;
async function fixReplace(r, by, userId) {
  const blocks = r.files.length ? await fixBlockList(r) : [];
  const { gone, failed } = await fixRemoveFiles(r);
  if (r.files.length && !gone.length) throw httpErr(502, `The file could not be deleted. ${failed[0] || ''}`.trim());
  let blocked = 0;
  for (const b of blocks) if (await fixMarkFailed(r.app, b.id)) blocked++;
  await fixMonitor(r, true, fixReplaced(r)).catch((e) => log('Fix the file: could not monitor', r.title, '-', e.message));
  const cmd = r.app === 'radarr' ? { name: 'MoviesSearch', movieIds: [r.arr.id] } : r.kind === 'season' ? { name: 'SeasonSearch', seriesId: r.arr.id, seasonNumber: r.season } : { name: 'EpisodeSearch', episodeIds: r.episodes.map((e) => e.id) };
  let commandId = 0, searchError = '';
  try { commandId = Number((await arrJson(r.app, 'POST', 'command', { body: cmd }))?.id) || 0; } catch (e) { searchError = e.message; }
  fixTellEmby(gone.map((f) => f.path), 'Deleted');
  const j = fixNewJob(r, by, userId, { how: 'replace', commandId, cmdDone: !commandId, searchError, blocked, blockWanted: blocks.length, removed: gone.length, failedDeletes: failed.length });
  arrNote(by, r.app, `Fix the file, replaced ${r.title}: ${gone.length ? `${fixCount(gone.length, 'file')} deleted, ${blocked ? 'the old copy blocked' : 'the old copy not blocked (no record of it)'}` : 'no file there'}, searching`);
  return j;
}
async function fixPick(r, rel, by, userId) {
  const blocks = r.files.length ? await fixBlockList(r) : [];
  await arrJson(r.app, 'POST', 'release', { body: rel, timeoutMs: 60000 }); // the chosen copy first: if it can't be had, nothing is deleted
  const { gone, failed } = await fixRemoveFiles(r);
  let blocked = 0;
  for (const b of blocks) if (await fixMarkFailed(r.app, b.id)) blocked++;
  await fixMonitor(r, true, fixReplaced(r)).catch((e) => log('Fix the file: could not monitor', r.title, '-', e.message));
  fixTellEmby(gone.map((f) => f.path), 'Deleted');
  const picked = { title: String(rel.title || '').slice(0, 200), quality: rel.quality?.quality?.name || '', size: Number(rel.size) || 0 };
  const j = fixNewJob(r, by, userId, { how: 'pick', picked, cmdDone: true, blocked, blockWanted: blocks.length, removed: gone.length, failedDeletes: failed.length });
  arrNote(by, r.app, `Fix the file, picked ${picked.quality || 'a copy'} for ${r.title}${gone.length ? ` (${fixCount(gone.length, 'old file')} deleted${blocked ? ' and blocked' : ''})` : ''}`);
  return j;
}
async function fixDelete(r, what, noReAdd, by) {
  if (what === 'title') {
    if (r.app === 'radarr') await arrJson('radarr', 'DELETE', `movie/${r.arr.id}?deleteFiles=true&addImportExclusion=${!!noReAdd}`, { timeoutMs: 120000 });
    else await arrJson('sonarr', 'DELETE', `series/${r.arr.id}?deleteFiles=true&addImportListExclusion=${!!noReAdd}`, { timeoutMs: 120000 });
    fixTellEmby([r.arr.path], 'Deleted');
    arrNote(by, r.app, `Fix the file, deleted ${r.title} with its files${noReAdd ? ' (not to be added back by itself)' : ''}`);
    return { ok: true, removed: 'title' };
  }
  if (!r.files.length) throw httpErr(409, 'There is no file to delete.');
  const { gone, failed } = await fixRemoveFiles(r);
  if (!gone.length) throw httpErr(502, `The file could not be deleted. ${failed[0] || ''}`.trim());
  if (noReAdd) await fixMonitor(r, false, r.episodes.map((e) => e.id)).catch((e) => log('Fix the file: could not unmonitor', r.title, '-', e.message));
  fixTellEmby(gone.map((f) => f.path), 'Deleted');
  arrNote(by, r.app, `Fix the file, deleted ${fixCount(gone.length, 'file')} of ${r.title}${noReAdd ? ' (not to be fetched again by itself)' : ''}`);
  return { ok: true, removed: gone.length, failed: failed.length };
}
// The copies the administrator can pick from. The full answers stay here for half an hour, because grabbing one sends it back as it came.
const fixReleaseCache = new Map();
const fixRelKey = (r) => `${r.app}:${r.arr.id}:${r.kind}:${r.season}:${r.episodes.map((e) => e.id).join(',')}`;
async function fixReleases(r) {
  const q = r.app === 'radarr' ? `release?movieId=${r.arr.id}` : r.kind === 'season' ? `release?seriesId=${r.arr.id}&seasonNumber=${r.season}` : `release?episodeId=${r.episodes[0].id}`;
  const list = fixList(await arrJson(r.app, 'GET', q, { timeoutMs: 180000 }));
  fixReleaseCache.set(fixRelKey(r), { at: Date.now(), list });
  if (fixReleaseCache.size > 30) fixReleaseCache.delete(fixReleaseCache.keys().next().value);
  const mine = new Set(r.files.map((f) => fixNorm(f.sceneName)).filter(Boolean));
  const noise = /existing file|upgrade|cutoff/i; // the file there now is deleted first, so these don't count
  return list.slice(0, 80).map((x) => {
    const why = (x.rejections || []).map((t) => String(t && t.reason ? t.reason : t)).filter((t) => t && !noise.test(t)).slice(0, 3);
    return { guid: String(x.guid || ''), title: String(x.title || '').slice(0, 200), quality: x.quality?.quality?.name || '', size: Number(x.size) || 0, age: x.age ?? null, ageHours: x.ageHours ?? null,
      torrent: x.protocol === 'torrent', seeders: x.seeders ?? null, indexer: String(x.indexer || ''), languages: (x.languages || []).map((l) => l && l.name).filter(Boolean).slice(0, 3),
      fullSeason: !!x.fullSeason, why, allowed: x.downloadAllowed !== false, current: mine.has(fixNorm(x.title)) };
  }).sort((a, b) => (a.why.length > 0) - (b.why.length > 0));
}
const fixJobView = (j) => ({ id: j.id, title: j.title, kind: j.kind, app: j.app, how: j.how, at: j.at, by: j.by, removed: j.removed || 0, blocked: j.blocked || 0, blockWanted: j.blockWanted || 0,
  picked: j.picked || null, found: j.found || null, pct: j.pct || 0, left: j.left || '', phase: j.done ? 'done' : j.gaveUp ? 'gaveUp' : j.phase || (j.how === 'pick' ? 'sent' : 'searching'),
  message: j.message || '', got: j.got || 0, total: j.total || 0, done: j.done || 0, newFile: j.newFile || null, searchError: j.searchError || '', error: j.error || '' });
// Where a replacement has got to: searching, found, downloading, being copied in, or in. Read from Radarr or Sonarr each time it is asked
// (at most every few seconds), and every minute by the Guard until the new copy is in.
async function fixStatus(j, force) {
  if (j.done || j.gaveUp || !arrBase(j.app)) return fixJobView(j);
  if (!force && j.checked && Date.now() - j.checked < 4000) return fixJobView(j);
  j.checked = Date.now();
  const app = j.app, when = (x) => Date.parse(x.date) || 0;
  try {
    const [have, q, h] = await Promise.all([
      arrJson(app, 'GET', app === 'radarr' ? `moviefile?movieId=${j.arrId}` : `episode?seriesId=${j.arrId}&seasonNumber=${j.season}`),
      arrJson(app, 'GET', app === 'radarr' ? `queue/details?movieId=${j.arrId}` : `queue/details?seriesId=${j.arrId}`).catch(() => []),
      arrJson(app, 'GET', app === 'radarr' ? `history/movie?movieId=${j.arrId}` : `history/series?seriesId=${j.arrId}&seasonNumber=${j.season}`).catch(() => []),
    ]);
    let newIds = [], total = 1;
    if (app === 'radarr') newIds = fixList(have).filter((f) => !j.oldFiles.includes(f.id)).map((f) => f.id);
    else {
      const mine = fixList(have).filter((e) => j.episodeIds.includes(e.id));
      total = mine.length || j.episodeIds.length;
      newIds = [...new Set(mine.filter((e) => e.episodeFileId > 0 && !j.oldFiles.includes(e.episodeFileId)).map((e) => e.episodeFileId))];
      j.got = mine.filter((e) => e.episodeFileId > 0 && !j.oldFiles.includes(e.episodeFileId)).length;
    }
    j.total = total;
    const grabs = fixList(h).filter((x) => x.eventType === 'grabbed' && when(x) >= j.at - 60000 && (app === 'radarr' || j.episodeIds.includes(x.episodeId))).sort((a, b) => when(b) - when(a));
    if (grabs[0]) j.found = { ...(j.found || {}), title: String(grabs[0].sourceTitle || '').slice(0, 200), quality: grabs[0].quality?.quality?.name || '' };
    const items = fixList(q).filter((x) => (app === 'radarr' ? x.movieId === j.arrId : j.episodeIds.includes(x.episodeId)));
    j.message = '';
    if (newIds.length && (app === 'radarr' || j.got >= total)) {
      j.done = Date.now();
      let nf = null;
      try { nf = app === 'radarr' ? fixList(have).find((f) => f.id === newIds[0]) : await arrJson(app, 'GET', `episodefile/${newIds[0]}`); } catch { nf = null; }
      j.newFile = fixFile(nf);
      if (app === 'sonarr' && newIds.length > 1) {
        const all = fixList(await arrJson(app, 'GET', `episodefile?seriesId=${j.arrId}`).catch(() => []));
        fixTellEmby(all.filter((f) => newIds.includes(f.id)).map((f) => f.path), 'Created');
      } else if (nf) fixTellEmby([nf.path], 'Created');
      if (j.userId) {
        const id = `fix:${j.id}`, now = Date.now();
        const note = { level: 'info', title: `${j.title} is back`, text: `It has a new file${j.newFile?.quality ? ` (${j.newFile.quality})` : ''}. Customers can watch it again.` };
        store.reportNotes = [{ id, userId: j.userId, at: now, ...note }, ...(store.reportNotes || []).filter((n) => n.id !== id && now - n.at < 14 * 86400000)].slice(0, 400);
      }
      saveStore();
    } else if (items.length) {
      const byDl = new Map();
      for (const x of items) byDl.set(x.downloadId || x.id, x);
      const dl = [...byDl.values()], x0 = dl[0];
      const size = dl.reduce((n, x) => n + (Number(x.size) || 0), 0), left = dl.reduce((n, x) => n + (Number(x.sizeleft) || 0), 0);
      j.found = { title: String(j.found?.title || x0.title || '').slice(0, 200), quality: j.found?.quality || x0.quality?.quality?.name || '', size };
      j.pct = size ? Math.max(0, Math.min(100, Math.round(((size - left) / size) * 100))) : 0;
      j.left = String(x0.timeleft || '').slice(0, 20);
      const state = String(x0.trackedDownloadState || '').toLowerCase(), health = String(x0.trackedDownloadStatus || '').toLowerCase();
      const said = [...new Set([].concat(...(x0.statusMessages || []).map((m) => m.messages || [m.title])).concat(x0.errorMessage || []).map(String).filter(Boolean))].join(' ').slice(0, 300);
      if (health === 'warning' || health === 'error' || /blocked|failed/.test(state)) { j.phase = 'problem'; j.message = said || `${ARR_NAME[app]} shows a problem with this download. Open Content Manager, Activity to see it.`; }
      else j.phase = /import/.test(state) || String(x0.status || '').toLowerCase() === 'completed' ? 'importing' : 'downloading';
    } else if (j.found || j.how === 'pick') j.phase = 'sent'; // sent to the download program, not in its list yet
    else {
      if (!j.cmdDone) {
        const c = await arrJson(app, 'GET', `command/${j.commandId}`).catch(() => null);
        if (!c || /completed|failed|aborted|cancelled|orphaned/i.test(String(c.status || ''))) j.cmdDone = Date.now();
      }
      j.phase = j.cmdDone && Date.now() - j.cmdDone > 20000 ? 'waiting' : 'searching'; // a grab shows up a few seconds after the search ends
    }
    j.error = '';
  } catch (e) { j.error = e.message; }
  return fixJobView(j);
}
let fixBusy = false;
async function fixTick() {
  if (fixBusy) return;
  fixBusy = true;
  try {
    for (const j of fixJobs()) {
      if (j.done || j.gaveUp) continue;
      if (Date.now() - j.at > FIX_WATCH_MS) { j.gaveUp = Date.now(); saveStore(); continue; }
      if (j.checked && Date.now() - j.checked < 50000) continue;
      await fixStatus(j, true);
    }
  } finally { fixBusy = false; }
}
setInterval(() => fixTick().catch(() => {}), 60000).unref?.();

const DEFAULT_REPORT_BODY = '{"channel":"{{channel}}","channelId":"{{channelId}}","reason":"{{reason}}","note":"{{note}}","device":"{{device}}","time":"{{time}}"}';
const publicProvider = () => ({
  enabled: !!provider.enabled, url: provider.url, method: provider.method, keyIn: provider.keyIn, keyName: provider.keyName,
  body: provider.body, keySet: !!provider.key, keyLast4: provider.key ? provider.key.slice(-4) : '', updated: provider.updated,
  mode: provider.mode === 'login' ? 'login' : 'api', site: provider.site, loginUser: provider.loginUser, loginSet: !!provider.loginPass, // the password itself never leaves this PC
  autoRequests: provider.autoRequests !== false, // channel requests go to the provider by themselves unless switched off (guard 1.95.0)
  fuse: provider.fuse ? { at: provider.fuse.at, why: provider.fuse.why } : null, // automatic sending stopped itself (guard 1.96.0)
  ready: providerSet(), // a key or a login is saved, so a report can be sent by hand even with automatic sending off
  defaultBody: DEFAULT_REPORT_BODY,
});
// Fills {{channel}}, {{reason}} … into a template; asJson escapes for a JSON string, asUrl for a web address.
function fillTemplate(tpl, values, mode) {
  return String(tpl).replace(/\{\{(\w+)\}\}/g, (_, k) => {
    const v = String(values[k] ?? '');
    return mode === 'url' ? encodeURIComponent(v) : JSON.stringify(v).slice(1, -1);
  });
}
// ---------- Reports through the provider's Report Center login (guard 1.92.0) ----------
// For a provider that gives a web login to its Report Center instead of an API key. The guard signs in with that username and password
// (kept only in data/provider.json), finds the channel there by name, and files the report the way the site's own page does:
// POST /api/auth/login, GET /api/channels?search=, POST /api/fix-requests. The sign-in is reused for 20 hours.
const RC_ISSUE = { Buffering: 'buffering', 'No picture': 'black_screen', 'No sound': 'audio_issue', 'Wrong channel': 'wrong_content', 'Channel is down': 'not_working', Other: 'other' };
const rcNorm = (v) => String(v || '').toLowerCase().replace(/[^a-z0-9]+/g, '');
let rcSession = { token: '', until: 0, site: '', user: '' };
// After the Report Center refuses the sign-in, the Guard stops signing in by itself (status checks, automatic reports and requests) for
// six hours, or until the owner saves the settings, presses Test or Check now, or sends something by hand. Before, a refused or banned
// login was tried again at every check, up to about 190 times a day. (guard 1.97.1)
const rcQuiet = { until: 0, why: '' };
const rcQuietNow = () => rcQuiet.until > Date.now();
const rcWake = () => { rcQuiet.until = 0; rcQuiet.why = ''; };
const rcSite = () => String(provider.site || '').trim().replace(/\/+$/, '');
const rcScrub = (t) => { let o = String(t || ''); for (const secret of [provider.loginPass, rcSession.token]) if (secret) o = o.split(secret).join('***'); return o.slice(0, 200); };
async function rcCall(method, path, body, token) {
  const r = await plainRequest(rcSite() + '/api' + path, { method, body, headers: token ? { Authorization: `Bearer ${token}` } : {}, timeoutMs: 12000 });
  let data = {}; try { data = JSON.parse(r.text); } catch { /* not JSON */ }
  return { status: r.status, data, error: r.error || (data && data.error) || '' };
}
async function rcLogin(force) {
  if (!force && rcSession.token && rcSession.until > Date.now() && rcSession.site === rcSite() && rcSession.user === provider.loginUser) return { ok: true, token: rcSession.token };
  if (!/^https:\/\//i.test(rcSite())) return { ok: false, status: 0, text: 'The Report Center address must start with https://.' };
  if (!provider.loginUser || !provider.loginPass) return { ok: false, status: 0, text: 'The Report Center username or password is not set.' };
  const r = await rcCall('POST', '/auth/login', { username: provider.loginUser, password: provider.loginPass });
  if (r.status === 401 || r.status === 403) { rcQuiet.until = Date.now() + 6 * 3600000; rcQuiet.why = 'The Report Center did not accept the username and password.'; }
  if (r.status !== 200 || !r.data.token) { rcSession = { token: '', until: 0, site: '', user: '' }; return { ok: false, status: r.status, text: r.status === 401 || r.status === 403 ? 'The Report Center did not accept the username and password.' : rcScrub(r.error || `The Report Center answered ${r.status || 'nothing'}`) }; }
  rcSession = { token: String(r.data.token), until: Date.now() + 20 * 3600000, site: rcSite(), user: provider.loginUser };
  return { ok: true, token: rcSession.token };
}
// One call with the saved sign-in; signed in again once if the site says it has run out.
async function rcAuthed(method, path, body) {
  let s = await rcLogin(false); if (!s.ok) return { fail: s };
  let r = await rcCall(method, path, body, s.token);
  if (r.status === 401) { s = await rcLogin(true); if (!s.ok) return { fail: s }; r = await rcCall(method, path, body, s.token); }
  return r;
}
function rcPick(list, name, channelId) {
  const want = rcNorm(name), bare = rcNorm(String(name).replace(/^[^:|]{1,6}[:|]\s*/, '')); // "US: ABC HD" also matches "ABC HD"
  const arr = Array.isArray(list) ? list : [];
  return arr.find((c) => rcNorm(c.name) === want) || (channelId ? arr.find((c) => String(c.id) === String(channelId) || String(c.stream_id) === String(channelId)) : null)
    || arr.find((c) => bare && rcNorm(String(c.name).replace(/^[^:|]{1,6}[:|]\s*/, '')) === bare) || null;
}
async function sendViaLogin(values) {
  try {
    const name = String(values.channel || '').trim();
    let found = null;
    for (const term of [...new Set([name, name.replace(/^[^:|]{1,6}[:|]\s*/, '')])].filter((t) => t.length >= 2)) {
      const r = await rcAuthed('GET', '/channels?search=' + encodeURIComponent(term.slice(0, 80)));
      if (r.fail) return r.fail;
      if (r.status !== 200) return { ok: false, status: r.status, text: rcScrub(r.error || `The Report Center answered ${r.status}`) };
      found = rcPick(r.data.channels, name, values.channelId);
      if (found) break;
    }
    if (!found) return { ok: false, status: 0, text: `"${name.slice(0, 60)}" was not found in the Report Center's channel list, so it could not be reported there.` };
    const note = String(values.note || '').trim();
    const description = [note, 'Reported from the Aurora app' + (values.device ? ` (${String(values.device).slice(0, 60)})` : '') + '.'].filter(Boolean).join(' ').slice(0, 400);
    const r = await rcAuthed('POST', '/fix-requests', { request_type: 'channel', content_id: found.id, content_name: found.name, category_name: found.category_name || '', issue_type: RC_ISSUE[values.reason] || 'other', description, source: 'web' });
    if (r.fail) return r.fail;
    if (r.status < 200 || r.status >= 300) return { ok: false, status: r.status, text: rcScrub(r.error || `The Report Center answered ${r.status}`) };
    const d = r.data || {};
    return { ok: true, status: r.status, text: d.already_reported ? 'Already reported there.' : 'Reported.', rcName: found.name, rcId: Number(d.id || d.request_id || (d.request && d.request.id)) || 0 };
  } catch (e) { return { ok: false, status: 0, text: rcScrub(e.message) }; }
}
// The Test button: signs in and reads this login's own reports. Nothing is filed.
async function testLogin() {
  rcSession.until = 0;
  const r = await rcAuthed('GET', '/fix-requests/mine');
  if (r.fail) return r.fail;
  if (r.status !== 200) return { ok: false, status: r.status, text: rcScrub(r.error || `The Report Center answered ${r.status}`) };
  const n = (r.data.requests || []).length, block = r.data.report_block;
  return { ok: !block, status: 200, text: block ? 'Signed in, but the Report Center has paused reports from this login: ' + rcScrub(typeof block === 'string' ? block : (block.message || block.reason || 'see the site')) : `Signed in as ${provider.loginUser}. ${n} ${n === 1 ? 'report' : 'reports'} on this login so far. No test report was sent.` };
}
// ---------- Report status tracking (guard 1.94.0) ----------
// The Report Center keeps a status on every report (Received, Working on it, Fixed ...) and often a short answer. The guard reads this login's
// own list every ten minutes while any report is still open, notes the status on the kept report, and tells the customer who reported it.
const RC_STATUS = { open: 'Received', in_progress: 'Working on it', resolved: 'Fixed', wont_fix: "Can't fix", duplicate: 'Already reported', unavailable: 'Not available', no_issue: 'Working for us', needs_info: 'Need more info' };
const RC_OPEN = ['open', 'in_progress', 'needs_info'];
const rcTrack = { at: 0, busy: false, error: '' };
const rcWhen = (v) => { const s = String(v || '').trim(), t = Date.parse(/[zZ]$|[+-]\d\d:?\d\d$/.test(s) ? s : s.replace(' ', 'T') + 'Z'); return Number.isFinite(t) ? t : 0; };
const rcBare = (v) => rcNorm(String(v || '').replace(/^[^:|]{1,6}[:|]\s*/, ''));
function reportNoteText(e) {
  const ch = e.rcName || e.channel;
  if (e.status === 'resolved') return { level: 'info', title: `Fixed: ${ch}`, text: e.reply || 'The channel you reported has been fixed. Back out of it and open it again.' };
  if (e.status === 'no_issue') return { level: 'info', title: `Checked: ${ch}`, text: e.reply || 'The channel you reported was tested and is playing. Back out of it and open it again.' };
  return { level: 'warn', title: `Update on ${ch}: ${e.statusLabel || e.status}`, text: e.reply || 'This is the answer to the problem you reported.' };
}
async function trackReports(force, byOwner) {
  if (provider.mode !== 'login' || !providerSet() || rcTrack.busy) return;
  if (byOwner) rcWake(); else if (rcQuietNow()) return;
  const now = Date.now(), list = store.reports || [];
  const watching = list.filter((x) => x.forwarded === 'sent' && now - x.at < 14 * 86400000 && (!x.status || RC_OPEN.includes(x.status)));
  if (!watching.length || (!force && now - rcTrack.at < 5 * 60000)) return;
  rcTrack.busy = true; rcTrack.at = now;
  try {
    const r = await rcAuthed('GET', '/fix-requests/mine');
    if (r.fail || r.status !== 200) { rcTrack.error = rcScrub(r.fail ? r.fail.text : (r.error || `The Report Center answered ${r.status}`)); return; }
    rcTrack.error = '';
    // The provider has paused reports from this login: stop sending anything by itself and tell the owner.
    const block = r.data.report_block;
    if (block) fuseTrip('The Report Center has paused reports from this login' + (typeof block === 'string' ? ': ' + rcScrub(block) : block.message || block.reason ? ': ' + rcScrub(block.message || block.reason) : '.'));
    const theirs = (Array.isArray(r.data.requests) ? r.data.requests : []).filter((q) => q && q.status);
    let changed = false;
    for (const e of watching) {
      const names = [rcNorm(e.rcName || e.channel), rcBare(e.rcName || e.channel)].filter(Boolean);
      const near = (q) => Math.abs(rcWhen(q.created_at) - e.at);
      const m = (e.rcId && theirs.find((q) => q.id === e.rcId))
        || theirs.filter((q) => (names.includes(rcNorm(q.content_name)) || names.includes(rcBare(q.content_name))) && near(q) < 7 * 86400000).sort((a, b) => near(a) - near(b))[0];
      if (!m) continue;
      const status = String(m.status).slice(0, 30), reply = cleanText(m.customer_reply, 300);
      if (e.status === status && (e.reply || '') === reply) continue;
      // "Fixed" or "working for us": the server tests it again (1.102.0: also after "working for us"), which also takes the message down or keeps it.
      if ((status === 'resolved' || status === 'no_issue') && e.status !== status && checksOn()) { e.recheck = { state: 'queued', next: now + 60000, tries: 0 }; e.stillBroken = false; }
      e.status = status; e.statusLabel = cleanText(m.status_label || RC_STATUS[status] || status.replace(/_/g, ' '), 40); e.reply = reply; e.statusAt = now;
      if (Number(m.id)) e.rcId = Number(m.id);
      if (!e.rcName) e.rcName = cleanText(m.content_name, 120);
      changed = true;
      // The customer who reported it by hand hears the answer once, in the bell. Automatic reports tell nobody.
      if (!RC_OPEN.includes(status) && e.userId && !e.auto && !e.told) {
        e.told = true;
        const id = `${e.userId}:${e.rcId || e.at}`;
        store.reportNotes = (store.reportNotes || []).filter((n) => n.id !== id && now - n.at < 14 * 86400000);
        store.reportNotes.unshift({ id, userId: e.userId, at: now, ...reportNoteText(e) });
        store.reportNotes = store.reportNotes.slice(0, 400);
      }
    }
    if (changed) { saveStore(); fuseCheckFalse(); }
  } catch (e) { rcTrack.error = rcScrub(e.message); } finally { rcTrack.busy = false; }
}
const providerSet = () => !!(provider.mode === 'login' ? provider.loginUser && provider.loginPass && provider.site : provider.url && provider.key);
// "enabled" means customers' reports go to the provider by themselves. Off, they are kept and the admin sends the ones they choose.
const providerReady = () => !!(provider.enabled && providerSet());
// ---------- The safety stop on automatic sending (guard 1.96.0) ----------
// Everything that goes to the provider without the owner pressing a button passes through here. The same channel goes at most once in six
// hours. Two in ten minutes with a third following, six in a day, or two answers of "working for us" in a day mean the reports are not to be trusted:
// automatic sending stops itself, the owner is told, and it stays stopped until they turn it back on in Admin. Reports are still kept.
const FUSE_BURST = 2, FUSE_BURST_MS = 10 * 60000, FUSE_DAY = 6, FUSE_SAME_MS = 6 * 3600000, FUSE_FALSE = 2;
const fuseLog = { sent: [], chans: new Map() };
function fuseTrip(why) {
  if (provider.fuse) return;
  provider.fuse = { at: Date.now(), why: String(why).slice(0, 200) };
  try { saveProvider(); } catch { /* still stopped in memory */ }
  log('Automatic sending to the provider stopped itself:', why);
  queueAlert(`Automatic reports to the TV provider stopped themselves: ${why} Nothing more is sent until you turn it back on in Admin → Channel reports.`);
}
// May this automatic send go? { ok } or { ok: false, why } (why is shown on the kept report).
function fuseGate(channel) {
  if (provider.fuse) return { ok: false, why: 'the safety stop is on' };
  if (rcQuietNow() && provider.mode === 'login') return { ok: false, why: 'the Report Center refused the sign-in; nothing is sent by itself for a while' };
  const now = Date.now(), key = rcNorm(channel);
  fuseLog.sent = fuseLog.sent.filter((t) => now - t < 86400000);
  if (key && now - (fuseLog.chans.get(key) || 0) < FUSE_SAME_MS) return { ok: false, why: 'this channel was already sent in the last 6 hours' };
  if (fuseLog.sent.filter((t) => now - t < FUSE_BURST_MS).length >= FUSE_BURST) { fuseTrip(`${FUSE_BURST} reports went out within 10 minutes and another one followed.`); return { ok: false, why: 'the safety stop is on' }; }
  if (fuseLog.sent.length >= FUSE_DAY) { fuseTrip(`${FUSE_DAY} reports went out in one day.`); return { ok: false, why: 'the safety stop is on' }; }
  fuseLog.sent.push(now);
  if (key) { fuseLog.chans.set(key, now); if (fuseLog.chans.size > 800) fuseLog.chans.delete(fuseLog.chans.keys().next().value); }
  return { ok: true };
}
// The provider keeps answering "working for us": the reports are false alarms.
function fuseCheckFalse() {
  if (provider.fuse || !provider.enabled) return;
  const since = Math.max(Date.now() - 86400000, provider.fuseResetAt || 0);
  const n = (store.reports || []).filter((x) => x.status === 'no_issue' && x.at > since && x.user !== 'Admin' && !x.byHand).length;
  if (n >= FUSE_FALSE) fuseTrip(`the provider tested ${n} reported channels in a day and they were working.`);
}
// The first start on 1.96.0 switches automatic sending off once: the provider was flooded with false reports, so it only comes back
// when the owner ticks the box again knowing the new rules.
function fuseFirstRun() {
  if (provider.fuseSeen) return;
  provider.fuseSeen = true;
  if (provider.enabled) { provider.enabled = false; provider.fuse = { at: Date.now(), why: 'Automatic sending was switched off by this update because the TV provider was getting false reports.' }; log('Automatic sending to the provider was switched off by the update to 1.96.0'); }
  try { saveProvider(); } catch { /* next save */ }
}
function fuseReset() { provider.fuse = null; provider.fuseResetAt = Date.now(); provider.enabled = true; fuseLog.sent = []; saveProvider(); }

// ---------- Channel checks from the server, in VLC (guard 1.100.0) ----------
// Before a channel problem is believed, the server plays the channel itself in VLC (installed on this PC), away from any customer's home
// internet: does it connect, does a picture and sound decode, does it keep coming. Twice, 2 minutes apart, both must fail for "Confirmed".
// The result is kept on the report for Admin -> Channel reports. Nothing goes to the provider because of it: the owner presses Send to
// provider (the test readings go with the report). Only if automatic sending is switched on do confirmed reports go by themselves.
// One test at a time, at most 20 an hour, 15 seconds each; a provider that refuses the extra connection puts the test off (not a failure).
// auto: a channel that won't play for autoUsers customers' apps is tested by itself (1.102.0); notice: the message on a confirmed broken channel.
const CHECK_DEFAULTS = { on: true, seconds: 15, twice: true, tell: true, vlcPath: '', auto: true, autoUsers: 1, notice: true };
const checkCfg = () => ({ ...CHECK_DEFAULTS, ...(store.checkCfg || {}) });
const CHECK_FAIL = ['down', 'no_picture', 'no_sound', 'buffering'];
const CHECK_REASON = { down: 'Channel is down', no_picture: 'No picture', no_sound: 'No sound', buffering: 'Buffering' };
const CHECK_WORDS = { down: 'the channel is down', no_picture: 'no picture', no_sound: 'no sound', buffering: 'it keeps stopping', plays: 'it plays' };
const CHECK_UNTESTABLE = ['Wrong channel'];
const VLC_PATHS = process.platform === 'win32'
  ? [...new Set([process.env.ProgramFiles, process.env['ProgramFiles(x86)'], process.env.ProgramW6432, 'C:\\Program Files', 'C:\\Program Files (x86)'].filter(Boolean))].map((d) => path.join(d, 'VideoLAN', 'VLC', 'vlc.exe'))
  : process.platform === 'darwin' ? ['/Applications/VLC.app/Contents/MacOS/VLC'] : ['/usr/bin/cvlc', '/usr/bin/vlc', '/usr/local/bin/cvlc', '/usr/local/bin/vlc', '/snap/bin/vlc'];
let vlcInfo = { at: 0, path: '', version: '', error: '' };
// What the owner typed: vlc.exe itself or its folder, with or without quotes (1.100.1: the folder was taken for the file).
function vlcCandidates(own) {
  const o = String(own || '').replace(/^["'\s]+|["'\s]+$/g, '').replace(/[\\/]+$/, '');
  if (!o) return [];
  const exe = process.platform === 'win32' ? 'vlc.exe' : 'vlc';
  // On Windows a folder is often called VLC itself: only a name ending in .exe is the program. Elsewhere the program is vlc or cvlc.
  const isProgram = process.platform === 'win32' ? /\.exe$/i.test(o) : /(^|\/)c?vlc$/.test(o);
  return isProgram ? [o] : [path.join(o, exe), o];
}
// Where the VLC installer says it put VLC (Windows keeps it in the registry), for an install outside Program Files.
async function vlcFromRegistry() {
  if (process.platform !== 'win32') return [];
  const { execFile } = require('child_process');
  const keys = ['HKLM\\SOFTWARE\\VideoLAN\\VLC', 'HKLM\\SOFTWARE\\WOW6432Node\\VideoLAN\\VLC', 'HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\vlc.exe'];
  const out = [];
  for (const k of keys) {
    const text = await new Promise((resolve) => execFile('reg.exe', ['query', k], { timeout: 6000, windowsHide: true }, (err, o) => resolve(err ? '' : String(o || ''))));
    for (const line of text.split(/\r?\n/)) {
      const m = line.match(/REG_(?:EXPAND_)?SZ\s+(.+?)\s*$/i);
      if (!m) continue;
      const v = m[1].replace(/%([^%]+)%/g, (all, name) => process.env[name] || all).replace(/^"|"$/g, '');
      if (/^[a-z]:\\/i.test(v)) out.push(...vlcCandidates(v));
    }
  }
  return out;
}
async function findVlc(force) {
  if (!force && vlcInfo.at && Date.now() - vlcInfo.at < 10 * 60000) return vlcInfo;
  const own = String(checkCfg().vlcPath || cfg.vlcPath || '').trim();
  const list = [...new Set(own ? vlcCandidates(own) : [...VLC_PATHS, ...await vlcFromRegistry().catch(() => [])])];
  const refused = [];
  const found = list.find((f) => { try { return fs.statSync(f).isFile(); } catch (e) { if (e.code === 'EACCES' || e.code === 'EPERM') refused.push(f); return false; } }) || '';
  const looked = list.filter((f) => /vlc(\.exe)?$/i.test(f));
  const info = { at: Date.now(), path: found, version: '', looked,
    error: found ? '' : refused.length ? `VLC is at ${refused[0]}, but Aurora Guard is not allowed to open it (${process.platform === 'win32' ? 'check the folder\'s Security settings' : 'check its permissions'}).`
      : own ? `There is no vlc.exe at ${own}. Type the full address of vlc.exe, like C:\\Program Files\\VideoLAN\\VLC\\vlc.exe, or leave the box empty.`
        : `VLC was not found on this PC. Looked in: ${looked.join(', ') || 'nowhere'}. Install it from videolan.org (free), or type where vlc.exe is below.` };
  if (found) {
    const { execFile } = require('child_process');
    info.version = await new Promise((resolve) => {
      if (process.platform === 'win32') {
        execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `(Get-Item -LiteralPath '${found.replace(/'/g, "''")}').VersionInfo.ProductVersion`], { timeout: 10000, windowsHide: true },
          (err, out) => resolve(err ? '' : String(out || '').trim().slice(0, 30)));
      } else execFile(found, ['--version'], { timeout: 10000 }, (err, out) => { const m = String(out || '').match(/(\d+\.\d+\.\d+)/); resolve(m ? m[1] : ''); });
    });
  }
  vlcInfo = info;
  return info;
}
// The channel's address, from the provider's list (the same one the website's fix list reads) or the owner's own channels.
async function checkTarget(e) {
  const c = await mainProviderConfig();
  const ua = String(c.userAgent || '');
  const id = String(e.channelId || ''), want = rcNorm(e.channel);
  const own = chanStore();
  const mine = (own.items || []).find((i) => i.url && ((id && i.id === id) || (want && rcNorm(i.name) === want)));
  if (mine) return { name: mine.name, url: mine.url, ua };
  const list = await providerChannels('main');
  // A channel the owner renamed (Admin -> Channels) is reported by its new name; a channel with a stream of the owner's plays that one.
  const edits = own.edits || {};
  const editOf = (key) => edits['k' + key] || null;
  const renamed = want ? list.find((x) => { const ed = editOf(x.key); return ed && ed.name && rcNorm(ed.name) === want; }) : null;
  const ch = (id && list.find((x) => x.key === id)) || renamed || (id && list.find((x) => x.num && x.num === id && rcNorm(x.name) === want))
    || (want && list.find((x) => rcNorm(x.name) === want)) || (id && list.find((x) => x.num && x.num === id)) || null;
  if (!ch) return null;
  const ed = editOf(ch.key);
  let url = ed && ed.url ? ed.url : ch.url;
  if (c.type === 'xtream' && !(ed && ed.url) && c.format !== 'hls') url = url.replace(/\.m3u8$/, '.ts'); // the plain stream, as the apps play it
  return { name: ch.name, url, ua };
}
// The provider's first answer to the stream's address: connected, refused, or not found.
function streamProbe(address, ua, hops = 0) {
  return new Promise((resolve) => {
    let u;
    try { u = new URL(address); } catch { return resolve({ status: 0, error: 'not a valid address' }); }
    const lib = u.protocol === 'https:' ? https : http;
    let req;
    try {
      req = lib.get(u, { headers: { 'User-Agent': ua || 'VLC/3.0.21 LibVLC/3.0.21', Accept: '*/*' }, timeout: 10000 }, (r) => {
        const st = r.statusCode, loc = r.headers.location;
        r.destroy();
        if (st >= 300 && st < 400 && loc && hops < 4) { let next; try { next = new URL(loc, u).toString(); } catch { return resolve({ status: st }); } return resolve(streamProbe(next, ua, hops + 1)); }
        resolve({ status: st });
      });
    } catch (e) { return resolve({ status: 0, error: String(e.message).slice(0, 120) }); }
    req.on('timeout', () => req.destroy(new Error('no answer in 10 seconds')));
    req.on('error', (e) => resolve({ status: 0, error: String(e.message).slice(0, 120) }));
  });
}
// 1.102.3: one connection to the provider per test. Before, a quick check opened the stream and VLC opened it again: two connections
// for every test (the provider counted them). Now the Guard opens it once, reads the answer (refused, not found, busy) from that, and
// lets VLC play what comes on that same connection through a little server on this PC only. A playlist (.m3u8) is still opened by VLC
// itself (its pieces are separate addresses), after the same check.
function streamOpen(address, ua, hops = 0) {
  return new Promise((resolve) => {
    let u;
    try { u = new URL(address); } catch { return resolve({ status: 0, error: 'not a valid address' }); }
    const lib = u.protocol === 'https:' ? https : http;
    let req;
    try {
      req = lib.get(u, { headers: { 'User-Agent': ua || 'VLC/3.0.21 LibVLC/3.0.21', Accept: '*/*' }, timeout: 10000 }, (r) => {
        const st = r.statusCode, loc = r.headers.location;
        if (st >= 300 && st < 400 && loc && hops < 4) { r.destroy(); let next; try { next = new URL(loc, u).toString(); } catch { return resolve({ status: st }); } return resolve(streamOpen(next, ua, hops + 1)); }
        if (st !== 200) { r.destroy(); return resolve({ status: st }); }
        req.setTimeout(0);
        resolve({ status: st, res: r, type: String(r.headers['content-type'] || ''), close: () => { try { r.destroy(); req.destroy(); } catch { /* gone */ } } });
      });
    } catch (e) { return resolve({ status: 0, error: String(e.message).slice(0, 120) }); }
    req.on('timeout', () => req.destroy(new Error('no answer in 10 seconds')));
    req.on('error', (e) => resolve({ status: 0, error: String(e.message).slice(0, 120) }));
  });
}
// Hands the one open stream to VLC at http://127.0.0.1:<port>/ (this PC only, one reader).
async function streamRelay(open) {
  const port = await freePort();
  let served = false;
  const sv = http.createServer((q, s) => {
    if (served || q.socket.remoteAddress !== '127.0.0.1' && q.socket.remoteAddress !== '::ffff:127.0.0.1') { s.writeHead(503); return s.end(); }
    served = true;
    s.writeHead(200, { 'Content-Type': open.type && !/html|json/i.test(open.type) ? open.type : 'video/mp2t' });
    open.res.pipe(s);
    open.res.on('error', () => { try { s.end(); } catch { /* gone */ } });
  });
  await new Promise((resolve, reject) => { sv.once('error', reject); sv.listen(port, '127.0.0.1', resolve); });
  return { url: `http://127.0.0.1:${port}/stream`, close: () => { try { sv.close(); } catch { /* gone */ } open.close(); } };
}
function freePort() {
  return new Promise((resolve, reject) => { const sv = net.createServer(); sv.unref(); sv.on('error', reject); sv.listen(0, '127.0.0.1', () => { const port = sv.address().port; sv.close(() => resolve(port)); }); });
}
// Plays the address in VLC (no window, no sound) for `seconds` once data arrives, and reads VLC's own counters through its web interface.
async function vlcPlay(vlcPath, address, ua, seconds) {
  const { spawn } = require('child_process');
  const port = await freePort(), pass = crypto.randomBytes(9).toString('hex');
  const args = ['-I', 'dummy', ...(process.platform === 'win32' ? ['--dummy-quiet'] : []), '--extraintf', 'http', '--http-host', '127.0.0.1', '--http-port', String(port), '--http-password', pass,
    '--vout', 'dummy', '--aout', 'dummy', '--no-video-title-show', '--network-caching', '3000', '--play-and-exit', '--run-time', String(seconds + 15), address,
    ...(ua ? [':http-user-agent=' + ua] : [])]; // an option of this stream only (an unknown one would not stop VLC)
  let child, exited = false, code = null, spawnError = '';
  try { child = spawn(vlcPath, args, { windowsHide: true, stdio: 'ignore' }); } catch (e) { return { error: `VLC could not be started: ${String(e.message).slice(0, 120)}` }; }
  child.on('exit', (c) => { exited = true; code = c; });
  child.on('error', (e) => { exited = true; spawnError = String(e.message).slice(0, 120); });
  const auth = 'Basic ' + Buffer.from(':' + pass).toString('base64');
  const readStatus = async () => { const r = await plainRequest(`http://127.0.0.1:${port}/requests/status.json`, { headers: { Authorization: auth }, timeoutMs: 2500 }); if (r.status !== 200) return null; try { return JSON.parse(r.text); } catch { return null; } };
  const t0 = Date.now(), samples = [], vSamples = [], aSamples = [];
  let up = false, last = null, started = 0;
  try {
    while (Date.now() - t0 < (seconds + 12) * 1000 && !exited) {
      await new Promise((r) => setTimeout(r, 1000));
      const st = await readStatus();
      if (!st) { if (!up && Date.now() - t0 > 12000) break; continue; }
      up = true; last = st;
      const n = st.stats || {}, bytes = Math.max(Number(n.readbytes) || 0, Number(n.demuxreadbytes) || 0);
      if (!started && bytes > 0) started = Date.now();
      if (started) { samples.push(bytes); vSamples.push(Number(n.decodedvideo) || 0); aSamples.push(Number(n.decodedaudio) || 0); }
      if (started && Date.now() - started >= seconds * 1000) break;
    }
  } finally { try { child.kill(); } catch { /* already gone */ } }
  if (spawnError) return { error: `VLC could not be started: ${spawnError}` };
  if (!up) return exited && code ? { error: `VLC stopped at once (code ${code}). Check that the address of vlc.exe is right.` } : exited ? { quit: true } : { error: "VLC's web interface did not answer, so the test could not read what VLC played." };
  const n = last.stats || {}, cat = (last.information && last.information.category) || {};
  const streams = Object.entries(cat).filter(([k]) => k !== 'meta').map(([, v]) => v || {});
  const typeOf = (v) => String(v.Type || v.type || Object.values(v).find((x) => /^(video|audio)$/i.test(String(x))) || '');
  const pick = (re) => streams.find((v) => re.test(typeOf(v)));
  const vs = pick(/video/i), as = pick(/audio/i);
  const codec = (v) => (v ? String(v.Codec || v.codec || '').replace(/\s*\([^)]*\)\s*$/, '').slice(0, 40) : '');
  const res = vs ? String(vs.Video_resolution || vs['Video resolution'] || vs.Resolution || vs['Buffer dimensions'] || '').slice(0, 20) : '';
  // A stall is a second in which no new picture (or, for a radio channel, sound) was played, counted once playing has begun: the data itself
  // arrives in uneven bursts, so it can't tell a stall from a full buffer.
  const dec = vs ? vSamples : aSamples, first = dec.findIndex((x) => x > 0);
  let stalls = 0;
  if (first >= 0) for (let i = first + 1; i < dec.length; i++) if (dec[i] <= dec[i - 1]) stalls++;
  const playedSecs = first >= 0 ? dec.length - first - 1 : 0;
  const bytes = Math.max(Number(n.readbytes) || 0, Number(n.demuxreadbytes) || 0), secs = samples.length;
  return { bytes, video: Number(n.decodedvideo) || 0, audio: Number(n.decodedaudio) || 0, hasVideo: !!vs, hasAudio: !!as, vcodec: codec(vs), acodec: codec(as), res, stalls, secs, playedSecs,
    kbps: secs ? Math.round((bytes * 8) / secs / 1000) : 0, quit: exited && !started };
}
// One test: { at, verdict, why, http, bytes, video, audio, vcodec, acodec, res, kbps, stalls, secs }.
async function runChannelTest(target) {
  const c = checkCfg(), seconds = Math.min(60, Math.max(8, Number(c.seconds) || 15));
  const at = Date.now(), vlc = await findVlc(false);
  if (!vlc.path) return { at, verdict: 'error', why: vlc.error };
  const playlist = /\.m3u8(\?|$)/i.test(target.url);
  const probe = playlist ? await streamProbe(target.url, target.ua) : await streamOpen(target.url, target.ua);
  const base = { at, http: probe.status, seconds };
  if (probe.status === 0) return { ...base, verdict: 'down', why: `could not connect to the provider (${probe.error || 'no answer'})` };
  if ([401, 403, 429, 458, 503, 509].includes(probe.status)) return { ...base, verdict: 'busy', why: `the provider refused the server's test (${probe.status}), usually because the account is at its connection limit` };
  if (probe.status >= 400) return { ...base, verdict: 'down', why: `the provider answered ${probe.status}` };
  let relay = null;
  if (probe.res) {
    try { relay = await streamRelay(probe); } catch (e) { probe.close(); return { ...base, verdict: 'error', why: `the test could not be set up on this PC (${String(e.message).slice(0, 80)})` }; }
  }
  let p;
  try { p = await vlcPlay(vlc.path, relay ? relay.url : target.url, relay ? '' : target.ua, seconds); } finally { if (relay) relay.close(); }
  if (p.error) return { ...base, verdict: 'error', why: p.error };
  const t = { ...base, bytes: p.bytes || 0, video: p.video || 0, audio: p.audio || 0, vcodec: p.vcodec || '', acodec: p.acodec || '', res: p.res || '', kbps: p.kbps || 0, stalls: p.stalls || 0, secs: p.secs || 0, played: p.playedSecs || 0 };
  if (!t.bytes) return { ...t, verdict: 'down', why: p.quit ? 'VLC could not open the stream' : `nothing arrived in ${seconds} seconds` };
  if (!t.video && !t.audio) return { ...t, verdict: 'no_picture', why: 'data arrived but no picture or sound could be played' };
  if (!t.video && (p.hasVideo || !p.hasAudio)) return { ...t, verdict: 'no_picture', why: `sound but no picture${p.vcodec ? ` (${p.vcodec} picture, none decoded)` : ''}` };
  if (!t.audio && t.video) return { ...t, verdict: 'no_sound', why: p.hasAudio ? 'picture but no sound decoded' : 'picture but no sound in the stream' };
  if (t.played >= 5 && t.stalls >= Math.max(3, Math.round(t.played * 0.35))) return { ...t, verdict: 'buffering', why: `the picture froze in ${t.stalls} of ${t.played} seconds` };
  return { ...t, verdict: 'plays', why: !t.video ? 'sound only (a radio channel)' : 'picture and sound' };
}
const mbText = (b) => (b >= 1048576 ? (b / 1048576).toFixed(1) + ' MB' : Math.round(b / 1024) + ' KB');
const clockText = (t) => new Date(t).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
const testLine = (t) => [t.http ? `provider answered ${t.http}` : '', t.secs ? `${mbText(t.bytes || 0)} in ${t.secs} s` : '', t.secs ? `${t.video || 0} picture frames, ${t.audio || 0} sound frames` : '', t.why].filter(Boolean).join(', ');
// What goes to the provider with a report the server confirmed (kept short: the Report Center keeps 400 characters).
function checkSummary(e) {
  const tests = ((e.check && e.check.tests) || []).filter((t) => CHECK_FAIL.includes(t.verdict)).slice(-2);
  if (!tests.length) return '';
  return `Checked from our server with VLC before sending, so not a customer's connection. ${tests.map((t, i) => `Test ${i + 1} ${clockText(t.at)}: ${CHECK_WORDS[t.verdict]}; ${testLine({ ...t, why: '' })}.`).join(' ')}`.slice(0, 330);
}
const checksOn = () => checkCfg().on !== false;
const checkTests = []; // times of recent tests, for the 20 an hour
const checkRecent = new Map(); // channel -> latest test, reused for 10 minutes by other reports of the same channel
function queueCheck(e, inMs = 1500) {
  if (!checksOn()) return false;
  if (!e.id) e.id = crypto.randomBytes(6).toString('hex');
  if (CHECK_UNTESTABLE.includes(e.reason)) { e.check = { state: 'done', result: 'notest', why: `"${e.reason}" can't be tested by a machine.`, tests: [], at: Date.now() }; return false; }
  e.check = { state: 'queued', next: Date.now() + inMs, tests: [], tries: 0 };
  setTimeout(() => checkTick().catch(() => {}), inMs + 200).unref?.();
  return true;
}
let checkRunning = false;
// 1.102.3: when the provider answers a test with "too many connections" (or refuses it), the server's tests wait an hour: each test is
// one more connection it counts, and customers come first. Admin's "Test a channel now" still works.
const checkPause = { until: 0, why: '' };
function checkPauseFor(t) {
  if (t && t.verdict === 'busy') { checkPause.until = Date.now() + 3600000; checkPause.why = t.why; log('Channel tests paused for an hour:', t.why); }
}
async function checkTick() {
  if (checkRunning || checkPause.until > Date.now()) return;
  const now = Date.now(), list = store.reports || [];
  const due = list.filter((e) => (e.check && ['queued', 'waiting'].includes(e.check.state) && (e.check.next || 0) <= now)
    || (e.recheck && e.recheck.state === 'queued' && (e.recheck.next || 0) <= now)).sort((a, b) => ((a.check && a.check.next) || 0) - ((b.check && b.check.next) || 0))[0];
  const dueNotice = due || !noticesOn() ? null : activeNotices().filter((n) => (n.next || 0) <= now).sort((a, b) => (b.testNow ? 1 : 0) - (a.testNow ? 1 : 0) || (a.next || 0) - (b.next || 0))[0];
  if (!due && !dueNotice) return;
  checkTests.splice(0, checkTests.length, ...checkTests.filter((t) => now - t < 3600000));
  if (checkTests.length >= 20) { // the provider's share: put it off, never drop it
    if (dueNotice) dueNotice.next = now + 10 * 60000;
    else if (due.check && ['queued', 'waiting'].includes(due.check.state)) due.check.next = now + 10 * 60000; else if (due.recheck) due.recheck.next = now + 10 * 60000;
    return;
  }
  checkRunning = true;
  try { if (dueNotice) await noticeRetest(dueNotice); else await checkStep(due); } catch (err) { log('Channel test:', String(err && err.message || err).slice(0, 160)); } finally { checkRunning = false; saveStore(); }
  setTimeout(() => checkTick().catch(() => {}), 500).unref?.();
}
async function checkStep(e) {
  const fixing = !(e.check && ['queued', 'waiting'].includes(e.check.state)) && e.recheck && e.recheck.state === 'queued';
  let target = null;
  try { target = await checkTarget(e); } catch (err) { target = { error: String(err.message || err).slice(0, 160) }; }
  if (!target || target.error) {
    const why = target ? `Could not read the provider's channel list: ${target.error}` : "This channel was not found in your provider's list, so the server could not test it.";
    if (fixing) e.recheck = { state: 'done', at: Date.now(), result: 'untestable', why };
    else e.check = { ...e.check, state: 'done', result: target ? 'untestable' : 'notest', why, at: Date.now() };
    return;
  }
  const key = rcNorm(target.name);
  const hit = checkRecent.get(key);
  let t;
  if (!fixing && hit && Date.now() - hit.at < 10 * 60000 && !(e.check.tests || []).length && hit.verdict !== 'busy' && hit.verdict !== 'error') t = { ...hit, reused: true };
  else { t = await runChannelTest(target); checkTests.push(Date.now()); checkPauseFor(t); if (t.verdict !== 'busy' && t.verdict !== 'error') checkRecent.set(key, t); if (checkRecent.size > 300) checkRecent.delete(checkRecent.keys().next().value); }
  if (fixing) { // after the provider said Fixed
    if (t.verdict === 'busy' || t.verdict === 'error') { const tries = (e.recheck.tries || 0) + 1; e.recheck = tries < 3 ? { state: 'queued', next: Date.now() + 10 * 60000, tries } : { state: 'done', at: Date.now(), result: 'untestable', why: t.why }; return; }
    e.recheck = { state: 'done', at: Date.now(), result: t.verdict === 'plays' ? 'plays' : 'still', test: t };
    const shown = noticeFor(e.channel);
    if (e.recheck.result === 'plays') { if (shown) noticeClear(shown, 'plays'); return; }
    e.stillBroken = true;
    if (shown) Object.assign(shown, { verdict: t.verdict, next: Date.now() + 30 * 60000, lastTest: { at: Date.now(), verdict: t.verdict } });
    else if (CHECK_FAIL.includes(t.verdict)) noticeUpsert(e, t.verdict);
    if (await resendStillBroken(e, t)) return;
    queueAlert(`${e.rcName || e.channel} was marked Fixed by the provider, but the server's test still finds ${CHECK_WORDS[t.verdict]}. Send it again from Admin → Channel reports.`);
    return;
  }
  const c = e.check;
  c.tests = [...(c.tests || []), t].slice(-4);
  if (t.verdict === 'busy' || t.verdict === 'error') {
    c.tries = (c.tries || 0) + 1;
    if (c.tries < 3) { c.state = 'waiting'; c.next = Date.now() + 10 * 60000; c.why = t.why; return; }
    Object.assign(c, { state: 'done', result: 'untestable', why: t.why, at: Date.now() });
    return checkDone(e);
  }
  const fails = c.tests.filter((x) => CHECK_FAIL.includes(x.verdict)).length;
  if (t.verdict === 'plays') { Object.assign(c, { state: 'done', result: fails ? 'cleared' : 'plays', verdict: 'plays', why: t.why, at: Date.now() }); return checkDone(e); }
  if (fails < 2 && checkCfg().twice !== false) { c.state = 'waiting'; c.next = Date.now() + 2 * 60000; c.verdict = t.verdict; return; }
  Object.assign(c, { state: 'done', result: 'confirmed', verdict: t.verdict, why: t.why, at: Date.now() });
  return checkDone(e);
}
// A finished test: the customer who reported it hears the result (once), and with automatic sending on, a confirmed report goes now.
async function checkDone(e) {
  const c = e.check, ch = e.rcName || e.channel;
  if (checkCfg().tell !== false && e.userId && !e.auto && !c.told && ['confirmed', 'plays', 'cleared'].includes(c.result)) {
    c.told = true;
    const id = `chk:${e.id}`, now = Date.now();
    const note = c.result === 'confirmed'
      ? { level: 'warn', title: `${ch}: we found the problem`, text: `Our server tested ${ch} too and found ${CHECK_WORDS[c.verdict]}. We're working on it.` }
      : { level: 'info', title: `${ch} plays fine from our server`, text: c.result === 'cleared' ? 'It came back while we were testing it. If it stops again, report it again.' : 'So the problem is likely your internet or this device. Try Settings → Playback → Live TV buffer → Large, or restart your router and the app.' };
    store.reportNotes = [{ id, userId: e.userId, at: now, ...note }, ...(store.reportNotes || []).filter((n) => n.id !== id && now - n.at < 14 * 86400000)].slice(0, 400);
  }
  if (e.forwarded === 'checking') await checkSend(e);
  if (c.result === 'confirmed') noticeUpsert(e, c.verdict);
  else if (e.auto) autoDown.until.set(rcNorm(e.channel), Date.now() + 30 * 60000);
}
async function checkSend(e) {
  const c = e.check;
  if (c.result !== 'confirmed') { e.forwarded = 'off'; e.stopWhy = c.result === 'untestable' ? `not sent: the server could not test it (${c.why})` : "not sent: it plays on the server"; return; }
  if (!providerReady()) { e.forwarded = 'off'; return; }
  const gate = fuseGate(e.channel);
  if (!gate.ok) { e.forwarded = 'stopped'; e.stopWhy = gate.why; return; }
  const reason = CHECK_REASON[c.verdict] || e.reason;
  const r = await sendToProvider({ channel: e.channel, channelId: e.channelId, reason, note: [checkSummary(e), e.note].filter(Boolean).join(' '), device: e.device, user: e.user, group: e.group || '', time: new Date().toISOString() });
  e.forwarded = r.ok ? 'sent' : 'failed'; e.providerStatus = r.status; e.sentReason = reason;
  if (r.ok) e.sentAt = Date.now();
  if (r.ok && r.rcName) { e.rcName = r.rcName; e.rcId = r.rcId || 0; }
  if (!r.ok) log('Report to the provider failed:', r.status || '', String(r.text || '').slice(0, 120));
}
// ---------- Automatic channel reports and the message on a broken channel (guard 1.102.0) ----------
// A channel that won't play in a customer's app (or keeps freezing) is tested in VLC by itself: nobody has to report it (see
// liveTroubleAutoReport). A problem both tests confirm goes to the provider by itself when automatic sending is on (through the safety
// stop), and a message shows on that channel in every app: "We know NBC 4 has a problem ...". It stays until the channel plays again:
// the server tests it every 30 minutes, and at once after the provider says Fixed or "working for us". Still broken after "Fixed", it is
// sent again by itself (twice at most). The owner can test it again or take the message down in Admin -> Channel reports.
const NOTICE_WORDS = { down: 'that it won’t play', no_picture: 'no picture', no_sound: 'no sound', buffering: 'that it keeps freezing' };
const noticesOn = () => checksOn() && checkCfg().notice !== false;
const chanNotices = () => (store.chanNotices = (store.chanNotices || []).filter((n) => !n.clearedAt || Date.now() - n.clearedAt < 86400000));
const activeNotices = () => chanNotices().filter((n) => !n.clearedAt);
const noticeFor = (name) => { const k = rcNorm(name); return k ? activeNotices().find((n) => n.key === k) || null : null; };
function noticeUpsert(e, verdict) {
  if (!noticesOn()) return;
  const key = rcNorm(e.channel);
  if (!key) return;
  const now = Date.now();
  let n = activeNotices().find((x) => x.key === key);
  if (!n) { n = { key, since: now }; store.chanNotices = [n, ...chanNotices()].slice(0, 200); log('Message on', e.channel, 'until it is fixed:', CHECK_WORDS[verdict] || verdict); }
  Object.assign(n, { channel: e.channel, channelId: e.channelId || n.channelId || '', verdict: CHECK_FAIL.includes(verdict) ? verdict : n.verdict || 'down', reportId: e.id || n.reportId || '',
    next: now + 30 * 60000, lastTest: { at: now, verdict }, untestable: 0 });
}
function noticeClear(n, why) {
  if (!n || n.clearedAt) return;
  n.clearedAt = Date.now(); n.clearedWhy = why;
  autoDown.until.set(n.key, Date.now() + 30 * 60000); // found again straight after, it waits a little
  log('Message taken down on', n.channel, '-', why === 'plays' ? 'it plays again' : why === 'admin' ? 'by an administrator' : 'it could not be tested for 6 hours');
}
const noticeReport = (n) => (n.reportId ? (store.reports || []).find((x) => x.id === n.reportId) || null : null);
// What the apps show on that channel.
function noticePublic(n) {
  const r = noticeReport(n), sent = !!r && r.forwarded === 'sent';
  return { key: n.key, channel: n.channel, verdict: n.verdict, since: n.since, sent, reportedAt: sent ? r.sentAt || r.at : 0,
    title: `We know ${n.channel} has a problem`,
    text: `Our server tested it and found ${NOTICE_WORDS[n.verdict] || NOTICE_WORDS.down}. ${sent ? 'We’ve reported it to our TV provider.' : 'We’re working on it.'} This message goes away by itself when it’s fixed.` };
}
// And what Admin -> Channel reports shows.
function noticeAdmin(n) {
  const r = noticeReport(n);
  return { ...noticePublic(n), status: r ? r.status || '' : '', statusLabel: r ? r.statusLabel || '' : '', forwarded: r ? r.forwarded : '', stopWhy: r ? r.stopWhy || '' : '',
    lastTest: n.lastTest || null, next: n.next || 0, testing: !!n.testNow, reportAt: r ? r.at : 0 };
}
// The message's own test, every 30 minutes: it plays, the message goes; still broken, it stays; not testable for 6 hours, it goes too.
async function noticeRetest(n) {
  n.testNow = false;
  const now = Date.now();
  let target = null;
  try { target = await checkTarget({ channel: n.channel, channelId: n.channelId }); } catch (err) { target = { error: String(err.message || err).slice(0, 160) }; }
  const cannot = (why) => {
    n.lastTest = { at: Date.now(), verdict: 'error', why };
    n.untestable = n.untestable || now;
    if (Date.now() - n.untestable > 6 * 3600000) noticeClear(n, 'untestable'); else n.next = Date.now() + 10 * 60000;
  };
  if (!target || target.error) return cannot(target ? `Could not read the provider's channel list: ${target.error}` : "It is not in the provider's channel list any more.");
  const t = await runChannelTest(target);
  checkTests.push(Date.now());
  checkPauseFor(t);
  if (t.verdict === 'busy' || t.verdict === 'error') return cannot(t.why);
  checkRecent.set(rcNorm(target.name), t);
  n.untestable = 0;
  n.lastTest = { at: Date.now(), verdict: t.verdict, why: t.why };
  if (t.verdict === 'plays') return noticeClear(n, 'plays');
  n.verdict = t.verdict; n.next = Date.now() + 30 * 60000;
}
// Marked Fixed (or "working for us") but the server still finds the problem: with automatic sending on, it goes again by itself.
async function resendStillBroken(e, t) {
  if (!providerReady() || (e.resent || 0) >= 2) return false;
  const gate = fuseGate(e.channel);
  if (!gate.ok) { e.stopWhy = `not sent again: ${gate.why}`; return false; }
  const reason = CHECK_REASON[t.verdict] || e.reason;
  const note = `Still not working after it was marked ${e.statusLabel || 'fixed'}. Tested again from our server with VLC at ${clockText(Date.now())}: ${CHECK_WORDS[t.verdict]}; ${testLine({ ...t, why: '' })}.`.slice(0, 330);
  const r = await sendToProvider({ channel: e.channel, channelId: e.channelId, reason, note, device: e.device, user: e.user, group: e.group || '', time: new Date().toISOString() });
  if (!r.ok) { log('Sending it again to the provider failed:', r.status || '', String(r.text || '').slice(0, 120)); return false; }
  Object.assign(e, { forwarded: 'sent', sentAt: Date.now(), sentReason: reason, stillBroken: false, status: '', statusLabel: '', reply: '', resent: (e.resent || 0) + 1, providerStatus: r.status, rcId: r.rcId || 0 });
  if (r.rcName) e.rcName = r.rcName;
  log('Sent again to the provider, still broken after "Fixed":', e.channel);
  return true;
}
// Reports that came in while nothing tested them (kept "waiting for a second person" by a Guard older than 1.102.0, or made while the
// VLC tests or "Find problems by itself" were off) are tested now (1.102.2): when the Guard starts, and when either is switched back on.
// The last 6 hours only, the newest report of each channel once (the test covers the channel), never one that can't be tested by a
// machine, and not a channel whose message is up or that is being tested already. A confirmed one goes to the provider as usual.
function checkCatchUp(why) {
  if (!checksOn()) return 0;
  const now = Date.now(), list = store.reports || [], finding = checkCfg().auto !== false, picked = new Set(), queued = [];
  const busy = new Set(list.filter((x) => x.check && ['queued', 'waiting'].includes(x.check.state)).map((x) => rcNorm(x.channel)));
  for (const e of list) { // newest first: the newest report of a channel decides for it
    if (now - e.at > 6 * 3600000) continue;
    const k = rcNorm(e.channel);
    if (!k || picked.has(k) || CHECK_UNTESTABLE.includes(e.reason)) continue;
    picked.add(k);
    if (e.check || ['sent', 'failed'].includes(e.forwarded) || e.byHand || e.user === 'Admin' || busy.has(k) || noticeFor(e.channel)) continue;
    if ((e.forwarded === 'held' || e.auto) && !finding) continue;
    if (!queueCheck(e, 3000 + queued.length * 1000)) continue;
    if (providerReady()) e.forwarded = 'checking';
    else if (e.forwarded === 'held') e.forwarded = 'off';
    queued.push(e.channel);
  }
  if (queued.length) { log(`Testing ${queued.length} waiting ${queued.length === 1 ? 'report' : 'reports'} (${why}):`, queued.join(', ')); saveStore(); }
  return queued.length;
}
// The first start on 1.102.0 switches automatic sending on once (asked for with this update): with the server's tests on, only
// problems it confirms in VLC go. It stays off when the safety stop tripped for a real reason; the owner turns that back on.
function autoFirstRun() {
  if (provider.auto102) return;
  provider.auto102 = true;
  if (providerSet() && checksOn()) {
    if (provider.fuse && /switched off by this update/.test(String(provider.fuse.why || ''))) provider.fuse = null; // the note 1.96.0 left, not a real trip
    if (!provider.enabled && !provider.fuse) {
      provider.enabled = true; provider.fuseResetAt = Date.now();
      log('Automatic sending switched on by the update to 1.102.0: only channel problems the server confirms in VLC go to the provider.');
      recordAudit('Aurora Guard', 'Update to 1.102.0: automatic sending switched on. Only channel problems the server confirms in VLC go to the provider by themselves.');
      saveStore();
    }
  }
  try { saveProvider(); } catch { /* next save */ }
}
setInterval(() => checkTick().catch(() => {}), 15000).unref?.();
// ---------- Channel requests (guard 1.94.0) ----------
// A customer asks for a channel that is missing. It is kept for the owner, who sends it to the Report Center ("Request New Content")
// or declines it; nothing goes to the provider by itself. The provider's answer is read back like a report's and told to the customer.
const CR_STATUS = { pending: 'Received', approved: 'Approved', fulfilled: 'Added', rejected: 'Declined', already_exists: 'Already there', declined: 'Declined' };
const CR_OPEN = ['pending', 'approved'];
const crTrack = { at: 0, busy: false, error: '' };
const crPublic = (q, admin) => ({ id: q.id, at: q.at, title: q.title, info: q.info || '', sent: q.sent || 'off', status: q.status || '', statusLabel: q.statusLabel || '', reply: q.reply || '',
  ...(admin ? { user: q.user, sentTitle: q.sentTitle || '', error: q.error || '' } : {}) });
function crTell(q) {
  if (!q.userId || q.told) return;
  q.told = true;
  const now = Date.now(), id = `cr:${q.id}`;
  const t = q.status === 'fulfilled' ? { level: 'info', title: `Channel added: ${q.title}`, text: q.reply || 'The channel you asked for is now in Live TV.' }
    : q.status === 'already_exists' ? { level: 'info', title: `Already here: ${q.title}`, text: q.reply || 'This channel is already in Live TV. Use the search to find it.' }
      : { level: 'warn', title: `We can't add this channel: ${q.title}`, text: q.reply || 'Sorry, we were not able to get the channel you asked for.' };
  store.reportNotes = [{ id, userId: q.userId, at: now, ...t }, ...(store.reportNotes || []).filter((n) => n.id !== id && now - n.at < 14 * 86400000)].slice(0, 400);
}
async function crSend(title, info) {
  if (provider.mode !== 'login' || !providerSet()) return { ok: false, status: 0, text: 'Channel requests need the Report Center login. Add it in Admin → Channel reports.' };
  try {
    const r = await rcAuthed('POST', '/content-requests', { request_type: 'channel', title, additional_info: info });
    if (r.fail) return r.fail;
    if (r.status < 200 || r.status >= 300) return { ok: false, status: r.status, text: rcScrub(r.error || `The Report Center answered ${r.status}`) };
    const d = r.data || {};
    return { ok: true, status: r.status, text: 'Sent.', rcId: Number(d.id || d.request_id || (d.request && d.request.id)) || 0 };
  } catch (e) { return { ok: false, status: 0, text: rcScrub(e.message) }; }
}
async function trackChanReqs(force, byOwner) {
  if (provider.mode !== 'login' || !providerSet() || crTrack.busy) return;
  if (byOwner) rcWake(); else if (rcQuietNow()) return;
  const now = Date.now();
  const watching = (store.chanReqs || []).filter((q) => q.sent === 'sent' && now - (q.sentAt || q.at) < 60 * 86400000 && (!q.status || CR_OPEN.includes(q.status)));
  if (!watching.length || (!force && now - crTrack.at < 5 * 60000)) return;
  crTrack.busy = true; crTrack.at = now;
  try {
    const r = await rcAuthed('GET', '/content-requests/mine');
    if (r.fail || r.status !== 200) { crTrack.error = rcScrub(r.fail ? r.fail.text : (r.error || `The Report Center answered ${r.status}`)); return; }
    crTrack.error = '';
    const theirs = (Array.isArray(r.data.requests) ? r.data.requests : []).filter((x) => x && x.status && x.request_type === 'channel');
    let changed = false;
    for (const q of watching) {
      const name = rcNorm(q.sentTitle || q.title), near = (x) => Math.abs(rcWhen(x.created_at) - (q.sentAt || q.at));
      const m = (q.rcId && theirs.find((x) => x.id === q.rcId)) || theirs.filter((x) => rcNorm(x.title) === name && near(x) < 2 * 86400000).sort((a, b) => near(a) - near(b))[0];
      if (!m) continue;
      const status = String(m.status).slice(0, 30), reply = cleanText(m.customer_reply || m.admin_notes, 300);
      if (q.status === status && (q.reply || '') === reply) continue;
      q.status = status; q.statusLabel = CR_STATUS[status] || cleanText(status.replace(/_/g, ' '), 40); q.reply = reply; q.statusAt = now;
      if (Number(m.id)) q.rcId = Number(m.id);
      if (!CR_OPEN.includes(status)) crTell(q);
      changed = true;
    }
    if (changed) saveStore();
  } catch (e) { crTrack.error = rcScrub(e.message); } finally { crTrack.busy = false; }
}
// Sends one report to the provider. Resolves {ok, status, text}; never includes the key.
function sendToProvider(values) {
  if (provider.mode === 'login') return sendViaLogin(values);
  return new Promise((resolve) => {
    if (!provider.url || !provider.key) return resolve({ ok: false, status: 0, text: 'The provider address or key is not set.' });
    let target;
    try { target = new URL(fillTemplate(provider.url, values, 'url')); } catch { return resolve({ ok: false, status: 0, text: 'The provider address is not a valid web address.' }); }
    if (target.protocol !== 'https:' && target.protocol !== 'http:') return resolve({ ok: false, status: 0, text: 'The provider address must start with https:// or http://.' });
    const headers = { Accept: 'application/json, text/plain, */*', 'User-Agent': `AuroraGuard/${VERSION}` };
    if (provider.keyIn === 'bearer') headers.Authorization = `Bearer ${provider.key}`;
    else if (provider.keyIn === 'query') target.searchParams.set(provider.keyName || 'api_key', provider.key);
    else headers[provider.keyName || 'X-API-Key'] = provider.key;
    const method = provider.method === 'GET' ? 'GET' : 'POST';
    let data = null;
    if (method === 'POST') {
      data = Buffer.from(fillTemplate(provider.body || DEFAULT_REPORT_BODY, values, 'json'));
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = data.length;
    }
    const lib = target.protocol === 'https:' ? https : http;
    let req;
    try {
    req = lib.request(target, { method, headers, timeout: 10000 }, (r) => {
      const chunks = []; let size = 0;
      r.on('data', (c) => { size += c.length; if (size < 4096) chunks.push(c); });
      r.on('end', () => resolve({ ok: r.statusCode >= 200 && r.statusCode < 300, status: r.statusCode, text: Buffer.concat(chunks).toString('utf8').slice(0, 300) }));
    });
    req.on('timeout', () => req.destroy(new Error('The provider did not answer in time')));
    req.on('error', (e) => resolve({ ok: false, status: 0, text: String(e.message).split(provider.key).join('***') }));
    if (data) req.write(data);
    req.end();
    } catch (e) {
      // A header name or value Node refuses (a space in the name, a line break in the key): say so instead of failing the request.
      resolve({ ok: false, status: 0, text: String(e.message).split(provider.key).join('***') });
    }
  });
}
const REASONS = ['Buffering', 'No picture', 'No sound', 'Wrong channel', 'Channel is down', 'Other'];
const reportSeen = new Map(); // "userId|channelId" -> ms, so one customer can't repeat a report
const reportCount = new Map(); // userId -> { n, since }
function recordAction(action) {
  store.actions.unshift({ at: Date.now(), ...action });
  store.actions = store.actions.slice(0, 300);
}


// ---------- Resellers ----------
// A reseller is an Emby account (they sign in to Aurora as usual) that the admin has given credits. Credits pay for the plans they
// create or renew customers on; they can see and change only the customers they made. Every change in credits is written to a ledger.
const planCredits = (p) => (Number.isInteger(p.credits) && p.credits >= 0 ? p.credits : Math.max(1, p.connections * (p.unit === 'day' ? Math.ceil(p.length / 30) : p.length)));
const resellerList = () => store.resellers || (store.resellers = {});
const resellerOfUser = (userId) => Object.values(resellerList()).find((r) => r.userId === userId) || null;
const resellerBusy = new Set();
// Sub-resellers (guard 1.21.0): a reseller can bring on resellers of their own (one level: a sub-reseller can't add more). The credits they
// get are moved out of the reseller's own balance. A sub-reseller sells only the plans their reseller can still sell.
const subsOf = (r) => Object.values(resellerList()).filter((x) => x.parent === r.id);
const resellerPlanIds = (r) => {
  const own = r.plans || [];
  const up = r.parent ? resellerList()[r.parent] : null;
  return up ? own.filter((id) => (up.plans || []).includes(id)) : own;
};
const MAX_SUBS = 50;
const supportCount = new Map();
const speedCount = new Map();
const cleanUserName = (v) => { const t = String(v || '').trim(); return /^[A-Za-z0-9][A-Za-z0-9._-]{2,31}$/.test(t) ? t : null; };
const cleanText = (v, n) => String(v || '').replace(/[\u0000-\u001f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, n);
function creditEntry(r, delta, why, by, extra) {
  const before = r.credits;
  r.credits = Math.max(0, r.credits + delta);
  const e = { id: crypto.randomBytes(5).toString('hex'), reseller: r.id, at: Date.now(), by: cleanText(by, 40), delta, balance: r.credits, why: cleanText(why, 80), ...(extra || {}) };
  store.creditLog = [e, ...(store.creditLog || [])].slice(0, 3000);
  // Crossing down into "low" tells the reseller once (not on every sale after that).
  if (delta < 0 && before > cfg.resellerLowCredits && r.credits <= cfg.resellerLowCredits) {
    notifyReseller(r, 'lowCredits', 'Aurora: your credits are running low', `You have ${r.credits} credit${r.credits === 1 ? '' : 's'} left. Ask for more before your next sale.`, true);
  }
  return e;
}

// ----- Reseller notifications (guard 1.22.0): Telegram, Discord, ntfy or any web address, chosen by the reseller. -----
// The reseller's token or link is a secret: it is stored here, never sent back to the panel in full, and never written to the log.
// Because a reseller types the address, the guard only talks to the real services (Discord, Telegram, ntfy.sh) or to a public
// https address: anything that points inside a private network is refused, also at the moment of sending (so a name that
// changes its answer later can not get through).
function isPrivateAddress(ip) {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split('.').map(Number);
    return a === 0 || a === 10 || a === 127 || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31)
      || (a === 192 && b === 168) || (a === 192 && b === 0) || (a === 198 && (b === 18 || b === 19)) || a >= 224;
  }
  if (net.isIPv6(ip)) {
    const l = ip.toLowerCase();
    if (l === '::' || l === '::1') return true;
    if (l.startsWith('::ffff:')) { const v4 = l.slice(7); return net.isIPv4(v4) ? isPrivateAddress(v4) : true; }
    return /^f[cd]/.test(l) || /^fe[89ab]/.test(l) || l.startsWith('ff');
  }
  return true;
}
function safeLookup(hostname, options, cb) {
  dns.lookup(hostname, { all: true }, (err, addrs) => {
    if (err) return cb(err);
    if (!addrs.length || addrs.some((a) => isPrivateAddress(a.address))) return cb(new Error('that address points inside a private network, which is not allowed'));
    if (options && options.all) return cb(null, addrs);
    cb(null, addrs[0].address, addrs[0].family);
  });
}
const NOTIFY_TYPES = ['telegram', 'discord', 'ntfy', 'webhook'];
const NOTIFY_EVENTS = { extension: true, lowCredits: true, ending: false };
const maskTail = (v, n = 4) => (v ? '\u2022\u2022\u2022\u2022' + String(v).slice(-n) : '');
// Checks what a reseller entered and returns where to send: {url, make(title, text, urgent) -> {headers, body}} or {error}.
function notifyTarget(n) {
  if (!n || !NOTIFY_TYPES.includes(n.type)) return { error: 'Choose where to send the alerts.' };
  const title1 = (t) => String(t).replace(/[^\x20-\x7e]/g, '');
  if (n.type === 'telegram') {
    const token = String(n.token || '').trim(), chat = String(n.chat || '').trim();
    if (!/^\d{5,12}:[A-Za-z0-9_-]{30,50}$/.test(token)) return { error: 'That does not look like a Telegram bot token. It looks like 123456789:AAH... (ask @BotFather).' };
    if (!/^(-?\d{5,20}|@[A-Za-z0-9_]{4,32})$/.test(chat)) return { error: 'The chat ID is a number such as 123456789 or -1001234567890 (or @channelname).' };
    return { url: `https://api.telegram.org/bot${token}/sendMessage`, make: (title, text) => ({ headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ chat_id: chat, text: `${title}\n${text}`.slice(0, 4000), disable_web_page_preview: true }) }) };
  }
  if (n.type === 'discord') {
    let u;
    try { u = new URL(String(n.url || '').trim()); } catch { return { error: 'Paste the whole Discord webhook link.' }; }
    if (u.protocol !== 'https:' || !/^(?:(?:canary|ptb)\.)?discord(?:app)?\.com$/i.test(u.hostname) || !/^\/api\/(?:v\d+\/)?webhooks\/\d+\/[\w-]+$/.test(u.pathname)) return { error: 'That is not a Discord webhook link. It starts with https://discord.com/api/webhooks/' };
    return { url: u.origin + u.pathname, make: (title, text) => ({ headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'Aurora', content: `**${title}**\n${text}`.slice(0, 1900) }) }) };
  }
  if (n.type === 'ntfy') {
    const topic = String(n.topic || '').trim();
    if (!/^[A-Za-z0-9_-]{4,64}$/.test(topic)) return { error: 'The ntfy topic is 4 to 64 letters, numbers, dashes or underscores. Make it hard to guess.' };
    return { url: `https://ntfy.sh/${topic}`, make: (title, text, urgent) => ({ headers: { 'Content-Type': 'text/plain; charset=utf-8', Title: title1(title), Priority: urgent ? 'high' : 'default', Tags: urgent ? 'warning' : 'bell' }, body: text }) };
  }
  let u;
  try { u = new URL(String(n.url || '').trim()); } catch { return { error: 'Paste the web address (https://...) that should receive the alerts.' }; }
  if (u.protocol !== 'https:' || u.username || u.password || (u.port && u.port !== '443')) return { error: 'The address must start with https:// and use the normal port.' };
  if (net.isIP(u.hostname.replace(/^\[|\]$/g, '')) && isPrivateAddress(u.hostname.replace(/^\[|\]$/g, ''))) return { error: 'That address is not allowed.' };
  return { url: u.toString(), make: (title, text, urgent) => ({ headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ title, text: `${title}\n${text}`, content: `**${title}**\n${text}`, message: text, urgent: !!urgent, time: new Date().toISOString() }) }) };
}
// Sends one message; resolves {ok, status, error}. Never rejects, never longer than 10 s, never follows a redirect.
function notifyPost(target, title, text, urgent) {
  return new Promise((resolve) => {
    let settled = false, req = null, deadline = null;
    const done = (r) => { if (settled) return; settled = true; clearTimeout(deadline); try { req && req.destroy(); } catch {} resolve(r); };
    try {
      const u = new URL(target.url), m = target.make(title, text, urgent);
      const headers = { 'User-Agent': `AuroraGuard/${VERSION}`, ...m.headers, 'Content-Length': Buffer.byteLength(m.body) };
      deadline = setTimeout(() => done({ ok: false, status: 0, error: 'timed out' }), 10000);
      // For the tests only: with AURORA_TEST_NOTIFY_SINK set (an address on this machine) the message goes there instead of the real service.
      if (process.env.AURORA_TEST_NOTIFY_SINK) {
        const sink = new URL(process.env.AURORA_TEST_NOTIFY_SINK), payload = JSON.stringify({ url: target.url, headers: m.headers, body: m.body });
        req = http.request(sink, { method: 'POST', headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } }, (r) => { r.resume(); r.on('end', () => done({ ok: r.statusCode < 300, status: r.statusCode, error: '' })); });
        req.on('error', (e) => done({ ok: false, status: 0, error: e.message }));
        return void req.end(payload);
      }
      req = https.request(u, { method: 'POST', headers, timeout: 8000, lookup: safeLookup }, (r) => {
        let seen = '';
        r.on('data', (c) => { if (seen.length < 1000) seen += c.toString('utf8'); });
        r.on('end', () => {
          let error = '';
          if (r.statusCode >= 300) {
            try { error = JSON.parse(seen).description || ''; } catch { /* not JSON */ }
            if (!error) error = `it answered ${r.statusCode}`;
          }
          done({ ok: r.statusCode >= 200 && r.statusCode < 300, status: r.statusCode, error });
        });
        r.on('error', (e) => done({ ok: false, status: 0, error: e.message }));
      });
      req.on('timeout', () => done({ ok: false, status: 0, error: 'timed out' }));
      req.on('error', (e) => done({ ok: false, status: 0, error: e.message }));
      req.end(m.body);
    } catch (e) { done({ ok: false, status: 0, error: String((e && e.message) || e) }); }
  });
}
function friendlyNotifyError(type, out) {
  const why = out.error || (out.status ? `it answered ${out.status}` : 'it did not answer');
  if (type === 'telegram') {
    if (out.status === 401 || out.status === 404) return 'Telegram refused that bot token. Copy it again from @BotFather.';
    if (out.status === 400 || out.status === 403) return `Telegram could not send to that chat (${why}). Add the bot to the chat, send it a message first, and check the chat ID.`;
  }
  if (type === 'discord' && (out.status === 404 || out.status === 401)) return 'Discord says that webhook does not exist any more. Make a new one in the channel settings.';
  return `The message was not delivered (${why}).`;
}
const notifyWindow = new Map();
// Tells a reseller something, if they set a place for it and want that kind of message. Fire and forget; at most 30 an hour each.
function notifyReseller(r, event, title, text, urgent) {
  try {
    const n = r && r.notify;
    if (!n || !n.type || !(n.events ? n.events[event] : NOTIFY_EVENTS[event])) return;
    const target = notifyTarget(n);
    if (target.error) return;
    const now = Date.now(), list = (notifyWindow.get(r.id) || []).filter((t) => now - t < 3600000);
    if (list.length >= 30) return;
    list.push(now); notifyWindow.set(r.id, list);
    notifyPost(target, title, text, urgent).then((x) => { if (!x.ok) log(`Alert for the reseller ${r.name} NOT delivered (${n.type}):`, x.error || x.status); }).catch(() => {});
  } catch { /* an alert must never get in the way */ }
}
// What the panel may see of a reseller's setting: never the secret itself.
function notifyPublic(r) {
  const n = r.notify;
  if (!n || !n.type) return { type: '', events: { ...NOTIFY_EVENTS }, endingDays: cleanDays(n && n.endingDays, 4) || [3] };
  let hint = '';
  if (n.type === 'telegram') hint = `Bot ${maskTail(String(n.token || '').split(':')[0], 3)}:${maskTail(String(n.token || '').split(':')[1] || '')} \u00b7 chat ${n.chat || ''}`;
  else if (n.type === 'discord') { try { hint = 'Discord webhook ' + maskTail(new URL(n.url).pathname.split('/').pop(), 4); } catch { hint = 'Discord webhook'; } }
  else if (n.type === 'ntfy') hint = `ntfy topic ${n.topic}`;
  else { try { hint = 'Webhook at ' + new URL(n.url).host; } catch { hint = 'Webhook'; } }
  return { type: n.type, hint, events: { ...NOTIFY_EVENTS, ...(n.events || {}) }, endingDays: cleanDays(n.endingDays, 4) || [3] };
}
// A reseller's customers whose access ends in three days, once a day after 9 AM, to the resellers who asked for it.
async function endingTick() {
  const now = new Date();
  if (now.getHours() < 9) return;
  const today = localDay(now);
  let changed = false;
  for (const r of Object.values(resellerList())) {
    if (r.status !== 'active' || !r.notify || !r.notify.events || !r.notify.events.ending || r.endingDay === today) continue;
    r.endingDay = today; changed = true;
    for (const n of (cleanDays(r.notify.endingDays, 4) || [3]).slice().sort((x, y) => x - y)) {
    const list = Object.values(store.users).filter((u) => u.reseller === r.id && u.expires === addDays(today, n) && !u.hold);
    const when = n === 1 ? 'tomorrow' : `in ${n} days`;
    if (list.length) notifyReseller(r, 'ending', `Aurora: ${list.length} ${list.length === 1 ? 'customer ends' : 'customers end'} ${when}`, list.slice(0, 15).map((u) => `- ${(u.contact && u.contact.full) || u.name} (${u.name})`).join('\n') + (list.length > 15 ? `\n...and ${list.length - 15} more` : '') + '\nRenew them in your reseller panel.');
    }
  }
  if (changed) saveStore();
}

// ----- Reminder days (guard 1.26.0) -----
// How many days before the end date a customer is reminded in the app. Each account may have its own list; others use the default
// the admin set, else 7, 3 and 1.
const REMIND_FALLBACK = [7, 3, 1];
function cleanDays(v, max = 5) {
  if (!Array.isArray(v)) return null;
  const out = [...new Set(v.map((x) => Math.round(Number(x))).filter((x) => x >= 1 && x <= 60))].sort((a, b) => b - a);
  return out.length && out.length <= max ? out : null;
}
const remindDefault = () => cleanDays(store.remindDefault) || REMIND_FALLBACK;
// A customer's own days win; then the reseller's (guard 1.54.0); then the one set for everyone.
const remindDaysOf = (rec) => { const own = cleanDays(rec && rec.remind); if (own) return own; const r = rec && rec.reseller ? resellerList()[rec.reseller] : null; return r ? remindDaysOfReseller(r) : remindDefault(); };

// The reseller rules and regulations (guard 1.49.0). Change this date when the rules page changes: every reseller then agrees again.
const RESELLER_RULES_VERSION = '2026-12-05';
// What changed in this version of the rules, in plain words. Resellers who agreed to an older version see this when they sign in, so they do not have to read the whole page.
const RESELLER_RULES_CHANGES = [
  { title: 'New: sub-resellers need credits', text: 'When you add a sub-reseller you must send them credits at the same time (the owner sets the smallest number). The credits come out of your balance. Without them the account is not created.', section: 'credits' },
  { title: 'New: free trials need credits', text: 'A free trial costs no credits, but you can only start trials, and keep your trial link switched on, while you have credits. When you run out, trials stop until you add more.', section: 'credits' },
  { title: 'New: getting paid', text: 'If you show customers how to pay, the details must be yours and correct. Never take card numbers or passwords through Aurora. Check a customer\'s "I have paid" before you approve it.', section: 'payments' },
  { title: 'New: offers, coupons and referral rewards', text: 'Keep prices honest and honour every offer and coupon you make. Give referral rewards fairly, and no fake accounts or referring yourself.', section: 'selling' },
  { title: 'New: messages, reminders and imports', text: 'Messages to customers are about the service only: no adverts for other services and no spam (10 messages an hour). Import only people who asked to be your customers (50 at a time).', section: 'messages' },
  { title: 'Changed: free trials', text: 'Still 5 a day, but the owner can lift the limit for some resellers. Only share your trial link with people who asked for one (3 trials per internet connection a day).', section: 'customers' },
  { title: 'Changed: customer details', text: 'Labels, notes and timelines are private working notes. Keep them factual and polite.', section: 'customers' },
];
const RESELLER_RULES_DATE = '2026-12-05';
// What is new in the reseller panel (guard 1.57.0). Newest first. A reseller sees a pop-up once for the releases they have not seen yet (up to 3),
// and can open the recent list again from the menu. Add a new entry on top (a new id, in date order) with every release that changes the panel.
const RESELLER_NEWS = [
  { id: '2026-11-29', date: '2026-11-29', title: 'Radio for your customers', items: [
    { title: 'Radio tab', text: 'Customers get a Radio tab next to Sports. Open a customer and use the Radio button to switch Radio off or on for them. If your provider switched it off for a customer, you will see that and can ask them to switch it on.' } ] },
  { id: '2026-11-28', date: '2026-11-28', title: 'Live TV on or off for a customer', items: [
    { title: 'Live TV switch', text: 'Open a customer and use the Live TV button to switch Live TV off or on for them. They keep their movies and shows. If your provider switched it off for a customer, you will see that and can ask them to switch it on.' } ] },
  { id: '2026-11-27c', date: '2026-11-27', title: 'Your own customer page', items: [
    { title: 'A page with your name on it', text: 'In Sales tools, get your customer page link. When your customers open it they see your business name, welcome text and how to reach you on the sign-in and setup pages.' } ] },
  { id: '2026-11-27b', date: '2026-11-27', title: 'Pulse, and your name on your customers\' Home', items: [
    { title: 'Pulse', text: 'The top of Overview now shows who is watching right now, your income this month with the last 7 days, your active customers and how long your credits will last.' },
    { title: 'One-tap WhatsApp reminders', text: 'In "Needs renewing", customers with a phone number get a WhatsApp button that opens a message already written in your own words. You tap Send.' },
    { title: 'Your customers\' Home', text: 'Customers now see your name and welcome text at the top of Home, a game that is on or about to start, how many days their plan has left with a Renew button, and your offers.' } ] },
  { id: '2026-11-27', date: '2026-11-27', title: 'Keep channels off free trials', items: [
    { title: 'Hide channel groups from trials', text: 'In Settings, pick the Live TV groups (like pay-per-view) that your free trials should not see. They apply to new trials and the trials running now, and go away when the customer buys a plan.' } ] },
  { id: '2026-11-26b', date: '2026-11-26', title: 'A tidier panel and this pop-up', items: [
    { title: 'One menu for all sections', text: 'The tabs are now in a menu button at the top, so everything fits on a phone and in the app. It shows where you are and how many things are waiting.' },
    { title: 'What is new pop-up', text: 'When the panel gets an update, you see what changed, once. You can open the latest changes again any time from the menu.' } ] },
  { id: '2026-11-26', date: '2026-11-26', title: 'Health, helpers, scheduling and your own name', items: [
    { title: 'Customer health', text: 'The Overview lists customers worth a look: owing money, just ended, buffering, or quiet for two weeks, with a message ready to send.' },
    { title: 'Helpers', text: 'Give a helper their own login to answer support, reset passwords or add free trials. They never see your money.' },
    { title: 'Pause and schedule', text: 'Pause a customer until a date, schedule a renewal or a message, and change many customers at once with Bulk actions.' },
    { title: 'Your name and welcome text', text: 'Customers see your business name and welcome text on your trial page and their account page.' } ] },
  { id: '2026-11-25', date: '2026-11-25', title: 'Reminders, payment instructions, offers and referral rewards', items: [
    { title: 'Renewal reminders', text: 'Choose the days your customers are reminded before their plan ends, or switch reminders off.' },
    { title: 'How customers pay you', text: 'Write your payment instructions. Customers see them when they renew and can tell you they paid.' },
    { title: 'Offers and referral rewards', text: 'Sell 6 or 12 months at a better price, and reward customers who bring friends with one tap.' } ] },
  { id: '2026-11-24', date: '2026-11-24', title: 'Money, messages, coupons and more', items: [
    { title: 'Money', text: 'Track who paid and who owes, and see a forecast of the credits your renewals will need.' },
    { title: 'Messages, coupons and imports', text: 'Message chosen customers, make discount coupons, import customers from a spreadsheet and send setup guides.' } ] },
];
const newsFor = (r) => {
  const seen = r.newsSeen || '', since = localDay(new Date(r.created || Date.now()));
  const unseen = RESELLER_NEWS.filter((n) => n.id > seen && n.date >= since).slice(0, 3);
  return { unseen, recent: RESELLER_NEWS.slice(0, 5), latest: RESELLER_NEWS[0].id };
};

// When the rules change, every reseller gets one note in their Aurora inbox (guard 1.55.0), so they know to open the panel, read what is new and agree.
function noticeRulesChanged() {
  if (store.rulesNoticeFor === RESELLER_RULES_VERSION) return;
  const now = Date.now(), list = Object.values(resellerList()).filter((r) => r.status === 'active' && r.userId && !rulesOk(r));
  const text = 'We updated the reseller rules. Open the Reseller panel to read what is new (it is short) and agree to continue making changes.';
  store.directMsgs = [...list.map((r) => ({ id: crypto.randomBytes(5).toString('hex'), batch: 'rules' + RESELLER_RULES_VERSION, reseller: '', userId: r.userId, from: 'Aurora', text, at: now })), ...(store.directMsgs || [])].slice(0, 3000);
  store.rulesNoticeFor = RESELLER_RULES_VERSION;
  recordAudit('Guard', `The reseller rules changed (${RESELLER_RULES_VERSION}): ${list.length} resellers were told in their inbox and must agree again`);
  saveStore();
}
const rulesOk = (r) => !!(r.rules && r.rules.v === RESELLER_RULES_VERSION);
// Reseller tools (guard 1.50.0)
// Reseller tools, part 2 (guard 1.51.0): labels, payments, coupons, messages
const cleanLabels = (v) => [...new Set((Array.isArray(v) ? v : []).map((x) => cleanText(x, 20)).filter(Boolean))].slice(0, 5);
const couponLabel = (c) => (c.type === 'percent' ? `${c.value}% off` : `$${c.value} off`);
const couponProblem = (c, planId) => {
  if (!c || c.on === false) return 'That code is not valid.';
  if (c.expires && c.expires < localDay(new Date())) return 'That code has expired.';
  if (c.max && (c.used || 0) >= c.max) return 'That code has been used up.';
  if (Array.isArray(c.planIds) && c.planIds.length && planId && !c.planIds.includes(planId)) return 'That code does not apply to this plan.';
  return '';
};
const couponPrice = (r, c, planId) => { const base = Number((r.prices || {})[planId]); if (!(base > 0)) return null; const v = c.type === 'percent' ? base * (1 - c.value / 100) : base - c.value; return Math.max(0, Math.round(v * 100) / 100); };
const slugName = (full) => { const t = String(full || '').toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '.').replace(/^\.+|\.+$/g, '').slice(0, 24); return t.length >= 3 ? t : 'customer'; };
const trialsTodayOf = (r) => { const today = localDay(new Date()); return Object.values(store.users).filter((u) => u.reseller === r.id && u.trial && u.created && localDay(new Date(u.created)) === today).length; };

// ---------- Reseller growth tools (guard 1.54.0) ----------
// Renewal reminders, payment instructions, bundles and referral rewards. The administrator sets what is on for everyone (Admin, Resellers);
// each reseller may switch a part off or change it for their own customers.
const clampInt = (v, lo, hi, d) => { const n = Math.round(Number(v)); return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : d; };
const cleanReward = (v) => ({ type: v && v.type === 'coupon' ? 'coupon' : 'days', days: clampInt(v && v.days, 1, 90, 7), percent: clampInt(v && v.percent, 1, 90, 10) });
// What a new sub-reseller costs their reseller to start: the owner sets the smallest number of credits that must be sent with the account (guard 1.72.0).
const subMinCredits = () => { const n = Math.round(Number((store.resellerDefaults || {}).subMinCredits)); return Number.isInteger(n) && n >= 1 && n <= 1000 ? n : 2; };
// A free trial costs no credits, but a reseller with no credits left can't start one until they have credits again (guard 1.72.0).
const trialsPaused = (r) => !!r && !(Number(r.credits) >= 1);
const TRIALS_PAUSED_TEXT = 'Free trials are paused because you have no credits left. Add credits to start trials again.';
function resDefaults() {
  const d = store.resellerDefaults || {};
  return { subMinCredits: subMinCredits(), reminders: d.reminders !== false, pay: d.pay !== false, referrals: d.referrals !== false, bundles: d.bundles !== false, health: d.health !== false, staff: d.staff !== false, scheduling: d.scheduling !== false, branding: d.branding !== false, checkout: d.checkout !== false, remindDays: cleanDays(d.remindDays) || remindDefault(), reward: cleanReward(d.reward) };
}
const optOf = (r, k) => { const o = (r && r.opts) || {}; return typeof o[k] === 'boolean' ? o[k] : resDefaults()[k]; };
const rewardOf = (r) => cleanReward((r && r.opts && r.opts.reward) || resDefaults().reward);
const remindDaysOfReseller = (r) => cleanDays(r && r.opts && r.opts.remindDays) || resDefaults().remindDays;
const payOf = (r) => (r && optOf(r, 'pay') && r.pay && (r.pay.text || r.pay.url) ? { text: r.pay.text || '', url: r.pay.url || '' } : null);
const FEATURE_KEYS = ['reminders', 'pay', 'referrals', 'bundles', 'health', 'staff', 'scheduling', 'branding', 'checkout'];
const optsView = (r) => ({ reminders: optOf(r, 'reminders'), pay: optOf(r, 'pay'), referrals: optOf(r, 'referrals'), bundles: optOf(r, 'bundles'), health: optOf(r, 'health'), staff: optOf(r, 'staff'), scheduling: optOf(r, 'scheduling'), branding: optOf(r, 'branding'), checkout: optOf(r, 'checkout'), remindDays: remindDaysOfReseller(r), reward: rewardOf(r),
  own: { reminders: typeof (r.opts || {}).reminders === 'boolean', pay: typeof (r.opts || {}).pay === 'boolean', referrals: typeof (r.opts || {}).referrals === 'boolean', bundles: typeof (r.opts || {}).bundles === 'boolean', health: typeof (r.opts || {}).health === 'boolean', staff: typeof (r.opts || {}).staff === 'boolean', scheduling: typeof (r.opts || {}).scheduling === 'boolean', checkout: typeof (r.opts || {}).checkout === 'boolean', branding: typeof (r.opts || {}).branding === 'boolean', remindDays: !!cleanDays((r.opts || {}).remindDays), reward: !!(r.opts || {}).reward }, defaults: resDefaults() });
const bundleCreditsOf = (b, plan) => (Number.isInteger(b.credits) && b.credits >= 0 ? b.credits : planCredits(plan) * b.times);
const bundleView = (r, b) => { const plan = (store.plans || []).find((p) => p.id === b.planId && p.active !== false && resellerPlanIds(r).includes(p.id)); return { id: b.id, name: b.name, planId: b.planId, planName: plan ? plan.name : '', times: b.times, price: b.price, credits: plan ? bundleCreditsOf(b, plan) : null, ok: !!plan }; };
// What a customer may pick: only bundles whose plan the reseller can still sell, and only while the reseller offers them.
const bundlesFor = (r) => (r && r.status === 'active' && optOf(r, 'bundles') ? (r.bundles || []).map((b) => bundleView(r, b)).filter((b) => b.ok) : []);
function referralPublic(x) { return { id: x.id, referrer: x.referrerName, friend: x.friendName, at: x.at, status: x.status, decidedAt: x.decidedAt || 0, given: x.given || null }; }
// Gives a referral reward: free days (on the end date) or a one-use discount coupon, and tells the customer in their inbox.
async function giveReferralReward(r, ref, opt, by) {
  const reward = cleanReward({ ...rewardOf(r), ...(opt || {}) }), both = !(opt && opt.both === false);
  const people = [{ id: ref.referrerId, who: 'referrer' }]; if (both && store.users[ref.friendId]) people.push({ id: ref.friendId, who: 'friend' });
  const done = [];
  for (const t of people) {
    const rec = store.users[t.id]; if (!rec) continue;
    let text, code = '';
    if (reward.type === 'days') {
      if (!giveDays(t.id, reward.days, `referral reward from ${r.name}`)) continue; // an account with no end date has nothing to extend
      text = t.who === 'referrer' ? `Thank you for telling a friend about Aurora! You got ${reward.days} free days.` : `Welcome! You got ${reward.days} free days for joining through a friend.`;
    } else {
      if ((r.coupons || []).length >= 20) { const old = r.coupons.filter((c) => /^THX/.test(c.code)).sort((a, b) => (a.at || 0) - (b.at || 0))[0]; if (old) r.coupons = r.coupons.filter((c) => c.id !== old.id); else throw new Error('You already have 20 coupons. Delete one, then try again.'); }
      code = 'THX' + crypto.randomBytes(3).toString('hex').toUpperCase();
      r.coupons = [{ id: crypto.randomBytes(5).toString('hex'), code, type: 'percent', value: reward.percent, expires: null, max: 1, used: 0, planIds: [], on: true, at: Date.now() }, ...(r.coupons || [])];
      text = `${t.who === 'referrer' ? 'Thank you for telling a friend about Aurora!' : 'Welcome!'} Here is ${reward.percent}% off your next renewal: code ${code}. Type it in when you ask for more time.`;
    }
    store.directMsgs = [{ id: crypto.randomBytes(5).toString('hex'), batch: 'ref' + ref.id, reseller: r.id, userId: t.id, from: r.name, text, at: Date.now() }, ...(store.directMsgs || [])].slice(0, 3000);
    done.push({ name: rec.name, who: t.who, code });
  }
  for (const t of people) { try { if (store.users[t.id]) await enforce(t.id); } catch { /* applied at the next check */ } }
  ref.status = 'given'; ref.decidedAt = Date.now(); ref.given = { type: reward.type, days: reward.type === 'days' ? reward.days : 0, percent: reward.type === 'coupon' ? reward.percent : 0, to: done.map((x) => x.name), codes: done.map((x) => x.code).filter(Boolean) };
  recordAudit(by, `Gave a referral reward (${reward.type === 'days' ? reward.days + ' free days' : reward.percent + '% coupon'}) to ${done.map((x) => x.name).join(' and ') || 'nobody (no end date)'}`);
  return ref.given;
}

// ---------- More reseller tools (guard 1.56.0): customer health, helpers (staff), scheduled changes and pauses, branding ----------
const MAX_STAFF = 5, MAX_SCHEDULED = 30;
const STAFF_PERMS = ['view', 'tickets', 'passwords', 'trials'];
const httpErr = (status, message) => { const e = new Error(message); e.http = status; return e; };
const daysBetween = (a, b) => Math.round((new Date(b + 'T12:00:00') - new Date(a + 'T12:00:00')) / 86400000);
const featureOff = (res, what) => send(res, 403, { error: `${what} is switched off for your account.` });
const staffPublic = (x) => ({ id: x.id, name: x.name, userName: x.userName, perms: { view: !!(x.perms || {}).view, tickets: !!(x.perms || {}).tickets, passwords: !!(x.perms || {}).passwords, trials: !!(x.perms || {}).trials }, status: x.status || 'active', created: x.created || 0 });
// A helper logs in with their own account and acts for one reseller, within what that reseller allowed. Never credits, prices, payments or settings.
function staffOfUser(userId) {
  for (const r of Object.values(resellerList())) { const x = (r.staff || []).find((y) => y.userId === userId && (y.status || 'active') === 'active'); if (x) return { reseller: r, staff: x }; }
  return null;
}
function staffGate(st, req, url) {
  const pth = url.pathname, m = req.method, perms = st.perms || {};
  if (pth === '/reseller/me' && m === 'GET') return null;
  if (perms.tickets && ((pth === '/reseller/tickets' && m === 'GET') || (pth === '/reseller/problems' && m === 'GET') || (m === 'POST' && /^\/reseller\/tickets\/[\w-]{1,32}\/(reply|solve|reopen)$/.test(pth)))) return null;
  if (perms.passwords && ((m === 'POST' && /^\/reseller\/customers\/[\w-]{1,64}\/(password|signout|device-remove)$/.test(pth)) || (m === 'GET' && /^\/reseller\/customers\/[\w-]{1,64}\/devices$/.test(pth)))) return null;
  if (perms.trials && pth === '/reseller/customers' && m === 'POST') return null; // forced to a free trial where the customer is made
  return { status: 403, error: 'Your role as a helper does not allow that.' };
}
function staffMe(r, st, devices) {
  const mine = Object.entries(store.users).filter(([, u]) => u.reseller === r.id).map(([id, u]) => { const c = publicCustomer(id, u, devices.get(id)); delete c.note; delete c.labels; return c; }).sort((a, b) => (a.daysLeft ?? 99999) - (b.daysLeft ?? 99999));
  const today = localDay(new Date()), trialsToday = Object.values(store.users).filter((u) => u.reseller === r.id && u.trial && u.created && localDay(new Date(u.created)) === today).length;
  return { reseller: true, staff: true, staffName: st.name, perms: staffPublic(st).perms, name: r.name, rules: { version: RESELLER_RULES_VERSION, accepted: true, required: false }, warnings: [], credits: null, plans: [], customers: (st.perms || {}).view ? mine : [],
    trialsLeft: trialsPaused(r) ? 0 : r.trialsUnlimited ? null : Math.max(0, cfg.resellerTrialsPerDay - trialsToday), trialsBlocked: trialsPaused(r), subMinCredits: subMinCredits(), trialsUnlimited: !!r.trialsUnlimited, ticketsOpen: (store.tickets || []).filter((t) => t.status === 'open' && store.users[t.userId] && store.users[t.userId].reseller === r.id).length,
    extensions: { pending: [], decided: [] }, ledger: [], subs: [], canAddSubs: false, opts: { health: false, staff: false, scheduling: false, branding: false, reminders: false, pay: false, referrals: false, bundles: false } };
}
// Light check of the playback numbers the apps report (last 7 days), for the health list.
function qualityFlag(userId) {
  const q = (store.quality || {})[userId]; if (!q) return null;
  const from = dayKey(Date.now() - 6 * 86400000); let min = 0, stalls = 0, starts = 0, startMs = 0, failed = 0;
  for (const [day, d] of Object.entries(q.days || {})) { if (day < from) continue; const l = d.live || {}; min += l.min || 0; stalls += l.stalls || 0; starts += l.starts || 0; startMs += l.startMs || 0; failed += l.failed || 0; }
  const perHour = min >= 5 ? stalls / (min / 60) : null, avgStart = starts ? startMs / starts / 1000 : null;
  if (failed >= 3) return `${failed} channels would not play this week`;
  if (perHour != null && perHour >= 4) return `Buffers about ${Math.round(perHour)} times an hour on live TV`;
  if (avgStart != null && avgStart > 10) return `Channels take ${Math.round(avgStart)} seconds to start`;
  return null;
}
async function healthFor(r) {
  const today = localDay(new Date());
  let seen = new Map();
  try { for (const u of (await emby('GET', '/Users')) || []) if (u.LastActivityDate) seen.set(u.Id, Date.parse(u.LastActivityDate)); } catch { seen = new Map(); }
  const owed = new Map();
  for (const pm of store.payments || []) if (pm.reseller === r.id && !pm.paid) owed.set(pm.userId, (owed.get(pm.userId) || 0) + pm.amount);
  const out = [];
  for (const [id, rec] of Object.entries(store.users)) {
    if (rec.reseller !== r.id) continue;
    const issues = [];
    if (owed.get(id) > 0) issues.push({ kind: 'overdue', sev: 3, text: `Owes $${Math.round(owed.get(id) * 100) / 100}` });
    if (rec.expires && isExpired(rec) && !rec.hold) { const ago = daysBetween(rec.expires, today); if (ago <= 7) issues.push({ kind: 'expired', sev: 2, text: ago <= 0 ? 'Ended today' : `Ended ${ago} day${ago === 1 ? '' : 's'} ago` }); }
    const live = !isExpired(rec) && !rec.hold;
    if (live) {
      const q = qualityFlag(id); if (q) issues.push({ kind: 'buffering', sev: 2, text: q });
      const last = seen.get(id), since = last ? Math.floor((Date.now() - last) / 86400000) : (rec.created ? Math.floor((Date.now() - rec.created) / 86400000) : 0);
      if (since >= 14) issues.push({ kind: 'quiet', sev: 1, text: last ? `Has not watched for ${since} days` : `Never signed in (added ${since} days ago)` });
    }
    if (issues.length) out.push({ id, name: rec.name, full: (rec.contact && rec.contact.full) || '', expires: rec.expires || null, issues: issues.sort((a, b) => b.sev - a.sev), sev: Math.max(...issues.map((x) => x.sev)) });
  }
  return out.sort((a, b) => b.sev - a.sev || b.issues.length - a.issues.length || a.name.localeCompare(b.name)).slice(0, 60);
}
// Puts a customer on hold or releases them. A pause with an end date lets them back by itself on that date and, if asked, adds the paused days back to their end date.
async function holdCustomer(id, hold, by, opts = {}) {
  const rec = store.users[id]; if (!rec) throw httpErr(404, 'That account no longer exists.');
  let user;
  try { user = await emby('GET', `/Users/${id}`); } catch (e) { throw httpErr(e.status === 404 ? 404 : 502, e.status === 404 ? 'That account no longer exists.' : e.message); }
  if (user.Policy?.IsAdministrator) throw httpErr(400, 'That account can\'t be put on hold.');
  try { await setDisabled(user, hold); } catch (e) { throw httpErr(502, 'Could not change the account: ' + e.message); }
  const today = localDay(new Date());
  if (hold) {
    rec.hold = true; delete store.disabledByGuard[id]; // a renewal must not switch it back on by itself
    rec.holdFrom = today;
    if (opts.until) { rec.holdUntil = opts.until; rec.holdKeep = opts.keepTime !== false; } else { delete rec.holdUntil; delete rec.holdKeep; }
    const devices = activeByUser(await emby('GET', '/Sessions')).get(id);
    for (const dv of devices ? devices.values() : []) { try { await signOutDevice({ Id: id, Name: rec.name }, dv, 'Your access is on hold. Please contact your reseller.'); } catch { /* next */ } }
  } else {
    if (rec.holdKeep && rec.holdFrom && rec.expires) { const paused = Math.max(0, daysBetween(rec.holdFrom, today)); if (paused) rec.expires = addDays(rec.expires, paused); }
    delete rec.hold; delete rec.holdFrom; delete rec.holdUntil; delete rec.holdKeep;
  }
  rec.updated = Date.now();
  recordAudit(by, `${hold ? (opts.until ? `Paused ${rec.name} until ${opts.until}` : 'Put on hold ' + rec.name) : 'Released ' + rec.name}`); saveStore();
  if (!hold) { try { await enforce(id); } catch { /* applied at the next check */ } }
  return rec;
}
async function renewNow(r, userId, planId, by) {
  const rec = store.users[userId];
  if (!rec || rec.reseller !== r.id) throw new Error('That customer no longer exists.');
  const plan = (store.plans || []).find((p) => p.id === planId && p.active !== false && resellerPlanIds(r).includes(p.id));
  if (!plan) throw new Error('That plan is not available any more.');
  const cost = planCredits(plan);
  if (r.credits < cost) throw new Error(`Not enough credits (it needs ${cost} and you have ${r.credits}).`);
  applyPlan(userId, rec.name, plan, 'extend'); rec.trial = false;
  creditEntry(r, -cost, 'Renewed ' + plan.name, by, { customer: rec.name, plan: plan.id });
  recordAudit(by, `Renewed ${rec.name} on ${plan.name} (${cost} credits)`); saveStore();
  try { await enforce(userId); } catch (e) { log('Applying', rec.name, 'failed:', e.message); }
  return rec;
}
function queueMessages(r, ids, text) {
  const batch = crypto.randomBytes(5).toString('hex'), now = Date.now();
  store.directMsgs = [...ids.map((userId) => ({ id: crypto.randomBytes(5).toString('hex'), batch, reseller: r.id, userId, from: r.name, text, at: now })), ...(store.directMsgs || [])].slice(0, 3000);
}
const noteReseller = (r, text) => { if (r.userId) store.directMsgs = [{ id: crypto.randomBytes(5).toString('hex'), batch: 'sched', reseller: '', userId: r.userId, from: 'Aurora', text, at: Date.now() }, ...(store.directMsgs || [])].slice(0, 3000); };
// Every minute: pauses that reach their end date, and scheduled renewals and messages that are due.
let schedBusy = false;
async function runSchedules() {
  if (schedBusy) return; schedBusy = true;
  try {
    const today = localDay(new Date()), hour = new Date().getHours();
    for (const [id, rec] of Object.entries(store.users)) {
      if (!(rec.hold && rec.holdUntil && rec.holdUntil <= today)) continue;
      try { await holdCustomer(id, false, 'Aurora Guard (pause ended)'); const r = resellerList()[rec.reseller]; if (r) { noteReseller(r, `${rec.name} is back: their pause ended.`); saveStore(); } }
      catch (e) { log('Could not end the pause of', rec.name, '-', e.message); }
    }
    let changed = false;
    for (const r of Object.values(resellerList())) {
      if (r.status !== 'active' || !(r.schedule || []).length) continue;
      for (const it of r.schedule) {
        if (it.status !== 'pending' || !(it.date < today || (it.date === today && (it.hour == null || hour >= it.hour)))) continue;
        const by = `${r.name} (scheduled)`;
        try {
          if (it.type === 'renew') { const rec = await renewNow(r, it.userId, it.planId, by); it.result = `Renewed until ${rec.expires}`; noteReseller(r, `Scheduled renewal done: ${rec.name} now ends ${rec.expires}.`); }
          else if (it.type === 'message') { const ids = (it.ids || []).filter((x) => store.users[x] && store.users[x].reseller === r.id); queueMessages(r, ids, it.text); recordAudit(by, `Sent a scheduled message to ${ids.length} customers`); it.result = `Sent to ${ids.length}`; }
          it.status = 'done';
        } catch (e) { it.status = 'skipped'; it.result = e.message; noteReseller(r, `A scheduled ${it.type === 'renew' ? 'renewal for ' + ((store.users[it.userId] || {}).name || 'a customer') : 'message'} was skipped: ${e.message}`); log('Scheduled item skipped for', r.name, '-', e.message); }
        it.doneAt = Date.now(); changed = true;
      }
      const keep = r.schedule.filter((x) => x.status === 'pending'), old = r.schedule.filter((x) => x.status !== 'pending').slice(-15);
      if (keep.length + old.length !== r.schedule.length) { r.schedule = [...keep, ...old]; changed = true; }
    }
    if (changed) saveStore();
  } finally { schedBusy = false; }
}
// How many free trials a reseller may start in a day: the Guard's number, or no limit when the administrator switched it off for that reseller (guard 1.53.0).
const trialCapOf = (r) => (r && r.trialsUnlimited ? Infinity : cfg.resellerTrialsPerDay);
const trialLinkState = (r) => { const t = r.trialLink || {}; return { paused: trialsPaused(r), on: !!t.on, code: t.code || '', made: t.made || 0, today: trialsTodayOf(r), limit: r.trialsUnlimited ? null : cfg.resellerTrialsPerDay, unlimited: !!r.trialsUnlimited }; };
const trialResellerByCode = (code) => { const c = String(code || '').trim().toUpperCase(); if (!/^[A-Z2-9]{8}$/.test(c)) return null; return Object.values(resellerList()).find((r) => r.status === 'active' && r.trialLink && r.trialLink.on && r.trialLink.code === c && (cfg.resellerRulesRequired === false || rulesOk(r))) || null; };
// A reseller's customer page (guard 1.60.0): aurora-streaming.org/account/?r=CODE shows their name, welcome text and contact details to their own customers.
const brandResellerByCode = (code) => { const c = String(code || '').trim().toUpperCase(); if (!/^[A-Z2-9]{8}$/.test(c)) return null; return Object.values(resellerList()).find((r) => r.status === 'active' && r.pageCode === c) || null; };
const newTrialCode = () => { const A = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'; let c = ''; const b = crypto.randomBytes(8); for (let i = 0; i < 8; i++) c += A[b[i] % A.length]; return c; };

// ---------- Paying on the account page (guard 1.77.0) ----------
// A reseller turns on ways to get paid. PayPal is automatic: the reseller connects their own PayPal business account (client ID and secret),
// the customer pays on PayPal's own page, and when they come back the guard captures the payment itself and switches the account on.
// Cash App, Venmo, Zelle and Apple Cash cannot tell the guard about a payment: the customer says they paid and the reseller approves it.
// Money always goes straight to the reseller; the guard never holds it and never sees a card number. Each activation uses the reseller's credits as before.
const CHECKOUT_MANUAL = [{ id: 'cashapp', name: 'Cash App' }, { id: 'venmo', name: 'Venmo' }, { id: 'zelle', name: 'Zelle' }, { id: 'applecash', name: 'Apple Cash' }];
const checkoutLive = (r) => !!r && r.status === 'active' && optOf(r, 'checkout') && !!(r.checkout && r.checkout.on);
const paypalLive = (r) => { const p = (r.checkout && r.checkout.paypal) || {}; return !!(p.on && p.connected && p.clientId && p.secret); };
const checkoutAuto = (r) => !(r.checkout && r.checkout.autoActivate === false);
function checkoutMethods(r) {
  const out = [];
  if (paypalLive(r)) out.push({ id: 'paypal', name: 'PayPal', auto: checkoutAuto(r), handle: '', label: '' });
  const man = (r.checkout && r.checkout.manual) || {};
  for (const m of CHECKOUT_MANUAL) if (man[m.id] && man[m.id].on && man[m.id].handle) out.push({ id: m.id, name: m.name, auto: false, handle: man[m.id].handle, label: 'Send to' });
  return out;
}
// The plans a customer may buy from this reseller: the ones they can sell and have put a price on.
const checkoutPlans = (r) => (store.plans || []).filter((p) => p.active !== false && resellerPlanIds(r).includes(p.id) && Number((r.prices || {})[p.id]) > 0)
  .map((p) => ({ id: p.id, name: p.name, price: Math.round(Number(r.prices[p.id]) * 100) / 100, length: p.length, unit: p.unit, connections: p.connections }));
const goodColor = (v) => (/^#[0-9a-fA-F]{6}$/.test(String(v || '')) ? String(v).toLowerCase() : '');
const goodLogo = (v) => (/^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/=]{20,52000}$/.test(String(v || '')) ? String(v) : '');
const brandOfReseller = (r) => { const b = r.brand || {}, ok = optOf(r, 'branding'), sup = supportOfReseller(r.id) || {};
  return { name: ok && b.name ? b.name : (sup.name || r.name), welcome: ok && b.welcome ? b.welcome : '', color: ok ? goodColor(b.color) : '', logo: ok ? goodLogo(b.logo) : '' }; };
function checkoutView(r) {
  const c = r.checkout || {}, p = c.paypal || {}, man = c.manual || {};
  return { allowed: optOf(r, 'checkout'), on: !!c.on, autoActivate: c.autoActivate !== false, siteUrl: cfg.siteUrl, pageCode: r.pageCode || '', link: r.pageCode ? `${cfg.siteUrl}/account/?r=${r.pageCode}` : '',
    paypal: { on: !!p.on, connected: !!p.connected, clientId: p.clientId || '', hasSecret: !!p.secret, sandbox: !!p.sandbox, error: p.error || '' },
    manual: CHECKOUT_MANUAL.map((m) => ({ id: m.id, name: m.name, on: !!(man[m.id] && man[m.id].on), handle: (man[m.id] && man[m.id].handle) || '' })),
    plans: checkoutPlans(r), pending: (store.orders || []).filter((o) => o.reseller === r.id && (o.status === 'waiting' || o.status === 'paid')).length };
}
const checkoutBusy = new Set();
const orderList = () => store.orders || (store.orders = []);
const publicOrder = (o) => ({ id: o.id, status: o.status, planName: o.planName, price: o.price, currency: o.currency, method: o.method, username: o.username, expires: o.expires || null, message: o.message || '', at: o.at });

// A call to PayPal's REST API. Never rejects. In the tests AURORA_TEST_PAYPAL points it at a fake PayPal on this machine.
function paypalRequest(c, method, path, headers, body) {
  return new Promise((resolve) => {
    let done = false, req = null;
    const fin = (x) => { if (!done) { done = true; try { req && req.destroy(); } catch {} resolve(x); } };
    try {
      const base = new URL(process.env.AURORA_TEST_PAYPAL || (c.sandbox ? 'https://api-m.sandbox.paypal.com' : 'https://api-m.paypal.com'));
      const payload = body === undefined ? '' : typeof body === 'string' ? body : JSON.stringify(body);
      const lib = base.protocol === 'http:' ? http : https;
      const opts = { method, hostname: base.hostname, port: base.port || undefined, path, timeout: 15000, headers: { 'User-Agent': `AuroraGuard/${VERSION}`, Accept: 'application/json', ...headers, 'Content-Length': Buffer.byteLength(payload) } };
      if (lib === https) opts.lookup = safeLookup;
      req = lib.request(opts, (r) => {
        let text = '';
        r.on('data', (d) => { if (text.length < 200000) text += d.toString('utf8'); });
        r.on('end', () => { let json = {}; try { json = JSON.parse(text); } catch { /* not JSON */ } fin({ status: r.statusCode, json }); });
        r.on('error', (e) => fin({ status: 0, json: {}, error: e.message }));
      });
      req.on('timeout', () => fin({ status: 0, json: {}, error: 'PayPal did not answer in time' }));
      req.on('error', (e) => fin({ status: 0, json: {}, error: e.message }));
      req.end(payload);
    } catch (e) { fin({ status: 0, json: {}, error: String((e && e.message) || e) }); }
  });
}
const paypalTokens = new Map();
async function paypalToken(c) {
  const key = [c.sandbox ? 's' : 'l', c.clientId, crypto.createHash('sha256').update(String(c.secret)).digest('hex').slice(0, 10)].join('|');
  const hit = paypalTokens.get(key);
  if (hit && hit.exp > Date.now() + 60000) return { token: hit.token };
  const basic = Buffer.from(`${c.clientId}:${c.secret}`).toString('base64');
  const x = await paypalRequest(c, 'POST', '/v1/oauth2/token', { Authorization: 'Basic ' + basic, 'Content-Type': 'application/x-www-form-urlencoded' }, 'grant_type=client_credentials');
  if (x.status !== 200 || !x.json.access_token) return { error: x.status === 401 ? 'PayPal refused that client ID and secret. Copy them again from the PayPal developer dashboard (Apps & Credentials), and check Live or Sandbox matches.' : `PayPal did not accept the sign-in (${x.error || x.json.error_description || 'it answered ' + x.status}).` };
  paypalTokens.set(key, { token: x.json.access_token, exp: Date.now() + (Number(x.json.expires_in) || 300) * 1000 });
  return { token: x.json.access_token };
}
// Starts a PayPal payment for one order: returns the page PayPal wants the customer to approve it on.
async function paypalCreate(r, o, plan, code) {
  const c = r.checkout.paypal, t = await paypalToken(c);
  if (t.error) return { error: t.error };
  const brand = brandOfReseller(r).name, back = `${cfg.siteUrl}/account/?pp=${o.id}${code ? '&r=' + encodeURIComponent(code) : ''}`;
  const body = { intent: 'CAPTURE',
    purchase_units: [{ reference_id: o.id, custom_id: o.id, description: cleanText(`${plan.name} - ${brand}`, 120), amount: { currency_code: o.currency, value: o.price.toFixed(2) } }],
    payment_source: { paypal: { experience_context: { brand_name: cleanText(brand, 120), user_action: 'PAY_NOW', shipping_preference: 'NO_SHIPPING', landing_page: 'LOGIN', return_url: back, cancel_url: back + '&cancel=1' } } } };
  const x = await paypalRequest(c, 'POST', '/v2/checkout/orders', { Authorization: 'Bearer ' + t.token, 'Content-Type': 'application/json', 'PayPal-Request-Id': o.id }, body);
  const link = ((x.json && x.json.links) || []).find((l) => l.rel === 'payer-action' || l.rel === 'approve');
  if ((x.status !== 200 && x.status !== 201) || !x.json.id || !link) return { error: `PayPal could not start the payment (${x.error || (x.json && x.json.message) || 'it answered ' + x.status}).` };
  return { id: x.json.id, url: link.href };
}
// Takes the payment the customer approved: ok only when PayPal says it is COMPLETED for exactly the amount asked.
async function paypalCapture(r, o) {
  const c = r.checkout.paypal, t = await paypalToken(c);
  if (t.error) return { error: t.error };
  const h = { Authorization: 'Bearer ' + t.token, 'Content-Type': 'application/json', 'PayPal-Request-Id': 'cap-' + o.id };
  let x = await paypalRequest(c, 'POST', `/v2/checkout/orders/${encodeURIComponent(o.ppOrderId)}/capture`, h, '{}');
  if (x.status === 422) x = await paypalRequest(c, 'GET', `/v2/checkout/orders/${encodeURIComponent(o.ppOrderId)}`, h); // already captured (a refresh of the page): look at what it says now
  if (x.status !== 200 && x.status !== 201) return { error: `PayPal did not complete the payment (${x.error || (x.json && x.json.message) || 'it answered ' + x.status}).` };
  const unit = ((x.json.purchase_units || [])[0]) || {}, cap = (((unit.payments || {}).captures) || [])[0];
  if (x.json.status !== 'COMPLETED' || !cap || cap.status !== 'COMPLETED') return { pending: true, status: x.json.status || '' };
  if (String((cap.amount || {}).currency_code) !== o.currency || Math.abs(Number((cap.amount || {}).value) - o.price) > 0.005) return { error: 'The amount PayPal took does not match the price. Nothing was switched on; the reseller will check it.', mismatch: true };
  return { ok: true, captureId: cap.id };
}

// Switches an order on: the account gets the plan, the reseller's credits pay for it, and the payment is noted. Returns {ok} or {error}.
async function fulfilOrder(o, r, by) {
  const plan = (store.plans || []).find((p) => p.id === o.planId && p.active !== false && resellerPlanIds(r).includes(p.id));
  if (!plan) return { error: 'That plan is not one this reseller can sell any more.' };
  const rec = store.users[o.userId];
  if (!rec) return { error: 'That account no longer exists.' };
  const cost = planCredits(plan);
  if (r.credits < cost) return { error: `Not enough credits: this costs ${cost} and there are ${r.credits}.` };
  applyPlan(o.userId, rec.name, plan, o.newAccount ? 'today' : 'extend', o.price);
  rec.trial = false; delete rec.pendingPay; rec.reseller = r.id;
  creditEntry(r, -cost, (o.newAccount ? 'New customer: ' : 'Renewed ') + plan.name, by, { customer: rec.name, plan: plan.id });
  store.payments = [{ id: crypto.randomBytes(5).toString('hex'), reseller: r.id, userId: o.userId, name: rec.name, at: Date.now(), amount: o.price, paid: true, method: o.method === 'paypal' ? 'PayPal' : (CHECKOUT_MANUAL.find((m) => m.id === o.method) || {}).name || o.method, note: o.captureId ? `PayPal ${o.captureId}` : 'Paid on the account page', plan: plan.name }, ...(store.payments || [])].slice(0, 5000);
  o.status = 'done'; o.doneAt = Date.now(); o.expires = rec.expires; o.message = '';
  hlNote('ok', 'Payment', `${rec.name} paid $${o.price} (${o.method === 'paypal' ? 'PayPal' : o.method}) for ${plan.name}. Account on until ${rec.expires}`);
  recordAction({ type: o.newAccount ? 'plan' : 'extended', userId: o.userId, name: rec.name, why: `paid on the account page (${o.method}): ${plan.name}, now ends ${rec.expires}` });
  recordAudit(by, `${o.newAccount ? 'Started' : 'Renewed'} ${rec.name} on ${plan.name} from an account page payment (${cost} credits)`);
  saveStore();
  try { await enforce(o.userId); } catch (e) { log('Applying', rec.name, 'failed:', e.message); }
  if (o.newAccount) copyAppDefaults(o.userId).catch(() => {});
  return { ok: true };
}
// A new customer's account is made when they start paying (so the password goes straight to Emby, not into the guard); it stays off until paid.
async function dropUnpaidAccount(o) {
  const rec = store.users[o.userId];
  if (!o.newAccount || !rec || !rec.pendingPay) return;
  delete store.users[o.userId];
  try { await emby('DELETE', `/Users/${o.userId}`); } catch { /* already gone */ }
}
async function sweepUnpaidOrders() {
  const cutoff = Date.now() - 3 * 86400000;
  for (const o of orderList()) {
    if (o.status === 'created' && o.at < cutoff) { o.status = 'expired'; await dropUnpaidAccount(o); }
  }
  saveStore();
}
const monthKey = (t) => { const d = new Date(t); return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0'); };
const warnActive = (r) => (r.warnings || []).filter((w) => !w.expires || w.expires > Date.now());
const warnPublic = (r) => warnActive(r).map((w) => ({ id: w.id, at: w.at, reason: w.reason, expires: w.expires || null }));
function publicReseller(r) {
  const customers = Object.values(store.users).filter((u) => u.reseller === r.id).length;
  const up = r.parent ? resellerList()[r.parent] : null;
  return { id: r.id, name: r.name, userId: r.userId, userName: r.userName, contact: r.contact || '', rulesOk: rulesOk(r), rulesAt: r.rules ? r.rules.at : 0, warnings: warnActive(r).length, credits: r.credits, status: r.status, plans: r.plans || [], customers, created: r.created, low: r.credits <= cfg.resellerLowCredits,
    parent: up ? up.id : '', parentName: up ? up.name : '', subs: subsOf(r).length, trialsUnlimited: !!r.trialsUnlimited };
}
// The contact details a reseller shows their own customers under Help (guard 1.33.0). A sub-reseller without any shows the one above them.
const phoneOk = (v) => /^[\d+\-() .]{3,30}$/.test(v);
function cleanSupport(b) {
  const out = { name: cleanText(b.name, 40), phone: cleanText(b.phone, 30), whatsapp: cleanText(b.whatsapp, 30), email: cleanText(b.email, 80), note: cleanText(b.note, 120) };
  if (out.phone && !phoneOk(out.phone)) return { error: 'The phone number can only have digits, spaces, + - ( ) and dots.' };
  if (out.whatsapp && !phoneOk(out.whatsapp)) return { error: 'The WhatsApp number can only have digits, spaces, + - ( ) and dots.' };
  if (out.email && !emailOk(out.email)) return { error: 'That email address does not look right.' };
  return Object.values(out).some(Boolean) ? { support: out } : { support: null };
}
function supportOfReseller(id) {
  const all = resellerList();
  for (let r = all[id], hops = 0; r && hops < 3; r = r.parent ? all[r.parent] : null, hops++) if (r.status === 'active' && r.support) return { ...r.support, from: r.name };
  return null;
}
function publicCustomer(id, rec, devices) {
  const c = rec.contact || {};
  return { id, name: rec.name, full: c.full || '', email: c.email || '', phone: c.phone || '', note: c.note || '', planId: rec.plan?.id || null, planName: rec.plan ? (rec.trial ? 'Free trial' : rec.plan.name) : '',
    trial: !!rec.trial, vod: !!rec.vod, live: !(rec.noLive || rec.noLiveRes), liveLocked: !!rec.noLive, radio: !(rec.noRadio || rec.noRadioRes), radioLocked: !!rec.noRadio, adult: !!rec.adult, cats: Array.isArray(rec.categories) ? rec.categories.length : null, catsCustom: !!rec.catsCustom, packs: Array.isArray(rec.packs) ? rec.packs : [], hold: !!rec.hold, expires: rec.expires || null, daysLeft: rec.expires ? daysUntil(rec.expires) : null, expired: isExpired(rec), devices: devices ? devices.size : 0, created: rec.created || null,
    labels: cleanLabels(rec.labels), remind: cleanDays(rec.remind), remindDefault: remindDefault(),
    discount: rec.discount && !rec.discount.usedAt ? `${rec.discount.code} (${discountLabel(rec.discount)})` : '' };
}
// New accounts start with the same Aurora settings the first administrator has (Live TV source, Requests, update lock, playback).
async function copyAppDefaults(newUserId) {
  try {
    const users = await emby('GET', '/Users');
    const admin = (users || []).find((u) => u.Policy?.IsAdministrator);
    if (!admin) return;
    for (const id of ['aurora-livetv', 'aurora-requests', 'aurora-app', 'aurora-playback']) {
      try {
        const prefs = await emby('GET', `/DisplayPreferences/${id}`, { query: { userId: admin.Id, client: 'aurora' } });
        const raw = prefs?.CustomPrefs?.config;
        if (!raw) continue;
        await emby('POST', `/DisplayPreferences/${id}`, { query: { userId: newUserId, client: 'aurora' }, body: { Id: id, Client: 'aurora', SortBy: 'SortName', SortOrder: 'Ascending', RememberIndexing: false, RememberSorting: false,
          ScrollDirection: 'Horizontal', ShowBackdrop: false, ShowSidebar: false, PrimaryImageHeight: 0, PrimaryImageWidth: 0, CustomPrefs: { config: raw } } });
      } catch { /* that setting is not set up: skip it */ }
    }
  } catch (e) { log('Copying the Aurora settings to a new account failed:', e.message); }
}
async function newEmbyAccount(name, password) {
  const u = await emby('POST', '/Users/New', { body: { Name: name } });
  if (!u?.Id) throw new Error('Emby did not return the new account');
  try {
    await emby('POST', `/Users/${u.Id}/Password`, { body: { Id: u.Id, ResetPassword: true } });
    await emby('POST', `/Users/${u.Id}/Password`, { body: { Id: u.Id, CurrentPw: '', NewPw: password } });
  } catch (e) { await emby('DELETE', `/Users/${u.Id}`).catch(() => {}); throw new Error('Could not set the password: ' + e.message); }
  kickRequestsSync(); // a customer made here is imported into Seerr a few seconds later
  return u;
}
// ---------- Requests (Seerr) import (guard 1.24.0) ----------
// Seerr only lets people use Requests once they exist in it. Every Emby account is a customer whoever added it (the admin in the
// app, a reseller, a sub-reseller, a sign-up), so the guard looks for accounts Seerr doesn't have yet and imports them, a moment after a
// customer is made here and every couple of minutes for the ones made elsewhere. Reseller accounts (panel only) are left out. The API key
// is only ever sent to Seerr and is never written to the log.
function plainRequest(address, { method = 'GET', headers = {}, body, timeoutMs = 15000 } = {}) {
  return new Promise((resolve) => {
    let settled = false, req = null, timer = null;
    const done = (r) => { if (settled) return; settled = true; clearTimeout(timer); try { req && req.destroy(); } catch {} resolve(r); };
    try {
      const u = new URL(address);
      const data = body === undefined ? null : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
      const h = { 'User-Agent': `AuroraGuard/${VERSION}`, Accept: 'application/json', ...headers };
      if (data) { h['Content-Type'] = h['Content-Type'] || 'application/json'; h['Content-Length'] = data.length; }
      timer = setTimeout(() => done({ status: 0, text: '', error: 'timed out' }), timeoutMs);
      req = (u.protocol === 'https:' ? https : http).request(u, { method, headers: h, timeout: timeoutMs - 1000 }, (r) => {
        const chunks = []; let size = 0;
        r.on('data', (c) => { size += c.length; if (size < 8 * 1024 * 1024) chunks.push(c); });
        r.on('end', () => done({ status: r.statusCode, text: Buffer.concat(chunks).toString('utf8'), error: '' }));
        r.on('error', (e) => done({ status: 0, text: '', error: e.message }));
      });
      req.on('timeout', () => done({ status: 0, text: '', error: 'timed out' }));
      req.on('error', (e) => done({ status: 0, text: '', error: e.message }));
      req.end(data || undefined);
    } catch (e) { done({ status: 0, text: '', error: String((e && e.message) || e) }); }
  });
}

// ---------- Live TV relay (guard 1.52.0) ----------
// A web browser (and the Windows app) can't fetch a TV provider's channel list or streams itself: providers answer with plain http,
// which a secure page may not use, and don't allow web pages to read what they send. So Aurora asks the Guard, and the Guard
// fetches it and passes it on. It is NOT an open proxy: a signed-in person (not expired) can only reach addresses that belong to the
// providers set up in Aurora, and the pictures, streams and playlist parts those providers point to.
const relay = { perUser: new Map(), total: 0, hosts: new Set(), hostsAt: 0, learned: new Map(), userHosts: new Map() };
const relayHostKey = (u) => { try { const x = new URL(u); return x.hostname.toLowerCase() + ':' + (x.port || (x.protocol === 'https:' ? '443' : '80')); } catch { return ''; } };
function relaySecret() { if (!store.relaySecret) { store.relaySecret = crypto.randomBytes(32).toString('hex'); saveStore(); } return store.relaySecret; }
const relaySign = (u) => crypto.createHmac('sha256', relaySecret()).update(u).digest('base64url').slice(0, 24);
const relayError = (status, message) => { const e = new Error(message); e.relayStatus = status; return e; };
function relayPrivate(ip) {
  const a = String(ip || '').toLowerCase();
  if (a.startsWith('::ffff:')) return relayPrivate(a.slice(7));
  if (net.isIPv4(a)) { const [x, y] = a.split('.').map(Number); return x === 0 || x === 10 || x === 127 || (x === 169 && y === 254) || (x === 172 && y >= 16 && y <= 31) || (x === 192 && y === 168) || (x === 100 && y >= 64 && y <= 127) || x >= 224; }
  return a === '::1' || a === '::' || /^f[cd]/.test(a) || /^fe[89ab]/.test(a);
}
async function relayResolve(host, allowPrivate) {
  const bare = host.replace(/^\[|\]$/g, '');
  const r = net.isIP(bare) ? { address: bare, family: net.isIP(bare) } : await dns.promises.lookup(bare);
  if (!allowPrivate && relayPrivate(r.address)) throw relayError(403, 'That address is on a private network.');
  return r;
}
// The addresses of the providers set up in Aurora: the main one, the other providers, the administrator's own channels, and (below) this person's own.
async function relayAllowedHosts() {
  if (Date.now() - relay.hostsAt < 60000) return relay.hosts;
  const set = new Set(), add = (a) => { const k = a ? relayHostKey(provWithScheme(String(a))) : ''; if (k) set.add(k); };
  try { const m = await mainProviderConfig(); add(m.type === 'm3u' ? m.m3uUrl : m.server); } catch { /* not set up */ }
  try { for (const b of backupProviders()) add(b.type === 'm3u' ? b.m3uUrl : b.server); } catch { /* none */ }
  try {
    const c = chanStore();
    for (const i of c.items || []) { add(i.url); for (const b of i.backups || []) add(b.url); }
    for (const e of Object.values(c.edits || {})) { add(e.url); for (const b of e.backups || []) add(b.url); }
  } catch { /* none */ }
  relay.hosts = set; relay.hostsAt = Date.now();
  return set;
}
async function relayUserHost(me, token) {
  const hit = relay.userHosts.get(me.Id);
  if (hit && hit.until > Date.now()) return hit.key;
  let key = '';
  try {
    const prefs = await emby('GET', '/DisplayPreferences/aurora-livetv', { token, query: { userId: me.Id, client: 'aurora' } });
    const c = JSON.parse((prefs && prefs.CustomPrefs && prefs.CustomPrefs.config) || 'null');
    if (c && c.type) key = relayHostKey(provWithScheme(String(c.type === 'm3u' ? c.m3uUrl : c.server || '')));
  } catch { /* use the shared providers only */ }
  relay.userHosts.set(me.Id, { key, until: Date.now() + 60000 });
  if (relay.userHosts.size > 2000) relay.userHosts.delete(relay.userHosts.keys().next().value);
  return key;
}
// Addresses found inside a provider's own channel list (pictures, streams on other servers) may be used for the next few hours.
function relayLearn(text) {
  const until = Date.now() + 6 * 3600000; let n = 0;
  for (const m of String(text).matchAll(/https?:\/\/[^\s"'<>,\\]+/g)) {
    const k = relayHostKey(m[0]); if (!k) continue;
    relay.learned.set(k, until); if (++n >= 20000) break;
  }
  while (relay.learned.size > 50000) relay.learned.delete(relay.learned.keys().next().value);
}
// Opens the provider's address (following its redirects) and gives back the answer, still streaming.
async function relayOpen(address, headers, allowPrivate) {
  let current = address;
  for (let hop = 0; hop < 6; hop++) {
    const u = new URL(current);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') throw relayError(400, 'Only http and https addresses can be used.');
    const ip = await relayResolve(u.hostname, allowPrivate && hop === 0);
    const out = await new Promise((resolve, reject) => {
      const rq = (u.protocol === 'https:' ? https : http).request(u, { method: 'GET', headers, timeout: 20000, lookup: (h, o, cb) => (o && o.all ? cb(null, [{ address: ip.address, family: ip.family }]) : cb(null, ip.address, ip.family)) }, (up) => resolve({ up, rq }));
      rq.on('timeout', () => rq.destroy(new Error('timed out')));
      rq.on('error', reject);
      rq.end();
    });
    const code = out.up.statusCode || 0;
    if (code >= 300 && code < 400 && out.up.headers.location) { out.up.resume(); current = new URL(out.up.headers.location, current).href; continue; }
    return { ...out, url: current };
  }
  throw relayError(502, 'The provider sent too many redirects.');
}
const relayRead = (up, max) => new Promise((resolve, reject) => {
  const chunks = []; let size = 0;
  up.on('data', (c) => { size += c.length; if (size > max) { up.destroy(); reject(relayError(413, 'That was too large to pass on.')); } else chunks.push(c); });
  up.on('end', () => resolve(Buffer.concat(chunks)));
  up.on('error', reject);
});
// An HLS playlist: every address in it is changed to go through the relay too (signed, so only what this playlist names can be fetched).
function relayRewrite(text, base, userId) {
  const one = (a) => { let abs; try { abs = new URL(a, base).href; } catch { return a; } return `/relay?u=${encodeURIComponent(abs)}&s=${relaySign(abs)}&userId=${encodeURIComponent(userId)}`; };
  return String(text).split(/\r?\n/).map((line) => {
    if (!line.trim()) return line;
    if (line.startsWith('#')) return line.replace(/URI="([^"]+)"/g, (m, a) => `URI="${one(a)}"`);
    return one(line.trim());
  }).join('\n');
}
// Channel lists and guide answers are kept for 90 seconds and given to whoever asks next (guard 1.80.1): everyone uses the same provider,
// so one answer serves all. It also stops a screen that asks for the guide channel by channel from using up the provider's connections.
const relayListCache = new Map();
const relayCacheGet = (target) => { const e = relayListCache.get(target); if (!e) return null; if (Date.now() - e.at > 90000) { relayListCache.delete(target); return null; } return e; };
function relayCachePut(target, body, ctype) {
  if (body.length > 12 * 1024 * 1024) return;
  relayListCache.delete(target); relayListCache.set(target, { at: Date.now(), body, ctype });
  let total = 0; for (const e of relayListCache.values()) total += e.body.length;
  while ((total > 96 * 1024 * 1024 || relayListCache.size > 80) && relayListCache.size) { const k = relayListCache.keys().next().value; total -= relayListCache.get(k).body.length; relayListCache.delete(k); }
}
function relaySendList(req, res, cors, body, ctype) {
  const gz = /\bgzip\b/.test(String(req.headers['accept-encoding'] || ''));
  const out = gz ? zlib.gzipSync(body) : body;
  res.writeHead(200, { ...cors, 'Content-Type': ctype || 'text/plain; charset=utf-8', 'Content-Length': out.length, ...(gz ? { 'Content-Encoding': 'gzip' } : {}) });
  return res.end(out);
}
// ---------- The TV guide, kept once for everyone (guard 1.86.0) ----------
// Each Android device used to download the provider's whole guide file (tens of megabytes) and read it itself, which is slow on a TV stick
// and a lot of load on the provider. Now the guard downloads it once, keeps the next few hours of every channel in the same compact
// format the app saves, and hands that to the devices. A device that cannot reach this still downloads from the provider.
const GUIDE_BEFORE = 3600000, GUIDE_AHEAD = 14 * 3600000, GUIDE_PER = 40, GUIDE_MAX = 450000, GUIDE_DESC = 180, GUIDE_FRESH = 3 * 3600000;
const guideKeep = new Map(); // address -> { at, gz, channels, programmes, building, tried, error }
const guideEntities = (t) => String(t).replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1').replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (m, e) => {
  const l = e.toLowerCase();
  if (l === 'amp') return '&'; if (l === 'lt') return '<'; if (l === 'gt') return '>'; if (l === 'quot') return '"'; if (l === 'apos') return "'";
  const n = l[1] === 'x' ? parseInt(l.slice(2), 16) : parseInt(l.slice(1), 10);
  try { return String.fromCodePoint(n); } catch { return ''; }
});
const guideAttr = (tag, name) => { const m = new RegExp('\\b' + name + '\\s*=\\s*(?:"([^"]*)"|\'([^\']*)\')', 'i').exec(tag); return m ? guideEntities(m[1] !== undefined ? m[1] : m[2]) : null; };
function guideTime(str) {
  const m = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})(?:\s*([+-])(\d{2}):?(\d{2}))?/.exec(String(str || '').trim());
  if (!m) return 0;
  let t = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]);
  if (m[7]) t -= (m[7] === '-' ? -1 : 1) * ((+m[8]) * 60 + (+m[9])) * 60000;
  return t;
}
// Reads an XMLTV stream (plain text chunks) and keeps the window the app wants. Returns { text, channels, programmes } in the app's saved format.
async function guideParse(source, address, now) {
  const from = now - GUIDE_BEFORE, to = now + GUIDE_AHEAD, decoder = new (require('string_decoder').StringDecoder)('utf8');
  const chans = new Map(), progs = new Map(); let count = 0, buf = '', seen = 0;
  const re = /<(channel|programme)\b([^>]*?)(\/>|>([\s\S]*?)<\/\1>)/g;
  const clean = (x) => String(x == null ? '' : x).replace(/[\t\r\n]/g, ' ');
  const eat = () => {
    re.lastIndex = 0; let m, end = 0;
    while ((m = re.exec(buf))) {
      end = re.lastIndex; seen++;
      if (m[1] === 'channel') {
        const id = guideAttr(m[2], 'id'); if (!id) continue;
        const name = /<display-name\b[^>]*>([\s\S]*?)<\/display-name>/i.exec(m[4] || ''), icon = /<icon\b[^>]*\bsrc\s*=\s*["']([^"']*)["']/i.exec(m[4] || '');
        chans.set(id.trim().toLowerCase(), [name ? guideEntities(name[1]).trim() : '', icon ? guideEntities(icon[1]) : '']);
      } else {
        const ch = guideAttr(m[2], 'channel'), st = guideTime(guideAttr(m[2], 'start')), en = guideTime(guideAttr(m[2], 'stop'));
        if (!ch || !(en > from && st < to && en > st) || count >= GUIDE_MAX) continue;
        const t = /<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(m[4] || ''); if (!t) continue;
        const title = guideEntities(t[1]).trim(); if (!title) continue;
        const d = /<desc\b[^>]*>([\s\S]*?)<\/desc>/i.exec(m[4] || ''); let desc = d ? guideEntities(d[1]).trim() : '';
        if (desc.length > GUIDE_DESC) desc = desc.slice(0, GUIDE_DESC - 1) + '\u2026';
        const k = ch.trim().toLowerCase(); let list = progs.get(k); if (!list) progs.set(k, list = []);
        if (list.length >= GUIDE_PER) continue;
        list.push([st, en, title, desc]); count++;
      }
    }
    buf = buf.slice(end);
    if (buf.length > 4 * 1024 * 1024) buf = buf.slice(-200000); // never an unbounded leftover
  };
  for await (const chunk of source) { buf += typeof chunk === 'string' ? chunk : decoder.write(chunk); eat(); if (seen % 2000 === 0) await new Promise((r) => setImmediate(r)); }
  buf += decoder.end(); eat();
  if (!chans.size && !progs.size) throw new Error("The address did not return a TV guide (XMLTV).");
  const keys = new Set([...chans.keys(), ...progs.keys()]), lines = [clean(address) + '\t' + now + '\t' + count];
  for (const k of keys) {
    const ch = chans.get(k) || ['', ''], list = (progs.get(k) || []).sort((a, b) => a[0] - b[0]);
    lines.push(clean(k) + '\t' + clean(ch[0]) + '\t' + clean(ch[1]) + '\t[' + list.map((x) => '[' + x[0] + ',' + x[1] + ',' + JSON.stringify(x[2]) + ',' + JSON.stringify(x[3]) + ']').join(',') + ']');
  }
  return { text: lines.join('\n') + '\n', channels: keys.size, programmes: count };
}
// The provider's bytes, unzipped. A guide can come gzipped as a file, gzipped by the web server, or both, so up to two layers are
// taken off, each recognised by its first two bytes. The answer is read piece by piece in order (guard 1.91.1: peeking at the first
// piece with a "data" listener let the pieces after it slip away, which broke the unzipping: "invalid block type").
async function* guideBytes(source) {
  let stage = source;
  for (let depth = 0; depth < 2; depth++) {
    const it = stage[Symbol.asyncIterator]();
    const first = await it.next();
    if (first.done) return;
    const head = first.value;
    const rest = (async function* () { yield head; for (;;) { const n = await it.next(); if (n.done) return; yield n.value; } })();
    if (!(head.length >= 2 && head[0] === 0x1f && head[1] === 0x8b)) { yield* rest; return; }
    const gun = zlib.createGunzip(), src = require('stream').Readable.from(rest, { objectMode: false });
    src.on('error', (e) => gun.destroy(e));
    src.pipe(gun);
    stage = gun;
  }
  yield* stage;
}
async function guideDownload(address, allowPrivate) {
  const opened = await relayOpen(address, { 'User-Agent': 'VLC/3.0.20 LibVLC/3.0.20', Accept: '*/*', 'Accept-Encoding': 'gzip', Connection: 'close' }, allowPrivate);
  const up = opened.up;
  if ((up.statusCode || 0) >= 400) { up.resume(); throw new Error(`The provider answered ${up.statusCode}`); }
  const deadline = setTimeout(() => up.destroy(new Error('The provider took more than 10 minutes to send its guide')), 10 * 60000);
  up.on('error', () => { /* reported through the reading below; never an unhandled error that would stop the guard */ });
  try { return await guideParse(guideBytes(up), address, Date.now()); }
  finally { clearTimeout(deadline); up.destroy(); }
}
function guideStart(address, allowPrivate) {
  let e = guideKeep.get(address);
  if (!e) { e = { at: 0, gz: null, channels: 0, programmes: 0, building: null, tried: 0, error: '' }; guideKeep.set(address, e); }
  if (e.building) return e;
  if (Date.now() - e.tried < 60000) return e; // a failed try is not repeated for a minute
  e.tried = Date.now();
  e.building = (async () => {
    try {
      const r = await guideDownload(address, allowPrivate);
      e.gz = await new Promise((res, rej) => zlib.gzip(Buffer.from(r.text, 'utf8'), (er, b) => (er ? rej(er) : res(b))));
      e.at = Date.now(); e.channels = r.channels; e.programmes = r.programmes; e.error = '';
    } catch (er) { e.error = String(er.message || er).slice(0, 120); hlNote('warn', 'TV guide could not be kept', e.error); }
    finally { e.building = null; }
    while (guideKeep.size > 4) { const old = [...guideKeep.entries()].sort((a, b) => a[1].at - b[1].at)[0]; if (old && old[0] !== address) guideKeep.delete(old[0]); else break; }
  })();
  return e;
}
async function guideRoute(req, res, url, token) {
  const me = await userOfToken(token, url.searchParams.get('userId'));
  if (!me) return send(res, 401, { error: 'Not signed in' });
  if (cfg.guideKeep === false) return send(res, 404, { error: 'The guard is not keeping the TV guide.' });
  if (!me.Policy?.IsAdministrator && (store.users[me.Id]?.noLive || store.users[me.Id]?.noLiveRes)) return send(res, 403, { error: 'Live TV is not switched on for this account.' });
  const target = String(url.searchParams.get('u') || '').slice(0, 4000);
  if (!/^https?:\/\//i.test(target)) return send(res, 400, { error: 'No address given.' });
  const key = relayHostKey(target), shared = (await relayAllowedHosts()).has(key);
  if (!shared && key !== await relayUserHost(me, token)) return send(res, 403, { error: 'That address does not belong to one of your TV providers.' });
  if (overLimit('guide', me.Id, 40, 3600000)) return send(res, 429, { error: 'Slow down.' });
  if (!guideKeep.has(target) && [...guideKeep.values()].filter((g) => g.building).length >= 2) return send(res, 503, { error: 'The guard is busy getting another guide. Try again in a minute.' });
  const e = guideStart(target, shared);
  const have = () => e.gz && Date.now() - e.at < 6 * 3600000;
  if (e.gz && Date.now() - e.at > GUIDE_FRESH && !e.building) guideStart(target, shared); // older than three hours: ask the provider again, keep serving this one meanwhile
  if (!have() && e.building) { await Promise.race([e.building, new Promise((r) => setTimeout(r, 35000))]); }
  if (have()) { res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Content-Encoding': 'gzip', 'Content-Length': e.gz.length, 'Cache-Control': 'no-store', 'X-Guide-Age': String(Math.round((Date.now() - e.at) / 1000)) }); return res.end(e.gz); }
  if (e.building) return send(res, 202, { building: true });
  return send(res, 502, { error: e.error || 'The guard could not get the guide from the provider.' });
}
async function relayRoute(req, res, url, token) {
  const cors = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'X-Emby-Token, X-Aurora-User, Content-Type, Range', 'Access-Control-Expose-Headers': 'Content-Length, Content-Range, Content-Type', 'Cache-Control': 'no-store' };
  if (url.pathname === '/relay/info') return send(res, 200, { enabled: cfg.liveRelay !== false, version: VERSION });
  if (cfg.liveRelay === false) return send(res, 503, { error: 'Live TV in a browser is switched off on this server.' });
  const kind = ['list', 'img'].includes(url.searchParams.get('kind')) ? url.searchParams.get('kind') : 'stream';
  const tok = token || (kind === 'img' ? String(url.searchParams.get('token') || '') : '');
  const me = await userOfToken(tok, url.searchParams.get('userId'));
  if (!me) return send(res, 401, { error: 'Not signed in' });
  if (!me.Policy?.IsAdministrator && isExpired(store.users[me.Id])) return send(res, 403, { error: 'This account has expired.' });
  if (!me.Policy?.IsAdministrator && (store.users[me.Id]?.noLive || store.users[me.Id]?.noLiveRes)) return send(res, 403, { error: 'Live TV is not switched on for this account.' });
  const target = String(url.searchParams.get('u') || '').slice(0, 4000), sig = String(url.searchParams.get('s') || '');
  if (!/^https?:\/\//i.test(target)) return send(res, 400, { error: 'No address given.' });
  const signed = !!sig && sig === relaySign(target), key = relayHostKey(target);
  // A provider the administrator set up may be on the home network. One a customer typed into their own settings may only be on the internet: otherwise
  // any customer could point it at the router, Emby or another device in the house and read the answer (guard 1.58.1).
  const shared = (await relayAllowedHosts()).has(key);
  const listed = shared || key === await relayUserHost(me, tok);
  if (!signed) {
    if (!listed && !(relay.learned.get(key) > Date.now())) return send(res, 403, { error: 'That address does not belong to one of your TV providers.' });
    if (kind === 'list') { const hit = relayCacheGet(target); if (hit) return relaySendList(req, res, cors, hit.body, hit.ctype); } // an answer from the last 90 seconds costs nothing
    if (kind === 'list' && overLimit('relay-list', me.Id, 1200, 3600000)) { hlError('relay-list-limit'); return send(res, 429, { error: 'Too many channel list requests. Please wait a while.' }); }
    if (kind === 'stream' && overLimit('relay-start', me.Id, 400, 3600000)) return send(res, 429, { error: 'Too many channel changes. Please wait a moment.' });
  }
  const ua = String(url.searchParams.get('ua') || '').replace(/[^\x20-\x7E]/g, '').slice(0, 120) || 'VLC/3.0.20 LibVLC/3.0.20';
  const headers = { 'User-Agent': ua, Accept: '*/*', Connection: 'close', 'Accept-Encoding': 'identity' };
  if (req.headers.range && kind === 'stream') headers.Range = String(req.headers.range).slice(0, 80);
  // One person only holds a few streams at once; changing channel quickly closes the oldest instead of failing.
  let mine = null;
  if (kind === 'stream' && !signed) {
    // Count the streams that are really open now (a running total can drift and then refuse everyone: guard 1.79.1).
    let openNow = 0; for (const [uid, set] of relay.perUser) { if (!set.size) relay.perUser.delete(uid); else openNow += set.size; }
    relay.total = openNow;
    if (openNow >= (Number(cfg.liveRelayMax) || 120)) { hlError('relay-busy', `${openNow} streams open`); return send(res, 503, { error: 'The server is busy with other viewers. Try again in a moment.' }); }
    mine = relay.perUser.get(me.Id) || new Set(); relay.perUser.set(me.Id, mine);
    while (mine.size >= (Number(cfg.liveRelayPerUser) || 4)) { const old = mine.values().next().value; mine.delete(old); try { old.destroy(); } catch { /* gone */ } hlNote('warn', 'Live TV stream closed', `${me.Name} had more than ${Number(cfg.liveRelayPerUser) || 4} channels open (split screen or quick flipping); the oldest was closed`); }
  }
  let opened;
  try { opened = await relayOpen(target, headers, shared); }
  catch (e) { if (!e.relayStatus) { hlProvider(false); hlError('provider-down', String(e.message || '').slice(0, 80)); } return send(res, e.relayStatus || 502, { error: e.relayStatus ? e.message : `Could not reach the TV provider (${e.message || 'no answer'}).` }); }
  // A channel change closes the old stream and opens the new one at once, and some providers still count the old one for a moment and answer 458 or 429.
  // Waiting a second and asking again clears most of those without the viewer seeing an error (guard 1.84.3).
  if (kind === 'stream' && (opened.up.statusCode === 458 || opened.up.statusCode === 429)) {
    try { opened.up.destroy(); opened.rq.destroy(); } catch { /* gone */ }
    await new Promise((r) => setTimeout(r, 1500));
    try { opened = await relayOpen(target, headers, shared); } catch (e) { return send(res, e.relayStatus || 502, { error: e.relayStatus ? e.message : `Could not reach the TV provider (${e.message || 'no answer'}).` }); }
  }
  const { up, rq } = opened, status = up.statusCode || 502, ctype = String(up.headers['content-type'] || '');
  const closeAll = () => { try { up.destroy(); } catch { /* gone */ } try { rq.destroy(); } catch { /* gone */ } };
  res.on('close', closeAll);
  try {
    if (status >= 400) { hlProviderStatus(status, kind); up.resume(); return send(res, status === 404 ? 404 : 502, { error: `The TV provider answered ${status}.` }); }
    hlProvider(true);
    const isHls = /mpegurl/i.test(ctype) || /\.m3u8$/i.test(new URL(opened.url).pathname);
    if (kind === 'list' || kind === 'img' || (kind === 'stream' && isHls)) {
      const max = kind === 'list' ? 80 * 1024 * 1024 : kind === 'img' ? 3 * 1024 * 1024 : 4 * 1024 * 1024;
      const body = await relayRead(up, max);
      if (kind === 'img') {
        if (!/^image\//i.test(ctype)) return send(res, 415, { error: 'That is not a picture.' });
        res.writeHead(200, { ...cors, 'Content-Type': ctype, 'Content-Length': body.length, 'Cache-Control': 'private, max-age=86400' });
        return res.end(body);
      }
      if (kind === 'list') {
        const text = body.toString('utf8');
        relayLearn(text);
        if (!signed) relayCachePut(target, body, ctype);
        return relaySendList(req, res, cors, body, ctype);
      }
      const text = relayRewrite(body.toString('utf8'), opened.url, me.Id);
      res.writeHead(200, { ...cors, 'Content-Type': 'application/vnd.apple.mpegurl' });
      return res.end(text);
    }
    // A stream: passed on as it arrives. A stream that stops sending for 45 seconds is closed.
    const head = { ...cors, 'Content-Type': ctype || 'video/mp2t' };
    for (const h of ['content-length', 'content-range', 'accept-ranges']) if (up.headers[h]) head[h.replace(/(^|-)(\w)/g, (m, a, b) => a + b.toUpperCase())] = up.headers[h];
    res.writeHead(status, head);
    if (mine) { mine.add(res); res.on('close', () => { mine.delete(res); }); }
    let idle = setTimeout(closeAll, 45000);
    up.on('data', () => { clearTimeout(idle); idle = setTimeout(closeAll, 45000); });
    const stop = () => clearTimeout(idle);
    up.on('end', stop); up.on('close', stop); res.on('close', stop);
    up.on('error', () => { try { res.destroy(); } catch { /* gone */ } });
    up.pipe(res);
  } catch (e) {
    if (!res.headersSent) send(res, e.relayStatus || 502, { error: e.relayStatus ? e.message : 'The stream stopped.' }); else try { res.destroy(); } catch { /* gone */ }
  }
}
let requestsRemote = { at: 0, url: '' };
// Where Seerr is: config.json, else the address the admin set in the app (Admin -> Requests), else aurora-config.json in the repo.
async function requestsBaseUrl() {
  if (cfg.requestsUrl && /^https?:\/\//i.test(cfg.requestsUrl)) return cfg.requestsUrl;
  try {
    const users = await emby('GET', '/Users');
    const admin = (users || []).find((u) => u.Policy && u.Policy.IsAdministrator);
    if (admin) {
      const prefs = await emby('GET', '/DisplayPreferences/aurora-requests', { query: { userId: admin.Id, client: 'aurora' } });
      const c = prefs && prefs.CustomPrefs && prefs.CustomPrefs.config ? JSON.parse(prefs.CustomPrefs.config) : null;
      if (c && /^https?:\/\//i.test(c.server || '')) return String(c.server).replace(/\/+$/, '');
    }
  } catch { /* try the next place */ }
  if (Date.now() - requestsRemote.at < 10 * 60000) return requestsRemote.url;
  requestsRemote = { at: Date.now(), url: '' };
  const r = await plainRequest(`https://raw.githubusercontent.com/${cfg.updateRepo}/main/aurora-config.json`, { timeoutMs: 9000 });
  try { const c = JSON.parse(r.text); if (/^https?:\/\//i.test(c.requestsServer || '')) requestsRemote.url = String(c.requestsServer).replace(/\/+$/, ''); } catch { /* none */ }
  return requestsRemote.url;
}
const seerrCall = (base, method, apiPath, body) => plainRequest(base + '/api/v1' + apiPath, { method, headers: { 'X-Api-Key': cfg.requestsApiKey }, body });
// ---------- Rotten Tomatoes critics scores (guard 1.80.0) ----------
// The app asks for the scores of the titles on screen by IMDb id. The guard asks OMDb (free key) once per title and remembers the answer:
// a score for 30 days, "no score" for 3 days. A day's lookups are capped so a free key is never used up.
const RT_HIT_MS = 30 * 86400000, RT_MISS_MS = 3 * 86400000;
const rtStore = () => store.ratings || (store.ratings = { cache: {}, day: '', used: 0, stopped: '' });
function rtFromOmdb(j) {
  const r = ((j && j.Ratings) || []).find((x) => x && x.Source === 'Rotten Tomatoes');
  const n = r ? parseInt(String(r.Value), 10) : NaN;
  return Number.isFinite(n) && n >= 0 && n <= 100 ? n : null;
}
async function rtLookup(imdb) {
  const st = rtStore(), today = localDay(new Date());
  if (st.day !== today) { st.day = today; st.used = 0; st.stopped = ''; }
  if (st.stopped === today || st.used >= (Number(cfg.omdbDailyLimit) || 900)) return undefined;
  st.used++;
  const base = process.env.AURORA_TEST_OMDB || 'https://www.omdbapi.com/';
  const r = await plainRequest(`${base}?i=${encodeURIComponent(imdb)}&apikey=${encodeURIComponent(cfg.omdbApiKey)}`, { timeoutMs: 8000 });
  let j = null; try { j = JSON.parse(r.text); } catch { /* not JSON */ }
  st.lastAt = Date.now();
  if (r.status === 401 || (j && /invalid api key/i.test(j.Error || ''))) { st.stopped = today; hlError('omdb-key'); st.lastError = 'OMDb says the API key is not valid. A free key has to be activated first: click the link in the activation email from OMDb, then restart the guard.'; log('Rotten Tomatoes: OMDb refused the API key. Check "omdbApiKey" in config.json.'); return undefined; }
  if (j && /limit/i.test(j.Error || '')) { st.stopped = today; hlError('omdb-limit'); st.lastError = "OMDb says today's lookups are used up. It tries again tomorrow."; return undefined; }
  if (!r.status || r.status >= 500) { hlError('omdb-down'); st.lastError = `The guard could not reach OMDb (${r.error || 'it answered ' + r.status}). Check this PC's internet.`; return undefined; } // not now: ask again later
  st.lastError = ''; st.lastOkAt = Date.now();
  return rtFromOmdb(j);
}
const rtStatus = () => { const st = rtStore(); return { hasKey: !!cfg.omdbApiKey, keyEnd: cfg.omdbApiKey ? String(cfg.omdbApiKey).slice(-2) : '', usedToday: st.day === localDay(new Date()) ? st.used : 0, limit: Number(cfg.omdbDailyLimit) || 900, stoppedToday: st.stopped === localDay(new Date()), cached: Object.keys(st.cache).length, withScore: Object.values(st.cache).filter((c) => c.rt != null).length, lastAt: st.lastAt || 0, lastOkAt: st.lastOkAt || 0, lastError: st.lastError || '' }; };
// {imdb: score|null} for the ids asked about (undefined = not known yet).
async function rtScores(ids) {
  const st = rtStore(), now = Date.now(), out = {}, need = [];
  for (const id of ids) {
    const c = st.cache[id];
    if (c && now - c.at < (c.rt == null ? RT_MISS_MS : RT_HIT_MS)) out[id] = c.rt; else need.push(id);
  }
  for (let i = 0; i < need.length; i += 4) {
    await Promise.all(need.slice(i, i + 4).map(async (id) => {
      const v = await rtLookup(id);
      if (v === undefined) return;
      st.cache[id] = { rt: v, at: Date.now() }; out[id] = v;
    }));
  }
  const keys = Object.keys(st.cache);
  if (keys.length > 20000) for (const k of keys.sort((a, b) => st.cache[a].at - st.cache[b].at).slice(0, keys.length - 18000)) delete st.cache[k];
  if (need.length) { try { saveStore(); } catch { /* next time */ } }
  return out;
}
// ---------- Library fixer (guard 1.81.0) ----------
// Once a night, at the hour the administrator picks, the guard looks through the movies and shows for missing pictures, missing details and
// messy file-style names, and fixes what it can with Emby's own refresh and "identify" tools: nothing is renamed unless the match is sure
// enough, and a title that two matches fit equally is left alone. Every change is logged with the old name, and a rename can be undone.
const LF_HOURS = [2, 3, 4, 5], LF_SURE = ['very', 'sure', 'fairly'];
// Update control (guard 1.83.0). While a flavour is "on", the apps only offer builds up to its `code`. Off = every new build is offered, as before.
// The list of app builds for Admin → Updates, fetched here (cached 5 minutes) so a phone's shared internet address can't run out of GitHub's allowance (guard 1.84.1).
let releaseBuildsCache = { at: 0, list: null };
async function releaseBuilds() {
  if (releaseBuildsCache.list && Date.now() - releaseBuildsCache.at < 300000) return releaseBuildsCache.list;
  const r = await plainRequest(`https://api.github.com/repos/${cfg.updateRepo || 'johnny4091-allstar/johnny4091-allstar'}/releases?per_page=60`, { timeoutMs: 12000 });
  if (r.status !== 200) { if (releaseBuildsCache.list) return releaseBuildsCache.list; throw new Error(`GitHub answered ${r.status || r.error || 'nothing'}`); }
  let arr = []; try { arr = JSON.parse(r.text); } catch {}
  const list = (Array.isArray(arr) ? arr : []).filter((x) => x && !x.draft && !x.prerelease).map((x) => ({ tag_name: String(x.tag_name || ''), name: String(x.name || ''), published_at: x.published_at || '', body: String(x.body || '').slice(0, 6000), assets: (x.assets || []).filter((a) => /\.apk$/i.test(a.name || '')).map((a) => ({ name: a.name })) }));
  releaseBuildsCache = { at: Date.now(), list };
  return list;
}
const releaseState = () => { const r = store.release || (store.release = {}); for (const k of ['full', 'lite']) if (!r[k]) r[k] = { on: false, code: 0, required: false, at: 0, by: '', log: [] }; if (typeof r.paused !== 'boolean') r.paused = false; return r; };
// Lite and Lite 5 follow the main app's Send button unless Lite has its own control switched on (guard 1.95.0): with only the main app
// controlled, Lite devices used to be offered every new build the moment it existed. All three apps share their build numbers.
const releasePublic = (app) => { const st = releaseState(), r = app === 'lite' && st.lite.on ? st.lite : st.full; return { on: !!r.on, code: r.on ? r.code : 0, required: !!(r.on && r.required), paused: !!st.paused, notes: r.on && Array.isArray(r.notes) ? r.notes : [] }; };
// The admin's own "what's new" for an update (guard 1.86.2): one change per line, shown to customers instead of the build notes from GitHub.
const releaseNotesOf = (v) => (Array.isArray(v) ? v : String(v == null ? '' : v).split(/\r?\n/)).map((x) => cleanText(String(x).replace(/^\s*[-*\u2022]\s*/, ''), 200)).filter(Boolean).slice(0, 12);
const lfState = () => store.libFix || (store.libFix = { on: false, hour: 3, sure: 'sure', tell: true, last: null, day: '', log: [], tried: {} });
const LF_QUALITY = /\b(480|576|720|1080|2160|4320)p\b|\b(blu-?ray|bdrip|brrip|web-?dl|web-?rip|dvdrip|dvdscr|hdtv|hdrip|remux|x26[45]|h\.?26[45]|hevc|xvid|divx|dts|ac3|aac|10bit|proper|repack|unrated|imax|extended)\b|\bS\d{1,2}(E\d{1,3})?\b/i;
const lfMessy = (name) => { const n = String(name || ''); return LF_QUALITY.test(n) || /[._]{2,}/.test(n) || /^[^ ]+(\.[^ .]+){3,}$/.test(n) || /^[^ ]+(_[^ _]+){2,}$/.test(n); };
// "The.Long.Harbor.2024.1080p.BluRay-GRP" -> { title: "The Long Harbor", year: 2024 }
function lfParse(name) {
  let n = String(name || '').replace(/\[[^\]]*\]/g, ' ');
  if (!/ /.test(n.trim()) || (n.match(/[._]/g) || []).length >= 2) n = n.replace(/[._]+/g, ' ');
  const q = n.search(LF_QUALITY), cut = q > 0 ? q : n.length;
  let head = n.slice(0, cut), year = 0;
  const ym = [...head.matchAll(/(?:^|[\s(\[])((?:19|20)\d\d)(?=[\s)\]]|$)/g)];
  if (ym.length) { const last = ym[ym.length - 1]; year = Number(last[1]); if (last.index > 0) head = head.slice(0, last.index); }
  else { const tail = n.slice(cut).match(/\b((?:19|20)\d\d)\b/); if (tail) year = Number(tail[1]); }
  const title = head.replace(/[(\[]\s*$/, '').replace(/\s+/g, ' ').replace(/[\s-]+$/, '').trim();
  return { title: title || String(name || '').trim(), year };
}
const lfNorm = (v) => String(v || '').normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/&/g, 'and').replace(/^the /, '').replace(/[^a-z0-9]+/g, '');
function lfSim(a, b) {
  a = lfNorm(a); b = lfNorm(b);
  if (!a || !b) return 0; if (a === b) return 1;
  const m = a.length, n = b.length; let prev = Array.from({ length: n + 1 }, (_, j) => j);
  for (let i = 1; i <= m; i++) { const cur = [i]; for (let j = 1; j <= n; j++) cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1)); prev = cur; }
  return 1 - prev[n] / Math.max(m, n);
}
// The one search result to trust, or null (and why). `sure` is very | sure | fairly.
function lfPick(results, want, sure) {
  const minSim = sure === 'very' ? 1 : sure === 'sure' ? 0.92 : 0.82, yearGap = sure === 'very' ? 0 : sure === 'sure' ? 1 : 2;
  const keyOf = (r) => JSON.stringify(r.ProviderIds || {});
  const scored = (results || []).filter((r) => r && r.Name && r.ProviderIds && Object.keys(r.ProviderIds).length)
    .map((r) => ({ r, sim: lfSim(r.Name, want.title), gap: want.year && r.ProductionYear ? Math.abs(want.year - r.ProductionYear) : (want.year ? 99 : 0) }))
    .filter((x) => x.sim >= minSim && x.gap <= yearGap)
    .sort((a, b) => b.sim - a.sim || a.gap - b.gap);
  if (!scored.length) return { why: 'nothing matched well enough' };
  if (!want.year && sure !== 'fairly' && scored.length > 1 && scored[1].sim === scored[0].sim) return { why: 'no year in the name and more than one title fits' };
  if (scored.length > 1 && scored[1].sim === scored[0].sim && scored[1].gap === scored[0].gap && keyOf(scored[1].r) !== keyOf(scored[0].r)) return { why: `${scored[0].r.ProductionYear || '?'} and ${scored[1].r.ProductionYear || '?'} versions both fit` };
  return { pick: scored[0].r };
}
const lfIds = (it) => { const p = it.ProviderIds || {}; return !!(p.Tmdb || p.Imdb || p.Tvdb || p.tmdb || p.imdb || p.tvdb); };
function lfProblems(it) {
  const out = [];
  if (!(it.ImageTags && it.ImageTags.Primary)) out.push('poster');
  if (!(it.BackdropImageTags && it.BackdropImageTags.length)) out.push('backdrop');
  if (!it.Overview) out.push('overview');
  if (!it.ProductionYear) out.push('year');
  if (!lfIds(it)) out.push('unidentified');
  if (lfMessy(it.Name)) out.push('name');
  return out;
}
let lfRunning = false;
const lfLog = (e) => { const st = lfState(); st.log.unshift({ id: crypto.randomBytes(5).toString('hex'), at: Date.now(), ...e }); st.log = st.log.slice(0, 500); };
async function lfFixItem(it, probs, sure) {
  const type = it.Type === 'Series' ? 'Series' : 'Movie', name = it.Name;
  if (!lfIds(it)) {
    const want = lfMessy(name) ? lfParse(name) : { title: name, year: Number(it.ProductionYear) || 0 };
    const found = await emby('POST', `/Items/RemoteSearch/${type}`, { body: { SearchInfo: { Name: want.title, Year: want.year || undefined }, ItemId: it.Id, IncludeDisabledProviders: false } });
    const c = lfPick(Array.isArray(found) ? found : [], want, sure);
    if (!c.pick) return { kind: 'left', was: name, now: '', did: `Left alone: ${c.why}.` };
    await emby('POST', `/Items/RemoteSearch/Apply/${it.Id}`, { body: c.pick, query: { ReplaceAllImages: 'true' } });
    const now = c.pick.ProductionYear ? `${c.pick.Name} (${c.pick.ProductionYear})` : c.pick.Name;
    return { kind: 'fixed', itemId: it.Id, was: name, now, did: lfMessy(name) ? 'Renamed, new poster and description' : 'Matched, poster and description added', undo: { name, year: it.ProductionYear || null, ids: it.ProviderIds || {} } };
  }
  // Already matched: ask Emby to fetch the missing pictures and details again (and the proper name, when the name is a file name).
  await emby('POST', `/Items/${it.Id}/Refresh`, { query: { Recursive: 'false', ImageRefreshMode: 'FullRefresh', MetadataRefreshMode: 'FullRefresh', ReplaceAllImages: 'false', ReplaceAllMetadata: probs.includes('name') ? 'true' : 'false' } });
  const what = probs.filter((x) => x !== 'unidentified').map((x) => ({ poster: 'poster', backdrop: 'backdrop', overview: 'description', year: 'year', name: 'name' }[x])).filter(Boolean);
  return { kind: 'fixed', itemId: it.Id, was: name, now: name, did: `${what.length ? what.map((w, i) => (i ? w : w[0].toUpperCase() + w.slice(1))).join(', ') : 'Details'} fetched again`, undo: null, refreshed: true };
}
async function libFixRun(manual) {
  if (lfRunning) return { ok: false, busy: true };
  lfRunning = true;
  const st = lfState(), started = Date.now();
  try {
    let items = [], start = 0;
    for (;;) {
      const r = await emby('GET', '/Items', { query: { Recursive: 'true', IncludeItemTypes: 'Movie,Series', Fields: 'ProviderIds,Overview,ProductionYear,ImageTags,BackdropImageTags,Path', StartIndex: start, Limit: 500 } });
      const page = (r && r.Items) || []; items = items.concat(page); start += page.length;
      if (page.length < 500 || items.length >= 20000) break;
    }
    const now = Date.now(), recent = 14 * 86400000, max = Number(cfg.libFixMax) || 60;
    const todo = items.map((it) => ({ it, probs: lfProblems(it) })).filter((x) => x.probs.length)
      .filter((x) => { const t = st.tried[x.it.Id]; return !(t && (now - t.at < recent || t.n >= 3)); })
      .sort((a, b) => (b.probs.includes('unidentified') - a.probs.includes('unidentified')) || (b.probs.includes('name') - a.probs.includes('name')))
      .slice(0, max);
    let fixed = 0, left = 0, failed = 0;
    for (const { it, probs } of todo) {
      let res;
      try { res = await lfFixItem(it, probs, st.sure); }
      catch (e) { res = { kind: 'failed', was: it.Name, now: '', did: `Emby would not do it (${String(e.message || e).slice(0, 80)})` }; }
      const t = st.tried[it.Id] || { n: 0 }; st.tried[it.Id] = { at: Date.now(), n: t.n + 1 };
      if (res.kind === 'fixed') fixed++; else if (res.kind === 'left') left++; else failed++;
      if (res.kind === 'left' && t.n >= 1 && st.log.some((l) => l.itemId === it.Id && l.kind === 'left')) { /* already said so: do not repeat it */ } else lfLog({ itemId: it.Id, ...res });
      if (cfg.libFixPauseMs) await new Promise((r) => setTimeout(r, cfg.libFixPauseMs));
    }
    // A title that still has a problem after three tries is said so once and then left in peace.
    st.last = { at: started, checked: items.length, problems: items.filter((it) => lfProblems(it).length).length, fixed, left, failed, manual: !!manual };
    st.day = localDay(new Date());
    const keys = Object.keys(st.tried); if (keys.length > 5000) for (const k of keys.sort((a, b) => st.tried[a].at - st.tried[b].at).slice(0, keys.length - 4000)) delete st.tried[k];
    saveStore();
    log('Library fixer:', items.length, 'checked,', fixed, 'fixed,', left, 'left alone,', failed, 'failed');
    hlNote(failed ? 'warn' : 'ok', 'Library fixer', `Checked ${items.length} titles, fixed ${fixed}, left ${left} alone${failed ? `, Emby would not do ${failed}` : ''}`);
    if (failed) hlError('libfix-failed', `${failed} titles`);
    if (st.tell && (left || failed)) sendAlert('Aurora: library fixer', `${fixed} fixed, ${left} left alone${failed ? `, ${failed} Emby would not do` : ''}. See Admin, Library.`, false);
    return { ok: true, ...st.last };
  } catch (e) {
    log('Library fixer stopped:', e.message);
    return { ok: false, error: String(e.message || e).slice(0, 120) };
  } finally { lfRunning = false; }
}
function libFixTick() {
  const st = lfState();
  if (!st.on || lfRunning) return;
  const d = new Date();
  if (d.getHours() !== st.hour || st.day === localDay(d)) return;
  libFixRun(false).catch(() => {});
}
function libFixNext() {
  const st = lfState(), d = new Date();
  d.setHours(st.hour, 0, 0, 0);
  if (d.getTime() <= Date.now() || st.day === localDay(new Date())) d.setDate(d.getDate() + (st.day === localDay(new Date()) || d.getTime() <= Date.now() ? 1 : 0));
  return d.getTime();
}
const libFixView = () => { const st = lfState(); return { on: !!st.on, hour: st.hour, sure: st.sure, tell: st.tell !== false, last: st.last, next: st.on ? libFixNext() : 0, running: lfRunning,
  log: st.log.slice(0, 100).map((l) => ({ id: l.id, at: l.at, kind: l.kind, was: l.was, now: l.now, did: l.did, undo: !!l.undo && !l.undone, undone: !!l.undone })) }; };
async function libFixUndo(id) {
  const st = lfState(), e = st.log.find((l) => l.id === id);
  if (!e || !e.undo || e.undone) return { error: 'There is nothing to undo for that.' };
  const r = await emby('GET', '/Items', { query: { Ids: e.itemId, Fields: 'ProviderIds,Overview,ProductionYear', Limit: 1 } });
  const dto = r && r.Items && r.Items[0];
  if (!dto) return { error: 'Emby no longer has that title.' };
  dto.Name = e.undo.name; dto.ProviderIds = e.undo.ids || {}; dto.ProductionYear = e.undo.year || undefined;
  dto.LockedFields = [...new Set([...(dto.LockedFields || []), 'Name'])]; // so the next refresh does not rename it again
  await emby('POST', `/Items/${e.itemId}`, { body: dto });
  e.undone = true; delete st.tried[e.itemId]; st.tried[e.itemId] = { at: Date.now() + 10 * 365 * 86400000, n: 3 }; // and the fixer leaves it alone from now on
  saveStore();
  return { ok: true };
}
// A reseller's customers have no Requests unless the guard is told otherwise: they are not imported into Seerr and the app hides the page.
const requestsBlocked = (userId) => cfg.requestsForResellerCustomers !== true && !!(store.users[userId] && store.users[userId].reseller);
const requestsState = () => store.requestsSync || (store.requestsSync = { done: {}, failed: {}, last: null });
let requestsRunning = false, requestsKickTimer = null;
function kickRequestsSync() {
  if (!cfg.requestsApiKey) return;
  clearTimeout(requestsKickTimer);
  requestsKickTimer = setTimeout(() => syncRequestsUsers().catch(() => {}), 4000);
  if (requestsKickTimer.unref) requestsKickTimer.unref();
}
// Imports the customers Seerr doesn't have yet. Resolves {ok, error, imported, already, failed, pending}. Never throws.
async function syncRequestsUsers(opts = {}) {
  const st = requestsState();
  const finish = (r) => { st.last = { at: Date.now(), ...r }; try { saveStore(); } catch { /* next time */ } return { ...st.last }; };
  if (!cfg.requestsApiKey) return { ok: false, error: 'No "requestsApiKey" in config.json yet, so nothing is imported.', pending: 0 };
  if (requestsRunning) return { ok: false, busy: true, error: 'An import is already running.' };
  requestsRunning = true;
  try {
    const base = await requestsBaseUrl();
    if (!base) return finish({ ok: false, error: 'The guard does not know where Seerr is. Set "requestsUrl" in config.json, or the address in Admin -> Requests.', imported: 0, already: 0, failed: 0, pending: 0 });
    const users = (await emby('GET', '/Users')) || [];
    const wanted = users.filter((u) => !(u.Policy && u.Policy.IsDisabled) && !resellerOfUser(u.Id) && !requestsBlocked(u.Id));
    const retryAfter = opts.force ? 0 : 3600000;
    const todo = wanted.filter((u) => !st.done[u.Id] && !(st.failed[u.Id] && Date.now() - st.failed[u.Id].at < retryAfter));
    if (!todo.length) return finish({ ok: true, error: '', imported: 0, already: 0, failed: Object.keys(st.failed).filter((id) => wanted.some((u) => u.Id === id)).length, pending: 0 });
    // Who Seerr already has.
    const have = new Set();
    for (let skip = 0; skip < 5000; skip += 100) {
      const r = await seerrCall(base, 'GET', `/user?take=100&skip=${skip}`);
      if (r.status === 401 || r.status === 403) return finish({ ok: false, error: 'Seerr refused the API key. Copy it again from Seerr -> Settings -> General.', imported: 0, already: 0, failed: 0, pending: todo.length });
      if (r.status < 200 || r.status >= 300) return finish({ ok: false, error: r.error ? `Could not reach Seerr (${r.error}).` : `Seerr answered ${r.status}.`, imported: 0, already: 0, failed: 0, pending: todo.length });
      let page = [];
      try { page = JSON.parse(r.text).results || []; } catch { /* none */ }
      for (const x of page) if (x.jellyfinUserId) have.add(String(x.jellyfinUserId));
      if (page.length < 100) break;
    }
    let already = 0, imported = 0, failed = 0;
    const need = [];
    for (const u of todo) { if (have.has(u.Id)) { st.done[u.Id] = Date.now(); delete st.failed[u.Id]; already++; } else need.push(u); }
    const importIds = async (list) => {
      const r = await seerrCall(base, 'POST', '/user/import-from-jellyfin', { jellyfinUserIds: list.map((u) => u.Id) });
      if (r.status >= 200 && r.status < 300) { for (const u of list) { st.done[u.Id] = Date.now(); delete st.failed[u.Id]; } imported += list.length; return true; }
      if (list.length === 1) { st.failed[list[0].Id] = { at: Date.now(), error: (r.error || `Seerr answered ${r.status}`).slice(0, 120) }; failed++; return false; }
      for (const u of list) await importIds([u]); // find the one it cannot import
      return false;
    };
    for (let i = 0; i < need.length; i += 20) await importIds(need.slice(i, i + 20));
    if (imported) log('Requests: imported', imported, imported === 1 ? 'customer' : 'customers', 'into Seerr' + (failed ? `, ${failed} failed (will retry)` : ''));
    return finish({ ok: failed === 0, error: failed ? `${failed} could not be imported (Seerr said no). They are tried again in an hour.` : '', imported, already, failed, pending: 0 });
  } catch (e) {
    return finish({ ok: false, error: String((e && e.message) || e).slice(0, 160), imported: 0, already: 0, failed: 0, pending: 0 });
  } finally { requestsRunning = false; }
}
// ---------- Gift links (guard 1.91.0) ----------
// The owner makes a gift of credits for a reseller in Admin, Resellers (behind the Admin PIN, so other administrators can't) and sends the link
// (aurora-streaming.org/gift#CODE). The page shows an envelope with a note; the reseller types their reseller username and the credits are added.
// One claim per link. Tries are limited per link and per internet address, so the page can't be used to guess usernames or codes.
const GIFT_LOOKS = ['christmas', 'halloween', 'birthday', 'aurora'];
const giftList = () => store.gifts || (store.gifts = []);
const giftCode = () => { const A = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'; let c = ''; for (let i = 0; i < 12; i++) c += A[crypto.randomInt(A.length)]; return c.slice(0, 4) + '-' + c.slice(4, 8) + '-' + c.slice(8); };
const giftFind = (code) => { const c = String(code || '').toUpperCase().replace(/[^A-Z0-9]/g, ''); return c.length === 12 ? giftList().find((g) => g.code.replace(/-/g, '') === c) || null : null; };
const giftState = (g) => (g.cancelled ? 'cancelled' : g.claimedAt ? 'claimed' : g.expires && g.expires < Date.now() ? 'expired' : 'ready');
const giftAdmin = (g) => ({ id: g.id, code: g.code, to: g.to, from: g.from, note: g.note, credits: g.credits, look: g.look, lockTo: g.lockTo || '', lockName: g.lockTo ? ((resellerList()[g.lockTo] || {}).name || 'a removed reseller') : '', created: g.created, expires: g.expires, state: giftState(g), claimedBy: g.claimedName || '', claimedAt: g.claimedAt || 0, tries: g.tries || 0 });
function giftClaim(g, username, ip) {
  const st = giftState(g);
  if (st !== 'ready') return { status: 410, error: st === 'claimed' ? 'This gift has already been claimed.' : st === 'expired' ? 'This gift has expired.' : 'This gift is no longer available.', state: st };
  if ((g.tries || 0) >= 8 && Date.now() - (g.triedAt || 0) < 3600000) return { status: 429, error: 'Too many wrong tries on this gift. Try again in an hour.' };
  const name = String(username || '').trim().toLowerCase();
  const r = name ? Object.values(resellerList()).find((x) => String(x.userName || '').toLowerCase() === name) : null;
  if (!r || (r.status && r.status !== 'active') || (g.lockTo && r.id !== g.lockTo)) {
    g.tries = (Date.now() - (g.triedAt || 0) < 3600000 ? (g.tries || 0) : 0) + 1; g.triedAt = Date.now(); saveStore();
    return { status: 400, error: "That username can't claim this gift. Check the spelling of your reseller username." }; // the same answer whatever the reason
  }
  creditEntry(r, g.credits, `Gift from ${g.from || 'Aurora'}`, g.by || 'gift', { gift: g.id });
  g.claimedAt = Date.now(); g.claimedBy = r.id; g.claimedName = r.name || r.userName; g.claimedIp = String(ip || '').slice(0, 60);
  recordAudit(g.claimedName, `Claimed a gift of ${g.credits} credits (${g.code})`);
  queueAlert(`Gift claimed: ${g.claimedName} took ${g.credits} credits (gift to "${g.to}")`);
  saveStore();
  return { status: 200, ok: true, credits: g.credits, balance: r.credits };
}
// ---------- Remote Help (guard 1.89.0) ----------
// A customer who is stuck opens Settings, Get help in the Aurora app and reads out a six-digit code. An administrator types it in Admin, Support
// and then sees pictures of that Aurora app (about one a second, sent by the app) and presses its remote: the key presses wait here until the app
// asks for them. Only the Aurora app is seen and steered, never the rest of the device. Nothing is kept: sessions live in memory, a code works for
// 30 minutes until someone connects, a session ends after 60 minutes or 45 seconds of silence from the app, and either side can end it at once.
const helpSessions = new Map(); // code -> session
const HELP_CODE_MS = 30 * 60000, HELP_MAX_MS = 60 * 60000, HELP_QUIET_MS = 45000;
const HELP_KEYS = new Set(['up', 'down', 'left', 'right', 'select', 'back', 'home', 'livetv', 'settings']);
// Remote Help, Apps (guard 1.90.0): what support may install during a session. Only Aurora's own apps, from this project's releases:
// the app refuses any other address, so a help session can never be used to put something else on a customer's device.
const HELP_REPO_DL = () => `https://github.com/${cfg.updateRepo || 'johnny4091-allstar/johnny4091-allstar'}/releases/download/`;
async function helpInstallTarget(id) {
  if (id === 'lite') return { name: 'Aurora Lite', url: HELP_REPO_DL() + 'aurora-lite/Aurora-Lite.apk' };
  if (id === 'lite5') return { name: 'Aurora Lite 5', url: HELP_REPO_DL() + 'aurora-lite5/Aurora-Lite5.apk' };
  if (id === 'aurora') {
    const rel = (await releaseBuilds()).find((r) => /^aurora-v/.test(r.tag_name) && (r.assets || []).some((a) => /\.apk$/i.test(a.name)));
    const apk = rel && rel.assets.find((a) => /\.apk$/i.test(a.name));
    if (apk && /^[\w.-]+$/.test(rel.tag_name) && /^[\w.() -]+\.apk$/i.test(apk.name)) return { name: rel.name || 'Aurora', url: HELP_REPO_DL() + rel.tag_name + '/' + encodeURIComponent(apk.name) };
  }
  return null;
}
// Button presses must not wait for the next picture (a TV stick takes seconds to make and send one): the app keeps one request open
// here, and it is answered the moment support presses something (guard 1.90.1).
function helpWake(x) { const w = x.waiter; if (w) { x.waiter = null; w(); } }
async function helpKeysWait(me, body) {
  const x = helpSessions.get(String(body.code || ''));
  if (!x || x.userId !== me.Id) return { ended: true, why: 'gone' };
  if (x.ended) return { ended: true, why: x.why };
  x.seen = Date.now();
  if (!x.keys.length) { helpWake(x); await new Promise((resolve) => { x.waiter = resolve; setTimeout(resolve, 9000).unref(); }); if (x.waiter) x.waiter = null; }
  if (x.ended) return { ended: true, why: x.why };
  x.seen = Date.now();
  return { ended: false, keys: x.keys.splice(0) };
}
function helpAppsClean(a) {
  if (!a || typeof a !== 'object') return null;
  const apps = (Array.isArray(a.apps) ? a.apps : []).slice(0, 150).map((x) => ({ pkg: String((x && x.pkg) || '').replace(/[^A-Za-z0-9_.]/g, '').slice(0, 200), name: cleanText(x && x.name, 60), size: Math.max(0, Number(x && x.size) || 0), self: !!(x && x.self) })).filter((x) => x.pkg);
  return { total: Math.max(0, Number(a.total) || 0), free: Math.max(0, Number(a.free) || 0), apps, error: cleanText(a.error, 100) };
}
function helpSweep() {
  const now = Date.now();
  for (const [code, x] of helpSessions) {
    const dead = x.ended || now - x.created > HELP_MAX_MS || (!x.helper && now - x.created > HELP_CODE_MS) || now - x.seen > HELP_QUIET_MS;
    if (dead && (now - (x.endedAt || x.seen) > 20000 || !x.ended)) { if (!x.ended) helpEnd(x, 'timed out'); if (now - x.endedAt > 20000) helpSessions.delete(code); }
  }
}
function helpEnd(x, why) {
  if (x.ended) return;
  x.ended = true; x.endedAt = Date.now(); x.why = why; x.frame = null; x.keys = []; helpWake(x);
  if (x.helper) recordAudit(x.helper, `Remote Help with ${x.name} ended after ${Math.max(1, Math.round((x.endedAt - x.joined) / 60000))} min (${why})`);
}
function helpStart(me, body) {
  helpSweep();
  for (const [code, x] of helpSessions) if (x.userId === me.Id && x.deviceId === String(body.deviceId || '')) { helpEnd(x, 'started again'); helpSessions.delete(code); }
  if (helpSessions.size >= 200) return null;
  let code; do { code = String(crypto.randomInt(100000, 1000000)); } while (helpSessions.has(code));
  const now = Date.now();
  helpSessions.set(code, { code, userId: me.Id, name: me.Name, deviceId: cleanText(body.deviceId, 80), device: cleanText(body.device, 60), app: cleanText(body.app, 24), created: now, seen: now, helper: '', joined: 0, frame: null, frameAt: 0, keys: [], ended: false, endedAt: 0, why: '' });
  return helpSessions.get(code);
}
// The customer's app: one call a second while a session is on. It hands over the newest picture and takes the key presses that are waiting.
function helpBeat(me, body) {
  const x = helpSessions.get(String(body.code || ''));
  if (!x || x.userId !== me.Id) return { ended: true, why: 'gone' };
  if (x.ended) return { ended: true, why: x.why };
  x.seen = Date.now();
  if (Date.now() - x.created > HELP_MAX_MS) { helpEnd(x, 'the hour is up'); return { ended: true, why: x.why }; }
  if (x.helper && typeof body.jpeg === 'string' && body.jpeg.length < 500000 && /^[A-Za-z0-9+/=]+$/.test(body.jpeg)) { x.frame = body.jpeg; x.frameAt = Date.now(); x.page = cleanText(body.page, 60); }
  if (x.helper && body.apps) { const a = helpAppsClean(body.apps); if (a) { x.apps = a; x.appsAt = Date.now(); } }
  if (x.helper && body.event) { (x.events || (x.events = [])).unshift({ at: Date.now(), text: cleanText(body.event, 140) }); x.events.length = Math.min(x.events.length, 12); }
  const keys = x.keys.splice(0);
  return { ended: false, connected: !!x.helper, helper: x.helper ? 'Support' : '', keys, left: Math.max(0, Math.round((HELP_MAX_MS - (Date.now() - x.created)) / 1000)) };
}
// ---------- Telling customers where their requests stand (guard 1.88.0) ----------
// Every ten minutes the guard reads the newest requests from Seerr and, when one changes, leaves a note in the asker's bell:
// approved, ready to watch, partly ready, or can't be added. One that has been approved for a week and still isn't there gets a
// "taking longer" note, and the admin gets an alert so they can decline it or chase it. Nothing is sent for what was already there the first time.
const reqWatchState = () => store.reqWatch || (store.reqWatch = { started: 0, seen: {}, notes: [], titles: {} });
const REQ_NOTE = {
  approved: (t) => ({ level: 'info', title: `Your request was approved: ${t}`, text: 'We are getting it now. You will hear when it is ready.' }),
  ready: (t) => ({ level: 'info', title: `Ready to watch: ${t}`, text: 'Your request has been added.' }),
  partly: (t) => ({ level: 'info', title: `Partly ready: ${t}`, text: 'Some of it has been added. The rest is still on its way.' }),
  declined: (t) => ({ level: 'warn', title: `We can't add this one: ${t}`, text: 'Sorry, we were not able to get your request.' }),
  slow: (t) => ({ level: 'warn', title: `Still looking for: ${t}`, text: 'Your request is taking longer than usual. We have not forgotten it.' }),
};
// Pure: what to tell the asker when a request goes from prev to next ({r: request status, m: media status}). Null = nothing.
function reqChange(prev, next) {
  if (!prev) return null;
  if (next.r === 3 && prev.r !== 3) return 'declined';
  if (next.m === 5 && prev.m !== 5) return 'ready';
  if (next.m === 4 && prev.m < 4) return 'partly';
  if (next.r === 2 && prev.r === 1 && next.m < 4) return 'approved';
  return null;
}
let reqWatchRunning = false;
async function watchRequests() {
  if (!cfg.requestsApiKey || cfg.requestUpdates === false || reqWatchRunning) return;
  reqWatchRunning = true;
  try {
    const base = await requestsBaseUrl(); if (!base) return;
    const st = reqWatchState(), first = !st.started, staleDays = Math.max(2, Number(cfg.requestsSlowDays) || 7);
    const list = [];
    for (let skip = 0; skip < (first ? 1000 : 200); skip += 100) {
      const r = await seerrCall(base, 'GET', `/request?take=100&skip=${skip}&sort=modified`);
      if (r.status < 200 || r.status >= 300) return;
      let page = []; try { page = JSON.parse(r.text).results || []; } catch { /* none */ }
      list.push(...page); if (page.length < 100) break;
    }
    const titleOf = async (q) => {
      const tm = q.media && q.media.tmdbId, kind = q.type === 'tv' ? 'tv' : 'movie', key = kind + ':' + tm;
      if (!tm) return 'your request';
      if (st.titles[key]) return st.titles[key];
      let name = '';
      try { const r = await seerrCall(base, 'GET', `/${kind}/${tm}`); const j = JSON.parse(r.text); name = cleanText(j.title || j.name, 80); } catch { /* unnamed */ }
      if (name) { st.titles[key] = name; const ks = Object.keys(st.titles); if (ks.length > 600) delete st.titles[ks[0]]; }
      return name || 'your request';
    };
    let changed = false;
    for (const q of list) {
      const id = String(q.id), userId = String((q.requestedBy && q.requestedBy.jellyfinUserId) || '');
      const next = { r: Number(q.status) || 0, m: Number(q.media && q.media.status) || 0 }, prev = st.seen[id];
      let kind = first ? null : reqChange(prev || (Date.parse(q.createdAt || 0) > st.started ? { r: 1, m: 0 } : null), next);
      const slow = !first && !kind && next.r === 2 && next.m < 4 && !(prev && prev.slow) && Date.now() - (Date.parse(q.createdAt || 0) || Date.now()) > staleDays * 86400000;
      if (slow) kind = 'slow';
      if (!prev || prev.r !== next.r || prev.m !== next.m || slow) { st.seen[id] = { ...next, slow: !!(slow || (prev && prev.slow)) }; changed = true; }
      if (!kind || !userId) continue;
      const title = await titleOf(q);
      st.notes.unshift({ id: crypto.randomBytes(5).toString('hex'), req: id, userId, kind, title, at: Date.now() });
      if (kind === 'slow') queueAlert(`Request waiting ${staleDays}+ days: "${title}" for ${cleanText(q.requestedBy && (q.requestedBy.displayName || q.requestedBy.jellyfinUsername), 40) || 'a customer'}. They were told it is taking longer. Decline it in Admin, Requests if it can't be found.`);
    }
    if (first) st.started = Date.now();
    st.notes = st.notes.filter((n) => Date.now() - n.at < 30 * 86400000).slice(0, 400);
    const ids = Object.keys(st.seen); if (ids.length > 3000) for (const k of ids.slice(0, ids.length - 3000)) delete st.seen[k];
    if (changed || first) saveStore();
  } catch (e) { log('Request updates:', String(e.message || e).slice(0, 120)); }
  finally { reqWatchRunning = false; }
}
// A reseller account is for the panel only: nothing to watch, no Live TV, no downloads, even from other Emby apps.
async function limitResellerAccount(userId) {
  const fresh = await emby('GET', `/Users/${userId}`);
  await emby('POST', `/Users/${userId}/Policy`, { body: { ...(fresh.Policy || {}), EnableAllFolders: false, EnabledFolders: [], EnableLiveTvAccess: false, EnableLiveTvManagement: false,
    EnableMediaPlayback: false, EnableAudioPlaybackTranscoding: false, EnableVideoPlaybackTranscoding: false, EnablePlaybackRemuxing: false, EnableContentDownloading: false } });
}
const genPassword = () => { const w = ['Blue', 'Tiger', 'Maple', 'River', 'Cloud', 'Amber', 'Falcon', 'Cedar', 'Pearl', 'Comet']; return w[crypto.randomInt(w.length)] + w[crypto.randomInt(w.length)] + (10 + crypto.randomInt(90)); };

// ---------- Notifications, announcements, support, referrals, stats (guard 1.11.0) ----------
const audienceOk = (a, userId) => {
  const au = a.audience || { type: 'all' }, rec = store.users[userId];
  if (au.type === 'plan') return rec?.plan?.id === au.id;
  if (au.type === 'reseller') return rec?.reseller === au.id || resellerOfUser(userId)?.id === au.id; // that reseller's customers, and the reseller
  if (au.type === 'resellers') return !!resellerOfUser(userId); // every reseller
  return true;
};
// ---------- Live TV trouble notice (guard 1.85.0) ----------
// The apps tell the guard which live channels would not play. When the same channel fails for two different people within ten minutes, or the TV
// provider stops answering for many requests, everyone sees a notice ("ABC, CBS and FOX are having problems") until it clears by itself.
const liveTrouble = { chans: new Map(), stalls: new Map(), prov: [], since: 0 };
const LT_WINDOW = 10 * 60000;
// kind 'stalling' (it kept freezing, 1.102.0) is kept apart: it starts a test, but never the notice for everyone below.
function liveTroubleNote(userId, name, kind = 'down') {
  const key = String(name || '').toLowerCase().replace(/\s+/g, ' ').trim();
  if (!key) return;
  const map = kind === 'stalling' ? liveTrouble.stalls : liveTrouble.chans;
  const e = map.get(key) || { name: String(name).replace(/\s+/g, ' ').trim(), users: new Map(), last: 0 };
  e.users.set(userId, Date.now()); e.last = Date.now();
  map.set(key, e);
  if (map.size > 600) { const oldest = [...map.entries()].sort((a, b) => a[1].last - b[1].last)[0]; if (oldest) map.delete(oldest[0]); }
}
// With automatic sending on, a channel that would not play for two different people within ten minutes is reported to the TV provider
// by itself (guard 1.93.0): once per channel in six hours, and at most 25 a day, so a bad evening cannot get the provider login paused.
// 1.102.0: with the server's tests on, one customer is enough (Admin -> Channel reports, "Find problems by itself"): the test, not the
// number of people, decides whether it is real. Not again while the channel's message is up or a test of it is waiting, and not for
// 30 minutes after a test found it playing.
const autoDown = { sent: new Map(), day: '', n: 0, until: new Map() };
function liveTroubleAutoReport(name, kind = 'down', who = null) {
  try {
    if (!providerReady() && !checksOn()) return;
    const stalling = kind === 'stalling', key = String(name || '').toLowerCase().replace(/\s+/g, ' ').trim(), e = (stalling ? liveTrouble.stalls : liveTrouble.chans).get(key), now = Date.now();
    if (!e) return;
    const users = [...e.users.values()].filter((t) => now - t <= LT_WINDOW).length;
    const finding = checksOn() && checkCfg().auto !== false;
    if (stalling && !finding) return;
    if (users < (finding ? Math.min(5, Math.max(1, Number(checkCfg().autoUsers) || 1)) : Math.max(2, Number(cfg.liveIssueUsers) || 2))) return;
    if (checksOn()) { // the server tests it first; it goes to the provider only if confirmed and automatic sending is on
      const nk = rcNorm(e.name);
      if (noticeFor(e.name) || (autoDown.until.get(nk) || 0) > now) return;
      if ((store.reports || []).some((x) => x.check && ['queued', 'waiting'].includes(x.check.state) && rcNorm(x.channel) === nk)) return; // already being tested
      autoDown.until.set(nk, now + 6 * 3600000); // shortened to 30 minutes when the test finds it playing
      if (autoDown.until.size > 500) autoDown.until.delete(autoDown.until.keys().next().value);
      const what = stalling ? 'kept freezing' : 'would not play';
      const note = users === 1 && who ? `Found by itself: ${what} for ${who.name}${who.device ? ` (${who.device})` : ''}.` : `Found by itself: ${what} for ${users} customers within 10 minutes.`;
      const entry = { at: Date.now(), channel: e.name, channelId: '', reason: stalling ? 'Buffering' : 'Channel is down', note, user: 'Aurora', device: users === 1 ? '1 customer' : `${users} customers`, group: '', auto: true, found: true, forwarded: providerReady() ? 'checking' : 'off' };
      queueCheck(entry);
      store.reports = [entry, ...(store.reports || [])].slice(0, 1000);
      saveStore();
      return;
    }
    if (now - (autoDown.sent.get(key) || 0) < 6 * 3600000) return;
    const note = `Reported automatically: would not play for ${users} customers within 10 minutes.`;
    if (!fuseGate(e.name).ok) return; // the safety stop, or this channel already went out
    autoDown.sent.set(key, now);
    if (autoDown.sent.size > 500) autoDown.sent.delete(autoDown.sent.keys().next().value);
    sendToProvider({ channel: e.name, channelId: '', reason: 'Channel is down', note, device: '', user: 'Aurora', group: '', time: new Date().toISOString() }).then((r) => {
      store.reports = [{ at: Date.now(), channel: e.name, channelId: '', reason: 'Channel is down', note, user: 'Aurora', device: `${users} customers`, group: '', auto: true, forwarded: r.ok ? 'sent' : 'failed', providerStatus: r.status, rcName: (r.ok && r.rcName) || '', rcId: (r.ok && r.rcId) || 0 }, ...(store.reports || [])].slice(0, 1000);
      saveStore();
      if (!r.ok) log('Automatic report to the provider failed:', e.name, r.status || '', String(r.text || '').slice(0, 120));
    }).catch(() => {});
  } catch { /* reporting must never get in the way of the app */ }
}
function liveTroubleNow() {
  if (cfg.liveIssueNotice === false) return null;
  const now = Date.now(), need = Math.max(1, Number(cfg.liveIssueUsers) || 2), down = [];
  for (const [k, e] of liveTrouble.chans) {
    for (const [u, t] of e.users) if (now - t > LT_WINDOW) e.users.delete(u);
    if (!e.users.size) liveTrouble.chans.delete(k); else if (e.users.size >= need) down.push(e);
  }
  down.sort((a, b) => (b.users.size - a.users.size) || (b.last - a.last));
  const recent = liveTrouble.prov.filter((x) => now - x.t < 300000), fails = recent.filter((x) => !x.ok).length;
  const providerWide = fails >= 5 && fails / recent.length >= 0.3;
  if (!down.length && !providerWide) { liveTrouble.since = 0; return null; }
  if (!liveTrouble.since) liveTrouble.since = now;
  const names = down.map((e) => e.name), shown = names.slice(0, 8).join(', ') + (names.length > 8 ? ` and ${names.length - 8} more` : '');
  const text = providerWide
    ? 'Live TV is having problems right now' + (names.length ? `. Channels affected: ${shown}.` : ': some channels may not play or may stop.') + " We're working on it."
    : `Some Live TV channels are having problems right now: ${shown}. We're working on it.`;
  return { id: String(liveTrouble.since), level: 'warn', text, names, providerWide, since: liveTrouble.since };
}
let newTitlesCache = { at: 0, text: '', n: 0 };
async function newTitlesNote() {
  if (Date.now() - newTitlesCache.at < 10 * 60000) return newTitlesCache;
  newTitlesCache = { at: Date.now(), text: '', n: 0 };
  try {
    const r = await emby('GET', '/Items', { query: { Recursive: 'true', SortBy: 'DateCreated', SortOrder: 'Descending', IncludeItemTypes: 'Movie,Series', Limit: 30, Fields: 'DateCreated' } });
    const week = Date.now() - 7 * 86400000;
    // Download folders and release names (UNPACK_Show.S01E02.1080p...) are not titles a customer wants to read.
    const rawName = (n) => /^_?unpack_/i.test(String(n)) || (!/\s/.test(String(n)) && (String(n).match(/\./g) || []).length >= 3);
    const fresh = (r?.Items || []).filter((i) => Date.parse(i.DateCreated || 0) > week && !rawName(i.Name));
    newTitlesCache = { at: Date.now(), n: fresh.length, text: fresh.slice(0, 3).map((i) => i.Name).join(', '), newest: fresh[0] ? Date.parse(fresh[0].DateCreated) : 0 };
  } catch { /* no list: no notice */ }
  return newTitlesCache;
}
async function inboxFor(me) {
  const now = Date.now(), items = [];
  for (const a of store.announcements || []) {
    if (a.expires && a.expires < now) continue;
    if (!audienceOk(a, me.Id) && !(me.Policy?.IsAdministrator && !a.byReseller)) continue; // an administrator sees every announcement the provider sent, whoever it was for
    items.push({ id: 'ann:' + a.id, type: 'announcement', level: a.level, title: a.text, text: 'From your provider', at: a.at });
  }
  for (const n of ((store.reqWatch || {}).notes || [])) {
    if (n.userId !== me.Id || now - n.at > 14 * 86400000 || !REQ_NOTE[n.kind]) continue;
    const t = REQ_NOTE[n.kind](n.title);
    items.push({ id: 'req:' + n.id, type: 'request', level: t.level, title: t.title, text: t.text, at: n.at, action: 'requests' });
  }
  for (const n of (store.reportNotes || [])) if (n.userId === me.Id && now - n.at < 14 * 86400000) items.push({ id: 'rep:' + n.id, type: 'report', level: n.level, title: n.title, text: n.text, at: n.at });
  const lt = liveTroubleNow();
  if (lt && !(store.users[me.Id]?.noLive || store.users[me.Id]?.noLiveRes)) items.push({ id: 'ann:live-' + lt.id, type: 'announcement', level: lt.level, title: lt.text, text: 'Live TV', at: lt.since });
  for (const m of (store.directMsgs || []).filter((x) => x.userId === me.Id && now - x.at < 30 * 86400000).slice(0, 5)) items.push({ id: 'dm:' + m.id, type: 'message', level: 'info', title: m.text, text: 'From ' + (m.from || 'your provider'), at: m.at });
  const rec = store.users[me.Id];
  if (rec?.expires && !me.Policy?.IsAdministrator) {
    const d = daysUntil(rec.expires), end = new Date(rec.expires + 'T23:59:59').getTime();
    if (d < 0) items.push({ id: `plan:${rec.expires}:x`, type: 'plan', level: 'bad', title: 'Your access has ended', text: 'Ask for more time to keep watching.', at: end, action: 'renew' });
    else {
      // The smallest reminder day that covers today (e.g. with 10, 5 and 2: 8 days left is the 10-day reminder, 4 days the 5-day one).
      const myReseller = rec.reseller ? resellerList()[rec.reseller] : null;
      const days = remindDaysOf(rec).slice().sort((x, y) => x - y), n = myReseller && !optOf(myReseller, 'reminders') ? 0 : (days.find((x) => d <= x) || 0);
      if (n) items.push({ id: `plan:${rec.expires}:${n}`, type: 'plan', level: n <= 3 ? 'warn' : 'info', title: d <= 1 ? 'Your plan ends today or tomorrow' : `Your plan ends in ${d} days`, text: `${rec.plan?.name ? rec.plan.name + ' \u00b7 ' : ''}ends ${rec.expires}`, at: end - n * 86400000, action: 'renew' });
    }
  }
  const isReseller = !!resellerOfUser(me.Id);
  const nt = isReseller ? { n: 0 } : await newTitlesNote();
  if (nt.n) items.push({ id: 'new:' + dayKey(nt.newest), type: 'new', level: 'info', title: `New this week: ${nt.text}${nt.n > 3 ? ` and ${nt.n - 3} more` : ''}`, text: 'Added to Aurora', at: nt.newest || now, action: 'browse' });
  const t = (store.tickets || []).find((x) => x.userId === me.Id && x.status === 'open');
  const lastAdmin = t && [...t.messages].reverse().find((m) => m.from !== 'user');
  if (lastAdmin) items.push({ id: `support:${t.id}:${lastAdmin.at}`, type: 'support', level: 'info', title: 'Reply from support', text: lastAdmin.text.slice(0, 120), at: lastAdmin.at, action: 'help' });
  const read = (store.inboxRead || {})[me.Id] || 0;
  items.sort((a, b) => b.at - a.at);
  for (const i of items) i.unread = i.at > read;
  return { items: items.slice(0, 40), unread: items.filter((i) => i.unread).length, banners: items.filter((i) => i.type === 'announcement').map((i) => ({ id: i.id, level: i.level, text: i.title })) };
}
const ticketPublic = (t) => ({ id: t.id, userId: t.userId, name: t.name, status: t.status, at: t.at, updated: t.updated, diag: t.diag || null, reseller: t.resellerName || '', messages: t.messages });
const cleanDiag = (d) => {
  const o = {}; if (!d || typeof d !== 'object') return o;
  for (const k of ['app', 'device', 'connection', 'playing', 'status', 'errors', 'speed']) if (d[k] !== undefined) o[k] = cleanText(Array.isArray(d[k]) ? d[k].join(' | ') : d[k], 400);
  return o;
};
function statsFor(userId) {
  const now = Date.now(), out = { thisWeek: 0, lastWeek: 0, live: 0, days: 0, top: [] }, titles = {};
  for (let i = 0; i < 14; i++) {
    const u = (store.usage || {})[dayKey(now - i * 86400000)]?.[userId];
    if (!u) continue;
    if (i < 7) { out.thisWeek += u.min; out.days++; for (const [t, m] of Object.entries(u.titles || {})) { if (t.startsWith('Live:')) out.live += m; else titles[t] = (titles[t] || 0) + m; } } else out.lastWeek += u.min;
  }
  out.top = Object.entries(titles).sort((a, b) => b[1] - a[1]).slice(0, 3).map(([title, minutes]) => ({ title, minutes: Math.round(minutes) }));
  out.thisWeek = Math.round(out.thisWeek); out.lastWeek = Math.round(out.lastWeek); out.live = Math.round(out.live);
  return out;
}
function referralCode(userId, name) {
  const rec = store.users[userId] || (store.users[userId] = { limit: cfg.defaultLimit, expires: null, name, updated: Date.now() });
  if (!rec.refCode) {
    const base = String(name).toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6) || 'FRIEND';
    let code;
    do { code = `${base}-${crypto.randomBytes(2).toString('hex').toUpperCase().slice(0, 3)}`; } while (Object.values(store.users).some((u) => u.refCode === code));
    rec.refCode = code; saveStore();
  }
  return rec.refCode;
}
// Free days for a friend and the person who brought them, taken from today or from the end date if that is later.
function giveDays(userId, days, why) {
  const rec = store.users[userId];
  if (!rec?.expires) return false;
  const today = localDay(new Date()), from = rec.expires > today ? rec.expires : today;
  rec.expires = addDays(from, days); rec.updated = Date.now();
  recordAction({ type: 'extended', userId, name: rec.name, why: `${why}: +${days} days, now ends ${rec.expires}` });
  return true;
}

// ---------- Website sign-up and discount codes (guard 1.16.0) ----------
// Discount codes are made on the website's admin page and live here. A code has a kind ("pct" percent or "usd" dollars), an amount, the
// plans it works on, an optional use limit and end date, and an on/off switch. Customers type one when they sign up; it is remembered
// on their account and used on their first paid plan (see applyPlan).
const discountLabel = (d) => (d.type === 'pct' ? `${d.value}% off` : `$${d.value} off`);
const discountedPrice = (price, d) => Math.max(0, Math.round((d.type === 'pct' ? price * (1 - d.value / 100) : price - d.value) * 100) / 100);
const findDiscount = (code) => (store.discounts || []).find((d) => d.code === String(code || '').trim().toUpperCase());
// null when the code can be used now, otherwise why not (in words a customer can read).
function discountProblem(d) {
  if (!d) return 'That code is not valid.';
  if (!d.on) return 'That code is not valid.';
  if (d.ends && d.ends < localDay(new Date())) return 'That code has expired.';
  if (d.max && d.used >= d.max) return 'That code has been used the most times it can be.';
  return null;
}
function publicDiscount(d) {
  const problem = discountProblem(d);
  return { code: d.code, type: d.type, value: d.value, label: discountLabel(d), planIds: d.planIds || [], max: d.max || null, used: d.used || 0, ends: d.ends || '', on: !!d.on, note: d.note || '', created: d.created || 0,
    status: !d.on ? 'off' : (d.ends && d.ends < localDay(new Date())) ? 'ended' : (d.max && d.used >= d.max) ? 'used' : 'working', problem };
}
const genDiscountCode = () => { const a = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; let c = ''; for (let i = 0; i < 8; i++) c += a[crypto.randomInt(a.length)]; return c; };
const smallLimit = new Map(); // per internet address counters for the public website endpoints
// ---- Request progress (guard 1.69.0) ----
let sabSnap = { at: 0, v: null };
async function sabSnapshot() {
  if (sabSnap.v && Date.now() - sabSnap.at < 3000) return sabSnap.v;
  const [q, h] = await Promise.all([sabCall({ mode: 'queue' }), sabCall({ mode: 'history', limit: 100 })]);
  sabSnap = { at: Date.now(), v: { q: q.queue || {}, h: h.history || {} } };
  return sabSnap.v;
}
const normName = (s) => ' ' + String(s || '').toLowerCase().replace(/&/g, ' and ').replace(/['’`]/g, '').replace(/[^a-z0-9]+/g, ' ').trim() + ' ';
function requestProgress(items, snap) {
  const out = {}, slots = snap.q.slots || [], hist = snap.h.slots || [], kb = Number(snap.q.kbpersec) || 0;
  const seasonOf = (n) => { const m = n.match(/ s(\d{1,2}) ?e\d{1,3}/) || n.match(/ s(\d{1,2}) /) || n.match(/ season (\d{1,2}) /); return m ? Number(m[1]) : null; };
  const yearOf = (n) => { const m = n.match(/ (19\d\d|20\d\d) /); return m ? Number(m[1]) : null; };
  for (const it of items) {
    const key = String(it?.key || '').slice(0, 40), title = normName(cleanText(String(it?.title || ''), 120));
    if (!key || title.trim().length < 2) continue;
    const isTv = it.type === 'tv', year = Number(it.year) || 0, want = Number(it.season) || 0;
    const fits = (name) => {
      const n = normName(name);
      const at = n.indexOf(title);
      if (at < 0 || (at > 0 && n.slice(0, at).trim().length > 0 && !/^ (the|a) $/.test(n.slice(0, at)))) return false;
      if (isTv) { const s = seasonOf(n); return !want || s === null || s === want; }
      const y = yearOf(n); return !year || !y || Math.abs(y - year) <= 1;
    };
    let run = slots.filter((x) => fits(x.filename)), done = hist.filter((x) => fits(x.name));
    if (!isTv) { run = run.slice(0, 1); done = run.length ? [] : done.slice(0, 1); } // a movie is one download
    if (!run.length && !done.length) continue;
    const failed = done.filter((x) => /fail/i.test(x.status || '')), ok = done.filter((x) => /complete/i.test(x.status || ''));
    const total = Math.max(1, run.length + ok.length);
    const pctOf = (x) => Number(x.percentage) || 0;
    const sum = run.reduce((a, x) => a + pctOf(x), 0) + ok.length * 100;
    const active = run.find((x) => /download/i.test(x.status || '')) || null;
    const finishing = !run.length && done.some((x) => /extract|verify|repair|move|running|queued/i.test(x.status || ''));
    let state = 'downloading';
    if (!run.length) state = failed.length && !ok.length ? 'failed' : finishing ? 'finishing' : 'ready';
    else if (!active) state = run.every((x) => /paus/i.test(x.status || '')) ? 'paused' : 'waiting';
    out[key] = { state, pct: Math.min(100, Math.round(sum / total)), mbs: active ? Math.round(kb / 1024 * 10) / 10 : 0,
      left: active ? String(active.sizeleft || '') : '', eta: active ? String(active.timeleft || '') : '',
      eps: isTv ? { done: ok.length, total: ok.length + run.length, cur: active ? pctOf(active) : 0 } : undefined,
      error: state === 'failed' ? cleanText(String(failed[0].fail_message || 'The download failed.'), 160) : '' };
  }
  return out;
}

function overLimit(bucket, ip, max, windowMs) {
  const k = bucket + '|' + ip, now = Date.now(), e = smallLimit.get(k);
  if (!e || now - e.since > windowMs) { smallLimit.set(k, { n: 1, since: now }); if (smallLimit.size > 20000) smallLimit.delete(smallLimit.keys().next().value); return false; }
  return ++e.n > max;
}
const emailOk = (v) => /^[^@\s]{1,64}@[^@\s]{1,120}\.[^@\s]{2,30}$/.test(v) && v.length <= 120;

// Checks an Emby username and password from a request body. Resolves { r } (Emby's answer) or { error, status } to send back as it is.
// Sign-in lock per account (guard 1.49.0): after loginLockTries wrong passwords in a row the website sign-in for that name is locked for
// loginLockMinutes. This covers the website pages and the password change; Emby's own sign-in from the apps is Emby's to protect.
const acctFails = new Map();
const acctKey = (name) => String(name || '').trim().toLowerCase().slice(0, 64);
function acctLockedMinutes(name) { const f = acctFails.get(acctKey(name)); return f && f.until > Date.now() ? Math.max(1, Math.ceil((f.until - Date.now()) / 60000)) : 0; }
function acctFail(name) {
  const k = acctKey(name); if (!k) return;
  const f = acctFails.get(k) || { n: 0, until: 0, at: 0 };
  if (Date.now() - f.at > 3600000) f.n = 0;
  f.n++; f.at = Date.now();
  if (f.n >= Math.max(2, Number(cfg.loginLockTries) || 5)) {
    f.n = 0; f.until = Date.now() + Math.max(1, Number(cfg.loginLockMinutes) || 15) * 60000;
    recordAudit('Guard', `Locked the website sign-in for ${String(name).slice(0, 40)} for ${cfg.loginLockMinutes} minutes after ${cfg.loginLockTries} wrong passwords`);
    hlNote('bad', 'Sign-in blocked', `Too many wrong passwords for "${String(name).slice(0, 40)}". Locked for ${cfg.loginLockMinutes} minutes`);
  }
  acctFails.set(k, f);
  if (acctFails.size > 5000) for (const [key, v] of acctFails) if (v.until < Date.now() && Date.now() - v.at > 3600000) acctFails.delete(key);
}
const lockMsg = (m) => `Too many wrong passwords. This account's website sign-in is locked for ${m} more minute${m === 1 ? '' : 's'}.`;
async function embyLoginFor(req, ip, device) {
  if (tooManyFailures(ip)) return { status: 429, error: 'Too many failed attempts. Try again in a few minutes.' };
  let body;
  try { body = await readBody(req); } catch (e) { return { status: 400, error: e.message }; }
  const name = String(body.username || '').trim().slice(0, 64), pw = String(body.password || '').slice(0, 128);
  if (!name || !pw) return { status: 400, error: 'Enter your username and password.' };
  const locked = acctLockedMinutes(name);
  if (locked) return { status: 429, error: lockMsg(locked) };
  let r;
  try { r = await emby('POST', '/Users/AuthenticateByName', { body: { Username: name, Pw: pw }, ...(device ? { device } : {}) }); } catch (e) {
    if (e.status === 401 || e.status === 400 || e.status === 403 || e.status === 404) { noteFailure(ip); acctFail(name); return { status: 401, error: 'That username or password is not right.' }; }
    return { status: 502, error: `Can't reach Emby: ${e.message}` };
  }
  if (!r?.AccessToken || !r.User?.Id) { noteFailure(ip); acctFail(name); return { status: 401, error: 'That username or password is not right.' }; }
  acctFails.delete(acctKey(name));
  return { r };
}
// One sign-up at a time: its limits (per address, per day, code uses, email, username) are read and then updated around slow calls to Emby,
// so without this many requests sent at once would all pass the checks.
let signupChain = Promise.resolve();
const serialSignup = (fn) => { const run = signupChain.then(fn, fn); signupChain = run.catch(() => {}); return run; };


// ---------- Radio (guard 1.63.0) ----------
// A Radio tab beside Sports. Stations come from the administrator's own list first, then from the free community directory at
// radio-browser.info (asked for here, once an hour per search, so the apps never talk to it directly). Only direct https streams are
// offered (what a browser or app can play without a converter). The administrator can add stations, hide ones from the directory and tag a
// station with team names so a game on the Sports tab gets a Listen button. Radio can be switched off for everyone, for one account, or by a
// reseller for their own customers.
const RADIO_HOSTS = ['de1.api.radio-browser.info', 'nl1.api.radio-browser.info', 'at1.api.radio-browser.info'];
const radioCache = new Map();
const radioCfg = () => {
  const r = store.radio || {};
  return { enabled: r.enabled !== false, country: /^[A-Za-z]{2}$/.test(String(r.country || '')) ? String(r.country).toUpperCase() : 'US',
    stations: Array.isArray(r.stations) ? r.stations : [], hidden: Array.isArray(r.hidden) ? r.hidden : [] };
};
const radioAllowed = (rec) => !(rec && (rec.noRadio || rec.noRadioRes));
const radioUrlOk = (u) => /^https:\/\/[^\s]{4,300}$/i.test(String(u || ''));
const radioPublic = (s, own) => ({ id: s.id, name: s.name, url: s.url, logo: s.logo || '', genre: s.genre || '', teams: s.teams || [], bitrate: s.bitrate || 0, country: s.country || '', own: !!own });
function radioGet(host, pathAndQuery) {
  return new Promise((resolve, reject) => {
    const base = process.env.AURORA_RADIO_API; // for tests: a pretend directory on this machine
    const mod = base && base.startsWith('http:') ? http : https;
    const target = base ? new URL(pathAndQuery, base) : new URL(`https://${host}${pathAndQuery}`);
    const req = mod.get(target, { headers: { 'User-Agent': 'Aurora/' + VERSION, Accept: 'application/json' }, timeout: 8000 }, (r) => {
      if (r.statusCode !== 200) { r.resume(); return reject(new Error('HTTP ' + r.statusCode)); }
      let data = ''; r.setEncoding('utf8');
      r.on('data', (c) => { data += c; if (data.length > 2000000) { req.destroy(); reject(new Error('too big')); } });
      r.on('end', () => { try { resolve(JSON.parse(data)); } catch (e) { reject(e); } });
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
  });
}
async function radioDirectory(tag, q, country) {
  const key = [tag, q, country].join('|').toLowerCase();
  const hit = radioCache.get(key);
  if (hit && Date.now() - hit.at < 3600000) return hit.list;
  const qs = new URLSearchParams({ limit: '120', hidebroken: 'true', order: 'clickcount', reverse: 'true' });
  if (country) qs.set('countrycode', country);
  if (tag) { qs.set('tag', tag); qs.set('tagExact', 'false'); }
  if (q) qs.set('name', q);
  let rows = null, lastErr = null;
  for (const host of RADIO_HOSTS) {
    try { rows = await radioGet(host, '/json/stations/search?' + qs.toString()); break; } catch (e) { lastErr = e; if (process.env.AURORA_RADIO_API) break; }
  }
  if (!Array.isArray(rows)) { if (hit) return hit.list; throw lastErr || new Error('no answer'); }
  const list = [];
  for (const r of rows) {
    const url = String(r.url_resolved || r.url || '');
    if (!radioUrlOk(url) || Number(r.hls) === 1 || !r.stationuuid) continue;
    list.push({ id: 'rb:' + String(r.stationuuid).slice(0, 40), name: cleanText(r.name, 60) || 'Station', url, logo: radioUrlOk(r.favicon) ? String(r.favicon).slice(0, 300) : '', genre: cleanText(String(r.tags || '').split(',')[0], 24),
      bitrate: Number(r.bitrate) || 0, country: cleanText(r.countrycode, 2), teams: [] });
    if (list.length >= 80) break;
  }
  radioCache.set(key, { at: Date.now(), list });
  if (radioCache.size > 300) radioCache.delete(radioCache.keys().next().value);
  return list;
}


// Who is listening (guard 1.63.0): the apps say "still listening" every 45 seconds while a station plays. The list of people listening now is
// kept in memory for two minutes after the last word; the day's totals (listeners and time per station) are kept for two weeks.
const radioNow = new Map();
let radioDirty = false;
function radioNoteDay(day, id, name, userId, secs) {
  const days = store.radioDays = store.radioDays || {};
  const d = days[day] = days[day] || {};
  const s = d[id] = d[id] || { name, secs: 0, users: [] };
  s.name = name; s.secs += secs;
  if (!s.users.includes(userId) && s.users.length < 500) s.users.push(userId);
  const keys = Object.keys(days).sort();
  while (keys.length > 14) delete days[keys.shift()];
  radioDirty = true;
}
setInterval(() => { if (radioDirty) { radioDirty = false; try { saveStore(); } catch { /* next time */ } } }, 60000).unref();
function radioListening() {
  const now = Date.now();
  for (const [k, v] of radioNow) if (now - v.last > 120000) radioNow.delete(k);
  const days = store.radioDays || {}, out = [], agg = new Map();
  for (let i = 6; i >= 0; i--) {
    const d = new Date(); d.setDate(d.getDate() - i);
    const key = localDay(d), day = days[key] || {}, users = new Set();
    let secs = 0;
    for (const [id, s] of Object.entries(day)) {
      s.users.forEach((u) => users.add(u)); secs += s.secs;
      const a = agg.get(id) || { id, name: s.name, secs: 0, users: new Set() };
      a.name = s.name; a.secs += s.secs; s.users.forEach((u) => a.users.add(u)); agg.set(id, a);
    }
    out.push({ day: key, listeners: users.size, secs });
  }
  const top = [...agg.values()].map((a) => ({ id: a.id, name: a.name, listeners: a.users.size, secs: a.secs })).sort((a, b) => b.secs - a.secs).slice(0, 10);
  return { now: [...radioNow.values()].sort((a, b) => a.since - b.since).map((v) => ({ userId: v.userId, name: v.name, stationId: v.id, station: v.station, device: v.device, since: v.since })),
    today: out[out.length - 1], days: out, top };
}

// ---------- Maintenance mode (guard 1.12.0) ----------
// The admin can put parts of Aurora in maintenance: customers get a friendly "taking a short break" page there instead. The admin still
// has full access. (This is the app's doing: another Emby app that talks to the server directly is not stopped by it.)
const MAINT_KEYS = ['movies', 'tv', 'favorites', 'livetv', 'sports', 'requests', 'downloads'];
const maintenancePublic = () => {
  const m = store.maintenance || {};
  const tabs = {};
  for (const k of MAINT_KEYS) if (m.tabs && m.tabs[k]) tabs[k] = true;
  return { tabs, message: m.message || '', back: m.back || '', at: m.at || 0 };
};

// ---------- Plan details and extension requests ----------
// A customer sees their own plan (devices allowed, in use now, the date access ends) and may ask for more time;
// the admin approves or denies it in Admin -> Users. Approving moves the expiration date on (from today, or from the
// current date if that is later) and switches the account back on if the guard had switched it off.
const localDay = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
function addDays(day, n) { const d = new Date(day + 'T12:00:00'); d.setDate(d.getDate() + n); return localDay(d); }
const daysUntil = (day) => Math.ceil((new Date(day + 'T23:59:59').getTime() - Date.now()) / 86400000);
const MAX_REQUESTS_PER_MONTH = 4;
// A request from a reseller's customer goes to that reseller. It comes to the admin only when there is no reseller, or the reseller is suspended.
const needsAdmin = (x) => !x.reseller || !resellerList()[x.reseller] || resellerList()[x.reseller].status !== 'active';
function publicRequest(r) {
  return r && { id: r.id, status: r.status, at: r.at, note: r.note, decidedAt: r.decidedAt || null, days: r.days || null, message: r.message || '', newExpires: r.newExpires || null,
    wantedPlan: r.wantedPlanName || null, coupon: r.coupon ? { code: r.coupon.code, label: r.coupon.label, price: r.coupon.price } : null, to: r.reseller && resellerList()[r.reseller] ? 'reseller' : 'admin' };
}

// ---------- Subscription plans ----------
// A plan is a price for a length of time with a number of connections (devices at once) and, optionally, only some of the
// Live TV categories. Assigning one to a customer sets their device limit, extends their end date and sets their categories,
// and writes a line in the subscription history. The customer's record keeps a copy of the plan as it was then, so changing
// or deleting a plan later never changes what someone already has. (Aurora records the price; it doesn't take payments.)
function addMonths(day, n) {
  const d = new Date(day + 'T12:00:00'), dom = d.getDate();
  d.setMonth(d.getMonth() + n);
  if (d.getDate() !== dom) d.setDate(0); // 31 Jan + 1 month: the last day of February, not early March
  return localDay(d);
}
const addPlanLength = (day, plan) => (plan.unit === 'day' ? addDays(day, plan.length) : addMonths(day, plan.length));
const planLengthText = (p) => `${p.length} ${p.unit}${p.length === 1 ? '' : 's'}`;
// Checks what the admin typed; returns { plan } or { error }.
function cleanPlan(b, id) {
  const name = String(b.name || '').trim().slice(0, 60);
  if (!name) return { error: 'Give the plan a name.' };
  const price = Math.round(Number(b.price) * 100) / 100;
  if (!Number.isFinite(price) || price < 0 || price > 100000) return { error: 'The price must be a number from 0 up.' };
  const unit = b.unit === 'day' ? 'day' : 'month', length = Number(b.length);
  if (!Number.isInteger(length) || length < 1 || length > (unit === 'month' ? 60 : 1825)) return { error: `The length must be a whole number of ${unit}s (1 to ${unit === 'month' ? 60 : 1825}).` };
  const connections = Number(b.connections);
  if (!Number.isInteger(connections) || connections < 1 || connections > 50) return { error: 'Connections must be a whole number from 1 to 50.' };
  let categories = null;
  if (b.categories !== null && b.categories !== undefined) {
    if (!Array.isArray(b.categories) || b.categories.length > 5000) return { error: 'The Live TV categories are not valid.' };
    categories = [...new Set(b.categories.map((c) => String(c).slice(0, 160)))];
    if (!categories.length) return { error: 'Choose at least one Live TV category, or allow all of them.' };
  }
  // What a reseller pays in credits for this plan (blank = connections x months, so 1 credit is one connection for one month).
  let credits = null;
  if (b.credits !== undefined && b.credits !== null && b.credits !== '') {
    credits = Number(b.credits);
    if (!Number.isInteger(credits) || credits < 0 || credits > 10000) return { error: 'The credit cost must be a whole number from 0 up, or blank.' };
  }
  return { plan: { id, name, price, length, unit, connections, categories, credits, vod: b.vod === true, active: b.active !== false } };
}
// Puts a plan on an account. mode "extend": time already left is kept and the plan's length added after it; "today": starts now.
function applyPlan(userId, userName, plan, mode, priceOverride) {
  const today = localDay(new Date());
  const rec = store.users[userId] || (store.users[userId] = { limit: plan.connections, expires: null, name: userName, updated: Date.now() });
  const from = mode === 'extend' && rec.expires && rec.expires > today ? rec.expires : today;
  rec.limit = plan.connections;
  rec.expires = addPlanLength(from, plan);
  if (!rec.catsCustom) rec.categories = plan.categories ? [...plan.categories] : null; // a reseller's own choice of categories stays through renewals
  if (plan.price > 0) rec.trial = false; // a paid plan ends a free trial
  if (plan.vod) rec.vod = true; // a plan that includes the provider's movies and TV switches it on (a plan without it leaves a switch you set by hand alone)
  rec.name = userName; rec.updated = Date.now();
  let price = priceOverride !== undefined && priceOverride !== null && priceOverride !== '' && Number.isFinite(Number(priceOverride)) ? Math.max(0, Math.round(Number(priceOverride) * 100) / 100) : plan.price;
  // A discount code the customer entered when signing up takes effect on their first paid plan it works on.
  const dc = rec.discount;
  if ((priceOverride === undefined || priceOverride === null || priceOverride === '') && plan.price > 0 && dc && !dc.usedAt && (!dc.planIds || !dc.planIds.length || dc.planIds.includes(plan.id))) {
    price = discountedPrice(plan.price, dc); dc.usedAt = today; dc.paid = price;
    recordAudit('Discount', `${userName}: code ${dc.code} (${discountLabel(dc)}) applied to ${plan.name}: $${plan.price} became $${price}`);
  }
  rec.plan = { id: plan.id, name: plan.name, price, connections: plan.connections, length: plan.length, unit: plan.unit, categories: plan.categories ? [...plan.categories] : null, since: today }; // the plan's own categories, even when a reseller chose others
  const entry = { id: crypto.randomBytes(5).toString('hex'), at: Date.now(), userId, name: userName, planId: plan.id, planName: plan.name, price, length: plan.length, unit: plan.unit,
    connections: plan.connections, mode, from, expires: rec.expires };
  store.subscriptions = [entry, ...(store.subscriptions || [])].slice(0, 1000);
  recordAction({ type: 'plan', userId, name: userName, why: `${plan.name}: ${plan.connections} connections until ${rec.expires}` });
  return { rec, entry };
}
function subscriptionTotals() {
  const now = new Date(), month = (d) => `${d.getFullYear()}-${d.getMonth()}`;
  const thisKey = month(now), lastKey = month(new Date(now.getFullYear(), now.getMonth() - 1, 1));
  const out = { thisMonth: { count: 0, revenue: 0 }, lastMonth: { count: 0, revenue: 0 } };
  for (const e of store.subscriptions || []) {
    const k = month(new Date(e.at)), t = k === thisKey ? out.thisMonth : k === lastKey ? out.lastMonth : null;
    if (t) { t.count++; t.revenue = Math.round((t.revenue + e.price) * 100) / 100; }
  }
  return out;
}

const isDate = (s) => {
  if (typeof s !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(s + 'T12:00:00Z'); // a real calendar day: 2026-02-31 would roll over into March
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
};
// The account works until the end of its expiration day (server's local time).
const isExpired = (rec) => !!rec?.expires && Date.now() > new Date(rec.expires + 'T23:59:59').getTime();
const limitOf = (userId) => Math.max(1, Number(store.users[userId]?.limit) || cfg.defaultLimit);

// ---------- Emby ----------
// ---------- Guard activity and health (guard 1.82.0) ----------
// What the guard is doing and what has gone wrong, in plain words: a short list of events, problems grouped by kind (one fault is one line,
// with how often it happened and what to do), and checks worked out on demand. Problems are kept for 7 days; they survive a restart.
const HL_START = Date.now();
const HL_CATALOG = {
  'emby-down': { level: 'bad', what: 'The Guard could not reach Emby', cause: 'Emby did not answer: it may be stopped or restarting, or the address in config.json is wrong.', fix: 'Check Emby is running on the server. If it moved, update "embyUrl" in config.json.' },
  'emby-error': { level: 'warn', what: 'Emby answered with an error', cause: 'Emby had a problem of its own while answering the Guard.', fix: 'It usually clears itself. If it keeps coming back, restart Emby.' },
  'emby-slow': { level: 'warn', what: 'Emby was slow to answer', cause: 'Emby took more than 5 seconds to answer. That is common while it scans the library or converts video.', fix: 'Nothing needed. If it happens in the evening, move library scans to the night.' },
  'relay-busy': { level: 'bad', what: 'Live TV through the server refused viewers', cause: 'More streams were open than the limit allows (liveRelayMax), so new viewers were told the server was busy.', fix: 'Raise "liveRelayMax" in config.json if your internet can carry more. Before Guard 1.79.1 the count could also drift up by mistake.', fixedIn: '1.79.1' },
  'relay-list-limit': { level: 'warn', what: 'A viewer asked for too many channel lists', cause: 'One person sent more channel-list requests in an hour than the limit allows, so Live TV stopped loading for them.', fix: 'Before Guard 1.80.1 the limit was 40 an hour and normal use could reach it. Update the Guard.', fixedIn: '1.80.1' },
  'provider-limit': { level: 'bad', what: 'The TV provider says too many connections', cause: 'The provider answered 458 or 429. That means more connections than your plan allows, or too many requests too quickly from this PC\'s internet address.', fix: 'Look at the provider\'s panel. If it shows plenty free (for example 35 of 100), the limit is on how fast requests arrive, not how many are open: tell the provider and ask what the limit per address is. A single 458 right after a channel change is retried by the Guard by itself.' },
  'provider-refused': { level: 'bad', what: 'The TV provider refused the Guard', cause: 'The provider answered 401 or 403: the login may have expired, been changed, or the Guard\'s address is blocked.', fix: 'Check the provider login in Admin → Live TV, and that your subscription is current.' },
  'provider-error': { level: 'warn', what: 'The TV provider had a problem', cause: 'The provider answered with an error (404 or a server error), so a channel or list did not load.', fix: 'Usually the provider\'s side and short. If it lasts, tell the provider.' },
  'provider-down': { level: 'bad', what: 'The Guard could not reach the TV provider', cause: 'The provider did not answer from this PC: it may be down, or this PC\'s internet may be.', fix: 'Open the provider\'s address from this PC to see. If only this PC cannot reach it, check the router and internet.' },
  'omdb-key': { level: 'warn', what: 'Rotten Tomatoes: the OMDb key is not valid', cause: 'OMDb says the key is not valid yet. A free key must be activated from the link in OMDb\'s email.', fix: 'Click the activation link, then restart the Guard.' },
  'omdb-limit': { level: 'warn', what: 'Rotten Tomatoes: lookups used up for today', cause: 'OMDb\'s free key allows 1,000 a day and they are used.', fix: 'Nothing needed. It carries on tomorrow.' },
  'omdb-down': { level: 'warn', what: 'The Guard could not reach OMDb', cause: 'Rotten Tomatoes scores could not be looked up from this PC.', fix: 'Check this PC\'s internet. Scores come back by themselves.' },
  'libfix-failed': { level: 'warn', what: 'The library fixer could not do some titles', cause: 'Emby refused or failed while the fixer worked on some titles.', fix: 'Look in Admin → Library for which. Nothing was changed on those.' },
  'paypal-failed': { level: 'warn', what: 'PayPal could not be started for a customer', cause: 'PayPal did not accept the request: the reseller\'s keys may be wrong or PayPal was busy.', fix: 'Ask the reseller to check their PayPal keys in their panel (Settings).' },
};
const hlState = () => store.health || (store.health = { errors: {}, events: [], fixedByDay: {} });
const hlVersionGE = (a, b) => { const x = String(a).split('.').map(Number), y = String(b).split('.').map(Number); for (let i = 0; i < 3; i++) { if ((x[i] || 0) > (y[i] || 0)) return true; if ((x[i] || 0) < (y[i] || 0)) return false; } return true; };
let hlDirty = false;
function hlSave() { if (hlDirty) return; hlDirty = true; setTimeout(() => { hlDirty = false; try { saveStore(); } catch { /* next time */ } }, 30000).unref(); }
// level: ok | warn | bad | fix (something the guard put right by itself)
function hlNote(level, title, text) {
  const h = hlState(); h.events.unshift({ at: Date.now(), level, title: String(title).slice(0, 80), text: String(text || '').slice(0, 220) }); if (h.events.length > 150) h.events.length = 150;
  if (level === 'fix') { const d = localDay(new Date()); h.fixedByDay[d] = (h.fixedByDay[d] || 0) + 1; for (const k of Object.keys(h.fixedByDay)) if (k < localDay(new Date(Date.now() - 8 * 86400000))) delete h.fixedByDay[k]; }
  hlSave();
}
function hlError(code, detail) {
  const h = hlState(), now = Date.now(), c = HL_CATALOG[code]; if (!c) return;
  const e = h.errors[code] || (h.errors[code] = { n: 0, first: now, hidden: false });
  e.n++; e.last = now; if (detail) e.detail = String(detail).slice(0, 200);
  hlSave();
  if (c.level === 'bad' && now - (e.alertedAt || 0) > 6 * 3600000) { e.alertedAt = now; try { sendAlert(`Aurora: ${c.what}`, `${c.cause}\n${c.fix}`, true); } catch { /* alerts are best effort */ } }
}
const hlStat = { providerOk: 0, providerFail: 0, providerAt: 0, embyOk: 0, embyMs: 0, embyFailAt: 0 };
function hlProvider(ok) { const now = Date.now(); liveTrouble.prov.push({ t: now, ok: !!ok }); if (liveTrouble.prov.length > 400) liveTrouble.prov.splice(0, 100); if (now - hlStat.providerAt > 600000) { hlStat.providerOk = 0; hlStat.providerFail = 0; } hlStat.providerAt = now; if (ok) hlStat.providerOk++; else hlStat.providerFail++; }
function hlProviderStatus(status, kind) { hlProvider(false); hlError(status === 458 || status === 429 ? 'provider-limit' : status === 401 || status === 403 ? 'provider-refused' : 'provider-error', `answered ${status} when opening a ${kind === 'list' ? 'channel list' : kind === 'img' ? 'picture' : 'channel'}`); }
const hlWord = (n) => `${n} time${n === 1 ? '' : 's'}`;
function hlErrorList() {
  const h = hlState(), cut = Date.now() - 7 * 86400000, out = [];
  for (const [code, e] of Object.entries(h.errors)) {
    if (e.last < cut) { delete h.errors[code]; continue; }
    const c = HL_CATALOG[code]; if (!c || e.hidden) continue;
    const fixed = !!(c.fixedIn && hlVersionGE(VERSION, c.fixedIn) && e.last < HL_START);
    out.push({ code, level: c.level, what: c.what, cause: c.cause + (e.detail ? ` (${e.detail})` : ''), fix: c.fix, n: e.n, first: e.first, last: e.last, fixed });
  }
  return out.sort((a, b) => (a.fixed - b.fixed) || (a.level === b.level ? b.last - a.last : a.level === 'bad' ? -1 : 1));
}
async function hlChecks() {
  const checks = [], add = (level, name, detail, value) => checks.push({ level, name, detail, value });
  let t0 = Date.now();
  try { await embyRequestRaw('GET', '/System/Info/Public'); const ms = Date.now() - t0; add(ms > 5000 ? 'warn' : 'ok', 'Emby', `Answering in ${ms} ms`, ms > 5000 ? 'Slow' : 'Online'); }
  catch (e) { add('bad', 'Emby', `Not answering (${String(e.message || e).slice(0, 60)})`, 'Offline'); }
  const pt = hlStat.providerOk + hlStat.providerFail;
  if (!pt || Date.now() - hlStat.providerAt > 600000) add('ok', 'TV provider', 'No Live TV through the server in the last 10 minutes', 'Idle');
  else add(hlStat.providerFail > hlStat.providerOk ? 'bad' : hlStat.providerFail ? 'warn' : 'ok', 'TV provider', `${hlStat.providerOk} of ${pt} requests answered in the last 10 minutes`, hlStat.providerFail > hlStat.providerOk ? 'Trouble' : hlStat.providerFail ? 'Some failed' : 'Online');
  for (const [, g] of guideKeep) if (g.at) { add('ok', 'TV guide', `${g.channels.toLocaleString()} channels, updated ${Math.max(0, Math.round((Date.now() - g.at) / 60000))} min ago`, 'Kept'); break; }
  const ltn = liveTroubleNow();
  if (ltn) add('warn', 'Live TV channels', ltn.names.length ? `Reported down: ${ltn.names.slice(0, 6).join(', ')}${ltn.names.length > 6 ? ` and ${ltn.names.length - 6} more` : ''} (customers see a notice)` : 'The provider is failing many requests (customers see a notice)', 'Trouble');
  let open = 0; for (const set of relay.perUser.values()) open += set.size;
  const max = Number(cfg.liveRelayMax) || 120;
  add(open >= max ? 'bad' : open >= max * 0.7 ? 'warn' : 'ok', 'Live TV through the server', `${open} streams open of ${max} allowed`, Math.round(100 * open / max) + '%');
  const rt = rtStatus();
  add(!rt.hasKey ? 'warn' : rt.lastError ? 'warn' : 'ok', 'Rotten Tomatoes (OMDb)', !rt.hasKey ? 'No "omdbApiKey" in config.json yet' : rt.lastError ? rt.lastError : `${rt.usedToday} of ${rt.limit} lookups used today`, !rt.hasKey ? 'No key' : rt.lastError ? 'Problem' : rt.lastOkAt ? 'Working' : 'Waiting');
  const lf = lfState();
  add('ok', 'Library fixer', lf.on ? (lf.last ? `Last check: ${lf.last.fixed} fixed, ${lf.last.left} left alone` : 'On, has not run yet') : 'Switched off', lf.on ? 'On' : 'Off');
  if (updateInfo && updateInfo.latest && !hlVersionGE(VERSION, updateInfo.latest)) add('warn', 'Guard update', `${updateInfo.latest} is out. You are on ${VERSION}`, 'Update');
  else add('ok', 'Guard update', `You are on the newest version (${VERSION})`, 'Current');
  try { const sf = fs.statfsSync(cfg.dataDir), free = Number(sf.bavail) * Number(sf.bsize), gb = free / 1073741824; add(gb < 1 ? 'bad' : gb < 5 ? 'warn' : 'ok', 'Disk space', `${gb.toFixed(0)} GB free where the Guard keeps its data`, gb < 5 ? 'Low' : 'Plenty'); } catch { /* old Node: no check */ }
  try { const st = fs.statSync(STORE_FILE); add('ok', 'Saved data', `Saved ${Math.max(0, Math.round((Date.now() - st.mtimeMs) / 1000))} seconds ago, ${(st.size / 1048576).toFixed(1)} MB`, 'Safe'); } catch { add('warn', 'Saved data', 'The data file could not be read', 'Check'); }
  return checks;
}
async function healthView() {
  const checks = await hlChecks(), errors = hlErrorList(), h = hlState();
  let watching = 0; try { watching = activeByUser(await sessionsShared()).size; } catch { /* Emby busy */ }
  let open = 0; for (const set of relay.perUser.values()) open += set.size;
  const needs = errors.filter((e) => e.level === 'bad' && !e.fixed && Date.now() - e.last < 3600000).length;
  const level = checks.some((c) => c.level === 'bad') || needs ? 'bad' : checks.some((c) => c.level === 'warn') ? 'warn' : 'ok';
  const week = Object.values(h.fixedByDay).reduce((n, v) => n + v, 0);
  return { version: VERSION, uptime: Math.round(process.uptime()), level, watching, relayOpen: open, needsYou: needs, fixedWeek: week, warnings: checks.filter((c) => c.level === 'warn').length,
    checks, errors, events: h.events.slice(0, 60) };
}
// device: the DeviceId the guard's own key signs in as (1.102.1: the password check signs in as another device, see /arr/confirm).
function embyRequestRaw(method, apiPath, { token = cfg.apiKey, body, query, device = 'aurora-guard' } = {}) {
  const url = new URL(cfg.embyUrl + apiPath);
  for (const [k, v] of Object.entries(query || {})) if (v !== undefined && v !== null) url.searchParams.set(k, v);
  const lib = url.protocol === 'https:' ? https : http;
  const data = body === undefined ? null : Buffer.from(JSON.stringify(body));
  return new Promise((resolve, reject) => {
    const req = lib.request(url, {
      method,
      timeout: 20000,
      headers: {
        Accept: 'application/json',
        'X-Emby-Token': token,
        // Only the guard's own key carries the guard's identity. A customer's token is sent as it is: some Emby
        // versions refuse a token that arrives with another device's name on it ("Not signed in" for everyone).
        ...(token === cfg.apiKey ? { 'X-Emby-Authorization': `Emby Client="Aurora Guard", Device="Emby server", DeviceId="${device}", Version="${VERSION}"` } : {}),
        ...(data ? { 'Content-Type': 'application/json', 'Content-Length': data.length } : {}),
      },
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        if (res.statusCode >= 400) { const e = new Error(`Emby ${method} ${apiPath} → ${res.statusCode}`); e.status = res.statusCode; return reject(e); }
        try { resolve(text ? JSON.parse(text) : null); } catch { resolve(text); }
      });
    });
    req.on('timeout', () => req.destroy(new Error('Emby did not answer in time')));
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}
function embyRequest(method, apiPath, opts) {
  const t0 = Date.now();
  return embyRequestRaw(method, apiPath, opts).then((r) => { const ms = Date.now() - t0; hlStat.embyOk = Date.now(); hlStat.embyMs = ms; if (ms > 5000) hlError('emby-slow', `${Math.round(ms / 1000)} seconds`); return r; }, (e) => {
    // A refused token (401, 403) or a missing item (404) is an ordinary answer, not a fault of Emby's.
    if (!e.status) hlError('emby-down', String(e.message || e).slice(0, 80)); else if (e.status >= 500) {
      // Say which call Emby fails on (without ids or the query), most often first, so a repeating fault can be found.
      const key = `${String(method).toUpperCase()} ${String(apiPath).split('?')[0].replace(/[0-9a-f]{32}/gi, '…').replace(/\/\d+(?=\/|$)/g, '/…')}`.slice(0, 80);
      const m = hlStat.embyPaths || (hlStat.embyPaths = {}); m[key] = (m[key] || 0) + 1;
      const top = Object.entries(m).sort((a, b) => b[1] - a[1]).slice(0, 3).map(([k, n]) => `${k} (${n})`).join(', ');
      hlError('emby-error', `answered ${e.status}. Most often: ${top}`);
    }
    throw e;
  });
}
const emby = (method, apiPath, opts) => embyRequest(method, apiPath, opts);

async function setDisabled(user, disabled) {
  const fresh = await emby('GET', `/Users/${user.Id}`);
  await emby('POST', `/Users/${user.Id}/Policy`, { body: { ...(fresh.Policy || {}), IsDisabled: !!disabled } });
}

// ---------- Is the caller an Emby administrator? ----------
// The caller's own token must be able to use an administrators-only Emby endpoint (/Auth/Keys). An ordinary
// account's token is refused by Emby itself, so this can't be faked by sending a different user id.
const adminCache = new Map(); // sha256(token) -> { ok, until }
async function isAdminToken(token) {
  if (!token || typeof token !== 'string' || token.length > 200) return false;
  const key = crypto.createHash('sha256').update(token).digest('hex');
  const hit = adminCache.get(key);
  if (hit && hit.until > Date.now()) return hit.ok;
  let ok = false;
  try { await emby('GET', '/Auth/Keys', { token }); ok = true; } catch (e) {
    if (e.status !== 401 && e.status !== 403) throw e; // Emby unreachable or erroring (5xx): can't tell, so the request fails rather than passing
  }
  adminCache.set(key, { ok, until: Date.now() + 60000 });
  if (adminCache.size > 500) adminCache.delete(adminCache.keys().next().value);
  return ok;
}

// ---------- Channels (guard 1.28.0) ----------
// Your own channels and fixes, kept here and added to the provider's list in every app (like the channel manager in an IPTV panel):
//   cats:  your own categories            { id, name, adult }
//   items: your own channels              { id, cat, name, url, logo, num, epgId, on }
//   edits: fixes to the provider's channels, by key (x<stream id>, or n:<name> for a playlist): { name, logo, num, epgId, url, hidden }
// Anything an admin or moderator changes bumps "v", so apps pick it up within a few minutes.
const CHAN_LIMITS = { cats: 80, items: 4000, edits: 4000 };
const chanStore = () => { if (!store.channels) store.channels = { v: 1, cats: [], items: [], edits: {} }; return store.channels; };
const chanText = (v, max) => String(v == null ? '' : v).replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
function chanUrl(v) {
  const t = String(v == null ? '' : v).trim();
  if (!t || t.length > 600 || /\s/.test(t)) return '';
  try { const u = new URL(t); return u.protocol === 'http:' || u.protocol === 'https:' ? t : ''; } catch { return ''; }
}
const chanKeyOk = (k) => typeof k === 'string' && k.length >= 2 && k.length <= 160 && !/[\u0000-\u001f]/.test(k);
const chanNum = (v) => { const t = chanText(v, 8); return /^\d{0,6}$/.test(t) ? t : ''; };
function chanItemFrom(b, old) {
  const o = old || {};
  const pick = (k, f) => (b[k] !== undefined ? f(b[k]) : o[k] || '');
  const item = { id: o.id, cat: o.cat, name: pick('name', (v) => chanText(v, 80)), url: pick('url', chanUrl), logo: pick('logo', (v) => { const t = chanUrl(v); return t; }), num: pick('num', chanNum), epgId: pick('epgId', (v) => chanText(v, 80)), on: b.on !== undefined ? b.on !== false : o.on !== false };
  if (Array.isArray(o.backups) && o.backups.length) item.backups = o.backups; // editing a channel keeps its backups
  if (o.pcat) { item.pcat = o.pcat; item.pcatName = o.pcatName || ''; } // and the provider's group it was added to
  if (o.from) item.from = o.from; // and, for a channel shown from another provider, which provider it came from
  return item;
}
const chanBump = () => { const c = chanStore(); c.v = (c.v || 1) + 1; };
// A channel of yours can go into one of the provider's own groups (guard 1.99.1) instead of a category of yours: { pcat: the group's id as
// the provider gives it (an Xtream category number, or an M3U group name), pcatName: its name, for the lists here }. The apps add it to that group.
const provGroupOf = (b) => { const id = chanText(b && b.pcat, 120); return id ? { pcat: id, pcatName: chanText(b.pcatName, 80) || id } : null; };
// Backups: other stream addresses for the same channel, tried in order when the first one stops working. A backup picked from one of your other
// providers carries that provider's login in its address, so the editor views (admins and moderators) show only its label.
const CHAN_MAX_BACKUPS = 3;
const backupsStripped = (e) => (Array.isArray(e.backups) ? { ...e, backups: e.backups.map((b) => ({ label: b.label || '', ...(b.src ? { src: b.src } : { url: b.url }) })) } : e);
const backupsOf = (x) => (Array.isArray(x && x.backups) ? x.backups : []);
const backupView = (b, all) => (all ? (b.src ? { label: b.label || '', src: b.src } : { label: b.label || '', url: b.url }) : { label: b.label || '', url: b.url });
function chanPublic(all) {
  const c = chanStore();
  const cats = c.cats.map((x) => ({ id: x.id, name: x.name, adult: !!x.adult, ...(all && x.from ? { from: x.from.src } : {}) }));
  const items = (all ? c.items : c.items.filter((i) => i.on !== false)).map((i) => ({ id: i.id, cat: i.cat || '', ...(i.pcat ? { pcat: i.pcat, pcatName: i.pcatName || '' } : {}), ...(all && i.from ? { from: i.from.src } : {}), name: i.name, url: i.url, logo: i.logo, num: i.num, epgId: i.epgId, on: i.on !== false, backups: backupsOf(i).map((b) => backupView(b, all)) }));
  const edits = {};
  for (const [k, e] of Object.entries(c.edits || {})) edits[k] = Array.isArray(e.backups) ? { ...e, backups: e.backups.map((b) => backupView(b, all)) } : e;
  return { v: c.v || 1, cats, items, edits };
}
// The provider's channels for the fix list on the website: read here, with the Live TV settings an administrator saved, and cached for 10 minutes.
// Only names, numbers, groups and pictures go out (never the provider's address or login).
const providerCache = new Map(); // src -> { key, at, list }
const provWithScheme = (a) => (/^https?:\/\//i.test(a) ? a : 'http://' + a).replace(/\/+$/, '');
// The Live TV settings the administrator saved in the app (the main provider).
async function mainProviderConfig() {
  const users = (await emby('GET', '/Users')) || [];
  const admin = users.find((u) => u.Policy && u.Policy.IsAdministrator);
  if (!admin) throw new Error('No administrator account was found.');
  let prefs;
  try { prefs = await emby('GET', '/DisplayPreferences/aurora-livetv', { query: { userId: admin.Id, client: 'aurora' } }); } catch { prefs = null; }
  let c = null;
  try { c = JSON.parse(prefs && prefs.CustomPrefs && prefs.CustomPrefs.config || 'null'); } catch { c = null; }
  if (!c || !c.type) throw new Error('Live TV is not set up yet (Admin -> Live TV).');
  return c;
}
// Reads one provider's live channels. Each channel: { key, name, num, group, logo, url } (url is for the guard only and never leaves it for the editors).
async function readProviderList(c) {
  const headers = c.userAgent ? { 'User-Agent': String(c.userAgent) } : {};
  let list = [];
  if (c.type === 'm3u') {
    const r = await plainRequest(provWithScheme(String(c.m3uUrl || '')), { headers, timeoutMs: 60000 });
    if (r.status !== 200 || !/#EXT/.test(String(r.text || '').slice(0, 5000))) throw new Error("The provider's playlist did not answer.");
    let name = '', logo = '', group = '', num = '', have = false;
    const attr = (line, k) => { const m = line.match(new RegExp(k + '="([^"]*)"', 'i')); return m ? m[1] : ''; };
    for (const raw of String(r.text).split(/\r?\n/)) {
      const line = raw.trim();
      if (line.startsWith('#EXTINF')) {
        logo = attr(line, 'tvg-logo'); group = attr(line, 'group-title'); num = attr(line, 'tvg-chno');
        let q = false, cut = -1; for (let i = 0; i < line.length; i++) { if (line[i] === '"') q = !q; else if (line[i] === ',' && !q) { cut = i; break; } }
        name = (cut >= 0 ? line.slice(cut + 1) : '').trim() || attr(line, 'tvg-name'); have = true;
      } else if (line && !line.startsWith('#') && have) { list.push({ key: 'n:' + name, name: name || 'Channel', num, group: group || 'Channels', logo, url: line }); have = false; }
    }
  } else {
    const root = provWithScheme(String(c.server || ''));
    const base = root + '/player_api.php?username=' + encodeURIComponent(c.username || '') + '&password=' + encodeURIComponent(c.password || '');
    const [st, cats] = await Promise.all([plainRequest(base + '&action=get_live_streams', { headers, timeoutMs: 60000 }), plainRequest(base + '&action=get_live_categories', { headers, timeoutMs: 30000 })]);
    let streams, cl;
    try { streams = JSON.parse(st.text); cl = JSON.parse(cats.text); } catch { streams = null; }
    if (!Array.isArray(streams)) throw new Error('The provider did not accept the login.');
    const names = new Map((Array.isArray(cl) ? cl : []).map((x) => [String(x.category_id), String(x.category_name || '')]));
    list = streams.map((x) => ({ key: 'x' + x.stream_id, cat: String(x.category_id == null ? '' : x.category_id), name: String(x.name || 'Channel'), num: x.num != null ? String(x.num) : '', group: names.get(String(x.category_id)) || '', logo: String(x.stream_icon || ''),
      url: `${root}/live/${encodeURIComponent(c.username || '')}/${encodeURIComponent(c.password || '')}/${x.stream_id}.m3u8` }));
  }
  return list;
}
// Live TV categories a reseller can give a customer (guard 1.40.0). Only for an Xtream provider (the apps filter by its category numbers).
// Categories marked adult are left out: those stay behind the adult switch.
const ADULT_CAT_NAME = /(adult(?!\s*swim)|xxx|18\s*\+|\+\s*18|porn|erotic|nsfw|hentai|playboy|\bsex\b|\bsexy\b)/i;
async function assignableCategories() {
  const c = await mainProviderConfig();
  if (c.type !== 'xtream') return { supported: false, categories: [] };
  const list = await providerChannels('main'), by = new Map();
  const explicit = Array.isArray(c.adultCats) ? new Set(c.adultCats.map(String)) : null;
  for (const ch of list) {
    if (!ch.cat) continue;
    const e = by.get(ch.cat) || { id: ch.cat, name: ch.group || 'Channels', count: 0 };
    e.count++; by.set(ch.cat, e);
  }
  const out = [...by.values()].filter((e) => !(explicit ? explicit.has(e.id) : ADULT_CAT_NAME.test(e.name)));
  out.sort((x, y) => x.name.localeCompare(y.name));
  return { supported: true, categories: out };
}
// Channel groups a reseller keeps off their free trials, such as pay-per-view (guard 1.58.0). Returns the groups a trial may see, or null (all).
async function trialCategoriesFor(r) {
  const hide = r && Array.isArray(r.trialHide) ? r.trialHide : [];
  if (!hide.length) return null;
  try {
    const a = await assignableCategories();
    if (!a.supported) return null;
    const show = a.categories.map((x) => x.id).filter((id) => !hide.includes(id));
    return show.length ? show : null;
  } catch { return null; }
}
// Named packages (guard 1.41.0): an administrator groups Live TV categories under a name (Sports, Kids, 24/7). A reseller gives a customer
// one or more packages; the customer then sees the categories of those packages. Changing a package updates everyone who has it.
const packList = () => { if (!Array.isArray(store.packages)) store.packages = []; return store.packages; };
function syncPacks(rec) {
  const valid = (Array.isArray(rec.packs) ? rec.packs : []).filter((id) => packList().some((x) => x.id === id));
  rec.packs = valid;
  if (valid.length) {
    const set = new Set();
    for (const id of valid) for (const c of packList().find((x) => x.id === id).categories) set.add(c);
    rec.categories = [...set]; rec.catsCustom = true;
  } else if (rec.catsCustom && rec.packsOn) {
    rec.catsCustom = false; rec.categories = rec.plan && Array.isArray(rec.plan.categories) ? [...rec.plan.categories] : null;
  }
  rec.packsOn = valid.length > 0;
  rec.updated = Date.now();
}
function syncAllPacks() { for (const rec of Object.values(store.users)) if (rec.packsOn || (Array.isArray(rec.packs) && rec.packs.length)) syncPacks(rec); }
// SABnzbd (guard 1.42.0)
const sabBase = () => { const u = String(cfg.sabnzbdUrl || '').trim().replace(/\/+$/, ''); return /^https?:\/\/[^\s]+$/i.test(u) && cfg.sabnzbdApiKey ? u : ''; };
async function sabCall(params, opts = {}) {
  const qs = new URLSearchParams({ ...params, output: 'json', apikey: String(cfg.sabnzbdApiKey) });
  const r = await plainRequest(`${sabBase()}/api?${qs}`, { timeoutMs: 20000, ...opts });
  if (!r.status) throw new Error('Could not reach SABnzbd' + (r.error ? ` (${r.error.replace(String(cfg.sabnzbdApiKey), '***')})` : '') + '.');
  let j; try { j = JSON.parse(r.text); } catch { throw new Error('SABnzbd gave an answer Aurora could not read. Check the address.'); }
  if (j && j.error) throw new Error(/api key/i.test(String(j.error)) ? 'SABnzbd refused the API key. Check sabnzbdApiKey in config.json.' : 'SABnzbd said: ' + String(j.error).slice(0, 120));
  return j || {};
}
// Show another provider's channels in the apps (guard 1.46.0). The administrator picks groups (categories) of an added provider; each becomes an Aurora
// category named "<Provider> · <Group>" whose channels play from that provider. Updating re-reads the provider: new channels are added, changed
// addresses and names are fixed, and channels the provider dropped are removed. Everything imported is tagged with { from: { src, group | ref } }.
async function importFromProvider(prov, groupNames) {
  const c = chanStore(), list = await providerChannels(prov.id), byGroup = new Map();
  for (const ch of list) { const g = ch.group || 'Channels'; if (!byGroup.has(g)) byGroup.set(g, []); byGroup.get(g).push(ch); }
  const out = { categories: 0, added: 0, updated: 0, removed: 0, skipped: 0, missing: [] };
  for (const g of groupNames) {
    const chans = byGroup.get(g);
    if (!chans) { out.missing.push(g); continue; }
    let cat = c.cats.find((x) => x.from && x.from.src === prov.id && x.from.group === g);
    if (!cat) {
      if (c.cats.length >= CHAN_LIMITS.cats) { out.skipped += chans.length; continue; }
      let name = chanText(`${prov.name} \u00b7 ${g}`, 60), n = 2;
      while (c.cats.some((x) => x.name.toLowerCase() === name.toLowerCase())) name = chanText(`${prov.name} \u00b7 ${g}`, 56) + ' ' + n++;
      cat = { id: crypto.randomBytes(5).toString('hex'), name, adult: ADULT_CAT_NAME.test(g), from: { src: prov.id, group: g } };
      c.cats.push(cat); out.categories++;
    }
    const mine = new Map(c.items.filter((i) => i.cat === cat.id && i.from && i.from.src === prov.id).map((i) => [i.from.ref, i])), seen = new Set();
    for (const ch of chans) {
      const url = chanUrl(ch.url), name = chanText(ch.name, 80);
      if (!url || !name) { out.skipped++; continue; }
      seen.add(ch.key);
      const ex = mine.get(ch.key), logo = chanUrl(ch.logo), num = chanNum(ch.num);
      if (ex) { if (ex.url !== url || ex.name !== name || (ex.logo || '') !== logo || (ex.num || '') !== num) { ex.url = url; ex.name = name; ex.logo = logo; ex.num = num; out.updated++; } continue; }
      if (c.items.length >= CHAN_LIMITS.items) { out.skipped++; continue; }
      c.items.push({ id: crypto.randomBytes(5).toString('hex'), cat: cat.id, name, url, logo, num, epgId: '', on: true, from: { src: prov.id, ref: ch.key } }); out.added++;
    }
    for (const [ref, it] of mine) if (!seen.has(ref)) { c.items.splice(c.items.indexOf(it), 1); out.removed++; }
  }
  return out;
}
// Devices not used for idleDeviceDays are signed out (guard 1.49.0). Administrators are skipped. Runs a few minutes after start and every 6 hours.
async function sweepIdleDevices() {
  const days = Number(cfg.idleDeviceDays) || 0;
  if (days <= 0) return;
  const [list, users] = await Promise.all([emby('GET', '/Devices'), emby('GET', '/Users')]);
  const admins = new Set((Array.isArray(users) ? users : []).filter((u) => u.Policy && u.Policy.IsAdministrator).map((u) => u.Id));
  const cutoff = Date.now() - days * 86400000;
  let n = 0;
  for (const d of (list && list.Items) || []) {
    if (d.Id === 'aurora-guard' || !d.LastUserId || admins.has(d.LastUserId)) continue;
    const at = Date.parse(d.DateLastActivity || 0) || 0;
    if (!at || at > cutoff) continue;
    if (cfg.dryRun) { log('[dry run] would sign out the idle device', d.Name || d.Id); continue; }
    try {
      await emby('DELETE', '/Devices', { query: { Id: d.Id } }); n++;
      recordAction({ type: 'signedOut', userId: d.LastUserId, name: d.LastUserName || '', device: d.Name || 'Device', client: d.AppName || '', why: `not used for ${days} days` });
    } catch (e) { log('Could not sign out the idle device', d.Name || d.Id, '-', e.message); }
    if (n >= 200) break;
  }
  if (n) { log('Signed out', n, 'devices not used for', days, 'days'); saveStore(); }
}
const importedOf = (id) => { const c = chanStore(); return { categories: c.cats.filter((x) => x.from && x.from.src === id).length, channels: c.items.filter((i) => i.from && i.from.src === id).length }; };
function dropImported(id) {
  const c = chanStore(), ids = new Set(c.cats.filter((x) => x.from && x.from.src === id).map((x) => x.id));
  c.cats = c.cats.filter((x) => !ids.has(x.id)); c.items = c.items.filter((i) => !(i.from && i.from.src === id) && !ids.has(i.cat));
}
// Once every 6 hours the Guard refreshes whatever was imported, so a provider's changes reach the apps by themselves.
async function syncAllImports() {
  const c = chanStore(); let any = false;
  for (const prov of backupProviders()) {
    const groups = c.cats.filter((x) => x.from && x.from.src === prov.id).map((x) => x.from.group);
    if (!groups.length) continue;
    try { const r = await importFromProvider(prov, groups); if (r.added || r.updated || r.removed || r.categories) { any = true; log('Provider', prov.name, 'refreshed:', `${r.added} added, ${r.updated} changed, ${r.removed} removed`); } } catch (e) { log('Could not refresh', prov.name, '-', e.message); }
  }
  if (any) { chanBump(); saveStore(); }
}
const backupProviders = () => { const c = chanStore(); if (!Array.isArray(c.providers)) c.providers = []; return c.providers; };
async function providerChannels(src = 'main') {
  let cfgOf, label;
  if (src === 'main') cfgOf = await mainProviderConfig();
  else { cfgOf = backupProviders().find((x) => x.id === src); if (!cfgOf) throw new Error('That provider is not set up.'); }
  label = src;
  const key = JSON.stringify([cfgOf.type, cfgOf.server, cfgOf.username, cfgOf.password, cfgOf.m3uUrl, cfgOf.v]);
  const hit = providerCache.get(label);
  if (hit && hit.key === key && Date.now() - hit.at < 600000) return hit.list;
  const list = await readProviderList(cfgOf);
  providerCache.set(label, { key, at: Date.now(), list });
  return list;
}

// Routes for admins and moderators (called after the sign-in check). Returns true when it answered.
async function chanRoutes(req, url, res, auditBy) {
  const p = url.pathname, m = req.method;
  if (!/^\/channels(?:\/|$)/.test(p)) return false;
  const c = chanStore();
  const readJson = async () => { try { return await readBody(req); } catch (e) { send(res, 400, { error: e.message }); return null; } };
  const done = (extra = {}) => { chanBump(); saveStore(); send(res, 200, { ok: true, v: c.v, ...extra }); return true; };
  if (p === '/channels/all' && m === 'GET') { send(res, 200, chanPublic(true)); return true; }
  if (p === '/channels/provider' && m === 'GET') {
    const q = chanText(url.searchParams.get('q'), 60).toLowerCase(), limit = Math.max(1, Math.min(100, parseInt(url.searchParams.get('limit'), 10) || 40));
    const src = String(url.searchParams.get('src') || 'main');
    let list;
    try { list = await providerChannels(src); } catch (e) { send(res, 502, { error: e.message }); return true; }
    const hit = q ? list.filter((x) => x.name.toLowerCase().includes(q) || x.num === q || x.group.toLowerCase().includes(q)) : list;
    send(res, 200, { total: list.length, matches: hit.length, items: hit.slice(0, limit).map((x) => ({ key: x.key, name: x.name, num: x.num, group: x.group, logo: x.logo, edit: src === 'main' ? ((c.edits || {})['k' + x.key] ? backupsStripped((c.edits || {})['k' + x.key]) : null) : null })) });
    return true;
  }
  // The providers a backup can come from (names only): the main one, and the other providers the administrator added.
  if (p === '/channels/sources' && m === 'GET') {
    send(res, 200, { sources: [{ id: 'main', name: 'Main provider' }, ...backupProviders().map((x) => ({ id: x.id, name: x.name }))] });
    return true;
  }
  // Other providers (administrators only: they hold a login). Never returned with their password.
  if (p === '/channels/providers' && m === 'GET') {
    send(res, 200, { providers: backupProviders().map((x) => ({ id: x.id, name: x.name, type: x.type, shown: importedOf(x.id), host: (() => { try { return new URL(provWithScheme(x.type === 'm3u' ? x.m3uUrl : x.server)).host; } catch { return ''; } })(), username: x.username || '' })) });
    return true;
  }
  if (p === '/channels/providers' && m === 'POST') {
    const b = await readJson(); if (!b) return true;
    const type = b.type === 'm3u' ? 'm3u' : 'xtream';
    const rec = { id: crypto.randomBytes(5).toString('hex'), name: chanText(b.name, 40), type, server: chanText(b.server, 200), username: chanText(b.username, 80), password: String(b.password || '').slice(0, 120), m3uUrl: chanUrl(b.m3uUrl), userAgent: chanText(b.userAgent, 120), v: 1 };
    if (!rec.name) { send(res, 400, { error: 'Give the provider a name.' }); return true; }
    if (type === 'xtream' && (!rec.server || !rec.username)) { send(res, 400, { error: 'An Xtream provider needs a server address and a username.' }); return true; }
    if (type === 'm3u' && !rec.m3uUrl) { send(res, 400, { error: 'An M3U provider needs the playlist address (http or https).' }); return true; }
    if (type === 'xtream' && rec.server && /\s/.test(rec.server)) { send(res, 400, { error: 'The server address has spaces in it.' }); return true; }
    if (backupProviders().length >= 3) { send(res, 400, { error: 'Aurora keeps up to 3 other providers.' }); return true; }
    let list;
    try { list = await readProviderList(rec); } catch (e) { send(res, 400, { error: `Couldn't read that provider: ${e.message}` }); return true; }
    backupProviders().push(rec); providerCache.set(rec.id, { key: JSON.stringify([rec.type, rec.server, rec.username, rec.password, rec.m3uUrl, rec.v]), at: Date.now(), list });
    saveStore(); send(res, 200, { ok: true, id: rec.id, channels: list.length }); return true;
  }
  // Show an added provider's channels in the apps (guard 1.46.0)
  let ip2;
  if ((ip2 = p.match(/^\/channels\/providers\/([0-9a-f]{10})\/(groups|import|sync)$/))) {
    const prov = backupProviders().find((x) => x.id === ip2[1]);
    if (!prov) { send(res, 404, { error: 'That provider is not set up.' }); return true; }
    if (ip2[2] === 'groups' && m === 'GET') {
      let list;
      try { list = await providerChannels(prov.id); } catch (e) { send(res, 502, { error: e.message }); return true; }
      const by = new Map(); for (const ch of list) { const g = ch.group || 'Channels'; by.set(g, (by.get(g) || 0) + 1); }
      const on = new Set(c.cats.filter((x) => x.from && x.from.src === prov.id).map((x) => x.from.group));
      send(res, 200, { total: list.length, groups: [...by.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([name, count]) => ({ name, count, shown: on.has(name), adult: ADULT_CAT_NAME.test(name) })), limits: { categories: CHAN_LIMITS.cats, channels: CHAN_LIMITS.items }, now: importedOf(prov.id) });
      return true;
    }
    if (ip2[2] === 'import' && m === 'POST') {
      const b = await readJson(); if (!b) return true;
      const groups = [...new Set((Array.isArray(b.groups) ? b.groups : []).map((x) => String(x).slice(0, 160)))].slice(0, 200);
      if (!groups.length) { send(res, 400, { error: 'Choose at least one group.' }); return true; }
      let r;
      try { r = await importFromProvider(prov, groups); } catch (e) { send(res, 502, { error: e.message }); return true; }
      if (!r.categories && !r.added && !r.updated && !r.removed && r.skipped) { send(res, 400, { error: 'Aurora cannot keep any more channels or categories. Remove some first.' }); return true; }
      recordAudit(auditBy, `Showed ${prov.name} channels in the apps (${r.added} added, ${r.categories} new categories)`);
      return done({ result: r, now: importedOf(prov.id) });
    }
    if (ip2[2] === 'sync' && m === 'POST') {
      const groups = c.cats.filter((x) => x.from && x.from.src === prov.id).map((x) => x.from.group);
      if (!groups.length) { send(res, 400, { error: 'None of this provider\'s channels are shown in the apps yet.' }); return true; }
      let r;
      try { r = await importFromProvider(prov, groups); } catch (e) { send(res, 502, { error: e.message }); return true; }
      return done({ result: r, now: importedOf(prov.id) });
    }
    if (ip2[2] === 'import' && m === 'DELETE') {
      const was = importedOf(prov.id); dropImported(prov.id);
      recordAudit(auditBy, `Stopped showing ${prov.name} channels in the apps (${was.channels} channels)`);
      return done({ now: importedOf(prov.id) });
    }
  }
  let pr;
  if ((pr = p.match(/^\/channels\/providers\/([0-9a-f]{10})$/)) && m === 'DELETE') {
    const id = pr[1];
    dropImported(id);
    c.providers = backupProviders().filter((x) => x.id !== id); providerCache.delete(id);
    const drop = (x) => { if (Array.isArray(x.backups)) { x.backups = x.backups.filter((bk) => bk.src !== id); if (!x.backups.length) delete x.backups; } };
    c.items.forEach(drop);
    for (const k of Object.keys(c.edits || {})) { drop(c.edits[k]); if (!Object.keys(c.edits[k]).length) delete c.edits[k]; }
    return done();
  }
  // Add a backup stream to a channel of yours ({ item: id }) or to a provider channel ({ key: 'x101' }): a pasted link, or a channel found in another provider.
  if (p === '/channels/backup' && m === 'POST') {
    const b = await readJson(); if (!b) return true;
    let target;
    if (b.item) { target = c.items.find((x) => x.id === b.item); if (!target) { send(res, 404, { error: 'No such channel.' }); return true; } }
    else if (chanKeyOk(String(b.key || ''))) { if (!c.edits) c.edits = {}; target = c.edits['k' + b.key] || (c.edits['k' + b.key] = {}); }
    else { send(res, 400, { error: 'Pick a channel.' }); return true; }
    let rec;
    if (b.src && b.ref) {
      let list;
      try { list = await providerChannels(String(b.src)); } catch (e) { send(res, 502, { error: e.message }); return true; }
      const f = list.find((x) => x.key === String(b.ref));
      if (!f) { send(res, 404, { error: 'That channel is not in the provider any more.' }); return true; }
      const srcName = b.src === 'main' ? 'Main provider' : ((backupProviders().find((x) => x.id === b.src) || {}).name || 'Provider');
      rec = { label: chanText(`${srcName}: ${f.name}`, 90), url: f.url, src: String(b.src), ref: f.key };
    } else {
      const u = chanUrl(b.url);
      if (!u) { send(res, 400, { error: 'The backup address must start with http:// or https:// and have no spaces.' }); return true; }
      rec = { label: chanText(b.label, 90) || 'Backup link', url: u };
    }
    const list = Array.isArray(target.backups) ? target.backups : [];
    if (list.length >= CHAN_MAX_BACKUPS) { send(res, 400, { error: `A channel can have up to ${CHAN_MAX_BACKUPS} backups.` }); if (!Object.keys(target).length && b.key) delete c.edits['k' + b.key]; return true; }
    if (list.some((x) => x.url === rec.url)) { send(res, 409, { error: 'That backup is already there.' }); return true; }
    target.backups = [...list, rec];
    return done();
  }
  if (p === '/channels/backup' && m === 'DELETE') {
    const i = parseInt(url.searchParams.get('i'), 10);
    const item = url.searchParams.get('item'), key = url.searchParams.get('key');
    const target = item ? c.items.find((x) => x.id === item) : (chanKeyOk(String(key || '')) ? (c.edits || {})['k' + key] : null);
    if (!target || !Array.isArray(target.backups) || !(i >= 0 && i < target.backups.length)) { send(res, 404, { error: 'No such backup.' }); return true; }
    target.backups.splice(i, 1);
    if (!target.backups.length) delete target.backups;
    if (key && c.edits && !Object.keys(c.edits['k' + key] || {}).length) delete c.edits['k' + key];
    return done();
  }
  let r;
  if (p === '/channels/cats' && m === 'POST') {
    const b = await readJson(); if (!b) return true;
    const name = chanText(b.name, 60);
    if (!name) { send(res, 400, { error: 'Give the category a name.' }); return true; }
    if (c.cats.length >= CHAN_LIMITS.cats) { send(res, 400, { error: 'That is the most categories Aurora can keep.' }); return true; }
    if (c.cats.some((x) => x.name.toLowerCase() === name.toLowerCase())) { send(res, 409, { error: 'There is already a category with that name.' }); return true; }
    const cat = { id: crypto.randomBytes(5).toString('hex'), name, adult: b.adult === true };
    c.cats.push(cat); return done({ cat });
  }
  if ((r = p.match(/^\/channels\/cats\/([0-9a-f]{10})$/))) {
    const cat = c.cats.find((x) => x.id === r[1]);
    if (!cat) { send(res, 404, { error: 'No such category.' }); return true; }
    if (m === 'DELETE') { c.cats = c.cats.filter((x) => x.id !== cat.id); c.items = c.items.filter((i) => i.cat !== cat.id); return done(); }
    if (m === 'PUT') {
      const b = await readJson(); if (!b) return true;
      if (b.name !== undefined) { const name = chanText(b.name, 60); if (!name) { send(res, 400, { error: 'Give the category a name.' }); return true; } if (c.cats.some((x) => x !== cat && x.name.toLowerCase() === name.toLowerCase())) { send(res, 409, { error: 'There is already a category with that name.' }); return true; } cat.name = name; }
      if (b.adult !== undefined) cat.adult = b.adult === true;
      return done({ cat });
    }
  }
  if (p === '/channels/items' && m === 'POST') {
    const b = await readJson(); if (!b) return true;
    const pg = provGroupOf(b), cat = pg ? null : c.cats.find((x) => x.id === b.cat);
    if (!cat && !pg) { send(res, 400, { error: 'Pick a group first.' }); return true; }
    const item = chanItemFrom(b); item.id = crypto.randomBytes(5).toString('hex');
    if (pg) { item.cat = ''; Object.assign(item, pg); } else item.cat = cat.id;
    if (!item.name) { send(res, 400, { error: 'Give the channel a name.' }); return true; }
    if (!item.url) { send(res, 400, { error: 'The stream address must start with http:// or https:// and have no spaces.' }); return true; }
    if (c.items.length >= CHAN_LIMITS.items) { send(res, 400, { error: 'That is the most channels Aurora can keep.' }); return true; }
    c.items.push(item); return done({ item: { ...item, backups: undefined } });
  }
  if (p === '/channels/items/bulk' && m === 'POST') {
    const b = await readJson(); if (!b) return true;
    const pg = provGroupOf(b), cat = pg ? null : c.cats.find((x) => x.id === b.cat);
    if (!cat && !pg) { send(res, 400, { error: 'Pick a group first.' }); return true; }
    const list = (Array.isArray(b.items) ? b.items : []).slice(0, 1000);
    let added = 0, skipped = 0;
    for (const x of list) {
      const item = chanItemFrom(x || {}); item.id = crypto.randomBytes(5).toString('hex');
      if (pg) { item.cat = ''; Object.assign(item, pg); } else item.cat = cat.id;
      if (!item.name || !item.url || c.items.length >= CHAN_LIMITS.items) { skipped++; continue; }
      c.items.push(item); added++;
    }
    if (!added) { send(res, 400, { error: 'No usable channels found (each needs a name and an http(s) address).' }); return true; }
    return done({ added, skipped });
  }
  if ((r = p.match(/^\/channels\/items\/([0-9a-f]{10})$/))) {
    const i = c.items.findIndex((x) => x.id === r[1]);
    if (i < 0) { send(res, 404, { error: 'No such channel.' }); return true; }
    if (m === 'DELETE') { c.items.splice(i, 1); return done(); }
    if (m === 'PUT') {
      const b = await readJson(); if (!b) return true;
      const next = chanItemFrom(b, c.items[i]);
      const pg = provGroupOf(b);
      if (pg) { next.cat = ''; Object.assign(next, pg); } // moved into one of the provider's groups
      else if (b.cat !== undefined) { if (!c.cats.some((x) => x.id === b.cat)) { send(res, 400, { error: 'No such category.' }); return true; } next.cat = b.cat; delete next.pcat; delete next.pcatName; }
      if (!next.name) { send(res, 400, { error: 'Give the channel a name.' }); return true; }
      if (!next.url) { send(res, 400, { error: 'The stream address must start with http:// or https:// and have no spaces.' }); return true; }
      c.items[i] = next; return done({ item: { ...next, backups: undefined } });
    }
  }
  if (p === '/channels/edit' && m === 'PUT') {
    const b = await readJson(); if (!b) return true;
    const key = String(b.key || '');
    if (!chanKeyOk(key)) { send(res, 400, { error: 'That channel cannot be edited.' }); return true; }
    const k = 'k' + key, old = (c.edits && c.edits[k]) || {};
    const e = { ...old };
    if (Array.isArray(old.backups)) e.backups = old.backups;
    if (b.name !== undefined) { const t = chanText(b.name, 80); if (t) e.name = t; else delete e.name; }
    if (b.logo !== undefined) { const t = chanUrl(b.logo); if (t) e.logo = t; else delete e.logo; }
    if (b.url !== undefined) { const t = chanUrl(b.url); if (t) e.url = t; else delete e.url; }
    if (b.num !== undefined) { const t = chanNum(b.num); if (t) e.num = t; else delete e.num; }
    if (b.epgId !== undefined) { const t = chanText(b.epgId, 80); if (t) e.epgId = t; else delete e.epgId; }
    if (b.hidden !== undefined) { if (b.hidden === true) e.hidden = true; else delete e.hidden; }
    if (!c.edits) c.edits = {};
    if (Object.keys(e).length) { if (!c.edits[k] && Object.keys(c.edits).length >= CHAN_LIMITS.edits) { send(res, 400, { error: 'That is the most fixes Aurora can keep.' }); return true; } c.edits[k] = e; } else delete c.edits[k];
    return done({ edit: c.edits[k] ? backupsStripped(c.edits[k]) : null });
  }
  if (p === '/channels/edit' && m === 'DELETE') {
    const key = String(url.searchParams.get('key') || '');
    if (!chanKeyOk(key)) { send(res, 400, { error: 'That channel cannot be edited.' }); return true; }
    if (c.edits) delete c.edits['k' + key];
    return done();
  }
  send(res, 404, { error: 'Not found' }); return true;
}

// ---------- Moderators (guard 1.27.0) ----------
// A moderator is an ordinary (not Emby administrator) account the admin flagged in Admin -> Users. The guard lets it use only the routes
// listed here: support and messages, content, and read-only monitoring. Nothing about users, resellers, credits, server health, updates,
// plans, the TV provider's login, or the audit log. Because the account is not an Emby administrator, Emby itself refuses everything else.
const MOD_ROUTES = [
  ['GET', /^\/admin-inbox$/],
  ['GET', /^\/support$/], ['GET|POST|PUT', /^\/support\/[\w-]{1,32}(?:\/reply)?$/],
  ['GET|POST', /^\/announcements$/], ['DELETE', /^\/announcements\/[\w-]{1,32}$/], ['GET', /^\/plans$/],
  ['GET', /^\/requests-sync$/],
  ['GET', /^\/reports$/],
  ['GET', /^\/usage$/],
  ['GET', /^\/sharing$/], ['DELETE', /^\/sharing\/[\w-]{1,64}$/],
  ['GET', /^\/sports\/(?:status|aliases)$/], ['PUT', /^\/sports\/(?:settings|aliases)$/], ['POST', /^\/sports\/refresh$/],
  ['POST', /^\/audit$/],
  ['GET|POST', /^\/mod\/emby$/],
  ['GET|POST|PUT|DELETE', /^\/channels\/(?:all|provider|sources|backup|cats|cats\/[0-9a-f]{10}|items|items\/bulk|items\/[0-9a-f]{10}|edit)$/],
];
const modAllowed = (method, pathname) => MOD_ROUTES.some(([m, re]) => m.split('|').includes(method) && re.test(pathname));
async function modOfToken(token, userId) {
  const me = await userOfToken(token, userId);
  if (!me || me.Policy?.IsAdministrator || me.Policy?.IsDisabled) return null;
  const rec = store.users[me.Id];
  return rec && rec.mod && !resellerOfUser(me.Id) ? me : null;
}
const maskIp = (ip) => { const t = String(ip || ''); const v4 = t.match(/^(\d+\.\d+)\.\d+\.\d+$/); return v4 ? v4[1] + '.x.x' : t ? t.slice(0, 4) + '…' : ''; };
// What a moderator may read or write in Emby, through the guard (never the server's settings, users' details or devices).
const MOD_EMBY_PREFS = /^aurora-(?:feedback|problems|playlog)$/;
async function modEmby(req, url, res, body) {
  const path = String(url.searchParams.get('path') || '');
  const userId = String(url.searchParams.get('target') || '');
  let m;
  if (req.method === 'GET' && path === '/Users') {
    const list = (await emby('GET', '/Users')) || [];
    return send(res, 200, (Array.isArray(list) ? list : []).filter((u) => !(u.Policy && u.Policy.IsAdministrator)).map((u) => ({ Id: u.Id, Name: u.Name, Policy: { IsDisabled: !!(u.Policy && u.Policy.IsDisabled) } })));
  }
  if ((m = path.match(/^\/DisplayPreferences\/([\w-]{1,40})$/)) && MOD_EMBY_PREFS.test(m[1]) && /^[\w-]{1,64}$/.test(userId)) {
    if (req.method === 'GET') return send(res, 200, await emby('GET', path, { query: { userId, client: 'aurora' } }));
    if (req.method === 'POST' && m[1] !== 'aurora-playlog') {
      const cfgText = body && body.CustomPrefs && typeof body.CustomPrefs.config === 'string' ? body.CustomPrefs.config : '';
      if (cfgText.length > 400000) return send(res, 400, { error: 'Too large' });
      const clean = { Id: m[1], Client: 'aurora', SortBy: 'SortName', SortOrder: 'Ascending', RememberIndexing: false, RememberSorting: false, ScrollDirection: 'Horizontal', ShowBackdrop: false, ShowSidebar: false,
        PrimaryImageHeight: 0, PrimaryImageWidth: 0, CustomPrefs: { config: cfgText } };
      await emby('POST', path, { query: { userId, client: 'aurora' }, body: clean });
      return send(res, 200, { ok: true });
    }
  }
  if (req.method === 'GET' && path === '/System/ActivityLog/Entries') {
    const start = Math.max(0, parseInt(url.searchParams.get('StartIndex'), 10) || 0), limit = Math.max(1, Math.min(200, parseInt(url.searchParams.get('Limit'), 10) || 100));
    const out = await emby('GET', path, { query: { StartIndex: start, Limit: limit } });
    return send(res, 200, { ...out, Items: ((out && out.Items) || []).map((e) => ({ ...e, Overview: undefined })) });
  }
  if (req.method === 'GET' && path === '/Sessions') {
    const list = (await emby('GET', '/Sessions')) || [];
    return send(res, 200, list.map((x) => ({ ...x, RemoteEndPoint: maskIp(x.RemoteEndPoint) })));
  }
  return send(res, 403, { error: "That isn't available to moderators." });
}
// Emby's session list, shared for 3 seconds: at peak time many clients ask "may I play?" at once, and each
// answer would otherwise cost Emby its own /Sessions call. Signing in and the every-minute job always ask fresh,
// so someone who has just signed out on another device isn't told it's still in use.
let sessionsCache = { at: 0, data: null, pending: null };
async function sessionsShared() {
  if (Date.now() - sessionsCache.at < 3000 && sessionsCache.data) return sessionsCache.data;
  if (!sessionsCache.pending) {
    sessionsCache.pending = emby('GET', '/Sessions')
      .then((d) => { sessionsCache = { at: Date.now(), data: d, pending: null }; return d; })
      .catch((e) => { sessionsCache.pending = null; throw e; });
  }
  return sessionsCache.pending;
}

// The user a token belongs to (for /check, which any signed-in user may call about themselves).
const identityCache = new Map(); // sha256(token + userId) -> { me, until }
async function userOfToken(token, userId) {
  if (!token || !userId || !/^[\w-]{1,64}$/.test(userId)) return null;
  const ckey = crypto.createHash('sha256').update(token + '\n' + userId).digest('hex');
  const known = identityCache.get(ckey);
  if (known && known.until > Date.now()) return known.me;
  const me = await lookupUser(token, userId);
  if (me) {
    identityCache.set(ckey, { me, until: Date.now() + 30000 });
    if (identityCache.size > 1000) identityCache.delete(identityCache.keys().next().value);
  }
  return me;
}
// For Emby versions that fail /Users/Me. Reading /Users/{id} alone proves nothing (the caller names the id, and some
// Emby versions let any signed-in user read other accounts' records), so the same token must also be allowed into that
// account's own views, which Emby only lets the account itself (or an administrator) open.
async function userByIdProvingOwnership(token, userId) {
  const me = await emby('GET', `/Users/${userId}`, { token });
  await emby('GET', `/Users/${userId}/Views`, { token });
  return me;
}
async function lookupUser(token, userId) {
  try {
    // embyRequestRaw, not emby(): this 500 is expected and handled just below, so it must not count as an Emby fault in Guard activity (guard 1.84.4).
    const me = await embyRequestRaw('GET', '/Users/Me', { token }).catch(async (e) => {
      // Some Emby versions answer /Users/Me with a 500 for certain tokens (seen with Android TV boxes): ask by id instead.
      if (e.status === 404 || e.status === 400 || e.status >= 500) return userByIdProvingOwnership(token, userId);
      throw e;
    });
    if (me && String(me.Id).toLowerCase() === String(userId).toLowerCase()) return me;
    noteLookupFailure(`Emby answered, but for a different account (${me && me.Id}) than the one asked about (${userId})`);
    return null;
  } catch (e) {
    noteLookupFailure(`Emby refused the token: ${e.message}`);
    return null;
  }
}
// Why a customer's sign-in wasn't recognised, in guard.log (at most once a minute, so it never floods).
let lastLookupNote = 0;
function noteLookupFailure(why) {
  if (Date.now() - lastLookupNote < 60000) return;
  lastLookupNote = Date.now();
  log('Not signed in (/check):', why);
}

// How a customer's viewing has gone for the last 7 days, next to everyone else's (guard 1.32.0; resellers see their own customers').
async function qualityReport(userId) {
  const sum = (q, from) => {
    const t = { live: { min: 0, stalls: 0, starts: 0, startMs: 0, startMax: 0, slow: 0, failed: 0 }, vod: { min: 0, stalls: 0, stallSec: 0 } };
    for (const [day, d] of Object.entries((q && q.days) || {})) {
      if (day < from) continue;
      for (const k of Object.keys(t.live)) t.live[k] = k === 'startMax' ? Math.max(t.live[k], d.live[k] || 0) : t.live[k] + (d.live[k] || 0);
      for (const k of Object.keys(t.vod)) t.vod[k] += d.vod[k] || 0;
    }
    return t;
  };
  const shape = (t) => ({
    live: { minutes: t.live.min, stalls: t.live.stalls, stallsPerHour: t.live.min >= 5 ? round2(t.live.stalls / (t.live.min / 60)) : null, starts: t.live.starts, avgStartSec: t.live.starts ? round2(t.live.startMs / t.live.starts / 1000) : null, slowStarts: t.live.slow, failed: t.live.failed },
    vod: { minutes: t.vod.min, stalls: t.vod.stalls, bufferingPct: t.vod.min >= 5 ? round2(t.vod.stallSec / (t.vod.min * 60) * 100) : null } });
  const from = dayKey(Date.now() - 6 * 86400000), all = store.quality || {};
  const mine = all[userId], me7 = sum(mine, from), everyone = sum({ days: Object.values(all).reduce((acc, u) => { for (const [day, d] of Object.entries(u.days || {})) { const a = acc[day] || (acc[day] = { live: { min: 0, stalls: 0, starts: 0, startMs: 0, startMax: 0, slow: 0, failed: 0 }, vod: { min: 0, stalls: 0, stallSec: 0 } }); for (const k of Object.keys(a.live)) a.live[k] = k === 'startMax' ? Math.max(a.live[k], d.live[k] || 0) : a.live[k] + (d.live[k] || 0); for (const k of Object.keys(a.vod)) a.vod[k] += d.vod[k] || 0; } return acc; }, {}) }, from);
  const s = shape(me7), ev = shape(everyone), last = (mine && mine.last) || {};
  // Plain words for what to try, from the numbers.
  const hints = [];
  if (s.live.failed > 0) hints.push("Some channels stopped working for them: that points at the TV provider, not at their device or internet.");
  if (s.live.stallsPerHour != null && s.live.stallsPerHour >= 2) {
    if (last.buffer && last.buffer !== 'large') hints.push('They buffer a lot on live channels with the buffer on ' + last.buffer + '. Ask them to set Settings → Playback → Live TV buffer → Large.');
    if (last.kbps && last.kbps < 4000) hints.push('Their stream speed is low (' + (last.kbps / 1000).toFixed(1) + ' Mbit/s). Their internet or Wi-Fi is the likely cause: try a cable or sit closer to the router.');
    else if (ev.live.stallsPerHour != null && ev.live.stallsPerHour < s.live.stallsPerHour / 2) hints.push('Most customers buffer much less than this one, so look at their device, Wi-Fi or router first.');
    else hints.push('Everyone buffers about this much: the TV provider is probably struggling at busy times.');
  }
  if (s.live.avgStartSec != null && s.live.avgStartSec > 8) hints.push('Channels take a long time to start for them (' + s.live.avgStartSec + ' s on average).');
  if (s.vod.bufferingPct != null && s.vod.bufferingPct >= 3) hints.push('Movies and shows buffer (' + s.vod.bufferingPct + '% of the time). Their internet may be too slow for the quality chosen.');
  const days = Object.entries((mine && mine.days) || {}).sort((a, b) => (a[0] < b[0] ? 1 : -1)).map(([day, d]) => ({ day, liveMin: d.live.min, stalls: d.live.stalls, starts: d.live.starts, avgStartSec: d.live.starts ? round2(d.live.startMs / d.live.starts / 1000) : null, vodMin: d.vod.min, vodStalls: d.vod.stalls }));
  let device = '';
  try { const ss = activeByUser(await sessionsShared()).get(userId); if (ss) device = [...ss.values()].sort((a, b) => b.at - a.at).map((x) => `${x.name} (${x.client})`)[0] || ''; } catch { /* Emby didn't answer: no device shown */ }

  return { reported: !!mine && Object.keys(mine.days || {}).length > 0, since: from, you: s, everyone: ev, last: { at: last.at || 0, app: last.app || '', buffer: last.buffer || '', kbps: last.kbps || 0, device }, hints, days };
}

// ---------- Enforcement ----------
const windowMs = () => cfg.activeWindowMinutes * 60000;
let lastRun = { at: 0, ok: false, error: '', actions: 0, ms: 0 };
// Could the last every-minute check reach Emby with the configured key? (The public /status page shows this.)
let embyReach = { at: 0, ok: false, error: '' };
const staleCleared = new Set(); // session id + item id of a gone-quiet playback already cleared (guard 1.74.0)
const pausedSince = new Map(); // session id + item id -> when the guard first saw it paused (guard 1.45.0)

function activeByUser(sessions) {
  const now = Date.now(), byUser = new Map();
  for (const s of Array.isArray(sessions) ? sessions : []) {
    if (!s.UserId || !s.DeviceId || s.DeviceId === 'aurora-guard') continue;
    const at = Date.parse(s.LastActivityDate || 0) || 0;
    if (now - at > windowMs()) continue;
    if (!byUser.has(s.UserId)) byUser.set(s.UserId, new Map());
    const devices = byUser.get(s.UserId);
    const d = devices.get(s.DeviceId) || { deviceId: s.DeviceId, name: s.DeviceName || 'Device', client: s.Client || '', sessions: [], at: 0, playing: false };
    d.sessions.push(s.Id);
    d.at = Math.max(d.at, at);
    d.playing = d.playing || !!s.NowPlayingItem;
    devices.set(s.DeviceId, d);
  }
  return byUser;
}

// Which of an account's active devices count toward its limit (guard 1.87.0): only the ones playing something. A TV left on the home
// screen no longer takes a slot. Playing means: Emby says so (a film or show), Aurora's live player noted a channel on that device in the
// last three minutes, or the account has Live TV open through the server (a browser: counted on its most recently used idle devices).
// "limitCountsIdle": true in config.json brings back the old rule (every device active in the last few minutes counts).
const stoppedAt = new Map(); // deviceId -> when it was last told it is over the limit
const overLimitText = (limit) => `Access denied: this account can play on ${limit} ${limit === 1 ? 'device' : 'devices'} at once, and ${limit === 1 ? 'one is' : `${limit} are`} already playing. Stop on another device to watch here.`;
function countedDevices(userId, devices) {
  const all = [...(devices ? devices.values() : [])];
  if (cfg.limitCountsIdle === true) return all;
  const live = new Set();
  for (const x of (connections.streams || [])) if (x.source === 'aurora' && x.userId === userId && x.deviceId) live.add(x.deviceId);
  const out = all.filter((d) => d.playing || live.has(d.deviceId));
  let viaServer = (relay.perUser.get(userId) || new Set()).size;
  if (viaServer > 0) {
    for (const d of all.filter((x) => !out.includes(x)).sort((a, b) => b.at - a.at)) { if (viaServer-- <= 0) break; out.push(d); }
  }
  return out;
}

async function signOutDevice(user, device, reason) {
  if (cfg.dryRun) { log('[dry run] would sign out', device.name, `(${device.client})`, 'from', user.Name, '-', reason); return; }
  for (const id of device.sessions) {
    // Tell Emby's own apps why, then stop playback and remove the device (which cancels its sign-in).
    await emby('POST', `/Sessions/${encodeURIComponent(id)}/Message`, { body: { Header: 'Signed out', Text: reason, TimeoutMs: 15000 } }).catch(() => {});
    await emby('POST', `/Sessions/${encodeURIComponent(id)}/Playing/Stop`).catch(() => {});
  }
  await emby('DELETE', '/Devices', { query: { Id: device.deviceId } });
  log('Signed out', device.name, `(${device.client})`, 'from', user.Name, '-', reason);
}

// What the Status page shows: how many checks of the Aurora server worked in each of the last 24 hours, and a short list of
// outages ("Aurora server not responding", started / ended). An outage starts after two failed checks in a row, so one
// hiccup isn't reported, and ends at the next good one.
let reachFails = 0;
function statusHours(now) {
  const hours = [];
  for (let i = 23; i >= 0; i--) {
    const b = (store.reach || {})[new Date(now - i * 3600000).toISOString().slice(0, 13)];
    hours.push(!b ? null : b.bad === 0 ? 'ok' : b.ok === 0 ? 'bad' : 'warn');
  }
  return hours;
}
function trackReach(ok) {
  const now = Date.now(), hour = new Date(now).toISOString().slice(0, 13);
  const reach = store.reach || (store.reach = {});
  const b = reach[hour] || (reach[hour] = { ok: 0, bad: 0 });
  if (ok) b.ok++; else b.bad++;
  // one line per day, kept for 90 days, for the uptime bars on the public status page (guard 1.44.0)
  if (!store.reachSince) store.reachSince = now;
  const days = store.reachDays || (store.reachDays = {}), dk = new Date(now).toISOString().slice(0, 10), d = days[dk] || (days[dk] = { ok: 0, bad: 0 });
  if (ok) d.ok++; else d.bad++;
  for (const k of Object.keys(days).sort().slice(0, -90)) delete days[k];
  usageDirtyAt = now; // saved with the usage data, at most every 5 minutes
  for (const k of Object.keys(reach).sort().slice(0, -48)) delete reach[k];
  const list = store.incidents || (store.incidents = []);
  const open = list.find((x) => x.kind === 'server' && !x.end);
  if (ok) {
    reachFails = 0;
    if (open) { open.end = now; usageDirtyAt = now; saveStore(); }
  } else if (++reachFails >= 2 && !open) {
    list.unshift({ kind: 'server', title: 'Aurora server not responding', start: now - cfg.intervalSeconds * 1000, end: 0 });
    store.incidents = list.slice(0, 30);
    saveStore();
  }
}

// One pass. onlyUserId: just that account (after an admin changes it).
async function enforce(onlyUserId) {
  let users, sessions;
  try {
    const t0 = Date.now();
    users = await emby('GET', '/Users');
    sessions = await emby('GET', '/Sessions');
    if (!onlyUserId) {
      embyReach = { at: Date.now(), ok: true, error: '', ms: Date.now() - t0 }; lastSnapshot = { users, sessions };
      try { trackReach(true); } catch (e) { log('Status tracking failed:', e.message); }
      try { samplePass(users, sessions); } catch (e) { log('Usage sampling failed:', e.message); }
    }
  } catch (e) {
    if (!onlyUserId) { embyReach = { at: Date.now(), ok: false, error: e.message }; try { trackReach(false); } catch { /* status history only */ } }
    throw e;
  }
  const active = activeByUser(sessions);
  let actions = 0;
  let changed = false;
  for (const user of Array.isArray(users) ? users : []) {
    if (onlyUserId && user.Id !== onlyUserId) continue;
    if (user.Policy?.IsAdministrator) continue; // admins are never limited or disabled
    const rec = store.users[user.Id];
    // Expiration: switch the account off in Emby, where no app can get round it.
    if (isExpired(rec) && !user.Policy?.IsDisabled) {
      if (cfg.dryRun) log('[dry run] would disable expired account', user.Name);
      else {
        await setDisabled(user, true);
        store.disabledByGuard[user.Id] = true;
        recordAction({ type: 'disabled', userId: user.Id, name: user.Name, why: `expired ${rec.expires}` });
        log('Disabled', user.Name, '- expired', rec.expires);
        queueAlert(`${user.Name}: account disabled, expired ${rec.expires}`);
        changed = true;
      }
      actions++;
      continue;
    }
    // Extended (or the date removed) after the guard switched it off: switch it back on.
    if (!isExpired(rec) && user.Policy?.IsDisabled && store.disabledByGuard[user.Id]) {
      if (cfg.dryRun) log('[dry run] would re-enable', user.Name);
      else {
        await setDisabled(user, false);
        delete store.disabledByGuard[user.Id];
        recordAction({ type: 'enabled', userId: user.Id, name: user.Name, why: rec?.expires ? `extended to ${rec.expires}` : 'no expiration' });
        log('Re-enabled', user.Name);
        changed = true;
      }
      actions++;
      continue;
    }
    if (user.Policy?.IsDisabled) continue;
    // Device limit: count distinct devices active on the account; sign out the newest arrivals over the limit.
    const devices = active.get(user.Id);
    const seen = store.firstSeen[user.Id] || (store.firstSeen[user.Id] = {});
    if (!devices) continue;
    for (const d of devices.values()) if (!seen[d.deviceId]) { seen[d.deviceId] = Date.now(); changed = true; }
    const limit = limitOf(user.Id);
    const counted = countedDevices(user.Id, devices);
    if (counted.length <= limit) continue;
    const ordered = counted.sort((a, b) => (seen[a.deviceId] - seen[b.deviceId]) || (a.at - b.at));
    for (const d of ordered.slice(limit)) {
      // Old rule (limitCountsIdle): sign the extra device out. New rule (1.87.0): nobody is signed out. The extra device's playback is
      // stopped with the reason on screen (Emby's own apps obey that; Aurora's apps ask /check before they play and show "Access denied").
      if (cfg.limitCountsIdle === true) {
        const reason = `This account is in use on more than ${limit} ${limit === 1 ? 'device' : 'devices'}. Sign out on another device to use this one.`;
        try {
          await signOutDevice(user, d, reason);
          if (!cfg.dryRun) {
            delete seen[d.deviceId];
            recordAction({ type: 'signedOut', userId: user.Id, name: user.Name, device: d.name, client: d.client, why: `over the limit of ${limit}` });
            queueAlert(`${user.Name}: signed out ${d.name}${d.client ? ` (${d.client})` : ''}, over the limit of ${limit}`);
            changed = true;
          }
          actions++;
        } catch (e) { log('Could not sign out', d.name, 'from', user.Name, '-', e.message); }
        continue;
      }
      const last = stoppedAt.get(d.deviceId) || 0;
      if (Date.now() - last < 5 * 60000) continue; // told a moment ago: no message and alert every minute
      stoppedAt.set(d.deviceId, Date.now());
      if (stoppedAt.size > 5000) stoppedAt.delete(stoppedAt.keys().next().value);
      const reason = overLimitText(limit);
      if (cfg.dryRun) { log('[dry run] would stop playback on', d.name, 'for', user.Name); continue; }
      for (const id of d.sessions) {
        await emby('POST', `/Sessions/${encodeURIComponent(id)}/Message`, { body: { Header: 'Access denied', Text: reason, TimeoutMs: 15000 } }).catch(() => {});
        if (d.playing) await emby('POST', `/Sessions/${encodeURIComponent(id)}/Playing/Stop`).catch(() => {});
      }
      recordAction({ type: 'stopped', userId: user.Id, name: user.Name, device: d.name, client: d.client, why: `playing on more than ${limit} devices` });
      queueAlert(`${user.Name}: ${d.name}${d.client ? ` (${d.client})` : ''} is playing over the limit of ${limit} (not signed out)`);
      log('Over the limit:', user.Name, '-', d.name, 'is playing beyond', limit);
      actions++; changed = true;
    }
  }
  // Paused too long (guard 1.45.0): free the connection of a movie or TV show that has been paused for a long time.
  if (!onlyUserId) {
    const limitMin = Number(cfg.pausedKillMinutes) || 0, seenPaused = new Set();
    if (limitMin > 0) {
      const byId = new Map((Array.isArray(users) ? users : []).map((u) => [u.Id, u]));
      for (const sess of Array.isArray(sessions) ? sessions : []) {
        const item = sess.NowPlayingItem;
        if (!sess.Id || !sess.UserId || !sess.DeviceId || sess.DeviceId === 'aurora-guard' || !item || !sess.PlayState || !sess.PlayState.IsPaused) continue;
        if (!['Movie', 'Episode', 'Video'].includes(item.Type)) continue; // live TV and anything else is left alone
        const key = sess.Id + '|' + item.Id; seenPaused.add(key);
        if (!pausedSince.has(key)) pausedSince.set(key, Date.now());
        if (Date.now() - pausedSince.get(key) < limitMin * 60000) continue;
        const user = byId.get(sess.UserId);
        if (!user || user.Policy?.IsAdministrator || user.Policy?.IsDisabled) continue;
        const dev = (active.get(user.Id) || new Map()).get(sess.DeviceId) || { deviceId: sess.DeviceId, name: sess.DeviceName || 'Device', client: sess.Client || '', sessions: [sess.Id] };
        const span = limitMin >= 60 ? `${Math.round(limitMin / 6) / 10} ${limitMin === 60 ? 'hour' : 'hours'}` : `${limitMin} minutes`;
        try {
          await signOutDevice(user, dev, `Playback was paused for ${span}, so this device was signed out to free your connection. Sign in again to keep watching.`);
          if (!cfg.dryRun) {
            pausedSince.delete(key); seenPaused.delete(key);
            recordAction({ type: 'signedOut', userId: user.Id, name: user.Name, device: dev.name, client: dev.client, why: `paused for ${span}` });
            changed = true;
          }
          actions++;
        } catch (e) { log('Could not sign out the paused device', dev.name, 'from', user.Name, '-', e.message); }
      }
    }
    for (const k of [...pausedSince.keys()]) if (!seenPaused.has(k)) pausedSince.delete(k); // resumed, stopped or gone
  }
  // Gone-quiet playback (guard 1.74.0): see staleSessionMinutes.
  if (!onlyUserId) {
    const staleMin = Number(cfg.staleSessionMinutes);
    const limit = (Number.isFinite(staleMin) ? staleMin : 30) * 60000, seenStale = new Set();
    if (limit > 0) {
      const byId = new Map((Array.isArray(users) ? users : []).map((u) => [u.Id, u]));
      for (const sess of Array.isArray(sessions) ? sessions : []) {
        const item = sess.NowPlayingItem;
        if (!sess.Id || !sess.UserId || sess.DeviceId === 'aurora-guard' || !item || sess.PlayState?.IsPaused) continue;
        if (!['Movie', 'Episode', 'Video'].includes(item.Type)) continue; // live TV and anything else is left alone
        const user = byId.get(sess.UserId);
        if (!user || user.Policy?.IsAdministrator) continue;
        const quiet = Date.now() - (Date.parse(sess.LastActivityDate || 0) || 0);
        if (quiet < limit) continue;
        const key = sess.Id + '|' + item.Id; seenStale.add(key);
        if (staleCleared.has(key)) continue;
        if (cfg.dryRun) { log('Dry run: would clear the gone-quiet playback of', item.Name || 'a title', 'for', user.Name); continue; }
        // Best effort: ask the session to stop (a client that is gone will not answer), and end its conversion when Emby told us which one it is.
        await emby('POST', `/Sessions/${encodeURIComponent(sess.Id)}/Playing/Stop`).catch(() => {});
        const playSession = sess.PlayState?.PlaySessionId || sess.PlaySessionId || sess.TranscodingInfo?.PlaySessionId || '';
        if (playSession && sess.DeviceId) {
          await emby('DELETE', `/Videos/ActiveEncodings?DeviceId=${encodeURIComponent(sess.DeviceId)}&PlaySessionId=${encodeURIComponent(playSession)}`).catch(() => {});
        }
        staleCleared.add(key);
        hlNote('fix', 'Ended a stuck playing session', `${item.Name || 'A title'} for ${user.Name}: no sign of life for ${Math.round(quiet / 60000)} minutes`);
        log('Cleared a playback that went quiet:', item.Name || 'a title', 'for', user.Name, 'on', sess.DeviceName || 'a device', `(${Math.round(quiet / 60000)} minutes without a sign of life)`);
        actions++;
      }
    }
    for (const k of [...staleCleared]) if (!seenStale.has(k)) staleCleared.delete(k); // gone from the list, or started again
  }
  // Forget devices not seen for a week.
  const cutoff = Date.now() - 7 * 86400000;
  for (const [uid, seen] of Object.entries(store.firstSeen)) {
    const live = active.get(uid);
    for (const [dev, t] of Object.entries(seen)) if (t < cutoff && !live?.has(dev)) { delete seen[dev]; changed = true; }
  }
  if (changed) saveStore();
  return actions;
}

// ---------- Usage, sharing, server health and the audit log (1.6.0) ----------
// All of it is worked out from what the every-minute check already reads from Emby (the sessions list), so it adds no
// extra load. Only Emby administrators can read any of it.
const dayKey = (t = Date.now()) => localDay(new Date(t));
const round2 = (n) => Math.round(n * 100) / 100;
let lastSampleAt = 0, usageDirtyAt = 0, lastUsageSave = 0;

// Who changed what (the admin's name comes from the app, which only an Emby administrator can reach).
function recordAudit(by, text) {
  if (!Array.isArray(store.audit)) store.audit = [];
  store.audit.unshift({ at: Date.now(), by: String(by || 'an admin').slice(0, 40), text: String(text || '').slice(0, 240) });
  store.audit = store.audit.slice(0, 500);
}
function describeChange(req, url, subject) {
  const p = url.pathname, m = req.method, b = req.parsedBody || {};
  const plural = (n, w) => `${n} ${w}${Number(n) === 1 ? '' : 's'}`;
  let r;
  if ((r = p.match(/^\/limits\/([\w-]{1,64})$/))) {
    const who = store.users[r[1]]?.name || subject || 'an account';
    if (m === 'PUT') return `Set ${who}: ${plural(b.limit, 'device')}, ${b.expires ? 'ends ' + b.expires : 'no expiration'}`;
    if (m === 'DELETE') return `Removed the limits and end date from ${who}`;
  }
  if ((r = p.match(/^\/limits\/([\w-]{1,64})\/plan$/)) && m === 'POST') {
    const plan = (store.plans || []).find((x) => x.id === b.planId);
    return `Put plan ${plan ? plan.name : 'a plan'} on ${store.users[r[1]]?.name || subject || 'an account'}${b.price !== undefined && b.price !== null && b.price !== '' ? ` (paid $${b.price})` : ''}`;
  }
  if ((r = p.match(/^\/extensions\/([\w-]{1,32})$/)) && m === 'PUT') {
    const x = (store.extensions || []).find((e) => e.id === r[1]);
    return `${b.action === 'deny' ? 'Denied' : 'Approved'} an extension request from ${x ? x.name : 'a customer'}${b.action !== 'deny' && b.days ? ` (${plural(b.days, 'day')})` : ''}`;
  }
  if (p === '/channels/cats' && m === 'POST') return `Added the channel category ${chanText(b.name, 60)}`;
  if ((r = p.match(/^\/channels\/cats\/[0-9a-f]{10}$/))) return m === 'DELETE' ? 'Deleted a channel category and its channels' : 'Changed a channel category';
  if (p === '/channels/items' && m === 'POST') return `Added the channel ${chanText(b.name, 60)}`;
  if (p === '/channels/items/bulk' && m === 'POST') return `Imported ${(Array.isArray(b.items) ? b.items.length : 0)} channels from a playlist`;
  if ((r = p.match(/^\/channels\/items\/[0-9a-f]{10}$/))) return m === 'DELETE' ? 'Deleted a channel' : `Changed the channel ${chanText(b.name, 60)}`.trim();
  if (p === '/channels/backup') return m === 'DELETE' ? 'Removed a backup stream from a channel' : `Added a backup stream to a channel${b.src ? ' from another provider' : ''}`;
  if (p === '/channels/providers' && m === 'POST') return `Added the backup provider ${chanText(b.name, 40)}`;
  if (/^\/channels\/providers\//.test(p) && m === 'DELETE') return 'Removed a backup provider';
  if (p === '/channels/edit') return m === 'DELETE' ? 'Removed a fix on a provider channel' : (b.hidden === true ? 'Hid a provider channel' : b.hidden === false ? 'Showed a provider channel again' : `Fixed the provider channel ${chanText(b.name, 60)}`.trim());
  if (p === '/update/apply' || p === '/update/rollback' || p === '/update/check' || p === '/summary/send') return '';
  if (p === '/discounts' && m === 'POST') return `Made the discount code ${String(b.code || '').toUpperCase() || '(generated)'} (${b.type === 'usd' ? '$' + b.value : b.value + '%'} off)`;
  if ((r = p.match(/^\/discounts\/([A-Za-z0-9]{3,20})$/))) return m === 'DELETE' ? `Deleted the discount code ${r[1].toUpperCase()}` : `Switched the discount code ${r[1].toUpperCase()} ${b.on ? 'on' : 'off'}`;
  if (p === '/plans' && m === 'POST') return `Added plan ${b.name || ''}`.trim();
  if ((r = p.match(/^\/plans\/([\w-]{1,40})$/))) {
    if (m === 'PUT') return `Changed plan ${b.name || ''}`.trim();
    if (m === 'DELETE') return 'Deleted a plan';
  }
  if (p === '/sports/settings' && m === 'PUT') return `Changed the sports scores settings (${(b.leagues || []).length} leagues${b.enabled === false ? ', switched off' : ''})`;
  if (p === '/sports/aliases' && m === 'PUT') return `Saved ${(b.aliases || []).length} sports name aliases`;
  if (p === '/resellers' && m === 'POST') return `Added the reseller ${b.name || ''}${b.credits ? ` with ${b.credits} credits` : ''}`.trim();
  if ((r = p.match(/^\/resellers\/([\w-]{1,32})$/)) && m === 'PUT') return `Changed the reseller ${(store.resellers || {})[r[1]]?.name || ''}${b.status ? ` (${b.status})` : ''}`.trim();
  if ((r = p.match(/^\/resellers\/([\w-]{1,32})\/credits$/)) && m === 'POST') return `${b.mode === 'remove' ? 'Removed' : b.mode === 'set' ? 'Set to' : 'Added'} ${b.amount} credits for ${(store.resellers || {})[r[1]]?.name || 'a reseller'}${b.why ? ' (' + String(b.why).slice(0, 40) + ')' : ''}`;
  if ((r = p.match(/^\/resellers\/([\w-]{1,32})\/password$/)) && m === 'POST') return `Reset the password of the reseller ${(store.resellers || {})[r[1]]?.name || ''}`.trim();
  if (p === '/announcements' && m === 'POST') return `Sent the announcement "${String(b.text || '').slice(0, 60)}"`;
  if (/^\/announcements\//.test(p) && m === 'DELETE') return 'Removed an announcement';
  if (/^\/credit-requests\//.test(p) && m === 'PUT') return `${b.action === 'approve' ? 'Approved' : 'Declined'} a credit request`;
  if (/^\/support\//.test(p)) return '';
  if (p === '/maintenance' && m === 'PUT') { const on = MAINT_KEYS.filter((k) => b.tabs && b.tabs[k]); return on.length ? `Put in maintenance mode: ${on.join(', ')}` : 'Turned maintenance mode off'; }
  if (p === '/status-note' && m === 'PUT') return b.text ? `Set the Status page message: "${String(b.text).slice(0, 60)}"` : 'Cleared the Status page message';
  if (p === '/sports/refresh') return '';
  if (p === '/connections' && m === 'PUT') return `Set the TV provider connection limit to ${b.limit}${b.alertAt ? `, warn at ${b.alertAt}` : ''}`;
  if (p === '/provider' && m === 'PUT') return 'Changed the TV provider reporting settings';
  if (p === '/provider/key' && m === 'DELETE') return 'Removed the TV provider key';
  if (p === '/provider/fuse/reset') return 'Turned automatic sending to the TV provider back on after it stopped itself';
  if ((r = p.match(/^\/channel-requests\/[a-f0-9]{12}(?:\/(send|decline))?$/))) return m === 'DELETE' ? 'Removed a channel request' : r[1] === 'send' ? `Sent a channel request to the TV provider: ${String(b.title || '').slice(0, 60)}` : 'Declined a channel request';
  if (p === '/provider/send' && m === 'POST') return `Sent a report to the TV provider by hand: ${String(b.channel || '').slice(0, 60)} (${REASONS.includes(b.reason) ? b.reason : 'Other'})`;
  if (p === '/reports' && m === 'DELETE') return 'Cleared the channel reports';
  if ((r = p.match(/^\/sharing\/([\w-]{1,64})$/)) && m === 'DELETE') return `Cleared the sharing history for ${subject || 'an account'}`;
  if (p === '/migrated' || /\/manual$/.test(p) || p === '/provider/test') return '';
  return `${m} ${p}`;
}

function itemTitle(it) {
  if (!it) return 'Unknown';
  if (it.Type === 'TvChannel' || it.Type === 'LiveTvChannel') return 'Live: ' + (it.Name || 'channel');
  return String(it.SeriesName || it.Name || 'Unknown').slice(0, 80);
}
function addUsage(userId, name, title, minutes) {
  if (!(minutes > 0)) return;
  if (!store.usage) store.usage = {};
  const day = store.usage[dayKey()] || (store.usage[dayKey()] = {});
  const u = day[userId] || (day[userId] = { name, min: 0, titles: {} });
  u.name = name;
  u.min = round2(u.min + minutes);
  u.titles[title] = round2((u.titles[title] || 0) + minutes);
  const keys = Object.keys(u.titles);
  if (keys.length > 15) { keys.sort((a, b) => u.titles[a] - u.titles[b]); for (const k of keys.slice(0, keys.length - 15)) delete u.titles[k]; }
  usageDirtyAt = Date.now();
}

// Why movies and shows get converted (guard 1.76.0). Each minute a movie or show is playing, it is counted as direct (the device plays the file
// as it is, or Emby only repackages it) or converted (Emby re-encodes the picture or the sound), and a converted minute is also counted under
// every reason Emby gives, the device, and the file's container, picture and sound formats. Kept by day for about two months.
// Which limit a device asked for when it started a movie or show (guard 1.97.0): the customer's own quality choice, the admin's limit, or
// the app's speed test. The app says so at the start of playback; kept in memory only, by account and device, for half a day.
const LIMIT_WHY = ['own', 'admin', 'speed', 'none'];
const playLimits = new Map();
function playLimitOf(s) {
  const now = Date.now(), fresh = (e) => (e && now - e.at < 12 * 3600000 ? e : null);
  return fresh(playLimits.get(`${s.UserId}|${s.DeviceId}`)) || fresh(playLimits.get(`${s.UserId}|`));
}
function tallyConversion(s, minutes) {
  if (!(minutes > 0)) return;
  const it = s.NowPlayingItem;
  if (!it || !['Movie', 'Episode', 'Video'].includes(it.Type)) return;
  const all = store.convert || (store.convert = {});
  const d = all[dayKey()] || (all[dayKey()] = { total: 0, direct: 0, repack: 0, conv: 0, reasons: {}, devices: {}, video: {}, audio: {}, containers: {} });
  const ti = s.TranscodingInfo, converting = s.PlayState?.PlayMethod === 'Transcode' || !!ti;
  const light = converting && !!ti && ti.IsVideoDirect === true && ti.IsAudioDirect === true; // repackaged only: nothing re-encoded
  const bump = (o, k, v) => { o[k] = round2((o[k] || 0) + v); };
  d.total = round2(d.total + minutes);
  const key = `${s.Client || 'App'} \u00b7 ${s.DeviceName || 'Device'}`.slice(0, 60);
  const dev = d.devices[key] || (Object.keys(d.devices).length < 60 ? (d.devices[key] = { total: 0, conv: 0, reasons: {} }) : null);
  if (dev) dev.total = round2(dev.total + minutes);
  if (!converting) { d.direct = round2(d.direct + minutes); return; }
  if (light) { d.repack = round2(d.repack + minutes); return; }
  d.conv = round2(d.conv + minutes);
  const reasons = Array.isArray(ti?.TranscodeReasons) && ti.TranscodeReasons.length ? [...new Set(ti.TranscodeReasons.map(String))] : ['Unknown'];
  for (const r of reasons) { bump(d.reasons, r.slice(0, 40), minutes); if (dev) bump(dev.reasons, r.slice(0, 40), minutes); }
  // Converted to stay under a limit: note whose limit it was.
  if (reasons.some((r) => r === 'ContainerBitrateExceedsLimit' || r === 'VideoBitrateNotSupported')) {
    const lim = playLimitOf(s), why = lim && lim.why !== 'none' ? lim.why : 'unknown';
    bump(d.limits || (d.limits = {}), why, minutes);
    if (dev) { bump(dev.limits || (dev.limits = {}), why, minutes); if (lim && lim.bps) dev.limitBps = lim.bps; }
  }
  if (dev) dev.conv = round2(dev.conv + minutes);
  const streams = it.MediaStreams || it.MediaSources?.[0]?.MediaStreams || [];
  const v = streams.find((x) => x.Type === 'Video'), a = streams.find((x) => x.Type === 'Audio' && x.IsDefault) || streams.find((x) => x.Type === 'Audio');
  if (v?.Codec) bump(d.video, String(v.Codec).slice(0, 20), minutes);
  if (a?.Codec) bump(d.audio, String(a.Codec).slice(0, 20), minutes);
  const ctn = String(it.Container || it.MediaSources?.[0]?.Container || '').split(',')[0].slice(0, 12);
  if (ctn) bump(d.containers, ctn, minutes);
}
function conversionReport(days) {
  const out = { days, total: 0, direct: 0, repack: 0, conv: 0, reasons: {}, devices: {}, video: {}, audio: {}, containers: {}, limits: {} };
  for (let i = 0; i < days; i++) {
    const d = (store.convert || {})[dayKey(Date.now() - i * 86400000)];
    if (!d) continue;
    for (const k of ['total', 'direct', 'repack', 'conv']) out[k] = round2(out[k] + (d[k] || 0));
    for (const g of ['reasons', 'video', 'audio', 'containers', 'limits']) for (const [k, v] of Object.entries(d[g] || {})) out[g][k] = round2((out[g][k] || 0) + v);
    for (const [k, v] of Object.entries(d.devices || {})) {
      const e = out.devices[k] || (out.devices[k] = { total: 0, conv: 0, reasons: {}, limits: {}, limitBps: 0 });
      e.total = round2(e.total + v.total); e.conv = round2(e.conv + v.conv);
      for (const [r, m] of Object.entries(v.limits || {})) e.limits[r] = round2((e.limits[r] || 0) + m);
      if (v.limitBps && !e.limitBps) e.limitBps = v.limitBps; // days are read newest first
      for (const [r, m] of Object.entries(v.reasons || {})) e.reasons[r] = round2((e.reasons[r] || 0) + m);
    }
  }
  const top = (o, n) => Object.entries(o).sort((x, y) => y[1] - x[1]).slice(0, n).map(([name, min]) => ({ name, min }));
  return {
    days, total: out.total, direct: out.direct, repack: out.repack, conv: out.conv,
    reasons: top(out.reasons, 12), limits: top(out.limits, 5), video: top(out.video, 8), audio: top(out.audio, 8), containers: top(out.containers, 8),
    devices: Object.entries(out.devices).filter(([, v]) => v.total > 0).sort((x, y) => y[1].conv - x[1].conv).slice(0, 15)
      .map(([name, v]) => ({ name, total: v.total, conv: v.conv, reasons: top(v.reasons, 3), limits: top(v.limits, 2), limitBps: v.limitBps || 0 })),
  };
}

// A network, not an address: the first three parts of an IPv4 address (a phone's address changes all the time, its
// network mostly doesn't); the first three groups of an IPv6 one. Addresses inside the house count as one "home" network.
function networkOf(raw) {
  let ip = String(raw || '').trim().replace(/^::ffff:/i, '').replace(/%.*$/, '');
  if (/^\d+\.\d+\.\d+\.\d+:\d+$/.test(ip)) ip = ip.replace(/:\d+$/, '');
  if (!ip) return null;
  if (/^(10\.|127\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.)/.test(ip) || /^(::1$|fe80:|f[cd][0-9a-f]{2}:)/i.test(ip)) return { key: 'local', ip, local: true };
  if (/^\d+\.\d+\.\d+\.\d+$/.test(ip)) return { key: ip.split('.').slice(0, 3).join('.') + '.x', ip, local: false };
  return { key: ip.split(':').slice(0, 3).join(':') + '::/48', ip, local: false };
}

const healthHistory = []; // one point a minute, kept for 24 hours (in memory: a restart starts it again)
let prevCpu = null, health = { cpu: null, memPct: null, playing: 0, transcoding: 0, direct: 0 };
function cpuPercent() {
  const cpus = os.cpus() || [];
  let idle = 0, total = 0;
  for (const c of cpus) { for (const k of Object.keys(c.times)) total += c.times[k]; idle += c.times.idle; }
  const prev = prevCpu;
  prevCpu = { idle, total };
  if (!prev || total <= prev.total) return null;
  return Math.max(0, Math.min(100, Math.round(100 * (1 - (idle - prev.idle) / (total - prev.total)))));
}
const diskWarned = new Map();
// ----- Which programs are using the processor (guard 1.99.0) -----
// Admin → Server health lists the busiest programs, not just the total: a pegged processor is usually Emby converting (ffmpeg), Emby's
// thumbnail or scan jobs, a download being unpacked or scanned, or Windows itself. Measured only while an admin has that page open, at
// most every 20 seconds: two readings of Windows' own counters 1.5 seconds apart (no special rights needed, any language of Windows).
const CPU_TOP_PS = [
  "$ErrorActionPreference='SilentlyContinue'",
  '$n=[Environment]::ProcessorCount',
  "$q='SELECT Name,IDProcess,PercentProcessorTime,Timestamp_Sys100NS,WorkingSetPrivate FROM Win32_PerfRawData_PerfProc_Process'",
  '$a=@{}',
  'foreach($p in (Get-CimInstance -Query $q)){ $a[[int]$p.IDProcess]=$p }',
  'Start-Sleep -Milliseconds 1500',
  '$r=foreach($p in (Get-CimInstance -Query $q)){ $o=$a[[int]$p.IDProcess]; if($o -and [int]$p.IDProcess -ne 0 -and [int]$p.IDProcess -ne $PID -and $p.Name -ne \'_Total\'){ $dt=[double]$p.Timestamp_Sys100NS-[double]$o.Timestamp_Sys100NS; if($dt -gt 0){ [pscustomobject]@{ pid=[int]$p.IDProcess; name=($p.Name -replace \'#\\d+$\',\'\'); pct=[math]::Round(([double]$p.PercentProcessorTime-[double]$o.PercentProcessorTime)/$dt*100/$n,1); mem=[double]$p.WorkingSetPrivate } } } }',
  'ConvertTo-Json -Compress -InputObject @($r | Where-Object { $_.pct -ge 0.5 } | Sort-Object pct -Descending | Select-Object -First 10)',
].join('; ');
let cpuTop = { at: 0, list: [], error: '' }, cpuTopRun = null;
function sampleCpuTop() {
  if (cpuTopRun) return cpuTopRun;
  if (Date.now() - cpuTop.at < 20000) return Promise.resolve(cpuTop);
  cpuTopRun = new Promise((resolve) => {
    const done = (list, error) => { cpuTop = { at: Date.now(), list, error: error || '' }; cpuTopRun = null; resolve(cpuTop); };
    const clean = (rows) => (Array.isArray(rows) ? rows : rows ? [rows] : [])
      .map((x) => ({ pid: Number(x.pid) || 0, name: String(x.name || '').slice(0, 60), pct: Math.max(0, Math.min(100, Math.round(Number(x.pct) * 10) / 10 || 0)), mem: Math.max(0, Number(x.mem) || 0) }))
      .filter((x) => x.pid && x.name && x.pct >= 0.5).sort((a, b) => b.pct - a.pct).slice(0, 10);
    const { execFile } = require('child_process');
    if (process.platform === 'win32') {
      execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', CPU_TOP_PS], { timeout: 20000, windowsHide: true, maxBuffer: 1 << 20 }, (err, stdout) => {
        if (err) return done([], err.killed ? 'Windows took too long to answer (the PC is very busy).' : `Windows didn't say (${String(err.message).split('\n')[0].slice(0, 120)}).`);
        let rows;
        try { rows = JSON.parse(String(stdout).trim() || '[]'); } catch { return done([], "Windows answered in a way the guard didn't understand."); }
        done(clean(rows), '');
      });
    } else {
      // Linux and macOS: ps gives each program's share since it started, a rougher picture than Windows' "right now".
      execFile('ps', ['-A', '-o', 'pid=,pcpu=,rss=,comm='], { timeout: 10000, maxBuffer: 1 << 20 }, (err, stdout) => {
        if (err) return done([], `The system didn't say (${String(err.message).split('\n')[0].slice(0, 120)}).`);
        const cores = (os.cpus() || []).length || 1;
        done(clean(String(stdout).split('\n').map((l) => l.trim().match(/^(\d+)\s+([\d.]+)\s+(\d+)\s+(.+)$/)).filter(Boolean)
          .map((m) => ({ pid: m[1], pct: Number(m[2]) / cores, mem: Number(m[3]) * 1024, name: path.basename(m[4]) }))), '');
      });
    }
  });
  return cpuTopRun;
}

function diskInfo() {
  const paths = (Array.isArray(cfg.diskPaths) && cfg.diskPaths.length ? cfg.diskPaths : [DIR]).map(String).slice(0, 8);
  const out = [];
  for (const p of paths) {
    try {
      if (typeof fs.statfsSync !== 'function') { out.push({ path: p, error: 'needs Node 18.15 or newer' }); continue; }
      const s = fs.statfsSync(p), total = Number(s.blocks) * Number(s.bsize), free = Number(s.bavail) * Number(s.bsize);
      out.push({ path: p, total, free, freePct: total ? Math.round(1000 * free / total) / 10 : 0 });
    } catch (e) { out.push({ path: p, error: e.code === 'ENOENT' ? 'not found' : e.message }); }
  }
  return out;
}

// Called by the every-minute check with the users and sessions it just read.
function samplePass(users, sessions) {
  const now = Date.now();
  const interval = cfg.intervalSeconds * 1000;
  const elapsed = lastSampleAt ? Math.min(now - lastSampleAt, interval * 2) : interval;
  lastSampleAt = now;
  const byId = new Map((Array.isArray(users) ? users : []).map((u) => [u.Id, u]));
  let playing = 0, transcoding = 0, direct = 0;
  const watchingNets = new Map(); // userId -> Set of networks with something playing right now
  const store_ = store.sharing || (store.sharing = {});
  for (const s of Array.isArray(sessions) ? sessions : []) {
    const u = byId.get(s.UserId);
    if (!u || s.DeviceId === 'aurora-guard') continue;
    const at = Date.parse(s.LastActivityDate || 0) || 0;
    if (now - at > windowMs()) continue;
    const isPlaying = !!s.NowPlayingItem && !s.PlayState?.IsPaused;
    if (isPlaying) {
      playing++;
      if (s.PlayState?.PlayMethod === 'Transcode' || s.TranscodingInfo) transcoding++; else direct++;
      addUsage(u.Id, u.Name, itemTitle(s.NowPlayingItem), elapsed / 60000);
      try { tallyConversion(s, elapsed / 60000); } catch (e) { /* a count that fails must never stop the sampling */ }
    }
    if (u.Policy?.IsAdministrator) continue;
    const net = networkOf(s.RemoteEndPoint);
    if (!net) continue;
    const rec = store_[u.Id] || (store_[u.Id] = { name: u.Name, nets: {}, together: [] });
    rec.name = u.Name;
    const n = rec.nets[net.key] || (rec.nets[net.key] = { first: now, n: 0 });
    n.at = now; n.ip = net.ip; n.local = net.local; n.n++;
    n.device = s.DeviceName || n.device || '';
    if (isPlaying && !net.local) { if (!watchingNets.has(u.Id)) watchingNets.set(u.Id, new Set()); watchingNets.get(u.Id).add(net.key); }
    usageDirtyAt = now;
  }
  // Watching from two different networks at the same moment is the strongest sign of a shared login.
  for (const [uid, nets] of watchingNets) if (nets.size >= 2) store_[uid].together.push(now);
  // Forget old data: networks after 14 days, "at the same time" after 7, usage after 62 days.
  for (const [uid, rec] of Object.entries(store_)) {
    for (const [k, v] of Object.entries(rec.nets)) if (now - (v.at || 0) > 14 * 86400000) delete rec.nets[k];
    rec.together = (rec.together || []).filter((t) => now - t < 7 * 86400000).slice(-2000);
    if (!Object.keys(rec.nets).length && !rec.together.length) delete store_[uid];
  }
  const keep = dayKey(now - 62 * 86400000);
  for (const d of Object.keys(store.usage || {})) if (d < keep) delete store.usage[d];
  for (const d of Object.keys(store.convert || {})) if (d < keep) delete store.convert[d];
  // Server health.
  const cpu = cpuPercent(), total = os.totalmem(), memPct = total ? Math.round(100 * (1 - os.freemem() / total)) : null;
  health = { cpu, memPct, playing, transcoding, direct };
  const dy = ((store.daily || (store.daily = {}))[dayKey(now)] ||= { peak: 0, live: 0 });
  if (playing > dy.peak) { dy.peak = playing; usageDirtyAt = now; }
  for (const k of Object.keys(store.daily).sort().slice(0, -62)) delete store.daily[k];
  healthHistory.push({ t: now, cpu, mem: memPct, playing, transcoding });
  while (healthHistory.length > 1440) healthHistory.shift();
  for (const d of diskInfo()) {
    if (d.error || !(cfg.diskAlertPercent > 0)) continue;
    if (d.freePct < cfg.diskAlertPercent && !diskWarned.get(d.path)) {
      diskWarned.set(d.path, true);
      sendAlert('Aurora: low disk space', `${d.path} has only ${d.freePct}% free (${(d.free / 1073741824).toFixed(1)} GB).`, true);
    } else if (d.freePct >= cfg.diskAlertPercent + 2) diskWarned.delete(d.path);
  }
  // Written at most every 5 minutes (the file grows with the usage history).
  if (usageDirtyAt && now - lastUsageSave > 5 * 60000) { lastUsageSave = now; usageDirtyAt = 0; try { saveStore(); } catch (e) { log('Could not save usage:', e.message); } }
}

function sharingLevel(rec) {
  const now = Date.now(), week = now - 7 * 86400000;
  const nets = Object.entries(rec.nets || {}).filter(([, v]) => !v.local && (v.at || 0) > week);
  const together = (rec.together || []).filter((t) => t > week).length;
  const level = together >= cfg.sharingSimultaneousMinutes ? 'likely' : (nets.length >= cfg.sharingNetworks || together >= 3) ? 'watch' : 'ok';
  return { level, networks: nets.length, together };
}
function usageReport(days) {
  const cutoff = dayKey(Date.now() - (days - 1) * 86400000);
  const perDay = [], users = new Map(), titles = new Map();
  for (const day of Object.keys(store.usage || {}).sort()) {
    if (day < cutoff) continue;
    let sum = 0;
    for (const [uid, u] of Object.entries(store.usage[day])) {
      sum += u.min;
      const r = users.get(uid) || { userId: uid, name: u.name, min: 0, days: 0, titles: {} };
      r.name = u.name; r.min += u.min; r.days++;
      users.set(uid, r);
      for (const [t, m] of Object.entries(u.titles || {})) {
        r.titles[t] = (r.titles[t] || 0) + m;
        const tt = titles.get(t) || { title: t, min: 0, viewers: new Set() };
        tt.min += m; tt.viewers.add(uid); titles.set(t, tt);
      }
    }
    perDay.push({ day, min: round2(sum) });
  }
  return {
    days, since: cutoff,
    totalMin: round2(perDay.reduce((n, d) => n + d.min, 0)),
    perDay,
    users: [...users.values()].map((r) => ({ userId: r.userId, name: r.name, min: round2(r.min), days: r.days,
      top: Object.entries(r.titles).sort((a, b) => b[1] - a[1]).slice(0, 5).map(([title, min]) => ({ title, min: round2(min) })) })).sort((a, b) => b.min - a.min),
    titles: [...titles.values()].sort((a, b) => b.min - a.min).slice(0, 25).map((t) => ({ title: t.title, min: round2(t.min), viewers: t.viewers.size })),
  };
}

// ---------- TV provider connections ----------
// The TV provider (restream) account allows a set number of streams at once; past that every channel fails, which
// looks just like buffering. Counted every minute: Aurora's own live player (it notes the channel in the viewer's
// "aurora-watching" preferences, refreshed every minute) plus Emby's own Live TV sessions. The limit and the
// warning level are set in Aurora's Admin → Overview; 0 = not set (counted, but no alerts).
const LIVE_FRESH_MS = 3 * 60000;
let lastSnapshot = null;
let connections = { at: 0, inUse: 0, aurora: 0, emby: 0, streams: [], error: '' };
function connCfg() {
  if (!store.connections) store.connections = { limit: 0, alertAt: 0, peakDay: '', peak: 0, peakAt: 0, warned: false, full: false };
  return store.connections;
}
async function countConnections({ users, sessions }) {
  const names = new Map((Array.isArray(users) ? users : []).map((u) => [u.Id, u.Name]));
  const streams = [];
  for (const s of Array.isArray(sessions) ? sessions : []) {
    if (s.NowPlayingItem && s.NowPlayingItem.Type === 'TvChannel') {
      streams.push({ source: 'emby', user: s.UserName || names.get(s.UserId) || '', device: s.DeviceName || '', channel: s.NowPlayingItem.Name || '' });
    }
  }
  // Only accounts with a device active right now can be watching.
  const queue = [...activeByUser(sessions).keys()].filter((id) => names.has(id));
  const worker = async () => {
    while (queue.length) {
      const id = queue.shift();
      let data = null;
      try {
        const prefs = await emby('GET', '/DisplayPreferences/aurora-watching', { query: { userId: id, client: 'aurora' } });
        const raw = prefs && prefs.CustomPrefs && prefs.CustomPrefs.config;
        data = raw ? JSON.parse(raw) : null;
      } catch { continue; }
      for (const [devId, e] of Object.entries((data && data.devices) || {})) {
        if (Date.now() - (e.at || 0) < LIVE_FRESH_MS) streams.push({ source: 'aurora', deviceId: devId, userId: id, user: names.get(id), device: e.device || '', channel: [e.num, e.name].filter(Boolean).join(' '), since: e.started || 0 });
      }
    }
  };
  await Promise.all([0, 1, 2, 3].map(worker));
  return streams;
}
async function checkConnections() {
  if (!lastSnapshot) return;
  let streams;
  try { streams = await countConnections(lastSnapshot); } catch (e) { connections.error = e.message; return; }
  for (const x of streams) if (x.source === 'aurora' && x.userId) addUsage(x.userId, x.user || '', 'Live: ' + (x.channel || 'channel'), cfg.intervalSeconds / 60);
  const n = streams.length;
  connections = { at: Date.now(), inUse: n, aurora: streams.filter((x) => x.source === 'aurora').length, emby: streams.filter((x) => x.source === 'emby').length, streams, error: '' };
  const c = connCfg(), today = new Date().toDateString();
  let changed = false;
  if (c.peakDay !== today) { c.peakDay = today; c.peak = 0; c.peakAt = 0; changed = true; }
  if (n > c.peak) { c.peak = n; c.peakAt = Date.now(); changed = true; }
  const dl = ((store.daily || (store.daily = {}))[dayKey()] ||= { peak: 0, live: 0 });
  if (n > dl.live) { dl.live = n; changed = true; }
  if (c.limit > 0) {
    // Each alert once, until the count has dropped back a little (so it doesn't repeat every minute at the edge).
    if (n >= c.limit && !c.full) {
      c.full = true; changed = true;
      log(`TV provider connections full: ${n} of ${c.limit} in use`);
      sendAlert('Aurora: TV provider connections are full', `${n} of ${c.limit} streams in use. New channels will fail until someone stops watching.`, true);
    } else if (c.full && n < Math.max(1, c.limit - 1)) { c.full = false; changed = true; }
    if (c.alertAt > 0 && n >= c.alertAt && n < c.limit && !c.warned) {
      c.warned = true; changed = true;
      log(`TV provider connections high: ${n} of ${c.limit} in use`);
      sendAlert('Aurora: TV provider connections running high', `${n} of ${c.limit} streams in use (warning level ${c.alertAt}).`, false);
    } else if (c.warned && n < Math.max(1, c.alertAt - 2)) { c.warned = false; changed = true; }
  }
  if (changed) saveStore();
}

let running = false;
async function tick() {
  if (running) return;
  running = true;
  const began = Date.now();
  try {
    const actions = await enforce();
    lastRun = { at: Date.now(), ok: true, error: '', actions, ms: Date.now() - began };
    await checkConnections().catch((e) => log('Counting TV provider connections failed:', e.message));
  } catch (e) {
    lastRun = { at: Date.now(), ok: false, error: e.message, actions: 0, ms: Date.now() - began };
    log('Check failed:', e.message);
  } finally { running = false; }
}

// ---------- Sports scores, teams and name aliases (1.8.0) ----------
// The Sports tab in Aurora lists games found in the channel guide; this adds live scores, the customers' favourite teams and
// reminders. Games come from ESPN's public scoreboard feed (unofficial: it can change or stop without notice). Each league is
// asked every minute while it has a live game or one about to start, otherwise every ten minutes, and the answers are kept here, so
// every customer's app reads this cache and nobody calls the feed directly.
const SPORTS_LEAGUES = {
  nfl: { path: 'football/nfl', name: 'NFL', group: 'NFL' },
  ncaaf: { path: 'football/college-football', name: 'College Football', group: 'College' },
  nba: { path: 'basketball/nba', name: 'NBA', group: 'NBA' },
  wnba: { path: 'basketball/wnba', name: 'WNBA', group: 'NBA' },
  ncaam: { path: 'basketball/mens-college-basketball', name: 'College Basketball', group: 'College' },
  mlb: { path: 'baseball/mlb', name: 'MLB', group: 'MLB' },
  nhl: { path: 'hockey/nhl', name: 'NHL', group: 'NHL' },
  epl: { path: 'soccer/eng.1', name: 'Premier League', group: 'Soccer' },
  laliga: { path: 'soccer/esp.1', name: 'La Liga', group: 'Soccer' },
  bundesliga: { path: 'soccer/ger.1', name: 'Bundesliga', group: 'Soccer' },
  seriea: { path: 'soccer/ita.1', name: 'Serie A', group: 'Soccer' },
  ligue1: { path: 'soccer/fra.1', name: 'Ligue 1', group: 'Soccer' },
  mls: { path: 'soccer/usa.1', name: 'MLS', group: 'Soccer' },
  ucl: { path: 'soccer/uefa.champions', name: 'Champions League', group: 'Soccer' },
  ufc: { path: 'mma/ufc', name: 'UFC', group: 'UFC & Fights' },
  f1: { path: 'racing/f1', name: 'Formula 1', group: 'Racing' },
};
const SPORTS_DEFAULT_LEAGUES = ['nfl', 'ncaaf', 'nba', 'mlb', 'nhl', 'epl', 'laliga', 'bundesliga', 'seriea', 'ligue1', 'mls', 'ucl', 'ufc', 'f1'];
const sportsState = { leagues: {}, teams: {}, updated: 0 }; // leagues[key] = { games, at, ok, error, nextAt }
function sportsCfg() {
  const c = store.sports || {};
  const keys = Array.isArray(c.leagues) ? c.leagues.filter((k) => SPORTS_LEAGUES[k]) : SPORTS_DEFAULT_LEAGUES;
  return { enabled: cfg.scoresEnabled !== false && c.enabled !== false, leagues: keys, aliases: Array.isArray(c.aliases) ? c.aliases : [] };
}
function getJson(address, timeoutMs = 9000) {
  return new Promise((resolve, reject) => {
    const u = new URL(address), lib = u.protocol === 'https:' ? https : http;
    const req = lib.get(u, { timeout: timeoutMs, headers: { Accept: 'application/json', 'User-Agent': 'Aurora-Guard/' + VERSION } }, (res) => {
      if (res.statusCode >= 400) { res.resume(); return reject(new Error(`${u.host} answered ${res.statusCode}`)); }
      const chunks = []; let size = 0;
      res.on('data', (c) => { size += c.length; if (size > 3 * 1024 * 1024) { req.destroy(new Error('answer too large')); } else chunks.push(c); });
      res.on('end', () => { try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch { reject(new Error('not JSON')); } });
    });
    req.on('timeout', () => req.destroy(new Error('no answer in time')));
    req.on('error', reject);
  });
}
const hex6 = (v) => (/^[0-9a-f]{6}$/i.test(String(v || '')) ? '#' + String(v).toLowerCase() : '');
// One ESPN scoreboard event -> the shape the app uses. Written defensively: any missing piece just stays empty.
// Team and league pictures come from ESPN's own image servers only: nothing else is ever passed on to the apps.
function logoUrl(v) {
  try { const u = new URL(String(v || '')); return u.protocol === 'https:' && /(^|\.)espncdn\.com$/i.test(u.hostname) ? u.toString().slice(0, 200) : ''; } catch { return ''; }
}
const leagueLogoOf = (data) => { try { const l = data.leagues && data.leagues[0]; const lg = (l.logos || []).find((x) => x && x.href && !/dark/i.test((x.rel || []).join(' '))) || (l.logos || [])[0]; return logoUrl(lg && lg.href); } catch { return ''; } };
function normalizeSportsEvent(ev, key, lgLogo) {
  const L = SPORTS_LEAGUES[key], comp = (ev.competitions && ev.competitions[0]) || {};
  const cs = Array.isArray(comp.competitors) ? comp.competitors : [];
  const side = (c) => c && {
    id: String((c.team && c.team.id) || c.id || ''),
    name: String((c.team && c.team.displayName) || (c.athlete && c.athlete.displayName) || '').slice(0, 60),
    short: String((c.team && c.team.shortDisplayName) || (c.athlete && c.athlete.shortName) || (c.team && c.team.name) || '').slice(0, 40),
    abbr: String((c.team && c.team.abbreviation) || '').slice(0, 6),
    color: hex6(c.team && c.team.color),
    logo: logoUrl((c.team && c.team.logo) || (c.athlete && c.athlete.flag && c.athlete.flag.href)),
    score: c.score === undefined || c.score === null ? '' : String(c.score).slice(0, 6),
    record: String((c.records && c.records[0] && c.records[0].summary) || '').slice(0, 12),
    winner: !!c.winner,
  };
  const two = cs.length === 2;
  const home = two ? side(cs.find((c) => c.homeAway === 'home') || cs[1]) : null;
  const away = two ? side(cs.find((c) => c.homeAway === 'away') || cs[0]) : null;
  const st = (ev.status && ev.status.type) || (comp.status && comp.status.type) || {};
  const names = new Set();
  for (const b of Array.isArray(comp.broadcasts) ? comp.broadcasts : []) for (const n of Array.isArray(b.names) ? b.names : []) names.add(String(n).slice(0, 30));
  for (const b of Array.isArray(comp.geoBroadcasts) ? comp.geoBroadcasts : []) if (b && b.media && b.media.shortName) names.add(String(b.media.shortName).slice(0, 30));
  const state = ['pre', 'in', 'post'].includes(st.state) ? st.state : 'pre';
  return {
    id: key + ':' + String(ev.id || ''), league: key, leagueName: L.name, group: L.group, sport: String(L.path).split('/')[0], lgLogo: lgLogo || '',
    venue: String((comp.venue && comp.venue.fullName) || '').slice(0, 60),
    name: String(ev.name || '').slice(0, 120), short: String(ev.shortName || '').slice(0, 40),
    start: Date.parse(ev.date) || 0, state,
    detail: String(st.shortDetail || st.detail || '').slice(0, 40), clock: String((ev.status && ev.status.displayClock) || '').slice(0, 10),
    home, away, broadcasts: [...names].slice(0, 6),
  };
}
async function pollSportsLeague(key) {
  const L = SPORTS_LEAGUES[key], rec = sportsState.leagues[key] || (sportsState.leagues[key] = { games: [], at: 0, ok: false, error: '', nextAt: 0 });
  try {
    const data = await getJson(`${cfg.scoresBase.replace(/\/+$/, '')}/apis/site/v2/sports/${L.path}/scoreboard`);
    const lgLogo = leagueLogoOf(data);
    rec.games = (Array.isArray(data.events) ? data.events : []).map((ev) => normalizeSportsEvent(ev, key, lgLogo)).filter((g) => g.start);
    rec.ok = true; rec.error = ''; rec.at = Date.now();
  } catch (e) { rec.ok = false; rec.error = e.message; }
  const hot = rec.games.some((g) => g.state === 'in' || (g.state === 'pre' && g.start - Date.now() < 30 * 60000 && g.start > Date.now() - 60000));
  rec.nextAt = Date.now() + (rec.ok ? (hot ? 60000 : 10 * 60000) : 5 * 60000);
  sportsState.updated = Date.now();
}
let sportsPolling = false;
async function pollSports(force) {
  const c = sportsCfg();
  if (!c.enabled || sportsPolling) return;
  sportsPolling = true;
  try {
    for (const key of c.leagues) {
      const rec = sportsState.leagues[key];
      if (force || !rec || Date.now() >= rec.nextAt) await pollSportsLeague(key);
    }
  } finally { sportsPolling = false; }
}
function sportsGames() {
  const c = sportsCfg(), now = Date.now(), out = [];
  for (const key of c.leagues) for (const g of (sportsState.leagues[key] && sportsState.leagues[key].games) || []) {
    if (g.start > now - 8 * 3600000 && g.start < now + 36 * 3600000) out.push(g);
  }
  return out.sort((a, b) => a.start - b.start);
}
// Later days (the day strip), one game's detail (stats and plays) and standings: asked on demand and kept briefly, so a busy
// evening is still only a few calls to the feed. All written defensively, since the feed is unofficial.
const sportsExtra = { days: {}, games: {}, standings: {}, inflight: {} };
// Several customers asking for the same thing at once share one call to the feed.
function shared(key, make) {
  if (sportsExtra.inflight[key]) return sportsExtra.inflight[key];
  const p = make().finally(() => { delete sportsExtra.inflight[key]; });
  return (sportsExtra.inflight[key] = p);
}
const sportsBase = () => cfg.scoresBase.replace(/\/+$/, '');
const trim = (v, n) => String(v == null ? '' : v).slice(0, n);
function sportsDay(dateStr) { return shared('day:' + dateStr, () => sportsDayLoad(dateStr)); }
// When the games over the next days start (just times, sport and league), so the day chips can show how many games each day has.
// One call per league for the whole range, kept 15 minutes.
async function sportsStartsLoad(fromStr, days) {
  const c = sportsCfg(), now = Date.now();
  const hit = sportsExtra.starts && sportsExtra.starts[fromStr + ':' + days];
  if (hit && now - hit.at < 15 * 60000) return hit.list;
  const d0 = new Date(Date.UTC(+fromStr.slice(0, 4), +fromStr.slice(4, 6) - 1, +fromStr.slice(6, 8)));
  const d1 = new Date(d0.getTime() + (days - 1) * 86400000);
  const ymd = (d) => `${d.getUTCFullYear()}${String(d.getUTCMonth() + 1).padStart(2, '0')}${String(d.getUTCDate()).padStart(2, '0')}`;
  const keys = c.leagues.slice(), out = [];
  const work = async () => {
    while (keys.length) {
      const key = keys.shift(), L = SPORTS_LEAGUES[key];
      try {
        const data = await getJson(`${sportsBase()}/apis/site/v2/sports/${L.path}/scoreboard?dates=${ymd(d0)}-${ymd(d1)}&limit=400`);
        for (const ev of Array.isArray(data.events) ? data.events : []) { const t = Date.parse(ev.date); if (t) out.push([t, String(L.path).split('/')[0], key]); }
      } catch { /* that league has nothing for these days */ }
    }
  };
  await Promise.all([work(), work(), work(), work()]);
  out.sort((a, b) => a[0] - b[0]);
  sportsExtra.starts = sportsExtra.starts || {};
  sportsExtra.starts[fromStr + ':' + days] = { at: now, list: out };
  const old = Object.keys(sportsExtra.starts); if (old.length > 6) delete sportsExtra.starts[old[0]];
  return out;
}
async function sportsDayLoad(dateStr) {
  const c = sportsCfg(), now = Date.now(), out = [];
  const hit = sportsExtra.days[dateStr];
  if (hit && now - hit.at < 10 * 60000) return hit.games;
  const keys = c.leagues.slice();
  const work = async () => {
    while (keys.length) {
      const key = keys.shift(), L = SPORTS_LEAGUES[key];
      try {
        const data = await getJson(`${sportsBase()}/apis/site/v2/sports/${L.path}/scoreboard?dates=${dateStr}`);
        const lgLogo = leagueLogoOf(data);
        for (const ev of Array.isArray(data.events) ? data.events : []) { const g = normalizeSportsEvent(ev, key, lgLogo); if (g.start) out.push(g); }
      } catch { /* that league has nothing for the day */ }
    }
  };
  await Promise.all([work(), work(), work(), work()]);
  out.sort((a, b) => a.start - b.start);
  sportsExtra.days[dateStr] = { at: now, games: out };
  const old = Object.keys(sportsExtra.days); if (old.length > 14) delete sportsExtra.days[old[0]];
  return out;
}
function sportsGame(key, id) { return shared('game:' + key + ':' + id, () => sportsGameLoad(key, id)); }
async function sportsGameLoad(key, id) {
  const L = SPORTS_LEAGUES[key];
  const ck = key + ':' + id, hit = sportsExtra.games[ck];
  if (hit && Date.now() - hit.at < 25000) return hit.data;
  const raw = await getJson(`${sportsBase()}/apis/site/v2/sports/${L.path}/summary?event=${encodeURIComponent(id)}`);
  const teams = (raw.boxscore && Array.isArray(raw.boxscore.teams)) ? raw.boxscore.teams : [];
  const comp = ((raw.header && raw.header.competitions) || [])[0] || {};
  const homeId = String(((comp.competitors || []).find((x) => x.homeAway === 'home') || {}).id || '');
  const sideOf = (t) => String((t.team && t.team.id) || '');
  const home = teams.find((t) => sideOf(t) === homeId) || teams.find((t) => t.homeAway === 'home') || teams[1];
  const away = teams.find((t) => t !== home) || teams[0];
  const stats = [];
  if (home && away) {
    const hs = Array.isArray(home.statistics) ? home.statistics : [], as = Array.isArray(away.statistics) ? away.statistics : [];
    for (const a of as.slice(0, 14)) {
      const h = hs.find((x) => x.name === a.name);
      if (h && (a.displayValue || a.displayValue === 0) && (h.displayValue || h.displayValue === 0)) stats.push({ label: trim(a.label || a.name, 28), away: trim(a.displayValue, 12), home: trim(h.displayValue, 12) });
    }
  }
  const plays = [];
  const rawPlays = Array.isArray(raw.plays) ? raw.plays : Array.isArray(raw.scoringPlays) ? raw.scoringPlays : [];
  for (const p of rawPlays.slice(-14).reverse()) {
    const txt = trim(p.text || p.shortText, 160); if (!txt) continue;
    plays.push({ time: trim((p.clock && p.clock.displayValue) || (p.period && p.period.displayValue) || (p.period && p.period.number ? 'P' + p.period.number : ''), 10), text: txt, scoring: !!p.scoringPlay });
  }
  const gi = raw.gameInfo || {};
  const data = { id: ck, venue: trim(gi.venue && gi.venue.fullName, 60), city: trim(gi.venue && gi.venue.address && gi.venue.address.city, 40), attendance: gi.attendance || 0, stats, plays };
  sportsExtra.games[ck] = { at: Date.now(), data };
  const old = Object.keys(sportsExtra.games); if (old.length > 60) delete sportsExtra.games[old[0]];
  return data;
}
function sportsStandings(key) { return shared('std:' + key, () => sportsStandingsLoad(key)); }
async function sportsStandingsLoad(key) {
  const L = SPORTS_LEAGUES[key];
  const hit = sportsExtra.standings[key];
  if (hit && Date.now() - hit.at < 15 * 60000) return hit.data;
  const raw = await getJson(`${sportsBase()}/apis/v2/sports/${L.path}/standings`);
  const groups = [];
  const walk = (node, depth) => {
    if (!node || depth > 4) return;
    const entries = node.standings && Array.isArray(node.standings.entries) ? node.standings.entries : null;
    if (entries) {
      const stat = (e, ...names) => { for (const n of names) { const x = (e.stats || []).find((y) => y.name === n || y.abbreviation === n); if (x && x.displayValue != null) return trim(x.displayValue, 8); } return ''; };
      const rows = entries.slice(0, 20).map((e) => ({ id: trim(e.team && e.team.id, 12), name: trim((e.team && (e.team.shortDisplayName || e.team.displayName)) || '', 40), abbr: trim(e.team && e.team.abbreviation, 6),
        w: stat(e, 'wins', 'W'), l: stat(e, 'losses', 'L'), d: stat(e, 'ties', 'draws', 'D'), pct: stat(e, 'winPercent', 'PCT'), pts: stat(e, 'points', 'PTS'), gp: stat(e, 'gamesPlayed', 'GP') }));
      if (rows.length) groups.push({ name: trim(node.name || node.abbreviation || L.name, 40), rows });
    }
    for (const ch of Array.isArray(node.children) ? node.children : []) walk(ch, depth + 1);
  };
  walk(raw, 0);
  const data = { league: key, name: L.name, groups: groups.slice(0, 8) };
  sportsExtra.standings[key] = { at: Date.now(), data };
  return data;
}
async function sportsTeams(key) {
  const L = SPORTS_LEAGUES[key];
  if (!L) return null;
  const hit = sportsState.teams[key];
  if (hit && Date.now() - hit.at < 24 * 3600000) return hit.list;
  const data = await getJson(`${cfg.scoresBase.replace(/\/+$/, '')}/apis/site/v2/sports/${L.path}/teams?limit=100`);
  const raw = [];
  for (const sp of Array.isArray(data.sports) ? data.sports : []) for (const lg of Array.isArray(sp.leagues) ? sp.leagues : []) for (const t of Array.isArray(lg.teams) ? lg.teams : []) raw.push(t.team || t);
  const list = raw.filter((t) => t && t.id && t.displayName).map((t) => ({ id: String(t.id), name: String(t.displayName).slice(0, 60), short: String(t.shortDisplayName || t.name || '').slice(0, 40), abbr: String(t.abbreviation || '').slice(0, 6), color: hex6(t.color) })).sort((a, b) => a.name.localeCompare(b.name));
  sportsState.teams[key] = { at: Date.now(), list };
  return list;
}
// node aurora-guard.js --test-scores: asks the feed once for each league and says what came back (to check it works from this PC).
async function testScores() {
  const keys = sportsCfg().leagues;
  console.log(`Asking ${cfg.scoresBase} for ${keys.length} leagues...`);
  let ok = 0;
  for (const key of keys) {
    await pollSportsLeague(key);
    const r = sportsState.leagues[key];
    console.log(`${(SPORTS_LEAGUES[key].name + ':').padEnd(22)}${r.ok ? `OK, ${r.games.length} games (${r.games.filter((g) => g.state === 'in').length} live)` : 'FAILED: ' + r.error}`);
    if (r.ok) ok++;
  }
  console.log(ok === keys.length ? 'All leagues answered.' : `${ok} of ${keys.length} leagues answered. The feed may have changed or be blocked from this PC.`);
  process.exit(ok ? 0 : 1);
}

// ---------- Updating the guard (guard 1.17.0) ----------
// Each Aurora release carries aurora-guard.js and aurora-guard.json ({ version, sha256, size }). The guard looks once a day (and when an
// administrator asks), and installs a newer one only when an administrator taps Update in Admin -> Server:
//   download -> compare with the published checksum -> trial start (--check) -> keep a copy of this version -> replace -> restart.
// If any step fails nothing is changed. "Go back" puts the kept copy back. Only https downloads from GitHub's own hosts are used.
const UPDATE_API = String(cfg.updateApi || 'https://api.github.com').replace(/\/+$/, '');
const SCRIPT_FILE = __filename;
const BACKUP_DIR = path.join(DIR, 'backups');
const UPDATE_STEPS = ['Downloading the update', 'Checking it matches the published checksum', 'Testing it starts on this PC', 'Keeping a copy of the current version', 'Restarting'];
let updateInfo = { checkedAt: 0, latest: '', notes: [], tag: '', jsonUrl: '', fileUrl: '', sha256: '', size: 0, error: '' };
let updateRun = { busy: false, kind: '', step: -1, error: '', finishedAt: 0 };
const versionParts = (v) => String(v).split('.').map((n) => parseInt(n, 10) || 0);
function versionGreater(a, b) { const x = versionParts(a), y = versionParts(b); for (let i = 0; i < Math.max(x.length, y.length); i++) { if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) > (y[i] || 0); } return false; }
const testApiHost = (() => { try { const u = new URL(UPDATE_API); return u.protocol === 'http:' && ['127.0.0.1', 'localhost'].includes(u.hostname) ? u.host : ''; } catch { return ''; } })();
function downloadAllowed(u) {
  if (u.protocol === 'https:' && (u.hostname === 'api.github.com' || u.hostname === 'github.com' || u.hostname.endsWith('.githubusercontent.com'))) return true;
  return !!testApiHost && u.host === testApiHost; // a copy of GitHub on this PC, only when the config says so (for testing)
}
// GET with a size limit, following up to four redirects, only to allowed hosts. Resolves a Buffer.
function fetchUpdateBytes(address, max, depth = 0) {
  return new Promise((resolve, reject) => {
    let u;
    try { u = new URL(address); } catch { return reject(new Error('The update address is not valid.')); }
    if (!downloadAllowed(u)) return reject(new Error(`Updates are only taken from GitHub (not ${u.hostname}).`));
    const lib = u.protocol === 'https:' ? https : http;
    const req = lib.get(u, { headers: { 'User-Agent': `AuroraGuard/${VERSION}`, Accept: 'application/octet-stream, application/json' }, timeout: 20000 }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume();
        if (depth >= 4) return reject(new Error('Too many redirects.'));
        return fetchUpdateBytes(new URL(res.headers.location, u).toString(), max, depth + 1).then(resolve, reject);
      }
      if (res.statusCode !== 200) { res.resume(); return reject(new Error(`GitHub answered ${res.statusCode}.`)); }
      const chunks = []; let size = 0;
      res.on('data', (c) => { size += c.length; if (size > max) { req.destroy(new Error('The download is larger than expected.')); } else chunks.push(c); });
      res.on('end', () => resolve(Buffer.concat(chunks)));
      res.on('error', reject);
    });
    req.on('timeout', () => req.destroy(new Error('GitHub did not answer in time.')));
    req.on('error', reject);
  });
}
async function checkForUpdate() {
  try {
    // GitHub lists releases by the date of the commit they were tagged on, not by version, so the newest guard is not always first:
    // read the small version file of every release that carries one and take the highest.
    const list = JSON.parse((await fetchUpdateBytes(`${UPDATE_API}/repos/${cfg.updateRepo}/releases?per_page=40`, 4 * 1024 * 1024)).toString('utf8'));
    const cands = (Array.isArray(list) ? list : []).filter((r) => r && !r.draft && (!r.prerelease || String(r.tag_name || '').startsWith('aurora-guard-v')) && (r.assets || []).some((a) => a.name === 'aurora-guard.json') && (r.assets || []).some((a) => a.name === 'aurora-guard.js')).slice(0, 15);
    if (!cands.length) throw new Error('No release carries a guard update yet.');
    let firstErr = null;
    const found = (await Promise.all(cands.map(async (r) => {
      try {
        const ja = r.assets.find((a) => a.name === 'aurora-guard.json'), fa = r.assets.find((a) => a.name === 'aurora-guard.js');
        const m = JSON.parse((await fetchUpdateBytes(ja.browser_download_url, 4096)).toString('utf8'));
        return /^\d+(\.\d+){1,3}$/.test(String(m.version)) ? { rel: r, jsonAsset: ja, fileAsset: fa, meta: m } : null;
      } catch (e) { firstErr = firstErr || e; return null; }
    }))).filter(Boolean);
    if (!found.length) throw new Error(firstErr ? firstErr.message : 'The release information could not be read.');
    const best = found.reduce((x, y) => (versionGreater(y.meta.version, x.meta.version) ? y : x));
    const { rel, jsonAsset, fileAsset, meta } = best;
    if (!/^\d+(\.\d+){1,3}$/.test(String(meta.version)) || !/^[0-9a-f]{64}$/.test(String(meta.sha256))) throw new Error('The release information is not valid.');
    updateInfo = { checkedAt: Date.now(), latest: String(meta.version), tag: rel.tag_name || '', jsonUrl: jsonAsset.browser_download_url, fileUrl: fileAsset.browser_download_url, sha256: String(meta.sha256), size: Number(meta.size) || 0,
      notes: String(rel.body || '').split('\n').map((l) => l.trim()).filter((l) => l.startsWith('- ')).map((l) => l.slice(2).slice(0, 160)).slice(0, 8), error: '' };
    const seen = (store.update || {}).announced;
    if (versionGreater(updateInfo.latest, VERSION) && seen !== updateInfo.latest) {
      store.update = { ...(store.update || {}), announced: updateInfo.latest }; try { saveStore(); } catch { /* announced again next time */ }
      sendAlert('Aurora Guard: update available', `Version ${updateInfo.latest} is available (this one is ${VERSION}). Update it in Admin -> Server.`, false);
    }
  } catch (e) {
    updateInfo = { ...updateInfo, checkedAt: Date.now(), error: e.message };
  }
  return updateInfo;
}
function publicUpdate() {
  const backups = (() => { try { return fs.readdirSync(BACKUP_DIR).filter((f) => /^aurora-guard-[\d.]+\.js$/.test(f)).sort((a, b) => versionGreater(a.replace(/^aurora-guard-|\.js$/g, ''), b.replace(/^aurora-guard-|\.js$/g, '')) ? -1 : 1); } catch { return []; } })();
  // The record of the last update only counts while that update is what is running (a file replaced by hand makes it stale).
  const rec0 = (store.update || {}).lastApplied || null, last = rec0 && rec0.to === VERSION ? rec0 : null;
  return { current: VERSION, latest: updateInfo.latest || '', available: !!updateInfo.latest && versionGreater(updateInfo.latest, VERSION), notes: updateInfo.notes, checkedAt: updateInfo.checkedAt, error: updateInfo.error,
    enabled: cfg.updateCheck !== false, run: { ...updateRun, steps: UPDATE_STEPS }, lastApplied: last, canGoBack: !!(last && last.backup && backups.includes(last.backup)), platform: process.platform };
}
const restartGuard = () => setTimeout(() => { log('Restarting the guard.'); try { saveStore(); } catch { /* saved again after the restart */ } process.exit(3); }, 1500);
async function applyUpdate(by) {
  const stage = SCRIPT_FILE + '.new';
  const fail = (step, message) => { try { fs.unlinkSync(stage); } catch { /* not there */ } updateRun = { busy: false, kind: 'update', step, error: message, finishedAt: Date.now() }; log('Update refused:', message); sendAlert('Aurora Guard: update refused', `Version ${updateInfo.latest} was not installed (nothing was changed): ${message}`, true); };
  updateRun = { busy: true, kind: 'update', step: 0, error: '', finishedAt: 0 };
  try {
    // 1. download
    const bytes = await fetchUpdateBytes(updateInfo.fileUrl, 2 * 1024 * 1024);
    fs.writeFileSync(stage, bytes);
    // 2. checksum, size and the version the file says it is
    updateRun.step = 1;
    const sha = crypto.createHash('sha256').update(bytes).digest('hex');
    if (sha !== updateInfo.sha256) return fail(1, 'the downloaded file does not match its published checksum.');
    if (updateInfo.size && bytes.length !== updateInfo.size) return fail(1, 'the downloaded file is not the size that was published.');
    const said = (/const VERSION = '([\d.]+)'/.exec(bytes.toString('utf8')) || [])[1];
    if (said !== updateInfo.latest) return fail(1, `the file says it is version ${said || 'unknown'}, not ${updateInfo.latest}.`);
    if (!versionGreater(said, VERSION)) return fail(1, `version ${said} is not newer than this one (${VERSION}).`);
    // 3. a trial start on this PC with this config: the certificate, the Emby key and the code itself all have to load
    updateRun.step = 2;
    const { spawnSync } = require('child_process');
    const trial = spawnSync(process.execPath, [...process.execArgv, stage, '--check'], { cwd: DIR, env: { ...process.env, AURORA_GUARD_CONFIG: CONFIG_FILE, AURORA_GUARD_SUPERVISE: '0' }, timeout: 40000, encoding: 'utf8' });
    if (trial.error || trial.status === null || trial.status === 1 || trial.status > 2) {
      const out = String((trial.stdout || '') + (trial.stderr || '')).split('\n').map((l) => l.trim()).filter(Boolean).slice(-2).join(' ');
      return fail(2, `the new version did not start properly on this PC (${trial.error ? trial.error.message : out || 'exit ' + trial.status}).`);
    }
    // 4. keep this version
    updateRun.step = 3;
    fs.mkdirSync(BACKUP_DIR, { recursive: true });
    const backup = `aurora-guard-${VERSION}.js`;
    fs.copyFileSync(SCRIPT_FILE, path.join(BACKUP_DIR, backup));
    const old = fs.readdirSync(BACKUP_DIR).filter((f) => /^aurora-guard-[\d.]+\.js$/.test(f)).sort((a, b) => (versionGreater(a.replace(/^aurora-guard-|\.js$/g, ''), b.replace(/^aurora-guard-|\.js$/g, '')) ? -1 : 1));
    for (const f of old.slice(6)) { try { fs.unlinkSync(path.join(BACKUP_DIR, f)); } catch { /* keeps one more */ } }
    // 5. replace and restart
    updateRun.step = 4;
    fs.renameSync(stage, SCRIPT_FILE);
    store.update = { ...(store.update || {}), lastApplied: { from: VERSION, to: said, at: Date.now(), by: by || 'an admin', backup } };
    recordAudit(by || 'an admin', `Updated the guard from ${VERSION} to ${said}`);
    saveStore();
    log(`Updated the guard from ${VERSION} to ${said}; restarting.`);
    sendAlert('Aurora Guard: updated', `Updated from ${VERSION} to ${said} by ${by || 'an admin'}. The guard is restarting.`, false);
    updateRun = { busy: true, kind: 'update', step: 4, error: '', finishedAt: 0 };
    restartGuard();
  } catch (e) { fail(Math.max(0, updateRun.step), e.message); }
}
async function rollbackUpdate(by) {
  const rec0 = (store.update || {}).lastApplied, last = rec0 && rec0.to === VERSION ? rec0 : null;
  updateRun = { busy: true, kind: 'rollback', step: 0, error: '', finishedAt: 0 };
  try {
    const src = path.join(BACKUP_DIR, (last && last.backup) || '');
    if (!last || !last.backup || !fs.existsSync(src)) throw new Error('There is no earlier version to go back to.');
    const text = fs.readFileSync(src, 'utf8');
    const said = (/const VERSION = '([\d.]+)'/.exec(text) || [])[1];
    if (!said) throw new Error('The saved copy does not look right.');
    fs.writeFileSync(SCRIPT_FILE + '.new', text); fs.renameSync(SCRIPT_FILE + '.new', SCRIPT_FILE);
    store.update = { ...(store.update || {}), lastApplied: null, announced: '' };
    recordAudit(by || 'an admin', `Went back to guard version ${said}`);
    saveStore();
    log(`Went back to guard version ${said}; restarting.`);
    sendAlert('Aurora Guard: went back', `Went back to version ${said} (from ${VERSION}) by ${by || 'an admin'}. The guard is restarting.`, false);
    updateRun = { busy: true, kind: 'rollback', step: 4, error: '', finishedAt: 0 };
    restartGuard();
  } catch (e) { updateRun = { busy: false, kind: 'rollback', step: 0, error: e.message, finishedAt: Date.now() }; }
}

// ---------- Daily summary (guard 1.18.0) ----------
// One message each morning about the day before, to the same webhook the alerts use (a Discord embed, or plain text for other kinds).
// It is separate from the alerts' 12-an-hour limit. Built only from what the guard already keeps: usage, sign-ups, plans, actions, reports,
// the server checks and the waiting requests.
const plural = (n, one, many) => `${n} ${n === 1 ? one : many || one + 's'}`;
const summaryOn = () => cfg.dailySummary !== false && !!cfg.alertWebhookUrl;
const daysAway = (day) => Math.round((dayBounds(day)[0] - dayBounds(dayKey())[0]) / 86400000); // 0 = today, 1 = tomorrow
function dayBounds(day) { const [Y, M, D] = day.split('-').map(Number); return [new Date(Y, M - 1, D).getTime(), new Date(Y, M - 1, D + 1).getTime()]; }
function buildSummary(day) {
  const [t0, t1] = dayBounds(day), within = (t) => t >= t0 && t < t1;
  const prettyDay = new Date(t0).toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' });
  const fields = [], attention = [];
  // Watching
  const use = (store.usage || {})[day] || {}, viewers = Object.values(use).filter((u) => u.min > 0);
  const minutes = viewers.reduce((n, u) => n + u.min, 0), titles = new Map();
  for (const u of viewers) for (const [t, m] of Object.entries(u.titles || {})) titles.set(t, (titles.get(t) || 0) + m);
  const top = [...titles.entries()].sort((a, b) => b[1] - a[1]).slice(0, 3).map(([t, m], i) => `${i + 1}. ${t.replace(/^Live: ?(.*)$/, '$1 (Live)')} · ${(m / 60).toFixed(1)} h`);
  const peaks = (store.daily || {})[day] || {};
  if (viewers.length) {
    fields.push(['Watching', `${(minutes / 60).toFixed(1)} hours across ${plural(viewers.length, 'viewer')}\nMost at once: ${plural(Math.max(peaks.peak || 0, peaks.live || 0), 'stream')}${peaks.live ? ` (TV provider peak ${peaks.live}${connCfg().limit ? ` of ${connCfg().limit}` : ''})` : ''}`]);
    if (top.length) fields.push(['Most watched', top.join('\n')]);
  } else fields.push(['Watching', 'Nobody watched anything.']);
  // Customers
  const signups = (store.signups || []).filter((x) => x.day === day), withCode = signups.filter((x) => x.discount).length;
  const subs = (store.subscriptions || []).filter((x) => within(x.at)), money = Math.round(subs.reduce((n, x) => n + (Number(x.price) || 0), 0) * 100) / 100;
  const trials = Object.values(store.users).filter((u) => u.trial && u.created && within(u.created)).length;
  const acts = (store.actions || []).filter((a) => within(a.at)), signedOut = acts.filter((a) => a.type === 'signedOut').length, expired = acts.filter((a) => a.type === 'disabled').length;
  const cust = [];
  if (signups.length) cust.push(`${plural(signups.length, 'new website sign-up')}${withCode ? ` (${withCode} used a discount code)` : ''}`);
  if (subs.length) cust.push(`${plural(subs.length, 'plan')} put on accounts`);
  if (trials) cust.push(`${plural(trials, 'free trial')} started`);
  if (signedOut) cust.push(`${plural(signedOut, 'device')} signed out for going over the limit`);
  if (expired) cust.push(`${plural(expired, 'account')} switched off (expired)`);
  fields.push(['Customers', cust.length ? cust.join('\n') : 'No new sign-ups or renewals']);
  if (subs.length && cfg.dailySummaryMoney !== false) fields.push(['Plans sold', `${plural(subs.length, 'plan')} · $${money}`]);
  // Channels people reported
  const rep = new Map();
  for (const r of store.reports || []) if (within(r.at)) { const k = String(r.channel).toLowerCase(); const e = rep.get(k) || { name: r.channel, users: new Set() }; e.users.add(r.user); rep.set(k, e); }
  if (rep.size) fields.push(['Channels reported', [...rep.values()].sort((a, b) => b.users.size - a.users.size).slice(0, 4).map((e) => `${e.name} (${plural(e.users.size, 'person', 'people')})`).join(' · ')]);
  // Server
  let ok = 0, bad = 0;
  for (let t = t0; t < t1; t += 3600000) { const b = (store.reach || {})[new Date(t).toISOString().slice(0, 13)]; if (b) { ok += b.ok; bad += b.bad; } }
  const outages = (store.incidents || []).filter((x) => x.kind === 'server' && x.start < t1 && (x.end || Date.now()) > t0);
  const downMin = Math.round(bad * cfg.intervalSeconds / 60);
  const disks = diskInfo().filter((d) => !d.error), lowest = disks.sort((a, b) => a.freePct - b.freePct)[0];
  const lowDisk = lowest && cfg.diskAlertPercent > 0 && lowest.freePct < cfg.diskAlertPercent;
  const serverLines = [ok + bad === 0 ? 'No server checks were recorded.' : bad === 0 ? 'Emby reachable all day' : `Emby was unreachable for about ${plural(downMin, 'minute')} (${plural(outages.length || 1, 'outage')})`];
  if (lowest) serverLines.push(`${diskLabel(lowest.path)} ${lowest.freePct}% free${lowDisk ? ' (low)' : ''}`);
  serverLines.push(`Guard ${VERSION}, up for ${Math.max(1, Math.round(process.uptime() / 86400))} ${Math.round(process.uptime() / 86400) <= 1 ? 'day' : 'days'}`);
  fields.push(['Server', serverLines.join('\n')]);
  // Needs attention
  const today = dayKey(), soon = Object.values(store.users).filter((u) => u.expires && !u.hold && u.expires >= today && daysAway(u.expires) <= 7).sort((a, b) => a.expires.localeCompare(b.expires));
  const ending = soon.filter((u) => daysAway(u.expires) <= 1);
  if (ending.length) attention.push(`${plural(ending.length, 'account')} end today or tomorrow: ${ending.slice(0, 4).map((u) => u.name).join(', ')}${ending.length > 4 ? ` and ${ending.length - 4} more` : ''}`);
  if (soon.length - ending.length > 0) attention.push(`${plural(soon.length - ending.length, 'more account')} end within a week`);
  const waiting = { tickets: (store.tickets || []).filter((t) => t.status === 'open' && t.unseen).length, credit: (store.creditRequests || []).filter((x) => x.status === 'pending'), ext: (store.extensions || []).filter((x) => x.status === 'pending' && needsAdmin(x)).length };
  if (waiting.tickets) attention.push(`${plural(waiting.tickets, 'support message')} waiting`);
  if (waiting.credit.length) attention.push(`${plural(waiting.credit.length, 'credit request')} waiting${waiting.credit.length === 1 && store.resellers ? ` (from ${(Object.values(store.resellers).find((r) => r.id === waiting.credit[0].reseller) || {}).name || 'a reseller'})` : ''}`);
  if (waiting.ext) attention.push(`${plural(waiting.ext, 'extension request')} waiting`);
  const lowCredit = Object.values(store.resellers || {}).filter((r) => r.status === 'active' && r.credits <= cfg.resellerLowCredits);
  if (lowCredit.length) attention.push(`Low on credits: ${lowCredit.slice(0, 4).map((r) => `${r.name} (${r.credits})`).join(', ')}`);
  if (lowDisk) attention.push(`Disk space is low on ${diskLabel(lowest.path)}`);
  const problem = bad > 0 || lowDisk || signedOut >= 5;
  const quiet = !attention.length && !problem && minutes < 600 && !signups.length && !subs.length && !trials;
  const desc = attention.length || problem ? 'A few things need you today.' : quiet ? 'A quiet day.' : 'Everything ran normally.';
  const embed = { title: `Aurora daily summary · ${prettyDay}`, description: desc, color: bad > 0 || lowDisk ? 0xe5384f : attention.length ? 0xffd479 : quiet ? 0x46d369 : 0x4f7bff,
    fields: [...(attention.length ? [{ name: 'Needs attention', value: attention.map((a) => '• ' + a).join('\n').slice(0, 1000), inline: false }] : []), ...fields.map(([name, value]) => ({ name, value: value.slice(0, 1000), inline: false }))],
    footer: { text: `Aurora Guard ${VERSION} · covers ${prettyDay}` } };
  const text = [embed.title, desc, ...embed.fields.map((f) => `\n${f.name}\n${f.value}`)].join('\n');
  return { embed, text };
}
const diskLabel = (p) => (/^[A-Za-z]:/.test(p) ? p.slice(0, 2) : (Array.isArray(cfg.diskPaths) && cfg.diskPaths.length ? String(p).replace(/[\\/]+$/, '').slice(-24) : 'Disk'));
let summaryBusy = false;
async function sendSummary(day) {
  const s = buildSummary(day || dayKey(Date.now() - 86400000));
  return postAlert(s.embed.title, s.text, false, s.embed);
}
async function maybeSendSummary() {
  if (!summaryOn() || summaryBusy) return;
  const today = dayKey(), st = store.summary || (store.summary = {});
  if (!st.lastDay) { st.lastDay = today; try { saveStore(); } catch { /* next time */ } return; } // first time: the first message comes tomorrow
  if (st.lastDay === today || new Date().getHours() < Math.min(23, Math.max(0, Number(cfg.dailySummaryHour) || 0))) return;
  if (st.lastTry && Date.now() - st.lastTry < 10 * 60000) return;
  summaryBusy = true;
  try {
    st.lastTry = Date.now();
    const r = await sendSummary();
    if (r.ok) { st.lastDay = today; st.lastTry = 0; log('Sent the daily summary.'); } else log('The daily summary was not delivered:', r.status ? `the webhook answered ${r.status}` : r.error, '(trying again in 10 minutes)');
    saveStore();
  } catch (e) { log('The daily summary failed:', e.message); } finally { summaryBusy = false; }
}

// ---------- HTTP ----------
function send(res, status, body) {
  const data = body === undefined ? '' : JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Cache-Control': 'no-store',
    // Aurora runs from the app (and from a browser), so it calls from another origin. Every request still
    // needs an Emby administrator's token; nothing is shared through cookies.
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'X-Emby-Token, X-Aurora-User, Content-Type',
    'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
    'Access-Control-Max-Age': '7200', // the browser remembers the permission check, so /check is one round trip
  });
  res.end(data);
}

function readBody(req, max = 64 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', (c) => { size += c.length; if (size > max) { if (!req.tooLarge) { req.tooLarge = true; reject(new Error('too large')); } req.resume(); chunks.length = 0; } else if (!req.tooLarge) chunks.push(c); });
    req.on('end', () => {
      try {
        let v = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
        if (v === null || typeof v !== 'object') v = {}; // a body of "null", a number or a string is not a request: treat it as an empty one instead of failing later
        req.parsedBody = v; resolve(v);
      } catch { reject(new Error('bad JSON')); }
    });
    req.on('error', reject);
  });
}

// Slow down anyone guessing admin tokens. Only attempts at the admin endpoints count: /check is called by every
// customer's app (many of them behind one shared address, with tokens that expire or get signed out), so its
// failures must never lock anyone out.
const failures = new Map();
const FAILURE_LIMIT = 30;
function tooManyFailures(ip) {
  const f = failures.get(ip);
  return f && f.count >= FAILURE_LIMIT && Date.now() - f.since < 10 * 60000;
}
function noteFailure(ip) {
  const f = failures.get(ip);
  if (!f || Date.now() - f.since > 10 * 60000) failures.set(ip, { count: 1, since: Date.now() });
  else f.count++;
}

async function handle(req, res) {
  const url = new URL(req.url, 'http://x');
  const ip = req.socket.remoteAddress || '';
  if (req.method === 'OPTIONS') return send(res, 204);
  // These names are special on every JavaScript object: as an account or record id they would change how the saved lists behave.
  if (/(^|\/)(__proto__|constructor|prototype)(\/|$)/i.test(decodeURIComponent(url.pathname.replace(/%(?![0-9a-f]{2})/gi, '%25')))) return send(res, 400, { error: 'Not a valid id' });
  if (url.pathname === '/health' && req.method === 'GET') {
    return send(res, 200, { ok: true, service: 'aurora-guard', version: VERSION });
  }
  // A glance check, no login and nothing sensitive: is the guard answering, and could its last every-minute check
  // reach Emby with the configured key? It reads what the loop already found, so it never makes a call to Emby.
  if (/^\/status\/?$/.test(url.pathname) && (req.method === 'GET' || req.method === 'HEAD')) {
    const stale = Date.now() - embyReach.at > Math.max(180000, cfg.intervalSeconds * 3000);
    const aurora = !embyReach.at ? (process.uptime() < 90 ? 'checking...' : 'offline') : (embyReach.ok && !stale ? 'online' : 'offline');
    // Readable by Aurora on any device (Settings shows "Aurora: Online/Offline" to customers).
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store', 'Access-Control-Allow-Origin': '*' });
    return res.end(req.method === 'HEAD' ? undefined : `Guard: online\nAurora: ${aurora}\n`);
  }
  // The public status page on the website (guard 1.44.0): no sign-in and nothing about any person. Whether the Guard and the Aurora server
  // answer, how long the Guard has been running, how fast the server replies, the last 24 hours and 90 days, recent outages and the
  // administrator's message. Counts and states only.
  if (url.pathname === '/status/public' && (req.method === 'GET' || req.method === 'HEAD')) {
    const now = Date.now(), stale = now - embyReach.at > Math.max(180000, cfg.intervalSeconds * 3000);
    const online = !!embyReach.at && embyReach.ok && !stale;
    const dayKeys = []; for (let i = 89; i >= 0; i--) dayKeys.push(new Date(now - i * 86400000).toISOString().slice(0, 10));
    const store90 = store.reachDays || {}, expected = Math.max(1, Math.round(86400 / Math.max(5, cfg.intervalSeconds)));
    const days = dayKeys.map((k) => { const r = store90[k]; return r ? { day: k, ok: r.ok, bad: r.bad, checks: r.ok + r.bad } : { day: k, ok: 0, bad: 0, checks: 0 }; });
    const pct = (list) => { const ok = list.reduce((n, x) => n + x.ok, 0), all = list.reduce((n, x) => n + x.ok + x.bad, 0); return all ? Math.round(ok / all * 10000) / 100 : null; };
    const withData = days.filter((x) => x.checks > 0), last30 = days.slice(-30);
    const spanSec = (now - Math.max(store.reachSince || now, now - 30 * 86400000)) / 1000, checks30 = last30.reduce((n, x) => n + x.checks, 0);
    const guard30 = spanSec > 600 ? Math.round(Math.min(1, checks30 / (spanSec / Math.max(5, cfg.intervalSeconds))) * 10000) / 100 : null;
    // Live TV: only a state, from what several different people reported in the last 15 minutes
    const recent = now - 15 * 60000, per = new Map(), people = new Set();
    for (const x of store.reports || []) { if (x.at < recent || x.reason === 'Wrong channel' || x.reason === 'Other') continue; const k = String(x.channel).toLowerCase(); const r = per.get(k) || new Set(); r.add(x.user); per.set(k, r); people.add(x.user); }
    const badCh = [...per.values()].filter((u) => u.size >= 2).length, wide = per.size >= 3 && people.size >= 3;
    const sc = sportsCfg(), leagues = sc.leagues.map((k) => sportsState.leagues[k]).filter(Boolean), okLeagues = leagues.filter((r) => r.ok);
    const body = { now, intervalSeconds: cfg.intervalSeconds,
      guard: { online: true, version: VERSION, startedAt: now - Math.round(process.uptime() * 1000) },
      server: { online, checkedAt: embyReach.at || null, ms: embyReach.ok && embyReach.ms != null ? embyReach.ms : null },
      live: { state: !online ? 'na' : wide ? 'bad' : badCh ? 'warn' : 'ok' },
      scores: { state: !sc.enabled ? 'na' : okLeagues.length ? 'ok' : leagues.length ? 'bad' : 'na' },
      signup: { open: !!cfg.signupEnabled },
      hours: statusHours(now), days,
      uptime: { server30: pct(last30), server90: pct(withData), guard30, since: withData.length ? withData[0].day : null },
      incidents: (store.incidents || []).slice(0, 15).map((x) => ({ title: x.title, start: x.start, end: x.end || null })),
      note: store.statusNote && store.statusNote.text ? { text: store.statusNote.text, at: store.statusNote.at } : null };
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'Access-Control-Allow-Origin': '*' });
    return res.end(req.method === 'HEAD' ? undefined : JSON.stringify(body));
  }
  const token = String(req.headers['x-emby-token'] || '');

  // Any signed-in user, about their own account only. Aurora uses it to explain a block up front; it is
  // not where limits are enforced, and it never returns the store.
  if (url.pathname === '/check' && req.method === 'GET') {
    const me = await userOfToken(token, url.searchParams.get('userId'));
    if (!me) return send(res, 401, { error: 'Not signed in' });
    if (me.Policy?.IsAdministrator) return send(res, 200, { allowed: true });
    const rec = store.users[me.Id];
    if (isExpired(rec)) return send(res, 200, { allowed: false, reason: 'expired', message: `This account expired on ${rec.expires}. Contact the admin to renew it.` });
    const deviceId = url.searchParams.get('deviceId') || '';
    const phase = url.searchParams.get('phase') === 'play' ? 'play' : 'signin';
    const devices = activeByUser(phase === 'play' ? await sessionsShared() : await emby('GET', '/Sessions')).get(me.Id) || new Map();
    const limit = limitOf(me.Id);
    if (cfg.limitCountsIdle === true) {
      let others = [...devices.values()].filter((d) => d.deviceId !== deviceId);
      if (phase === 'play') others = others.filter((d) => d.playing);
      if (others.length >= limit) {
        const n = others.length;
        return send(res, 200, { allowed: false, reason: 'limit', message: phase === 'play'
          ? `This account is already playing on ${n} other ${n === 1 ? 'device' : 'devices'}. Stop playback on another device to continue.`
          : `This account is already in use on ${n} ${n === 1 ? 'device' : 'devices'}. Sign out on another device to continue.` });
      }
      return send(res, 200, { allowed: true });
    }
    // 1.87.0: signing in is never refused for the limit. Playing is, when the limit's worth of OTHER devices are already playing.
    if (phase === 'play') {
      const others = countedDevices(me.Id, devices).filter((d) => d.deviceId !== deviceId);
      if (others.length >= limit) return send(res, 200, { allowed: false, reason: 'limit', limit, playing: others.map((d) => d.name), message: overLimitText(limit) + ` Playing now: ${others.map((d) => d.name).slice(0, 4).join(', ')}.` });
    }
    return send(res, 200, { allowed: true });
  }

  // Live TV in a web browser or the Windows app (guard 1.52.0): the Guard fetches the provider's list, pictures and streams.
  if (url.pathname === '/relay' || url.pathname === '/relay/info') { if (req.method !== 'GET') return send(res, 405, { error: 'Use GET' }); return relayRoute(req, res, url, token); }

  // A signed-in customer reporting a channel. Kept (and, if the admin set up the provider, passed on). Repeats of the
  // same channel from the same account within 10 minutes are ignored, and each account gets 30 reports an hour.
  // A customer asks for a missing channel (guard 1.94.0). Kept for the owner; three a day for each account.
  if (url.pathname === '/channel-request' && req.method === 'POST') {
    let body;
    try { body = await readBody(req, 8192); } catch (e) { return send(res, 400, { error: e.message }); }
    const me = await userOfToken(token, String(body.userId || url.searchParams.get('userId') || ''));
    if (!me) return send(res, 401, { error: 'Not signed in' });
    const title = cleanText(body.title, 80), info = cleanText(body.info, 300);
    if (title.length < 2) return send(res, 400, { error: 'Type the name of the channel.' });
    const mineList = (store.chanReqs || []).filter((q) => q.userId === me.Id);
    if (mineList.some((q) => rcNorm(q.title) === rcNorm(title) && Date.now() - q.at < 30 * 86400000)) return send(res, 409, { error: 'You already asked for this channel. We have it on the list.' });
    if (mineList.filter((q) => Date.now() - q.at < 86400000).length >= 3) return send(res, 429, { error: 'You can ask for three channels a day. Try again tomorrow.' });
    const q = { id: crypto.randomBytes(6).toString('hex'), at: Date.now(), userId: me.Id, user: me.Name, title, info, sent: 'off' };
    store.chanReqs = [q, ...(store.chanReqs || [])].slice(0, 500);
    // Sent to the provider straight away unless that is switched off (guard 1.95.0), at most 15 a day; one that is refused waits for the owner.
    let auto = '';
    if (provider.autoRequests !== false && provider.mode === 'login' && providerSet() && !provider.fuse && !rcQuietNow() && !overLimit('crauto', 'all', 15, 86400000)) {
      const r = await crSend(title, info);
      if (r.ok) { q.sent = 'sent'; q.sentAt = Date.now(); q.sentTitle = title; q.rcId = r.rcId || 0; q.status = 'pending'; q.statusLabel = CR_STATUS.pending; q.auto = true; auto = ' (sent to the provider)'; }
      else { q.error = String(r.text || '').slice(0, 200); auto = ' (the provider did not take it: waiting for you in Admin)'; log('Channel request to the provider failed:', r.status || '', q.error); }
    }
    saveStore();
    queueAlert(`Channel request from ${me.Name}: ${title}${auto}`);
    return send(res, 200, { ok: true, request: crPublic(q) });
  }
  if (url.pathname === '/channel-requests/mine' && req.method === 'GET') {
    const me = await userOfToken(token, url.searchParams.get('userId'));
    if (!me) return send(res, 401, { error: 'Not signed in' });
    return send(res, 200, { requests: (store.chanReqs || []).filter((q) => q.userId === me.Id).slice(0, 20).map((q) => crPublic(q)) });
  }
  if (url.pathname === '/report' && req.method === 'POST') {
    let body;
    try { body = await readBody(req); } catch (e) { return send(res, 400, { error: e.message }); }
    const me = await userOfToken(token, String(body.userId || ''));
    if (!me) return send(res, 401, { error: 'Not signed in' });
    const channel = String(body.channel || '').slice(0, 120).trim();
    if (!channel) return send(res, 400, { error: 'channel is needed' });
    const channelId = String(body.channelId || '').slice(0, 120);
    const reason = REASONS.includes(body.reason) ? body.reason : 'Other';
    const note = String(body.note || '').slice(0, 300);
    const key = `${me.Id}|${channelId || channel}`;
    if (Date.now() - (reportSeen.get(key) || 0) < 10 * 60000) return send(res, 200, { ok: true, duplicate: true });
    const c = reportCount.get(me.Id);
    if (!c || Date.now() - c.since > 3600000) reportCount.set(me.Id, { n: 1, since: Date.now() });
    else if (++c.n > 30) return send(res, 429, { error: 'Too many reports. Try again later.' });
    reportSeen.set(key, Date.now());
    if (reportSeen.size > 5000) reportSeen.delete(reportSeen.keys().next().value);
    // 1.102.0: with "Find problems by itself" on, the app's own report starts the server's test at once (the test decides, not a second customer).
    if (body.auto && checksOn() && checkCfg().auto !== false) {
      const kind = body.reason === 'Buffering' ? 'stalling' : 'down';
      liveTroubleNote(me.Id, channel, kind);
      liveTroubleAutoReport(channel, kind, { name: me.Name, device: String(body.device || '').slice(0, 60) });
      return send(res, 200, { ok: true, checking: true });
    }
    const entry = {
      at: Date.now(), channel, channelId, reason, note, user: me.Name, userId: me.Id, device: String(body.device || '').slice(0, 80),
      group: String(body.group || '').slice(0, 80), auto: !!body.auto, forwarded: 'off',
    };
    // A channel that stopped loading for one viewer (an automatic "Channel is down") isn't sent to the TV provider until a
    // second person reports it within the hour: one bad connection must not look like a dead channel.
    const hourAgo = Date.now() - 3600000, sameChannel = (x) => (channelId && x.channelId === channelId) || x.channel.toLowerCase() === channel.toLowerCase();
    // Since 1.96.0 this holds for every automatic report (buffering too): one customer's slow internet was being filed as a broken channel.
    const held = body.auto && !(store.reports || []).some((x) => x.at > hourAgo && x.user !== me.Name && sameChannel(x));
    const forwarding = providerReady();
    if (held && forwarding) entry.forwarded = 'held'; // only meaningful when reports are being passed on
    // The server's own test (guard 1.100.0): every report a customer makes, and an automatic one once a second customer has the same channel.
    const checking = !held && queueCheck(entry);
    if (checking && forwarding) entry.forwarded = 'checking';
    const gate = !held && forwarding && !checking && !entry.check ? fuseGate(channel) : null;
    if (gate && !gate.ok) { entry.forwarded = 'stopped'; entry.stopWhy = gate.why; }
    if (gate && gate.ok) {
      const r = await sendToProvider({ channel, channelId, reason, note: note || (body.auto ? 'Reported automatically after repeated buffering' : ''), device: entry.device, user: me.Name, group: entry.group, time: new Date().toISOString() });
      entry.forwarded = r.ok ? 'sent' : 'failed';
      if (r.ok && r.rcName) { entry.rcName = r.rcName; entry.rcId = r.rcId || 0; }
      entry.providerStatus = r.status;
      if (!r.ok) log('Report to the provider failed:', r.status || '', r.text.slice(0, 120));
    }
    store.reports = [entry, ...(store.reports || [])].slice(0, 1000);
    saveStore();
    return send(res, 200, { ok: true, checking: !!(entry.check && entry.check.state === 'queued') });
  }

  // The message on a broken channel (guard 1.102.0): the channels with one up now, and those that came back in the last 15 minutes
  // (for "NBC 4 is working again"). The apps ask every minute while Live TV plays, and when the guide opens.
  if (url.pathname === '/live-notices' && req.method === 'GET') {
    const me = await userOfToken(token, url.searchParams.get('userId'));
    if (!me) return send(res, 401, { error: 'Not signed in' });
    const now = Date.now(), on = noticesOn();
    return send(res, 200, { on, notices: on ? activeNotices().map(noticePublic) : [],
      cleared: on ? chanNotices().filter((n) => n.clearedAt && n.clearedWhy === 'plays' && now - n.clearedAt < 15 * 60000).map((n) => ({ key: n.key, channel: n.channel, at: n.clearedAt })) : [], at: now });
  }
  // "Is it just me?": how many other people reported this channel in the last hour (counts only, no names).
  if (url.pathname === '/channel-status' && req.method === 'GET') {
    const me = await userOfToken(token, url.searchParams.get('userId'));
    if (!me) return send(res, 401, { error: 'Not signed in' });
    const channel = String(url.searchParams.get('channel') || '').slice(0, 120).trim().toLowerCase();
    if (!channel) return send(res, 400, { error: 'channel is needed' });
    const since = Date.now() - 3600000, others = new Set();
    let last = 0;
    for (const x of store.reports || []) {
      if (x.at < since || String(x.channel).toLowerCase() !== channel || x.user === me.Name) continue;
      others.add(x.user); last = Math.max(last, x.at);
    }
    return send(res, 200, { others: others.size, lastMinutes: last ? Math.round((Date.now() - last) / 60000) : null, windowMinutes: 60 });
  }

  // The Status page for customers: whether the server answers, what the channel reports say about Live TV, the sports feed,
  // the last 24 hours and the recent outages, plus a message from the admin. Counts only; no names.
  if (url.pathname === '/service-status' && req.method === 'GET') {
    const me = await userOfToken(token, url.searchParams.get('userId'));
    const now = Date.now(), recent = now - 15 * 60000;
    const stale = now - embyReach.at > Math.max(180000, cfg.intervalSeconds * 3000);
    const online = !!embyReach.at && embyReach.ok && !stale;
    // While the server is down nobody can be signed-in-checked (that needs the server), and that is exactly when the page is
    // needed: answer with the outage only (nothing about channels or other viewers).
    if (!me && online) return send(res, 401, { error: 'Not signed in' });
    if (!me) {
      return send(res, 200, { now, server: { online: false, checkedAt: embyReach.at || null }, limited: true, hours: statusHours(now),
        incidents: (store.incidents || []).slice(0, 5).map((x) => ({ title: x.title, start: x.start, end: x.end || null })),
        note: store.statusNote && store.statusNote.text ? { text: store.statusNote.text, at: store.statusNote.at } : null });
    }
    // Live TV: channels several different people reported in the last 15 minutes. Many channels at once means the provider.
    const per = new Map(), people = new Set();
    for (const x of store.reports || []) {
      if (x.at < recent || x.user === me.Name || x.reason === 'Wrong channel' || x.reason === 'Other') continue;
      const k = String(x.channel).toLowerCase();
      const r = per.get(k) || { name: x.channel, users: new Set() };
      r.users.add(x.user); per.set(k, r); people.add(x.user);
    }
    const bad = [...per.values()].filter((r) => r.users.size >= 2).map((r) => ({ name: r.name, reports: r.users.size })).sort((a, b) => b.reports - a.reports);
    const wide = per.size >= 3 && people.size >= 3;
    const live = { state: wide ? 'bad' : bad.length ? 'warn' : 'ok', reporters: people.size, channels: bad.slice(0, 5) };
    const sc = sportsCfg();
    const leagues = sc.leagues.map((k) => sportsState.leagues[k]).filter(Boolean);
    const okLeagues = leagues.filter((r) => r.ok);
    const newest = Math.max(0, ...okLeagues.map((r) => r.at || 0));
    const scores = { enabled: sc.enabled, state: !sc.enabled ? 'na' : okLeagues.length ? 'ok' : leagues.length ? 'bad' : 'na', ageSeconds: newest ? Math.round((now - newest) / 1000) : null };
    const hours = statusHours(now);
    const incidents = (store.incidents || []).slice(0, 5).map((x) => ({ title: x.title, start: x.start, end: x.end || null }));
    const note = store.statusNote && store.statusNote.text ? { text: store.statusNote.text, at: store.statusNote.at } : null;
    return send(res, 200, { now, server: { online, checkedAt: embyReach.at || null }, live, scores, hours, incidents, note });
  }

  // A signed-in customer's own plan: how many devices at once, how many in use, when access ends, and the state of
  // an extension request. About themselves only; nothing about anyone else.
  if (url.pathname === '/account' && req.method === 'GET') {
    const me = await userOfToken(token, url.searchParams.get('userId'));
    if (!me) return send(res, 401, { error: 'Not signed in' });
    if (me.Policy?.IsAdministrator) { const ar = store.users[me.Id]; return send(res, 200, { admin: true, name: me.Name, radio: radioCfg().enabled, categories: ar && ar.catsCustom && Array.isArray(ar.categories) ? ar.categories : null }); } // an administrator sees every category unless one was chosen for them (guard 1.75.0); // an administrator always sees their own library; the provider's titles are for customers
    const rec = store.users[me.Id];
    const devices = activeByUser(await sessionsShared()).get(me.Id);
    const mine = (store.extensions || []).filter((x) => x.userId === me.Id);
    const latest = mine[0] || null;
    const expires = rec?.expires || null;
    return send(res, 200, {
      name: me.Name, limit: limitOf(me.Id), activeDevices: devices ? devices.size : 0,
      expires, expired: isExpired(rec), daysLeft: expires ? daysUntil(expires) : null, disabled: !!me.Policy?.IsDisabled,
      plan: rec?.plan ? { name: rec.plan.name, connections: rec.plan.connections, length: rec.plan.length, unit: rec.plan.unit } : null,
      categories: rec?.categories || null, // the Live TV categories this account may see (null: all of them)
      noRequests: requestsBlocked(me.Id), // a reseller's customer has no movie and show Requests page (guard 1.78.0)
      vod: !!rec?.vod || !!resellerOfUser(me.Id), // the provider's movies and TV shows (resellers always have it)
      live: !(rec?.noLive || rec?.noLiveRes), // Live TV is on unless the administrator, or the customer's reseller, switched it off (guard 1.61.0, 1.62.0)
      radio: radioCfg().enabled && !(rec?.noRadio || rec?.noRadioRes), // Radio likewise (guard 1.63.0)
      mod: !!rec?.mod && !me.Policy?.IsAdministrator, // a moderator (guard 1.27.0)
      support: rec && rec.reseller ? supportOfReseller(rec.reseller) : null, // the reseller's contact details for Help (guard 1.33.0)
      pay: rec && rec.reseller ? payOf(resellerList()[rec.reseller]) : null, // how to pay the reseller (guard 1.54.0)
      brand: rec && rec.reseller && optOf(resellerList()[rec.reseller], 'branding') && (resellerList()[rec.reseller].brand || {}).name ? resellerList()[rec.reseller].brand : null, // the reseller's name and welcome text (guard 1.56.0)
      paused: rec && rec.hold && rec.holdUntil ? rec.holdUntil : null,
      bundles: rec && rec.reseller ? bundlesFor(resellerList()[rec.reseller]) : [], // the reseller's multi-month offers (guard 1.54.0)
      adult: !!rec?.adult, adultReset: rec?.adultReset || 0, // the adult Live TV categories switch (guard 1.23.0); adultReset changes whenever it is switched, which also clears the account's PIN
      request: publicRequest(latest),
      canRequest: !!expires && !(latest && latest.status === 'pending')
        && mine.filter((x) => Date.now() - x.at < 30 * 86400000).length < MAX_REQUESTS_PER_MONTH,
    });
  }
  // A customer's own devices (guard 1.47.0, for the website account page): which devices are signed in, and signing one out.
  if ((url.pathname === '/account/devices' && req.method === 'GET') || (url.pathname === '/account/devices/remove' && req.method === 'POST')) {
    const me = await userOfToken(token, url.searchParams.get('userId'));
    if (!me) return send(res, 401, { error: 'Not signed in' });
    if (overLimit('acct-dev', me.Id, 60, 3600000)) return send(res, 429, { error: 'Too many tries. Please wait a while and try again.' });
    let list = [];
    // Emby's device list can be slow or refuse the per-user question on a server with many devices, so a second way is tried (the whole
    // list, then picked through) and the reason is written to the log instead of being thrown away (guard 1.60.1).
    const mine = (d) => ((d && d.Items) || []).filter((x) => x.Id !== 'aurora-guard' && (!x.LastUserId || x.LastUserId === me.Id));
    try { list = mine(await emby('GET', '/Devices', { query: { UserId: me.Id } })); }
    catch (e1) {
      log('The device list for', me.Name, 'failed (', e1.message, '); trying the whole list');
      try { list = mine(await emby('GET', '/Devices')); }
      catch (e2) {
        log('The whole device list failed too:', e2.message);
        if (req.method === 'GET') {
          // Last resort for looking: the devices that are signed in right now come from the sessions.
          try {
            const seen = new Map();
            for (const x of (await sessionsShared()) || []) if (x.UserId === me.Id && x.DeviceId && x.DeviceId !== 'aurora-guard' && !seen.has(x.DeviceId)) seen.set(x.DeviceId, { Id: x.DeviceId, Name: x.DeviceName, AppName: x.Client, DateLastActivity: x.LastActivityDate });
            list = [...seen.values()];
          } catch (e3) { return send(res, 502, { error: "Aurora could not read the device list just now. Please try again in a minute." }); }
        } else return send(res, 502, { error: "Aurora could not read the device list just now. Please try again in a minute." });
      }
    }
    if (req.method === 'GET') {
      const live = activeByUser(await sessionsShared()).get(me.Id);
      return send(res, 200, { devices: list.map((x) => ({ id: x.Id, name: x.Name || 'Device', app: x.AppName || '', last: x.DateLastActivity || '', active: !!(live && live.has(x.Id)) })).sort((a, b) => String(b.last).localeCompare(String(a.last))).slice(0, 30) });
    }
    let body;
    try { body = await readBody(req); } catch (e) { return send(res, 400, { error: e.message }); }
    const did = String(body.deviceId || '');
    const dev = list.find((x) => x.Id === did);
    if (!dev) return send(res, 404, { error: "That device isn't on your account." });
    const sessions = ((await emby('GET', '/Sessions')) || []).filter((x) => x.DeviceId === did && x.UserId === me.Id).map((x) => x.Id);
    try { await signOutDevice({ Id: me.Id, Name: me.Name }, { name: dev.Name || 'Device', client: dev.AppName || '', deviceId: did, sessions }, 'Signed out from your account page'); } catch (e) { return send(res, 502, { error: 'Could not sign it out: ' + e.message }); }
    recordAudit(me.Name, `Signed out their device ${dev.Name || did} from the account page`); saveStore();
    return send(res, 200, { ok: true });
  }
  // A customer changes their own password (guard 1.48.0, for the website account page). The current password is checked first.
  if (url.pathname === '/account/password' && req.method === 'POST') {
    const me = await userOfToken(token, url.searchParams.get('userId'));
    if (!me) return send(res, 401, { error: 'Not signed in' });
    let body;
    try { body = await readBody(req); } catch (e) { return send(res, 400, { error: e.message }); }
    if (overLimit('acct-pw', me.Id, 8, 3600000) || overLimit('acct-pw-ip', ip, 30, 3600000)) return send(res, 429, { error: 'Too many tries. Please wait a while and try again.' });
    const current = String(body.current || ''), next = String(body.next || '');
    if (!current) return send(res, 400, { error: 'Type your current password.' });
    if (next.length < 8 || next.length > 64) return send(res, 400, { error: 'Your new password needs 8 to 64 characters.' });
    if (next === current) return send(res, 400, { error: 'Pick a password that is different from the current one.' });
    const lockedPw = acctLockedMinutes(me.Name);
    if (lockedPw) return send(res, 429, { error: lockMsg(lockedPw) });
    let check;
    try { check = await emby('POST', '/Users/AuthenticateByName', { body: { Username: me.Name, Pw: current } }); } catch (e) { if (e.status === 401 || e.status === 400 || e.status === 403) acctFail(me.Name); return send(res, e.status === 401 || e.status === 400 || e.status === 403 ? 403 : 502, { error: e.status === 401 || e.status === 400 || e.status === 403 ? 'That is not your current password.' : "Can't reach the Aurora server right now." }); }
    if (check && check.AccessToken) emby('POST', '/Sessions/Logout', { token: check.AccessToken }).catch(() => {}); // don't leave a session behind for the check
    try {
      await emby('POST', `/Users/${me.Id}/Password`, { body: { Id: me.Id, ResetPassword: true } });
      await emby('POST', `/Users/${me.Id}/Password`, { body: { Id: me.Id, CurrentPw: '', NewPw: next } });
    } catch (e) { log('Password change failed for', me.Name, '-', e.message); return send(res, 502, { error: 'Could not change the password. Please try again in a moment.' }); }
    recordAudit(me.Name, 'Changed their own password from the account page'); saveStore();
    return send(res, 200, { ok: true });
  }
  // The plans a customer can ask for (active ones only; name, price, length, connections).
  // Sports (signed-in customers read; counts and names only): scores, a league's teams, and the admin's name aliases.
  if (url.pathname === '/sports/games' && req.method === 'GET') {
    const me = await userOfToken(token, url.searchParams.get('userId'));
    if (!me) return send(res, 401, { error: 'Not signed in' });
    const c = sportsCfg();
    return send(res, 200, { enabled: c.enabled, provider: 'espn', updated: sportsState.updated ? new Date(sportsState.updated).toISOString() : null, leagues: c.leagues, games: c.enabled ? sportsGames() : [] });
  }
  if (url.pathname === '/sports/teams' && req.method === 'GET') {
    const me = await userOfToken(token, url.searchParams.get('userId'));
    if (!me) return send(res, 401, { error: 'Not signed in' });
    const key = String(url.searchParams.get('league') || '');
    if (!SPORTS_LEAGUES[key]) return send(res, 404, { error: 'No such league' });
    try { return send(res, 200, { league: key, name: SPORTS_LEAGUES[key].name, group: SPORTS_LEAGUES[key].group, teams: await sportsTeams(key) }); } catch (e) { return send(res, 502, { error: `Can't load the teams: ${e.message}` }); }
  }
  if (url.pathname === '/sports/day' && req.method === 'GET') {
    const me = await userOfToken(token, url.searchParams.get('userId'));
    if (!me) return send(res, 401, { error: 'Not signed in' });
    const d = String(url.searchParams.get('date') || '');
    if (!/^20\d{6}$/.test(d)) return send(res, 400, { error: 'Give the date as YYYYMMDD' });
    const diff = (Date.UTC(+d.slice(0, 4), +d.slice(4, 6) - 1, +d.slice(6, 8)) - Date.now()) / 86400000;
    if (diff < -2 || diff > 10) return send(res, 400, { error: 'That day is out of range' });
    const c = sportsCfg();
    if (!c.enabled) return send(res, 200, { enabled: false, games: [] });
    try { return send(res, 200, { enabled: true, date: d, games: await sportsDay(d) }); } catch (e) { return send(res, 502, { error: `Can't load that day: ${e.message}` }); }
  }
  if (url.pathname === '/sports/starts' && req.method === 'GET') {
    const me = await userOfToken(token, url.searchParams.get('userId'));
    if (!me) return send(res, 401, { error: 'Not signed in' });
    const f = String(url.searchParams.get('from') || ''), n = Math.max(1, Math.min(8, Number(url.searchParams.get('days')) || 7));
    if (!/^20\d{6}$/.test(f)) return send(res, 400, { error: 'Give the date as YYYYMMDD' });
    const diff = (Date.UTC(+f.slice(0, 4), +f.slice(4, 6) - 1, +f.slice(6, 8)) - Date.now()) / 86400000;
    if (diff < -2 || diff > 3) return send(res, 400, { error: 'That start day is out of range' });
    if (!sportsCfg().enabled) return send(res, 200, { enabled: false, starts: [] });
    try { return send(res, 200, { enabled: true, starts: await shared('starts:' + f + ':' + n, () => sportsStartsLoad(f, n)) }); } catch (e) { return send(res, 502, { error: `Can't load the schedule: ${e.message}` }); }
  }
  if (url.pathname === '/sports/game' && req.method === 'GET') {
    const me = await userOfToken(token, url.searchParams.get('userId'));
    if (!me) return send(res, 401, { error: 'Not signed in' });
    const key = String(url.searchParams.get('league') || ''), id = String(url.searchParams.get('id') || '');
    if (!SPORTS_LEAGUES[key] || !/^[\w-]{1,24}$/.test(id)) return send(res, 400, { error: 'Unknown game' });
    if (!sportsCfg().enabled) return send(res, 200, { stats: [], plays: [] });
    try { return send(res, 200, await sportsGame(key, id)); } catch (e) { return send(res, 502, { error: `Can't load the game: ${e.message}` }); }
  }
  if (url.pathname === '/sports/standings' && req.method === 'GET') {
    const me = await userOfToken(token, url.searchParams.get('userId'));
    if (!me) return send(res, 401, { error: 'Not signed in' });
    const key = String(url.searchParams.get('league') || '');
    if (!SPORTS_LEAGUES[key]) return send(res, 404, { error: 'No such league' });
    if (!sportsCfg().enabled) return send(res, 200, { league: key, groups: [] });
    try { return send(res, 200, await sportsStandings(key)); } catch (e) { return send(res, 502, { error: `Can't load the standings: ${e.message}` }); }
  }
  if (url.pathname === '/sports/aliases' && req.method === 'GET') {
    const me = await userOfToken(token, url.searchParams.get('userId'));
    if (!me) return send(res, 401, { error: 'Not signed in' });
    return send(res, 200, { aliases: sportsCfg().aliases });
  }
  // ----- The Aurora website (no sign-in): what to show, discount code check, free-trial sign-up, admin sign-in -----
  if (url.pathname === '/site/info' && req.method === 'GET') {
    return send(res, 200, { signupEnabled: !!cfg.signupEnabled, trialDays: cfg.signupTrialDays, trialConnections: cfg.signupTrialConnections, referralDays: cfg.referralDays > 0 ? cfg.referralDays : 0,
      plans: (store.plans || []).filter((x) => x.active).map((x) => ({ id: x.id, name: x.name, price: x.price, length: x.length, unit: x.unit, connections: x.connections })) });
  }
  // Customer survey (guard 1.37.0): the website's /survey/ page posts here. No sign-in; limited per internet address and kept small.
  // Reseller applications (guard 1.73.0): the public "become a reseller" page sends them here; the owner reads them in Admin, Inbox.
  if (url.pathname === '/reseller-apply' && req.method === 'POST') {
    let body;
    try { body = await readBody(req); } catch (e) { return send(res, 400, { error: e.message }); }
    if (body.website) return send(res, 200, { ok: true }); // hidden field only a robot fills in: pretend it worked
    const name = cleanText(body.name, 60), email = String(body.email || '').trim().toLowerCase();
    if (name.length < 2) return send(res, 400, { error: 'Enter your name.' });
    if (!emailOk(email)) return send(res, 400, { error: 'Enter a valid email address.' });
    if (body.agree !== true) return send(res, 400, { error: 'Please agree to the reseller rules.' });
    if (overLimit('rapply', ip, 5, 86400000)) return send(res, 429, { error: 'Thank you. We already have your application from this connection today.' }); // counted only once the application is valid, so a typo does not use one up
    const pick = (v, list) => (list.includes(String(v)) ? String(v) : '');
    const rec = { name, business: cleanText(body.business, 80), email, phone: cleanText(body.phone, 30), credits: pick(body.credits, ['2', '10', '20', '50', '100', 'More than 100']),
      customers: pick(body.customers, ['1 to 10', '10 to 50', '50 or more']), note: cleanText(body.note, 600) };
    const list = store.resellerApps || (store.resellerApps = []), same = list.find((a) => a.email === email && a.status === 'new');
    if (same) Object.assign(same, rec); // the same person applying again updates their application, it does not add another
    else { list.unshift({ id: crypto.randomBytes(5).toString('hex'), at: Date.now(), status: 'new', ...rec }); store.resellerApps = list.slice(0, 300); queueAlert(`New reseller application: ${name}`); }
    recordAudit('Website', `Reseller application from ${name}`); saveStore();
    return send(res, 200, { ok: true });
  }
  if (url.pathname === '/survey' && req.method === 'POST') {
    let body;
    try { body = await readBody(req); } catch (e) { return send(res, 400, { error: e.message }); }
    if (body.website) return send(res, 200, { ok: true }); // hidden field only a robot fills in: pretend it worked
    if (overLimit('survey', ip, 6, 86400000)) return send(res, 429, { error: 'Thank you. We already have your answers from this connection today.' });
    const raw = body.answers && typeof body.answers === 'object' ? body.answers : {}, answers = {};
    for (const k of Object.keys(raw).slice(0, 30)) {
      if (!/^q(?:[1-9]|[12]\d|30)$/.test(k)) continue;
      const v = raw[k];
      if (typeof v === 'number' && Number.isFinite(v)) answers[k] = Math.max(0, Math.min(10, Math.round(v)));
      else if (typeof v === 'string' && v.trim()) answers[k] = v.replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, 1000);
    }
    if (!Object.keys(answers).length) return send(res, 400, { error: 'Please answer at least one question.' });
    const clip = (v, n) => String(v || '').replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, n);
    const who = clip(body.user, 60);
    if (!who) return send(res, 400, { error: 'Please enter your Aurora username first.' });
    store.surveys = [{ id: crypto.randomBytes(5).toString('hex'), at: Date.now(), user: who, answers, reseller: clip(body.reseller, 60), contact: clip(body.contact, 120) }, ...(store.surveys || []).filter((x) => String(x.user || '').toLowerCase() !== who.toLowerCase())].slice(0, 3000); // sending again replaces that person's earlier answers
    saveStore();
    return send(res, 200, { ok: true });
  }
  // Feature requests (guard 1.39.0): the website's /requests/ page posts here. No sign-in; limited per internet address and kept small.
  if (url.pathname === '/feature-request' && req.method === 'POST') {
    let body;
    try { body = await readBody(req); } catch (e) { return send(res, 400, { error: e.message }); }
    if (body.website) return send(res, 200, { ok: true }); // hidden field only a robot fills in: pretend it worked
    if (overLimit('featreq', ip, 5, 86400000)) return send(res, 429, { error: 'You have sent a few already today. Please try again tomorrow.' });
    const clip = (v, n) => String(v || '').replace(/[\u0000-\u0009\u000b-\u001f]/g, ' ').trim().slice(0, n);
    const user = clip(body.user, 60), title = clip(body.title, 100).replace(/\s+/g, ' '), details = clip(body.details, 1500);
    const kind = ['feature', 'channel', 'problem', 'other'].includes(body.kind) ? body.kind : 'feature';
    const device = clip(body.device, 60);
    if (!user) return send(res, 400, { error: 'Please enter your Aurora username.' });
    if (title.length < 4) return send(res, 400, { error: 'Please give your request a short title.' });
    if (!Array.isArray(store.featureRequests)) store.featureRequests = [];
    store.featureRequests = [{ id: crypto.randomBytes(5).toString('hex'), at: Date.now(), user, kind, title, details, device, status: 'new' }, ...store.featureRequests].slice(0, 1000);
    saveStore();
    try { sendAlert('Aurora: new feature request', `${user}: ${title}`, false); } catch { /* alerts are optional */ }
    return send(res, 200, { ok: true });
  }
  if (url.pathname === '/discount/check' && req.method === 'GET') {
    if (overLimit('dcheck', ip, 30, 3600000)) return send(res, 429, { error: 'Too many tries. Please wait a while and try again.' });
    const d = findDiscount(url.searchParams.get('code')), problem = discountProblem(d);
    if (problem) return send(res, 200, { valid: false, message: problem });
    return send(res, 200, { valid: true, type: d.type, value: d.value, label: discountLabel(d), planIds: d.planIds || [] });
  }
  // Sign-in for the website: the person's Emby username and password. /admin-login only lets administrators in; /site-login lets anyone in and
  // says whether they are an administrator or a reseller (the reseller page uses it).
  if ((url.pathname === '/admin-login' || url.pathname === '/site-login') && req.method === 'POST') {
    const login = await embyLoginFor(req, ip);
    if (login.error) return send(res, login.status, { error: login.error });
    const u = login.r.User;
    if (url.pathname === '/admin-login') {
      if (!u.Policy?.IsAdministrator) { noteFailure(ip); emby('POST', '/Sessions/Logout', { token: login.r.AccessToken }).catch(() => {}); /* don't leave a session behind for a non-admin */ return send(res, 403, { error: "This account isn't an Aurora administrator. Sign in with your administrator account (the one that shows the Admin menu in the app). If it should be one, open the server dashboard, go to Users, open the account and turn on 'Allow this user to manage the server'." }); }
      return send(res, 200, { token: login.r.AccessToken, userId: u.Id, name: u.Name });
    }
    return send(res, 200, { token: login.r.AccessToken, userId: u.Id, name: u.Name, admin: !!u.Policy?.IsAdministrator, reseller: !!resellerOfUser(u.Id) || !!(staffOfUser(u.Id) && optOf(staffOfUser(u.Id).reseller, 'staff')), mod: !u.Policy?.IsAdministrator && !!(store.users[u.Id] && store.users[u.Id].mod) });
  }
  if (url.pathname === '/signup' && req.method === 'POST') {
    let body;
    try { body = await readBody(req); } catch (e) { return send(res, 400, { error: e.message }); }
    if (!cfg.signupEnabled) return send(res, 403, { error: 'Sign-ups are closed right now. Please try again later.' });
    if (body.website) return send(res, 400, { error: 'Something went wrong. Please try again.' }); // hidden field only a robot fills in
    const username = cleanUserName(body.username), email = String(body.email || '').trim().toLowerCase(), password = String(body.password || '');
    if (!username) return send(res, 400, { error: 'Pick a username of 3 to 32 letters, numbers, dots, dashes or underscores.' });
    if (!emailOk(email)) return send(res, 400, { error: 'Enter a valid email address.' });
    if (password.length < 8 || password.length > 64) return send(res, 400, { error: 'Your password needs 8 to 64 characters.' });
    if (body.agree !== true) return send(res, 400, { error: 'Please agree to not share your login.' });
    return serialSignup(async () => {
      const day = localDay(new Date());
      if (overLimit('signup-try', ip, 40, 3600000)) return send(res, 429, { error: 'Too many tries. Please wait a while and try again.' });
      const made = smallLimit.get('signup|' + ip); // accounts made from this address today (counted only when one is really made)
      if (made && Date.now() - made.since <= 86400000 && made.n >= cfg.signupPerIpPerDay) return send(res, 429, { error: 'Too many accounts were made from this connection today. Please try again tomorrow.' });
      if ((store.signups || []).filter((x) => x.day === day).length >= cfg.signupMaxPerDay) {
        if (store.signupFullDay !== day) { store.signupFullDay = day; sendAlert('Aurora: sign-ups full for today', `${cfg.signupMaxPerDay} accounts were made from the website today, so new sign-ups are paused until tomorrow.`, false); }
        return send(res, 429, { error: 'Sign-ups are full for today. Please try again tomorrow.' });
      }
      if (Object.values(store.users).some((u) => (u.contact?.email || '').toLowerCase() === email) || (store.signups || []).some((x) => x.email === email && Object.values(store.users).some((u) => u.name === x.user))) return send(res, 409, { error: 'That email already has an account.' });
      // Codes are checked before the account is made, so a wrong code never leaves a half-made account behind.
      let dc = null, refId = null;
      if (String(body.discount || '').trim()) { dc = findDiscount(body.discount); const pr = discountProblem(dc); if (pr) return send(res, 400, { error: pr }); }
      if (String(body.referral || '').trim()) {
        if (!(cfg.referralDays > 0)) return send(res, 400, { error: 'Referral codes are not being used right now.' });
        const rc = String(body.referral).trim().toUpperCase();
        refId = Object.keys(store.users).find((id) => store.users[id].refCode === rc);
        if (!refId) return send(res, 400, { error: 'That referral code was not found.' });
        // A friend must be a real customer: free trials can't feed each other, and nobody refers their own email.
        if (store.users[refId].trial) return send(res, 400, { error: 'That referral code can only be used once your friend has a paid plan.' });
        if ((store.users[refId].contact?.email || '').toLowerCase() === email) return send(res, 400, { error: 'You cannot use your own referral code.' });
        const yearAgo = Date.now() - 365 * 86400000;
        if (Object.values(store.users).filter((u) => u.referredBy === refId && (u.referredAt || 0) > yearAgo).length >= cfg.referralMaxPerYear) return send(res, 400, { error: 'That referral code has reached its limit.' });
      }
      let existing;
      try { existing = await emby('GET', '/Users'); } catch (e) { return send(res, 502, { error: 'Sign-up is not available right now. Please try again in a few minutes.' }); }
      if ((existing || []).some((u) => String(u.Name).toLowerCase() === username.toLowerCase())) return send(res, 409, { error: 'That username is taken. Try another.' });
      let user;
      try { user = await newEmbyAccount(username, password); } catch (e) { log('Website sign-up could not make the account:', e.message); return send(res, 502, { error: 'Could not make your account. Please try again in a few minutes.' }); }
      if (made && Date.now() - made.since <= 86400000) made.n++; else smallLimit.set('signup|' + ip, { n: 1, since: Date.now() });
      const days = cfg.signupTrialDays, conns = cfg.signupTrialConnections;
      const rec = store.users[user.Id] = { limit: conns, expires: addDays(day, days), categories: null, name: username, updated: Date.now(), trial: true, created: Date.now(), site: true, contact: { full: '', email, phone: '', note: 'Website sign-up' },
        plan: { id: 'trial', name: 'Free trial', price: 0, connections: conns, length: days, unit: 'day', categories: null, since: day } };
      if (dc) { dc.used = (dc.used || 0) + 1; rec.discount = { code: dc.code, type: dc.type, value: dc.value, planIds: dc.planIds || [], at: Date.now() }; }
      let gave = 0;
      if (refId) { rec.referredBy = refId; rec.referredAt = Date.now(); if (giveDays(user.Id, cfg.referralDays, 'referral code')) gave = cfg.referralDays; giveDays(refId, cfg.referralDays, `referral: ${username} joined`); }
      store.signups = [{ at: Date.now(), day, email, user: username, discount: dc ? dc.code : '', referral: !!refId }, ...(store.signups || [])].slice(0, 2000);
      recordAudit('Website', `Sign-up: ${username}${dc ? `, code ${dc.code}` : ''}${refId ? ', referral' : ''}`);
      try { saveStore(); } catch (e) { log('Could not save after a website sign-up:', e.message); }
      queueAlert(`New website sign-up: ${username}${dc ? ` (code ${dc.code})` : ''}`);
      log('Website sign-up:', username);
      copyAppDefaults(user.Id).catch(() => {});
      try { await enforce(user.Id); if (refId) await enforce(refId); } catch (e) { log('Applying', username, 'failed:', e.message); }
      return send(res, 200, { ok: true, username, days: days + gave, expires: rec.expires, connections: conns, discount: dc ? discountLabel(dc) : '' });
    });
  }
  // Update control (guard 1.83.0): which app build customers are offered. Public, so the apps can ask before they check GitHub.
  if (url.pathname === '/release' && req.method === 'GET') {
    if (overLimit('release-info', ip, 900, 3600000)) return send(res, 429, { error: 'Too many tries.' });
    return send(res, 200, releasePublic(url.searchParams.get('app')));
  }
  // A reseller's free-trial link (guard 1.50.0). Public, so it is limited: the reseller's own daily trials, a few per internet address, one per email.
  // Gift links, the public side (guard 1.91.0): what the envelope page shows, and claiming.
  if (url.pathname === '/gift' && req.method === 'GET') {
    if (overLimit('gift-info', ip, 60, 3600000)) return send(res, 429, { error: 'Too many tries. Please wait a while and try again.' });
    const g = giftFind(url.searchParams.get('code'));
    if (!g) return send(res, 200, { state: 'none' });
    const st = giftState(g);
    return send(res, 200, st === 'ready' ? { state: st, to: g.to, from: g.from, note: g.note, look: g.look, credits: g.credits } : { state: st, look: g.look });
  }
  if (url.pathname === '/gift/claim' && req.method === 'POST') {
    if (overLimit('gift-claim', ip, 12, 3600000)) return send(res, 429, { error: 'Too many tries. Please wait an hour and try again.' });
    let body;
    try { body = await readBody(req); } catch (e) { return send(res, 400, { error: e.message }); }
    const g = giftFind(body.code);
    if (!g) return send(res, 404, { error: 'This gift link is not valid.' });
    const out = giftClaim(g, body.username, ip);
    return send(res, out.status, out.ok ? { ok: true, credits: out.credits } : { error: out.error, state: out.state });
  }
  if (url.pathname === '/brand/info' && req.method === 'GET') {
    if (overLimit('brand-info', ip, 120, 3600000)) return send(res, 429, { error: 'Too many tries. Please wait a while and try again.' });
    const r = brandResellerByCode(url.searchParams.get('code'));
    if (!r) return send(res, 200, { valid: false });
    const sup = supportOfReseller(r.id) || {}, branded = optOf(r, 'branding') && r.brand && r.brand.name;
    return send(res, 200, { valid: true, color: branded ? goodColor(r.brand.color) : '', logo: branded ? goodLogo(r.brand.logo) : '', checkout: checkoutLive(r) && checkoutPlans(r).length > 0 && checkoutMethods(r).length > 0, name: branded ? r.brand.name : (sup.name || r.name), welcome: branded && r.brand.welcome ? r.brand.welcome : '',
      support: { name: sup.name || '', whatsapp: sup.whatsapp || '', phone: sup.phone || '', email: sup.email || '', note: sup.note || '' } });
  }
  if (url.pathname === '/trial/info' && req.method === 'GET') {
    if (overLimit('trial-info', ip, 60, 3600000)) return send(res, 429, { error: 'Too many tries. Please wait a while and try again.' });
    const r = trialResellerByCode(url.searchParams.get('code'));
    if (!r) return send(res, 200, { valid: false });
    return send(res, 200, { valid: true, name: (optOf(r, 'branding') && r.brand && r.brand.name) || (r.support && r.support.name) || r.name, welcome: optOf(r, 'branding') && r.brand && r.brand.welcome ? r.brand.welcome : '', days: cfg.signupTrialDays, connections: cfg.signupTrialConnections, open: trialsTodayOf(r) < trialCapOf(r) && !trialsPaused(r), paused: trialsPaused(r) });
  }
  if (url.pathname === '/trial' && req.method === 'POST') {
    let body;
    try { body = await readBody(req); } catch (e) { return send(res, 400, { error: e.message }); }
    if (body.website) return send(res, 400, { error: 'Something went wrong. Please try again.' }); // hidden field only a robot fills in
    if (overLimit('trial-try', ip, 20, 3600000)) return send(res, 429, { error: 'Too many tries. Please wait a while and try again.' });
    const r = trialResellerByCode(body.code);
    if (!r) return send(res, 404, { error: 'This trial link is not active. Ask the person who sent it for a new one.' });
    const username = cleanUserName(body.username), email = String(body.email || '').trim().toLowerCase(), password = String(body.password || '');
    if (!username) return send(res, 400, { error: 'Pick a username of 3 to 32 letters, numbers, dots, dashes or underscores.' });
    if (!emailOk(email)) return send(res, 400, { error: 'Enter a valid email address.' });
    if (password.length < 8 || password.length > 64) return send(res, 400, { error: 'Your password needs 8 to 64 characters.' });
    if (body.agree !== true) return send(res, 400, { error: 'Please agree to not share your login.' });
    return serialSignup(async () => {
      if (trialsPaused(r)) return send(res, 403, { error: 'This trial link is paused right now. Please ask the person who sent it to you.' });
      if (trialsTodayOf(r) >= trialCapOf(r)) return send(res, 429, { error: 'This trial link is full for today. Please try again tomorrow.' });
      const made = smallLimit.get('trialip|' + ip);
      if (made && Date.now() - made.since <= 86400000 && made.n >= cfg.resellerTrialLinkPerIpPerDay) return send(res, 429, { error: 'Too many trials were started from this connection today. Please try again tomorrow.' });
      if (Object.values(store.users).some((u) => (u.contact?.email || '').toLowerCase() === email)) return send(res, 409, { error: 'That email address already has an account.' });
      let existing;
      try { existing = await emby('GET', '/Users'); } catch (e) { return send(res, 502, { error: 'Sign-up is not available right now. Please try again in a few minutes.' }); }
      if ((existing || []).some((u) => String(u.Name).toLowerCase() === username.toLowerCase())) return send(res, 409, { error: 'That username is taken. Try another.' });
      let user;
      try { user = await newEmbyAccount(username, password); } catch (e) { log('Trial link could not make the account:', e.message); return send(res, 502, { error: 'Could not make your account. Please try again in a few minutes.' }); }
      if (made && Date.now() - made.since <= 86400000) made.n++; else smallLimit.set('trialip|' + ip, { n: 1, since: Date.now() });
      const day = localDay(new Date()), days = cfg.signupTrialDays, conns = cfg.signupTrialConnections;
      store.users[user.Id] = { limit: conns, expires: addDays(day, days), categories: null, name: username, updated: Date.now(), trial: true, created: Date.now(), site: true, reseller: r.id, trialLink: true,
        contact: { full: '', email, phone: '', note: 'Trial link' }, plan: { id: 'trial', name: 'Free trial', price: 0, connections: conns, length: days, unit: 'day', categories: null, since: day } };
      { const tc = await trialCategoriesFor(r); if (tc) store.users[user.Id].categories = tc; }
      r.trialLink.made = (r.trialLink.made || 0) + 1;
      recordAudit('Website', `Trial link of ${r.name}: ${username}`);
      try { saveStore(); } catch (e) { log('Could not save after a trial link sign-up:', e.message); }
      queueAlert(`New trial from ${r.name}'s link: ${username}`);
      copyAppDefaults(user.Id).catch(() => {});
      try { await enforce(user.Id); } catch (e) { log('Applying', username, 'failed:', e.message); }
      return send(res, 200, { ok: true, username, days, expires: store.users[user.Id].expires, connections: conns });
    });
  }
  // ===== Paying on the account page (guard 1.77.0) =====
  // Who is paying whom: the reseller of a customer page code (new customers), or of the signed-in customer (returning ones).
  const checkoutParty = async (code, userId) => {
    if (userId) { const me = await userOfToken(token, userId); if (!me) return { status: 401 }; const rec = store.users[me.Id], r = rec && rec.reseller ? resellerList()[rec.reseller] : null; return { me, rec, r }; }
    return { r: brandResellerByCode(code) };
  };
  if (url.pathname === '/checkout/info' && req.method === 'GET') {
    if (overLimit('checkout-info', ip, 200, 3600000)) return send(res, 429, { error: 'Too many tries. Please wait a while and try again.' });
    const who = await checkoutParty(url.searchParams.get('code'), url.searchParams.get('userId'));
    if (who.status) return send(res, who.status, { error: 'Not signed in' });
    const r = who.r;
    if (!r || !checkoutLive(r)) return send(res, 200, { valid: false });
    const plans = checkoutPlans(r), methods = checkoutMethods(r);
    if (!plans.length || !methods.length) return send(res, 200, { valid: false });
    return send(res, 200, { valid: true, ...brandOfReseller(r), currency: cfg.checkoutCurrency, plans, methods, open: r.credits >= 1 });
  }
  if (url.pathname === '/checkout/order' && req.method === 'POST') {
    let body;
    try { body = await readBody(req); } catch (e) { return send(res, 400, { error: e.message }); }
    if (body.website) return send(res, 400, { error: 'Something went wrong. Please try again.' }); // hidden field only a robot fills in
    if (overLimit('checkout-order', ip, 15, 3600000)) return send(res, 429, { error: 'Too many tries. Please wait a while and try again.' });
    const code = String(body.code || '').trim().toUpperCase(), returning = !!body.userId;
    const who = await checkoutParty(code, returning ? String(body.userId) : '');
    if (who.status) return send(res, who.status, { error: 'Not signed in' });
    const r = who.r;
    if (!r || !checkoutLive(r)) return send(res, 404, { error: 'Paying here is not available. Ask the person who sent you this page.' });
    const plan = checkoutPlans(r).find((x) => x.id === String(body.planId || ''));
    if (!plan) return send(res, 400, { error: 'Choose one of the plans.' });
    const method = checkoutMethods(r).find((x) => x.id === String(body.method || ''));
    if (!method) return send(res, 400, { error: 'Choose how you want to pay.' });
    const full = (store.plans || []).find((p) => p.id === plan.id);
    if (r.credits < planCredits(full)) return send(res, 409, { error: 'This page cannot take new payments right now. Please contact the person who sent it.' });
    const make = (userId, name, email, newAccount) => {
      const o = { id: crypto.randomBytes(12).toString('hex'), reseller: r.id, userId, username: name, email, planId: plan.id, planName: plan.name, price: plan.price, currency: cfg.checkoutCurrency, method: method.id,
        status: 'created', at: Date.now(), newAccount };
      orderList().unshift(o); store.orders = store.orders.slice(0, 3000);
      return o;
    };
    const finish = async (o) => {
      if (method.id === 'paypal') {
        const pp = await paypalCreate(r, o, full, code);
        if (pp.error) { hlError('paypal-failed', String(pp.error).slice(0, 100)); o.status = 'failed'; o.message = pp.error; await dropUnpaidAccount(o); saveStore(); log('PayPal order for', r.name, 'failed:', pp.error); return send(res, 502, { error: 'PayPal could not be started right now. Please try again, or pick another way to pay.' }); }
        o.ppOrderId = pp.id; saveStore();
        return send(res, 200, { ok: true, orderId: o.id, approveUrl: pp.url });
      }
      o.status = 'waiting'; o.waitingAt = Date.now(); saveStore();
      notifyReseller(r, 'extension', 'Aurora: a customer says they paid', `${o.username} says they paid $${o.price} by ${method.name} for ${plan.name}.\nCheck your ${method.name} and approve it in your reseller panel (Settings, Paying on the account page).`, false);
      return send(res, 200, { ok: true, orderId: o.id, status: 'waiting' });
    };
    if (returning) {
      const { me, rec } = who;
      if (!rec || rec.reseller !== r.id) return send(res, 400, { error: 'This account is not with this reseller.' });
      if (me.Policy?.IsAdministrator) return send(res, 400, { error: 'Administrator accounts have no expiration.' });
      if (orderList().some((x) => x.userId === me.Id && (x.status === 'waiting' || x.status === 'paid'))) return send(res, 409, { error: 'You already have a payment waiting to be approved.' });
      return finish(make(me.Id, me.Name, (rec.contact && rec.contact.email) || '', false));
    }
    const username = cleanUserName(body.username), email = String(body.email || '').trim().toLowerCase(), password = String(body.password || '');
    if (!username) return send(res, 400, { error: 'Pick a username of 3 to 32 letters, numbers, dots, dashes or underscores.' });
    if (!emailOk(email)) return send(res, 400, { error: 'Enter a valid email address.' });
    if (password.length < 8 || password.length > 64) return send(res, 400, { error: 'Your password needs 8 to 64 characters.' });
    if (body.agree !== true) return send(res, 400, { error: 'Please agree to not share your login.' });
    return serialSignup(async () => {
      if (Object.values(store.users).some((u) => (u.contact?.email || '').toLowerCase() === email)) return send(res, 409, { error: 'That email address already has an account. Sign in and renew instead.' });
      let existing;
      try { existing = await emby('GET', '/Users'); } catch (e) { return send(res, 502, { error: 'Sign-up is not available right now. Please try again in a few minutes.' }); }
      if ((existing || []).some((u) => String(u.Name).toLowerCase() === username.toLowerCase())) return send(res, 409, { error: 'That username is taken. Try another.' });
      let user;
      try { user = await newEmbyAccount(username, password); } catch (e) { log('Checkout could not make the account:', e.message); return send(res, 502, { error: 'Could not make your account. Please try again in a few minutes.' }); }
      // Off until paid: the end date is yesterday, so the guard keeps it disabled.
      store.users[user.Id] = { limit: full.connections, expires: addDays(localDay(new Date()), -1), categories: full.categories ? [...full.categories] : null, name: username, updated: Date.now(), created: Date.now(), site: true, reseller: r.id, pendingPay: true,
        contact: { full: '', email, phone: '', note: 'Paid on the account page' } };
      try { await enforce(user.Id); } catch (e) { log('Applying', username, 'failed:', e.message); }
      return finish(make(user.Id, username, email, true));
    });
  }
  if (url.pathname === '/checkout/capture' && req.method === 'POST') {
    let body;
    try { body = await readBody(req); } catch (e) { return send(res, 400, { error: e.message }); }
    if (overLimit('checkout-capture', ip, 40, 3600000)) return send(res, 429, { error: 'Too many tries. Please wait a while and try again.' });
    const o = orderList().find((x) => x.id === String(body.orderId || ''));
    if (!o || o.method !== 'paypal') return send(res, 404, { error: 'That payment was not found.' });
    if (o.status === 'done' || o.status === 'paid' || o.status === 'denied') return send(res, 200, publicOrder(o));
    if (o.status !== 'created' || !o.ppOrderId || o.ppOrderId !== String(body.token || '')) return send(res, 400, { error: 'That payment cannot be completed. Start again from the account page.' });
    const r = resellerList()[o.reseller];
    if (!r || !paypalLive(r)) return send(res, 409, { error: 'PayPal is not set up for this page any more.' });
    if (checkoutBusy.has(o.id)) return send(res, 409, { error: 'This payment is being finished. Please wait a moment.' });
    checkoutBusy.add(o.id);
    try {
      const cap = await paypalCapture(r, o);
      if (cap.pending) return send(res, 200, { ...publicOrder(o), status: 'created', message: 'PayPal has not finished this payment yet.' });
      if (cap.error) { if (cap.mismatch) { o.status = 'paid'; o.message = cap.error; saveStore(); } return send(res, cap.mismatch ? 200 : 502, cap.mismatch ? publicOrder(o) : { error: cap.error }); }
      o.captureId = cap.captureId; o.paidAt = Date.now(); o.status = 'paid'; saveStore();
      if (checkoutAuto(r)) {
        const f = await fulfilOrder(o, r, `${r.name} (PayPal)`);
        if (f.error) { o.message = `Paid, but not switched on: ${f.error}`; saveStore(); notifyReseller(r, 'extension', 'Aurora: a PayPal payment needs you', `${o.username} paid $${o.price} on PayPal but the account was not switched on: ${f.error}\nApprove it in your reseller panel once that is fixed.`, true); }
      } else notifyReseller(r, 'extension', 'Aurora: a PayPal payment to approve', `${o.username} paid $${o.price} on PayPal for ${o.planName}. Approve it in your reseller panel.`, false);
      return send(res, 200, publicOrder(o));
    } finally { checkoutBusy.delete(o.id); }
  }
  if (url.pathname === '/checkout/order' && req.method === 'GET') {
    if (overLimit('checkout-poll', ip, 300, 3600000)) return send(res, 429, { error: 'Too many tries. Please wait a while and try again.' });
    const o = orderList().find((x) => x.id === String(url.searchParams.get('id') || ''));
    return o ? send(res, 200, publicOrder(o)) : send(res, 404, { error: 'That payment was not found.' });
  }
  if (url.pathname === '/checkout/cancel' && req.method === 'POST') {
    let body;
    try { body = await readBody(req); } catch (e) { return send(res, 400, { error: e.message }); }
    const o = orderList().find((x) => x.id === String(body.orderId || ''));
    if (!o || o.status !== 'created') return send(res, 200, { ok: true });
    o.status = 'cancelled'; await dropUnpaidAccount(o); saveStore();
    return send(res, 200, { ok: true });
  }
  // Rotten Tomatoes critics scores for the titles on screen (guard 1.80.0): ?imdb=tt1,tt2 (up to 40).
  if (url.pathname === '/ratings' && req.method === 'GET') {
    const me = await userOfToken(token, url.searchParams.get('userId'));
    if (!me) return send(res, 401, { error: 'Not signed in' });
    if (!cfg.omdbApiKey) return send(res, 200, { enabled: false, ratings: {} });
    if (overLimit('ratings', me.Id, 120, 3600000)) return send(res, 429, { error: 'Too many tries. Please wait a while and try again.' });
    const ids = [...new Set(String(url.searchParams.get('imdb') || '').split(',').map((x) => x.trim()).filter((x) => /^tt\d{6,10}$/.test(x)))].slice(0, 40);
    return send(res, 200, { enabled: true, ratings: ids.length ? await rtScores(ids) : {} });
  }
  // A customer checks a coupon from their reseller before asking for a renewal (guard 1.51.0).
  if (url.pathname === '/coupon/check' && req.method === 'GET') {
    const me = await userOfToken(token, url.searchParams.get('userId'));
    if (!me) return send(res, 401, { error: 'Not signed in' });
    if (overLimit('coupon-check', me.Id, 40, 3600000)) return send(res, 429, { error: 'Too many tries. Please wait a while and try again.' });
    const rec = store.users[me.Id], r = rec && rec.reseller ? resellerList()[rec.reseller] : null, code = String(url.searchParams.get('code') || '').trim().toUpperCase().slice(0, 20);
    const pid = String(url.searchParams.get('planId') || '') || (rec && rec.plan && rec.plan.id) || '';
    const cp = r && r.status === 'active' ? (r.coupons || []).find((c) => c.code === code) : null, prob = cp ? couponProblem(cp, pid) : 'That code is not valid.';
    if (prob) return send(res, 200, { valid: false, message: prob });
    return send(res, 200, { valid: true, label: couponLabel(cp), price: couponPrice(r, cp, pid), original: Number((r.prices || {})[pid]) || null });
  }
  if (url.pathname === '/plans/public' && req.method === 'GET') {
    const me = await userOfToken(token, url.searchParams.get('userId'));
    if (!me) return send(res, 401, { error: 'Not signed in' });
    return send(res, 200, { plans: (store.plans || []).filter((x) => x.active).map((x) => ({ id: x.id, name: x.name, price: x.price, length: x.length, unit: x.unit, connections: x.connections })) });
  }
  if (url.pathname === '/extension' && req.method === 'POST') {
    let body;
    try { body = await readBody(req); } catch (e) { return send(res, 400, { error: e.message }); }
    const me = await userOfToken(token, String(body.userId || ''));
    if (!me) return send(res, 401, { error: 'Not signed in' });
    if (me.Policy?.IsAdministrator) return send(res, 400, { error: 'Administrator accounts have no expiration.' });
    const rec = store.users[me.Id];
    if (!rec?.expires) return send(res, 400, { error: 'This account has no end date, so there is nothing to extend.' });
    const mine = (store.extensions || []).filter((x) => x.userId === me.Id);
    if (mine[0]?.status === 'pending') return send(res, 409, { error: 'You already have a request waiting.' });
    if (mine.filter((x) => Date.now() - x.at < 30 * 86400000).length >= MAX_REQUESTS_PER_MONTH) return send(res, 429, { error: 'Too many requests this month. Please contact the admin.' });
    const wanted = body.planId ? (store.plans || []).find((x) => x.id === body.planId && x.active) : null;
    const mine0 = rec.reseller ? resellerList()[rec.reseller] : null;
    const toReseller = mine0 && mine0.status === 'active' ? mine0 : null;
    let bundle = null;
    if (body.bundleId) {
      const b = toReseller ? bundlesFor(toReseller).find((x) => x.id === String(body.bundleId)) : null;
      if (!b) return send(res, 400, { error: 'That offer is no longer available.' });
      bundle = { id: b.id, name: b.name, planId: b.planId, times: b.times, price: b.price, credits: b.credits };
    }
    let coupon = null;
    const couponCode = String(body.coupon || '').trim().toUpperCase().slice(0, 20);
    if (couponCode) {
      const cp = toReseller && (toReseller.coupons || []).find((c) => c.code === couponCode), pid = wanted ? wanted.id : rec.plan && rec.plan.id;
      const prob = cp ? couponProblem(cp, pid) : 'That code is not valid.';
      if (prob) return send(res, 400, { error: prob });
      coupon = { id: cp.id, code: cp.code, label: couponLabel(cp), price: couponPrice(toReseller, cp, pid), original: Number((toReseller.prices || {})[pid]) || null };
    }
    const entry = { id: crypto.randomBytes(6).toString('hex'), userId: me.Id, name: me.Name, at: Date.now(), note: String(body.note || '').slice(0, 300).trim(), status: 'pending', expiresAtRequest: rec.expires, coupon,
      wantedPlanId: bundle ? bundle.planId : wanted ? wanted.id : null, wantedPlanName: bundle ? `${bundle.name} ($${bundle.price})` : wanted ? `${wanted.name} ($${wanted.price})` : null, reseller: toReseller ? toReseller.id : null,
      bundle, paid: body.paid === true, paidMethod: cleanText(body.paidMethod, 30) };
    store.extensions = [entry, ...(store.extensions || [])].slice(0, 500);
    if (coupon) entry.note = (entry.note ? entry.note + ' · ' : '') + `Coupon ${coupon.code} (${coupon.label})`;
    if (bundle) entry.note = (entry.note ? entry.note + ' · ' : '') + `Offer: ${bundle.name}`;
    if (entry.paid) entry.note = (entry.note ? entry.note + ' · ' : '') + `Says they paid${entry.paidMethod ? ' by ' + entry.paidMethod : ''}`;
    recordAction({ type: 'extensionRequested', userId: me.Id, name: me.Name, why: `asked for an extension (expires ${rec.expires})` });
    saveStore();
    log('Extension requested by', me.Name, `(expires ${rec.expires})`);
    const ask = `${(rec.contact && rec.contact.full) || me.Name}${rec.contact && rec.contact.full ? ` (${me.Name})` : ''} asked for more time (access ends ${rec.expires}).${wanted ? '\nWants: ' + wanted.name : ''}${entry.note ? '\n"' + entry.note + '"' : ''}`;
    // A reseller's customer asks their reseller (who is told where they chose); only other accounts come to the admin.
    if (toReseller) notifyReseller(toReseller, 'extension', 'Aurora: extension request', ask + '\nApprove or deny it in your reseller panel.', false);
    else sendAlert('Aurora: extension requested', ask, false);
    return send(res, 200, { ok: true, request: publicRequest(entry) });
  }

  // ----- Playback quality (guard 1.32.0): the app reports how each viewing went; kept for 14 days per customer -----
  // The app says which limit it is asking for as a movie or show starts (guard 1.97.0). Nothing else is kept.
  if (url.pathname === '/play-limit' && req.method === 'POST') {
    const me = await userOfToken(token, url.searchParams.get('userId'));
    if (!me) return send(res, 401, { error: 'Not signed in' });
    if (overLimit('play-limit', me.Id, 240, 3600000)) return send(res, 429, { error: 'Too many.' });
    let body;
    try { body = await readBody(req, 2048); } catch (e) { return send(res, 400, { error: e.message }); }
    const why = LIMIT_WHY.includes(body.why) ? body.why : 'none', bps = Math.max(0, Math.min(200000000, Math.round(Number(body.bitrate)) || 0));
    const rec = { why, bps, at: Date.now() };
    playLimits.set(`${me.Id}|${String(body.deviceId || '').slice(0, 80)}`, rec);
    playLimits.set(`${me.Id}|`, rec);
    if (playLimits.size > 4000) playLimits.delete(playLimits.keys().next().value);
    return send(res, 200, { ok: true });
  }
  if (url.pathname === '/quality' && req.method === 'POST') {
    const me = await userOfToken(token, url.searchParams.get('userId'));
    if (!me) return send(res, 401, { error: 'Not signed in' });
    if (overLimit('quality', me.Id, 120, 3600000)) return send(res, 429, { error: 'Too many reports.' });
    let body;
    try { body = await readBody(req); } catch (e) { return send(res, 400, { error: e.message }); }
    const n = (v, max) => { const x = Math.round(Number(v)); return Number.isFinite(x) ? Math.max(0, Math.min(max, x)) : 0; };
    const live = body.kind === 'live';
    if (!live && body.kind !== 'vod') return send(res, 400, { error: 'Unknown kind.' });
    const qs = store.quality || (store.quality = {});
    const q = qs[me.Id] || (qs[me.Id] = { days: {}, last: {} });
    const d = q.days[dayKey()] || (q.days[dayKey()] = { live: { min: 0, stalls: 0, starts: 0, startMs: 0, startMax: 0, slow: 0, failed: 0 }, vod: { min: 0, stalls: 0, stallSec: 0 } });
    if (live) {
      const starts = n(body.starts, 500);
      d.live.min += n(body.watchMin, 1440); d.live.stalls += n(body.stalls, 1000); d.live.starts += starts; d.live.startMs += n(body.startAvgMs, 120000) * starts;
      d.live.startMax = Math.max(d.live.startMax, n(body.startMaxMs, 600000)); d.live.slow += n(body.slow, 500); d.live.failed += n(body.failed, 500);
    } else {
      d.vod.min += n(body.watchMin, 1440); d.vod.stalls += n(body.stalls, 1000); d.vod.stallSec += n(body.stallSec, 86400);
    }
    q.last = { at: Date.now(), app: cleanText(body.app, 40) || (q.last && q.last.app) || '', buffer: ['small', 'medium', 'large'].includes(body.buffer) ? body.buffer : (q.last && q.last.buffer) || '', kbps: live && n(body.kbps, 1000000) ? n(body.kbps, 1000000) : (q.last && q.last.kbps) || 0 };
    const keep = dayKey(Date.now() - 13 * 86400000);
    for (const k of Object.keys(q.days)) if (k < keep) delete q.days[k];
    saveStore();
    return send(res, 200, { ok: true });
  }

  if (url.pathname === '/maintenance' && req.method === 'GET') {
    const me = await userOfToken(token, url.searchParams.get('userId'));
    if (!me) return send(res, 401, { error: 'Not signed in' });
    return send(res, 200, maintenancePublic());
  }
  // ----- Resellers (guard 1.10.0): the reseller's own panel. Everything is limited to the signed-in reseller and the customers they made. -----
  if (url.pathname.startsWith('/reseller/')) {
    const me = await userOfToken(token, url.searchParams.get('userId'));
    if (!me) return send(res, 401, { error: 'Not signed in' });
    let r = resellerOfUser(me.Id), staffRec = null;
    if (!r) { const hs = staffOfUser(me.Id); if (hs && optOf(hs.reseller, 'staff')) { r = hs.reseller; staffRec = hs.staff; } }
    if (staffRec && r.status === 'active') { const gate = staffGate(staffRec, req, url); if (gate) return send(res, gate.status, { error: gate.error }); }
    if (url.pathname === '/reseller/me' && req.method === 'GET') {
      if (!r) return send(res, 200, { reseller: false });
      if (r.status !== 'active') return send(res, 200, { reseller: true, suspended: true, name: r.name });
      const devices = activeByUser(await sessionsShared());
      if (staffRec) return send(res, 200, staffMe(r, staffRec, devices));
      const mine = Object.entries(store.users).filter(([, u]) => u.reseller === r.id).map(([id, u]) => publicCustomer(id, u, devices.get(id))).sort((a, b) => (a.daysLeft ?? 99999) - (b.daysLeft ?? 99999));
      const today = localDay(new Date());
      const trialsToday = Object.values(store.users).filter((u) => u.reseller === r.id && u.trial && u.created && localDay(new Date(u.created)) === today).length;
      const up = r.parent ? resellerList()[r.parent] : null;
      const subs = subsOf(r).map((x) => ({ id: x.id, name: x.name, userName: x.userName, contact: x.contact || '', credits: x.credits, status: x.status, created: x.created, low: x.credits <= cfg.resellerLowCredits,
        customers: Object.values(store.users).filter((u) => u.reseller === x.id).length })).sort((a, b) => a.name.localeCompare(b.name));
      return send(res, 200, { reseller: true, name: r.name, rules: { version: RESELLER_RULES_VERSION, accepted: rulesOk(r), at: r.rules ? r.rules.at : 0, required: cfg.resellerRulesRequired !== false, updated: RESELLER_RULES_DATE, previous: !!(r.rules && r.rules.v && r.rules.v !== RESELLER_RULES_VERSION), changes: RESELLER_RULES_CHANGES }, warnings: warnPublic(r), warningsMax: cfg.resellerWarningsMax, prices: r.prices || {}, creditCost: r.creditCost || 0, templates: r.templates || {}, trialLink: trialLinkState(r), whatsNew: newsFor(r), opts: optsView(r), brand: r.brand || { name: '', welcome: '' }, pageCode: r.pageCode || '', trialHide: Array.isArray(r.trialHide) ? r.trialHide : [], helpers: (r.staff || []).map(staffPublic), pay: r.pay || { text: '', url: '' }, bundles: (r.bundles || []).map((b) => bundleView(r, b)), referralsPending: (store.refRewards || []).filter((x) => x.reseller === r.id && x.status === 'pending').length, ticketsOpen: (store.tickets || []).filter((t) => t.status === 'open' && store.users[t.userId] && store.users[t.userId].reseller === r.id).length, credits: r.credits, low: r.credits <= cfg.resellerLowCredits, trialsLeft: trialsPaused(r) ? 0 : r.trialsUnlimited ? null : Math.max(0, cfg.resellerTrialsPerDay - trialsToday), trialsBlocked: trialsPaused(r), subMinCredits: subMinCredits(), trialsUnlimited: !!r.trialsUnlimited, trialsPerDay: cfg.resellerTrialsPerDay,
        parent: up ? up.name : '', canAddSubs: !r.parent, subs, notify: notifyPublic(r), support: r.support || null,
        extensions: (() => {
          const planName = (id) => ((store.plans || []).find((p) => p.id === id) || {}).name || '';
          const row = (x) => { const c = store.users[x.userId]; return { id: x.id, paid: !!x.paid, paidMethod: x.paidMethod || '', bundle: x.bundle ? { name: x.bundle.name, times: x.bundle.times, price: x.bundle.price, credits: x.bundle.credits } : null, coupon: x.coupon ? { code: x.coupon.code, label: x.coupon.label, price: x.coupon.price, original: x.coupon.original } : null, name: x.name, full: (c && c.contact && c.contact.full) || '', at: x.at, note: x.note || '', wantedPlanId: x.wantedPlanId || null, wantedPlan: planName(x.wantedPlanId),
            expires: c ? c.expires || null : null, daysLeft: c && c.expires ? daysUntil(c.expires) : null, expired: c ? isExpired(c) : false, gone: !c, status: x.status, decidedAt: x.decidedAt || null, message: x.message || '', planName: x.planName || '', newExpires: x.newExpires || null }; };
          const mineX = (store.extensions || []).filter((x) => x.reseller === r.id);
          return { pending: mineX.filter((x) => x.status === 'pending').map(row).reverse(), decided: mineX.filter((x) => x.status !== 'pending').slice(0, 20).map(row) };
        })(),
        plans: (store.plans || []).filter((p) => p.active !== false && resellerPlanIds(r).includes(p.id)).map((p) => ({ id: p.id, name: p.name, connections: p.connections, length: p.length, unit: p.unit, credits: planCredits(p) })),
        customers: mine, ledger: (store.creditLog || []).filter((e) => e.reseller === r.id).slice(0, 40),
        request: (store.creditRequests || []).find((x) => x.reseller === r.id && x.status === 'pending') || null,
        report: (() => { const ms = new Date(); ms.setDate(1); ms.setHours(0, 0, 0, 0); const e = (store.creditLog || []).filter((x) => x.reseller === r.id && x.at >= ms.getTime());
          return { month: ms.toLocaleString('en-US', { month: 'long', year: 'numeric' }), added: e.filter((x) => x.customer && x.delta <= 0 && !/^Renewed/.test(x.why)).length, renewed: e.filter((x) => /^Renewed/.test(x.why)).length, used: -e.filter((x) => x.delta < 0).reduce((n, x) => n + x.delta, 0), received: e.filter((x) => x.delta > 0).reduce((n, x) => n + x.delta, 0) }; })() });
    }
    if (!r) return send(res, 403, { error: 'This account is not a reseller.' });
    if (r.status !== 'active') return send(res, 403, { error: 'This reseller account is suspended. Contact your provider.' });
    if (url.pathname === '/reseller/rules/accept' && req.method === 'POST') {
      r.rules = { v: RESELLER_RULES_VERSION, at: Date.now() };
      recordAudit(`${r.name} (reseller)`, `Agreed to the reseller rules and regulations (${RESELLER_RULES_VERSION})`); saveStore();
      return send(res, 200, { ok: true });
    }
    if (url.pathname === '/reseller/whats-new/seen' && req.method === 'POST') {
      if (staffRec) return send(res, 403, { error: 'Helpers do not see this.' });
      r.newsSeen = RESELLER_NEWS[0].id; saveStore();
      return send(res, 200, { ok: true });
    }
    if (req.method !== 'GET' && cfg.resellerRulesRequired !== false && !rulesOk(r)) return send(res, 403, { error: 'Please read and agree to the reseller rules and regulations first (the Rules card on your panel).', rulesRequired: true });
    if (resellerBusy.has(r.id)) return send(res, 409, { error: 'Another change is in progress. Try again in a moment.' });
    resellerBusy.add(r.id);
    try {
      const by = staffRec ? `${staffRec.name} (helper of ${r.name})` : `${r.name} (reseller)`;
      const sellable = (id) => (store.plans || []).find((p) => p.id === id && p.active !== false && resellerPlanIds(r).includes(p.id));
      const owns = (id) => store.users[id]?.reseller === r.id;
      // ----- Extension requests from this reseller's customers (guard 1.22.0) -----
      const xm = url.pathname.match(/^\/reseller\/extensions\/([\w-]{1,32})\/(approve|deny)$/);
      if (xm && req.method === 'POST') {
        const x = (store.extensions || []).find((e) => e.id === xm[1]);
        if (!x || x.reseller !== r.id) return send(res, 404, { error: 'No such request.' });
        if (x.status !== 'pending') return send(res, 409, { error: `That request was already ${x.status}.` });
        let body;
        try { body = await readBody(req); } catch (e) { return send(res, 400, { error: e.message }); }
        const message = cleanText(body.message, 200);
        if (xm[2] === 'deny') {
          x.status = 'denied'; x.decidedAt = Date.now(); x.message = message; x.decidedBy = r.name;
          recordAction({ type: 'extensionDenied', userId: x.userId, name: x.name, why: `extension denied by ${r.name}` });
          recordAudit(by, `Denied an extension request from ${x.name}`);
          saveStore();
          return send(res, 200, { ok: true });
        }
        const rec = store.users[x.userId];
        if (!rec) { x.status = 'denied'; x.decidedAt = Date.now(); x.message = 'This account no longer exists.'; saveStore(); return send(res, 404, { error: 'That customer no longer exists. The request was closed.' }); }
        const plan = sellable(x.bundle ? x.bundle.planId : (body.planId || x.wantedPlanId || rec.plan?.id));
        if (!plan) return send(res, 400, { error: 'Choose one of your plans.' });
        const times = x.bundle ? clampInt(x.bundle.times, 1, 24, 1) : 1;
        const cost = x.bundle && Number.isInteger(x.bundle.credits) ? x.bundle.credits : planCredits(plan) * times;
        if (r.credits < cost) return send(res, 402, { error: `Not enough credits: this costs ${cost} and you have ${r.credits}.` });
        for (let i = 0; i < times; i++) applyPlan(x.userId, rec.name, plan, 'extend');
        rec.trial = false;
        creditEntry(r, -cost, 'Renewed ' + (x.bundle ? x.bundle.name : plan.name), by, { customer: rec.name, plan: plan.id });
        // A customer who said they paid: the amount goes into the reseller's payment record (the coupon or offer price, else the price they set).
        if (x.paid) {
          const amount = (x.bundle && x.bundle.price) || (x.coupon && x.coupon.price) || Number((r.prices || {})[plan.id]) || 0;
          if (amount > 0) store.payments = [{ id: crypto.randomBytes(5).toString('hex'), reseller: r.id, userId: x.userId, name: rec.name, at: Date.now(), amount, paid: true, method: x.paidMethod || 'Customer said paid', note: x.bundle ? x.bundle.name : '', plan: plan.name }, ...(store.payments || [])].slice(0, 5000);
        }
        x.status = 'approved'; x.decidedAt = Date.now(); x.days = null; x.message = message; x.newExpires = rec.expires; x.planName = x.bundle ? x.bundle.name : plan.name; x.decidedBy = r.name;
        if (x.coupon) { const cp = (r.coupons || []).find((c) => c.id === x.coupon.id); if (cp) cp.used = (cp.used || 0) + 1; }
        recordAction({ type: 'extended', userId: x.userId, name: x.name, why: `renewed by ${r.name} on ${plan.name}, now ends ${rec.expires}` });
        recordAudit(by, `Approved an extension request from ${rec.name}: renewed on ${plan.name} (${cost} credits)`);
        saveStore();
        try { await enforce(x.userId); } catch (e) { log('Applying', rec.name, 'failed:', e.message); }
        return send(res, 200, { ok: true, credits: r.credits, expires: rec.expires });
      }
      // ===== More tools (guard 1.56.0): health, helpers, schedule, bulk, branding =====
      if (url.pathname === '/reseller/health' && req.method === 'GET') {
        if (!optOf(r, 'health')) return featureOff(res, 'Customer health');
        return send(res, 200, { customers: await healthFor(r) });
      }
      if (url.pathname === '/reseller/staff' && req.method === 'GET') {
        if (!optOf(r, 'staff')) return featureOff(res, 'Helpers');
        return send(res, 200, { staff: (r.staff || []).map(staffPublic), max: MAX_STAFF });
      }
      if (url.pathname === '/reseller/staff' && req.method === 'POST') {
        if (!optOf(r, 'staff')) return featureOff(res, 'Helpers');
        let body;
        try { body = await readBody(req); } catch (e) { return send(res, 400, { error: e.message }); }
        if ((r.staff || []).length >= MAX_STAFF) return send(res, 400, { error: `You can have up to ${MAX_STAFF} helpers.` });
        const name = cleanText(body.name, 60), userName = cleanUserName(body.userName);
        if (!name) return send(res, 400, { error: 'Give the helper a name.' });
        if (!userName) return send(res, 400, { error: 'The login name must be 3 to 32 letters, numbers, dots, dashes or underscores.' });
        const password = body.password ? String(body.password) : genPassword();
        if (password.length < 6 || password.length > 64) return send(res, 400, { error: 'The password must be 6 to 64 characters.' });
        const perms = {}; for (const k of STAFF_PERMS) perms[k] = !!(body.perms || {})[k];
        if (!STAFF_PERMS.some((k) => perms[k])) return send(res, 400, { error: 'Choose at least one thing the helper may do.' });
        const existing = await emby('GET', '/Users');
        if ((existing || []).some((u) => String(u.Name).toLowerCase() === userName.toLowerCase())) return send(res, 409, { error: 'That login name is taken. Try another.' });
        let user;
        try { user = await newEmbyAccount(userName, password); } catch (e) { return send(res, 502, { error: e.message }); }
        const st = { id: crypto.randomBytes(4).toString('hex'), userId: user.Id, userName, name, perms, status: 'active', created: Date.now() };
        r.staff = [...(r.staff || []), st];
        try { await limitResellerAccount(user.Id); } catch (e) { log('Could not limit the helper account', userName, '-', e.message); }
        recordAudit(by, `Added the helper ${name} (${userName})`); saveStore(); copyAppDefaults(user.Id).catch(() => {});
        return send(res, 200, { ok: true, password, staff: r.staff.map(staffPublic) });
      }
      { const hm = url.pathname.match(/^\/reseller\/staff\/([\w-]{1,32})(?:\/(password))?$/);
        if (hm) {
          if (!optOf(r, 'staff')) return featureOff(res, 'Helpers');
          const st = (r.staff || []).find((x) => x.id === hm[1]);
          if (!st) return send(res, 404, { error: 'No such helper.' });
          let body = {};
          if (req.method !== 'GET') { try { body = await readBody(req); } catch (e) { return send(res, 400, { error: e.message }); } }
          if (hm[2] === 'password' && req.method === 'POST') {
            const password = body.password ? String(body.password) : genPassword();
            if (password.length < 6 || password.length > 64) return send(res, 400, { error: 'The password must be 6 to 64 characters.' });
            try { await emby('POST', `/Users/${st.userId}/Password`, { body: { Id: st.userId, ResetPassword: true } }); await emby('POST', `/Users/${st.userId}/Password`, { body: { Id: st.userId, CurrentPw: '', NewPw: password } }); }
            catch (e) { return send(res, 502, { error: 'Could not change the password: ' + e.message }); }
            recordAudit(by, `Reset the password of the helper ${st.name}`); return send(res, 200, { ok: true, password });
          }
          if (!hm[2] && req.method === 'PUT') {
            if (body.perms && typeof body.perms === 'object') { const perms = {}; for (const k of STAFF_PERMS) perms[k] = !!body.perms[k]; if (!STAFF_PERMS.some((k) => perms[k])) return send(res, 400, { error: 'Choose at least one thing the helper may do.' }); st.perms = perms; }
            if (body.status === 'active' || body.status === 'off') { st.status = body.status; try { const u = await emby('GET', `/Users/${st.userId}`); await setDisabled(u, body.status === 'off'); } catch { /* the helper is switched off here either way */ } }
            recordAudit(by, `Changed the helper ${st.name}`); saveStore();
            return send(res, 200, { ok: true, staff: r.staff.map(staffPublic) });
          }
          if (!hm[2] && req.method === 'DELETE') {
            r.staff = r.staff.filter((x) => x.id !== st.id); try { await emby('DELETE', `/Users/${st.userId}`); } catch { /* already gone */ }
            recordAudit(by, `Removed the helper ${st.name}`); saveStore();
            return send(res, 200, { ok: true, staff: r.staff.map(staffPublic) });
          }
        } }
      if (url.pathname === '/reseller/schedule' && req.method === 'GET') {
        if (!optOf(r, 'scheduling')) return featureOff(res, 'Scheduling');
        const nameOf = (id) => (store.users[id] && store.users[id].name) || 'a customer';
        const items = (r.schedule || []).map((x) => ({ id: x.id, type: x.type, date: x.date, hour: x.hour == null ? null : x.hour, status: x.status, result: x.result || '', customer: x.userId ? nameOf(x.userId) : '', planName: x.planId ? (((store.plans || []).find((p) => p.id === x.planId) || {}).name || '') : '', count: (x.ids || []).length, text: x.text || '' }));
        const pauses = Object.entries(store.users).filter(([, u]) => u.reseller === r.id && u.hold && u.holdUntil).map(([id, u]) => ({ id, name: u.name, from: u.holdFrom || '', until: u.holdUntil, keepTime: u.holdKeep !== false }));
        return send(res, 200, { items, pauses });
      }
      if (url.pathname === '/reseller/schedule' && req.method === 'POST') {
        if (!optOf(r, 'scheduling')) return featureOff(res, 'Scheduling');
        let body;
        try { body = await readBody(req); } catch (e) { return send(res, 400, { error: e.message }); }
        const today = localDay(new Date()), date = String(body.date || '');
        if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || date < today || daysBetween(today, date) > 365) return send(res, 400, { error: 'Pick a date from today to a year away.' });
        if ((r.schedule || []).filter((x) => x.status === 'pending').length >= MAX_SCHEDULED) return send(res, 400, { error: `You can have up to ${MAX_SCHEDULED} scheduled items. Cancel one first.` });
        const it = { id: crypto.randomBytes(5).toString('hex'), type: body.type === 'message' ? 'message' : 'renew', date, status: 'pending', at: Date.now() };
        if (it.type === 'renew') {
          if (!owns(String(body.userId || ''))) return send(res, 404, { error: 'No such customer.' });
          const plan = sellable(String(body.planId || store.users[body.userId].plan?.id || ''));
          if (!plan) return send(res, 400, { error: 'Choose one of your plans.' });
          if ((r.schedule || []).some((x) => x.status === 'pending' && x.type === 'renew' && x.userId === body.userId)) return send(res, 409, { error: 'That customer already has a renewal scheduled.' });
          it.userId = String(body.userId); it.planId = plan.id;
        } else {
          const ids = [...new Set(Array.isArray(body.ids) ? body.ids.map(String) : [])].filter((id) => owns(id)).slice(0, 40), text = cleanText(body.text, 300);
          if (!ids.length) return send(res, 400, { error: 'Choose at least one of your customers.' });
          if (!text) return send(res, 400, { error: 'Write the message first.' });
          it.ids = ids; it.text = text; it.hour = clampInt(body.hour, 0, 23, 9);
        }
        r.schedule = [...(r.schedule || []), it];
        recordAudit(by, it.type === 'renew' ? `Scheduled a renewal for ${store.users[it.userId].name} on ${date}` : `Scheduled a message to ${it.ids.length} customers on ${date}`); saveStore();
        return send(res, 200, { ok: true, id: it.id });
      }
      { const sc = url.pathname.match(/^\/reseller\/schedule\/([\w-]{1,32})$/);
        if (sc && req.method === 'DELETE') {
          const it = (r.schedule || []).find((x) => x.id === sc[1] && x.status === 'pending');
          if (!it) return send(res, 404, { error: 'No such scheduled item.' });
          r.schedule = r.schedule.filter((x) => x.id !== it.id); recordAudit(by, 'Cancelled a scheduled item'); saveStore();
          return send(res, 200, { ok: true });
        } }
      if (url.pathname === '/reseller/bulk' && req.method === 'POST') {
        if (!optOf(r, 'scheduling')) return featureOff(res, 'Bulk actions');
        let body;
        try { body = await readBody(req); } catch (e) { return send(res, 400, { error: e.message }); }
        const ids = [...new Set(Array.isArray(body.ids) ? body.ids.map(String) : [])].filter((id) => owns(id)).slice(0, 50), action = String(body.action || '');
        if (!ids.length) return send(res, 400, { error: 'Choose at least one of your customers.' });
        let done = 0, failed = 0;
        if (action === 'hold' || action === 'release') {
          for (const id of ids) { try { if ((!!store.users[id].hold) !== (action === 'hold')) await holdCustomer(id, action === 'hold', by); done++; } catch { failed++; } }
        } else if (action === 'label' || action === 'unlabel') {
          const label = cleanText(body.label, 20); if (!label) return send(res, 400, { error: 'Type the label first.' });
          for (const id of ids) { const rec = store.users[id], cur = cleanLabels(rec.labels); rec.labels = action === 'label' ? cleanLabels([...cur, label]) : cur.filter((x) => x !== label); rec.updated = Date.now(); done++; }
          recordAudit(by, `${action === 'label' ? 'Added' : 'Removed'} the label ${label} ${action === 'label' ? 'to' : 'from'} ${done} customers`); saveStore();
        } else if (action === 'extend') {
          const days = clampInt(body.days, 1, 31, 0); if (!days) return send(res, 400, { error: 'Give 1 to 31 free days.' });
          for (const id of ids) { if (giveDays(id, days, `free days from ${r.name}`)) { done++; try { await enforce(id); } catch { /* applied at the next check */ } } else failed++; }
          recordAudit(by, `Gave ${days} free days to ${done} customers`); saveStore();
        } else return send(res, 400, { error: 'Choose what to do.' });
        return send(res, 200, { ok: true, done, failed });
      }
      if (url.pathname === '/reseller/trial-hide' && req.method === 'PUT') {
        let body;
        try { body = await readBody(req); } catch (e) { return send(res, 400, { error: e.message }); }
        if (!Array.isArray(body.hide) || body.hide.length > 500) return send(res, 400, { error: 'The groups are not valid.' });
        let allowed;
        try { allowed = await assignableCategories(); } catch (e) { return send(res, 502, { error: e.message }); }
        if (!allowed.supported) return send(res, 400, { error: 'Your TV provider does not support choosing channel groups.' });
        const ok = new Set(allowed.categories.map((x) => x.id)), hide = [...new Set(body.hide.map(String))].filter((x) => ok.has(x));
        if (hide.length >= ok.size && ok.size) return send(res, 400, { error: 'Leave at least one group for free trials.' });
        r.trialHide = hide;
        const tc = await trialCategoriesFor(r); let n = 0;
        for (const [id, rec] of Object.entries(store.users)) { if (rec.reseller === r.id && rec.trial && !rec.catsCustom) { const base = rec.plan && Array.isArray(rec.plan.categories) ? [...rec.plan.categories] : null; rec.categories = tc ? (base ? base.filter((x) => tc.includes(x)) : tc) : base; rec.updated = Date.now(); n++; } }
        recordAudit(by, hide.length ? `Kept ${hide.length} channel group${hide.length === 1 ? '' : 's'} off free trials (${n} running trials updated)` : 'Showed all channel groups on free trials again'); saveStore();
        return send(res, 200, { ok: true, trialHide: r.trialHide, updated: n });
      }
      if (url.pathname === '/reseller/brand' && req.method === 'PUT') {
        if (!optOf(r, 'branding')) return featureOff(res, 'Branding');
        let body;
        try { body = await readBody(req, 100 * 1024); } catch (e) { return send(res, 400, { error: e.message }); }
        r.brand = { name: cleanText(body.name, 40), welcome: cleanText(body.welcome, 300), color: goodColor(body.color), logo: body.logo === undefined ? goodLogo((r.brand || {}).logo) : goodLogo(body.logo) };
        recordAudit(by, 'Changed the name, colour, logo and welcome text customers see'); saveStore();
        return send(res, 200, { ok: true, brand: r.brand });
      }
      // ----- Paying on the account page (guard 1.77.0) -----
      if (url.pathname === '/reseller/checkout' && req.method === 'GET') return send(res, 200, checkoutView(r));
      if (url.pathname === '/reseller/checkout' && req.method === 'PUT') {
        if (!optOf(r, 'checkout')) return featureOff(res, 'Paying on the account page');
        let body;
        try { body = await readBody(req); } catch (e) { return send(res, 400, { error: e.message }); }
        const c = r.checkout || (r.checkout = { on: false, autoActivate: true, paypal: {}, manual: {} });
        c.paypal = c.paypal || {}; c.manual = c.manual || {};
        if (typeof body.autoActivate === 'boolean') c.autoActivate = body.autoActivate;
        for (const m of CHECKOUT_MANUAL) { const b = (body.manual || {})[m.id]; if (b && typeof b === 'object') c.manual[m.id] = { on: !!b.on, handle: cleanText(b.handle, 80) }; }
        if (body.paypal && typeof body.paypal === 'object') {
          const b = body.paypal, p = c.paypal, before = [p.clientId, p.secret, !!p.sandbox].join('|');
          if (typeof b.clientId === 'string') p.clientId = cleanText(b.clientId, 120);
          if (typeof b.secret === 'string' && b.secret.trim() && !/^•+$/.test(b.secret.trim())) p.secret = b.secret.trim().slice(0, 200);
          if (typeof b.sandbox === 'boolean') p.sandbox = b.sandbox;
          if (typeof b.on === 'boolean') p.on = b.on;
          if (b.disconnect === true) { p.on = false; p.connected = false; delete p.secret; delete p.clientId; p.error = ''; }
          else if (p.on && p.clientId && p.secret && (!p.connected || [p.clientId, p.secret, !!p.sandbox].join('|') !== before)) {
            const t = await paypalToken(p);
            if (t.error) { p.connected = false; p.error = t.error; saveStore(); return send(res, 400, { error: t.error, view: checkoutView(r) }); }
            p.connected = true; p.error = '';
          } else if (p.on && (!p.clientId || !p.secret)) { p.connected = false; }
        }
        if (typeof body.on === 'boolean') {
          if (body.on && !r.pageCode) r.pageCode = newTrialCode(); // the page link customers use
          c.on = body.on;
        }
        if (c.on && !checkoutMethods(r).length) c.on = false;
        recordAudit(by, 'Changed how customers pay on the account page'); saveStore();
        return send(res, 200, checkoutView(r));
      }
      if (url.pathname === '/reseller/checkout/orders' && req.method === 'GET') {
        const list = orderList().filter((o) => o.reseller === r.id).slice(0, 100).map((o) => ({ ...publicOrder(o), email: o.email || '', newAccount: !!o.newAccount, paidAt: o.paidAt || null }));
        return send(res, 200, { orders: list });
      }
      const om = url.pathname.match(/^\/reseller\/checkout\/orders\/([0-9a-f]{24})\/(approve|deny)$/);
      if (om && req.method === 'POST') {
        const o = orderList().find((x) => x.id === om[1] && x.reseller === r.id);
        if (!o) return send(res, 404, { error: 'No such payment.' });
        if (o.status !== 'waiting' && o.status !== 'paid') return send(res, 409, { error: `That payment is already ${o.status}.` });
        if (om[2] === 'deny') {
          o.status = 'denied'; o.message = 'The reseller did not find this payment.'; o.decidedAt = Date.now(); await dropUnpaidAccount(o);
          recordAudit(by, `Turned down a payment from ${o.username}`); saveStore();
          return send(res, 200, { ok: true });
        }
        const f = await fulfilOrder(o, r, by);
        if (f.error) return send(res, 402, { error: f.error });
        return send(res, 200, { ok: true, credits: r.credits, expires: o.expires });
      }
      // ----- Growth tools (guard 1.54.0): options, payment instructions, bundles, referral rewards -----
      if (url.pathname === '/reseller/options' && req.method === 'GET') return send(res, 200, optsView(r));
      if (url.pathname === '/reseller/options' && req.method === 'PUT') {
        let body;
        try { body = await readBody(req); } catch (e) { return send(res, 400, { error: e.message }); }
        r.opts = r.opts || {};
        for (const k of FEATURE_KEYS) { if (typeof body[k] === 'boolean') r.opts[k] = body[k]; else if (body[k] === null) delete r.opts[k]; }
        if (body.remindDays === null) delete r.opts.remindDays; else if (body.remindDays !== undefined) { const d = cleanDays(body.remindDays, 6); if (!d) return send(res, 400, { error: 'Pick up to 6 days, each from 1 to 60.' }); r.opts.remindDays = d; }
        if (body.reward === null) delete r.opts.reward; else if (body.reward && typeof body.reward === 'object') r.opts.reward = cleanReward(body.reward);
        recordAudit(by, 'Changed their renewal reminder, payment, bundle or referral settings'); saveStore();
        return send(res, 200, optsView(r));
      }
      if (url.pathname === '/reseller/pay' && req.method === 'PUT') {
        let body;
        try { body = await readBody(req); } catch (e) { return send(res, 400, { error: e.message }); }
        const text = cleanText(body.text, 300), link = String(body.url || '').trim();
        if (link && (!/^https:\/\/[^\s]+$/i.test(link) || link.length > 200)) return send(res, 400, { error: 'The pay link must start with https:// (up to 200 characters).' });
        r.pay = { text, url: link }; recordAudit(by, 'Changed their payment instructions'); saveStore();
        return send(res, 200, { ok: true, pay: r.pay });
      }
      if (url.pathname === '/reseller/bundles' && req.method === 'GET') return send(res, 200, { bundles: (r.bundles || []).map((b) => bundleView(r, b)) });
      if (url.pathname === '/reseller/bundles' && req.method === 'POST') {
        let body;
        try { body = await readBody(req); } catch (e) { return send(res, 400, { error: e.message }); }
        if ((r.bundles || []).length >= 8) return send(res, 400, { error: 'You can keep up to 8 offers. Delete one first.' });
        const plan = sellable(String(body.planId || ''));
        if (!plan) return send(res, 400, { error: 'Choose one of your plans.' });
        const name = cleanText(body.name, 40), times = Number.isInteger(Number(body.times)) && Number(body.times) >= 2 && Number(body.times) <= 24 ? Number(body.times) : 0, price = Math.round(Number(body.price) * 100) / 100;
        if (!name) return send(res, 400, { error: 'Give the offer a name, like "12 months".' });
        if (!times) return send(res, 400, { error: 'An offer covers 2 to 24 times the plan.' });
        if (!Number.isFinite(price) || price < 0 || price > 100000) return send(res, 400, { error: 'Enter the price your customer pays.' });
        let credits; if (body.credits !== undefined && body.credits !== null && body.credits !== '') { credits = clampInt(body.credits, 0, 5000, -1); if (credits < 0) return send(res, 400, { error: 'Credits must be a whole number.' }); }
        const b = { id: crypto.randomBytes(5).toString('hex'), name, planId: plan.id, times, price, ...(credits !== undefined ? { credits } : {}), at: Date.now() };
        r.bundles = [b, ...(r.bundles || [])]; recordAudit(by, `Made the offer ${name}`); saveStore();
        return send(res, 200, { ok: true, bundles: r.bundles.map((x) => bundleView(r, x)) });
      }
      { const bm = url.pathname.match(/^\/reseller\/bundles\/([\w-]{1,32})$/);
        if (bm && req.method === 'DELETE') {
          const b = (r.bundles || []).find((x) => x.id === bm[1]); if (!b) return send(res, 404, { error: 'No such offer.' });
          r.bundles = r.bundles.filter((x) => x.id !== b.id); recordAudit(by, `Deleted the offer ${b.name}`); saveStore();
          return send(res, 200, { ok: true, bundles: r.bundles.map((x) => bundleView(r, x)) });
        } }
      if (url.pathname === '/reseller/referrals' && req.method === 'GET') {
        const mineR = (store.refRewards || []).filter((x) => x.reseller === r.id);
        return send(res, 200, { enabled: optOf(r, 'referrals'), reward: rewardOf(r), referrals: mineR.slice(0, 60).map(referralPublic), pending: mineR.filter((x) => x.status === 'pending').length });
      }
      { const rf = url.pathname.match(/^\/reseller\/referrals\/([\w-]{1,32})\/(reward|dismiss)$/);
        if (rf && req.method === 'POST') {
          const x = (store.refRewards || []).find((e) => e.id === rf[1] && e.reseller === r.id);
          if (!x) return send(res, 404, { error: 'No such referral.' });
          if (x.status !== 'pending') return send(res, 409, { error: `That referral was already ${x.status === 'given' ? 'rewarded' : 'dismissed'}.` });
          let body;
          try { body = await readBody(req); } catch (e) { return send(res, 400, { error: e.message }); }
          if (rf[2] === 'dismiss') { x.status = 'dismissed'; x.decidedAt = Date.now(); recordAudit(by, `Dismissed the referral from ${x.referrerName}`); saveStore(); return send(res, 200, { ok: true }); }
          try { const given = await giveReferralReward(r, x, body, by); saveStore(); return send(res, 200, { ok: true, given }); }
          catch (e) { return send(res, 400, { error: e.message }); }
        } }
      // ----- Packages (guard 1.41.0) -----
      if (url.pathname === '/reseller/packages' && req.method === 'GET') return send(res, 200, { packages: packList().map((x) => ({ id: x.id, name: x.name, count: x.categories.length })) });
      {
        const pk = url.pathname.match(/^\/reseller\/customers\/([\w-]{1,64})\/packages$/);
        if (pk && req.method === 'POST') {
          const cid = pk[1];
          if (!owns(cid)) return send(res, 404, { error: 'No such customer.' });
          let body;
          try { body = await readBody(req); } catch (e) { return send(res, 400, { error: e.message }); }
          const rec = store.users[cid], ids = [...new Set(Array.isArray(body.packs) ? body.packs.map(String) : [])];
          if (ids.some((id) => !packList().some((x) => x.id === id))) return send(res, 400, { error: 'One of those packages no longer exists.' });
          rec.packs = ids; syncPacks(rec);
          const names = ids.map((id) => packList().find((x) => x.id === id).name);
          recordAudit(by, ids.length ? `Gave ${rec.name} the package${ids.length === 1 ? '' : 's'}: ${names.join(', ')}` : `Took the packages off ${rec.name} (back to their plan)`); saveStore();
          return send(res, 200, { ok: true, packs: rec.packs, categories: rec.categories, custom: !!rec.catsCustom });
        }
      }
      // ----- Channel categories for a customer (guard 1.40.0) -----
      if (url.pathname === '/reseller/categories' && req.method === 'GET') {
        try { return send(res, 200, await assignableCategories()); } catch (e) { return send(res, 502, { error: e.message }); }
      }
      {
        const ct = url.pathname.match(/^\/reseller\/customers\/([\w-]{1,64})\/categories$/);
        if (ct && (req.method === 'GET' || req.method === 'POST')) {
          const cid = ct[1];
          if (!owns(cid)) return send(res, 404, { error: 'No such customer.' });
          const rec = store.users[cid];
          if (req.method === 'GET') return send(res, 200, { categories: Array.isArray(rec.categories) ? rec.categories : null, custom: !!rec.catsCustom, planName: rec.plan ? rec.plan.name : '', packs: Array.isArray(rec.packs) ? rec.packs : [] });
          let body;
          try { body = await readBody(req); } catch (e) { return send(res, 400, { error: e.message }); }
          if (body.categories === null || body.categories === undefined) {
            // Back to the customer's plan (all categories, or whatever the plan includes).
            rec.packs = []; rec.packsOn = false; rec.catsCustom = false; rec.categories = rec.plan && Array.isArray(rec.plan.categories) ? [...rec.plan.categories] : null; rec.updated = Date.now();
            recordAudit(by, `Gave ${rec.name} the categories from their plan`); saveStore();
            return send(res, 200, { ok: true, categories: rec.categories, custom: false });
          }
          if (!Array.isArray(body.categories) || body.categories.length > 5000) return send(res, 400, { error: 'The categories are not valid.' });
          let allowed;
          try { allowed = await assignableCategories(); } catch (e) { return send(res, 502, { error: e.message }); }
          if (!allowed.supported) return send(res, 400, { error: 'Your TV provider does not support choosing categories.' });
          const ok = new Set(allowed.categories.map((x) => x.id)), chosen = [...new Set(body.categories.map(String))].filter((x) => ok.has(x));
          if (!chosen.length) return send(res, 400, { error: 'Choose at least one category, or put the customer back on all categories.' });
          rec.packs = []; rec.packsOn = false; rec.categories = chosen; rec.catsCustom = true; rec.updated = Date.now();
          recordAudit(by, `Set ${chosen.length} Live TV categor${chosen.length === 1 ? 'y' : 'ies'} for ${rec.name}`); saveStore();
          return send(res, 200, { ok: true, categories: rec.categories, custom: true });
        }
      }
      // ----- Who is watching right now (guard 1.31.0): this reseller's own customers only -----
      if (url.pathname === '/reseller/watching' && req.method === 'GET') {
        let sessions;
        try { sessions = await sessionsShared(); } catch (e) { return send(res, 502, { error: `Can't reach Emby: ${e.message}` }); }
        const now = Date.now(), out = [], liveSeen = new Set();
        for (const s of Array.isArray(sessions) ? sessions : []) {
          if (!s.UserId || !owns(s.UserId) || !s.NowPlayingItem) continue;
          if (now - (Date.parse(s.LastActivityDate || 0) || 0) > windowMs()) continue;
          const it = s.NowPlayingItem, live = it.Type === 'TvChannel' || it.Type === 'LiveTvChannel';
          const ep = !live && it.SeriesName && it.Name && it.Name !== it.SeriesName ? it.Name : '';
          out.push({ userId: s.UserId, kind: live ? 'live' : (it.SeriesName ? 'show' : 'movie'), title: live ? (it.Name || 'a channel') : String(it.SeriesName || it.Name || 'Unknown').slice(0, 80), episode: String(ep).slice(0, 80),
            device: s.DeviceName || '', client: s.Client || '', paused: !!(s.PlayState && s.PlayState.IsPaused) });
          if (live) liveSeen.add(s.UserId + '|' + (s.DeviceName || ''));
        }
        // Live TV in Aurora's own player is not an Emby session: it comes from the once-a-minute count of TV provider connections.
        for (const x of (connections.streams || [])) {
          if (x.source !== 'aurora' || !x.userId || !owns(x.userId) || liveSeen.has(x.userId + '|' + x.device)) continue;
          out.push({ userId: x.userId, kind: 'live', title: x.channel || 'a channel', episode: '', device: x.device || '', client: 'Aurora', paused: false, since: x.since || 0 });
        }
        return send(res, 200, { at: now, watching: out });
      }
      // ----- Notices to this reseller's own customers (guard 1.33.0): they show in the customers' app like an announcement -----
      if (url.pathname === '/reseller/notices' && req.method === 'GET') {
        const now = Date.now();
        return send(res, 200, { notices: (store.announcements || []).filter((a) => a.audience && a.audience.type === 'reseller' && a.audience.id === r.id && a.byReseller === r.id && (!a.expires || a.expires > now)) });
      }
      if (url.pathname === '/reseller/notices' && req.method === 'POST') {
        let body;
        try { body = await readBody(req); } catch (e) { return send(res, 400, { error: e.message }); }
        const text = cleanText(body.text, 200);
        if (!text) return send(res, 400, { error: 'Write the message.' });
        const level = ['info', 'warn', 'bad'].includes(body.level) ? body.level : 'info';
        const hours = Number(body.hours);
        if (!Number.isFinite(hours) || hours < 1 || hours > 24 * 14) return send(res, 400, { error: 'It must last between 1 hour and 14 days.' });
        const live = (store.announcements || []).filter((a) => a.byReseller === r.id && (!a.expires || a.expires > Date.now()));
        if (live.length >= 5) return send(res, 400, { error: 'You can have 5 notices showing at once. Remove one first.' });
        if (overLimit('notice', r.id, 10, 3600000)) return send(res, 429, { error: 'That is a lot of notices. Try again in a little while.' });
        const a = { id: crypto.randomBytes(5).toString('hex'), text, level, at: Date.now(), expires: Date.now() + hours * 3600000, audience: { type: 'reseller', id: r.id }, by, byReseller: r.id };
        store.announcements = [a, ...(store.announcements || [])].slice(0, 100);
        recordAudit(by, `Sent a notice to their customers: "${text.slice(0, 60)}"`); saveStore();
        return send(res, 200, { ok: true, notice: a });
      }
      const nm = url.pathname.match(/^\/reseller\/notices\/([\w-]{1,32})$/);
      if (nm && req.method === 'DELETE') {
        const a = (store.announcements || []).find((x) => x.id === nm[1]);
        if (!a || a.byReseller !== r.id) return send(res, 404, { error: 'No such notice.' });
        store.announcements = store.announcements.filter((x) => x.id !== nm[1]); saveStore();
        return send(res, 200, { ok: true });
      }
      // ----- The contact details this reseller's customers see under Help (guard 1.33.0) -----
      if (url.pathname === '/reseller/support' && req.method === 'PUT') {
        let body;
        try { body = await readBody(req); } catch (e) { return send(res, 400, { error: e.message }); }
        const c = cleanSupport(body);
        if (c.error) return send(res, 400, { error: c.error });
        if (c.support) r.support = c.support; else delete r.support;
        recordAudit(by, c.support ? 'Updated the contact details their customers see' : 'Removed the contact details their customers see'); saveStore();
        return send(res, 200, { ok: true, support: r.support || null });
      }
      // ----- Where this reseller wants alerts (Telegram, Discord, ntfy or a web address) -----
      if (url.pathname === '/reseller/notify' && req.method === 'PUT') {
        let body;
        try { body = await readBody(req); } catch (e) { return send(res, 400, { error: e.message }); }
        const type = String(body.type || '');
        if (!type || type === 'off') { delete r.notify; saveStore(); return send(res, 200, { ok: true, notify: notifyPublic(r) }); }
        if (!NOTIFY_TYPES.includes(type)) return send(res, 400, { error: 'Choose Telegram, Discord, ntfy or a web address.' });
        const old = r.notify && r.notify.type === type ? r.notify : {};
        const next = { type, token: body.token ? String(body.token).trim() : old.token, chat: body.chat ? String(body.chat).trim() : old.chat, url: body.url ? String(body.url).trim() : old.url, topic: body.topic ? String(body.topic).trim() : old.topic,
          events: { ...NOTIFY_EVENTS, ...(r.notify && r.notify.events || {}) } };
        if (body.events && typeof body.events === 'object') for (const k of Object.keys(NOTIFY_EVENTS)) if (k in body.events) next.events[k] = !!body.events[k];
        next.endingDays = 'endingDays' in body ? cleanDays(body.endingDays, 4) || [3] : (r.notify && r.notify.endingDays) || [3];
        const t = notifyTarget(next);
        if (t.error) return send(res, 400, { error: t.error });
        r.notify = next; saveStore();
        return send(res, 200, { ok: true, notify: notifyPublic(r) });
      }
      if (url.pathname === '/reseller/notify/test' && req.method === 'POST') {
        const t = notifyTarget(r.notify);
        if (t.error) return send(res, 400, { error: r.notify ? t.error : 'Save where to send the alerts first.' });
        const now = Date.now(), list = (notifyWindow.get(r.id) || []).filter((q) => now - q < 3600000);
        if (list.length >= 30) return send(res, 429, { error: 'That is a lot of messages. Try again in a little while.' });
        list.push(now); notifyWindow.set(r.id, list);
        const out = await notifyPost(t, 'Aurora: test message', `This is a test from your Aurora reseller panel (${r.name}). If you can read it, alerts work.`, false);
        if (!out.ok) return send(res, 502, { error: friendlyNotifyError(r.notify.type, out) });
        return send(res, 200, { ok: true });
      }
      // ----- Sub-resellers (guard 1.21.0) -----
      if (url.pathname === '/reseller/subs' && req.method === 'POST') {
        if (r.parent) return send(res, 403, { error: 'Sub-resellers can not add sub-resellers of their own.' });
        let body;
        try { body = await readBody(req); } catch (e) { return send(res, 400, { error: e.message }); }
        const name = cleanText(body.name, 60);
        if (!name) return send(res, 400, { error: 'Give the sub-reseller a name.' });
        const userName = cleanUserName(body.userName);
        if (!userName) return send(res, 400, { error: 'The login name must be 3 to 32 letters, numbers, dots, dashes or underscores.' });
        const send0 = body.credits === undefined || body.credits === '' ? 0 : Number(body.credits);
        const minSend = subMinCredits();
        if (!Number.isInteger(send0) || send0 > 100000) return send(res, 400, { error: 'The credits must be a whole number.' });
        // A sub-reseller is only made together with credits (guard 1.72.0): checked here, before anything is created, so no app or script can skip it.
        if (send0 < minSend) return send(res, 400, { error: `Send at least ${minSend} credits with a new sub-reseller. The account was not created.` });
        if (send0 > r.credits) return send(res, 402, { error: `You have ${r.credits} credits, so you can not send ${send0}.` });
        if (subsOf(r).length >= MAX_SUBS) return send(res, 400, { error: `You can have up to ${MAX_SUBS} sub-resellers.` });
        const password = body.password ? String(body.password) : genPassword();
        if (password.length < 6 || password.length > 64) return send(res, 400, { error: 'The password must be 6 to 64 characters.' });
        const existing = await emby('GET', '/Users');
        if ((existing || []).some((u) => String(u.Name).toLowerCase() === userName.toLowerCase())) return send(res, 409, { error: 'That login name is taken. Try another.' });
        let user;
        try { user = await newEmbyAccount(userName, password); } catch (e) { return send(res, 502, { error: e.message }); }
        const id = crypto.randomBytes(4).toString('hex');
        const sub = { id, userId: user.Id, userName, name, contact: cleanText(body.contact, 100), credits: 0, status: 'active', plans: [...resellerPlanIds(r)], created: Date.now(), parent: r.id };
        resellerList()[id] = sub;
        try { await limitResellerAccount(user.Id); sub.limited = true; } catch (e) { log('Could not limit the sub-reseller account', userName, '-', e.message); }
        if (send0) { creditEntry(r, -send0, `Sent to ${name}`, by, { sub: id }); creditEntry(sub, send0, `From ${r.name}`, by, { from: r.id }); }
        saveStore();
        log('Sub-reseller added by', r.name + ':', name, `(${userName}) with`, send0, 'credits');
        copyAppDefaults(user.Id).catch(() => {});
        return send(res, 200, { ok: true, password, credits: r.credits });
      }
      const sm = url.pathname.match(/^\/reseller\/subs\/([\w-]{1,32})\/(credits|take|password|status)$/);
      if (sm && req.method === 'POST') {
        const sub = resellerList()[sm[1]];
        if (!sub || sub.parent !== r.id) return send(res, 404, { error: 'No such sub-reseller.' });
        if (resellerBusy.has(sub.id)) return send(res, 409, { error: 'That sub-reseller is busy. Try again in a moment.' });
        resellerBusy.add(sub.id);
        try {
          let body;
          try { body = await readBody(req); } catch (e) { return send(res, 400, { error: e.message }); }
          if (sm[2] === 'credits') {
            const amount = Number(body.amount);
            if (!Number.isInteger(amount) || amount < 1 || amount > 100000) return send(res, 400, { error: 'Send a whole number of credits, 1 or more.' });
            if (amount > r.credits) return send(res, 402, { error: `You have ${r.credits} credits, so you can not send ${amount}.` });
            creditEntry(r, -amount, `Sent to ${sub.name}`, by, { sub: sub.id });
            creditEntry(sub, amount, `From ${r.name}`, by, { from: r.id });
            saveStore();
            log('Credits', r.name, '->', sub.name, amount);
            return send(res, 200, { ok: true, credits: r.credits, subCredits: sub.credits });
          }
          // Taking credits back from a sub-reseller (guard 1.79.0): they go back to the reseller who sent them, never below nothing.
          if (sm[2] === 'take') {
            const amount = Number(body.amount);
            if (!Number.isInteger(amount) || amount < 1 || amount > 100000) return send(res, 400, { error: 'Take back a whole number of credits, 1 or more.' });
            if (amount > sub.credits) return send(res, 402, { error: `${sub.name} has ${sub.credits} credits, so you can not take back ${amount}.` });
            creditEntry(sub, -amount, `Taken back by ${r.name}`, by, { from: r.id });
            creditEntry(r, amount, `Taken back from ${sub.name}`, by, { sub: sub.id });
            recordAudit(by, `Took ${amount} credit${amount === 1 ? '' : 's'} back from the sub-reseller ${sub.name}`);
            saveStore();
            log('Credits', sub.name, '->', r.name, amount, '(taken back)');
            return send(res, 200, { ok: true, credits: r.credits, subCredits: sub.credits });
          }
          if (sm[2] === 'password') {
            const password = body.password ? String(body.password) : genPassword();
            if (password.length < 6 || password.length > 64) return send(res, 400, { error: 'The password must be 6 to 64 characters.' });
            try {
              await emby('POST', `/Users/${sub.userId}/Password`, { body: { Id: sub.userId, ResetPassword: true } });
              await emby('POST', `/Users/${sub.userId}/Password`, { body: { Id: sub.userId, CurrentPw: '', NewPw: password } });
            } catch (e) { return send(res, 502, { error: 'Could not change the password: ' + e.message }); }
            log('Password reset for sub-reseller', sub.name, 'by', r.name);
            return send(res, 200, { ok: true, password });
          }
          if (body.status !== 'active' && body.status !== 'suspended') return send(res, 400, { error: 'Choose active or suspended.' });
          sub.status = body.status;
          saveStore();
          log('Sub-reseller', sub.name, body.status === 'suspended' ? 'suspended' : 'restored', 'by', r.name);
          return send(res, 200, { ok: true, status: sub.status });
        } finally { resellerBusy.delete(sub.id); }
      }
      if (url.pathname === '/reseller/customers' && req.method === 'POST') {
        let body;
        try { body = await readBody(req); } catch (e) { return send(res, 400, { error: e.message }); }
        if (staffRec) { body.trial = true; if (!body.planId) body.planId = (store.plans || []).filter((p) => p.active !== false && resellerPlanIds(r).includes(p.id)).map((p) => p.id)[0]; }
        const username = cleanUserName(body.username);
        if (!username) return send(res, 400, { error: 'The username must be 3 to 32 letters, numbers, dots, dashes or underscores, starting with a letter or number.' });
        const password = body.password ? String(body.password) : genPassword();
        if (password.length < 6 || password.length > 64) return send(res, 400, { error: 'The password must be 6 to 64 characters.' });
        const plan = sellable(body.planId);
        if (!plan) return send(res, 400, { error: 'Choose one of your plans.' });
        const trial = !!body.trial, cost = trial ? 0 : planCredits(plan);
        if (trial && trialsPaused(r)) return send(res, 403, { error: TRIALS_PAUSED_TEXT });
        if (r.credits < cost) return send(res, 402, { error: `Not enough credits: this costs ${cost} and you have ${r.credits}.` });
        const today = localDay(new Date());
        if (trial && Object.values(store.users).filter((u) => u.reseller === r.id && u.trial && u.created && localDay(new Date(u.created)) === today).length >= trialCapOf(r)) return send(res, 429, { error: `You can start ${cfg.resellerTrialsPerDay} free trials a day. Try again tomorrow.` });
        const existing = await emby('GET', '/Users');
        if ((existing || []).some((u) => String(u.Name).toLowerCase() === username.toLowerCase())) return send(res, 409, { error: 'That username is taken. Try another.' });
        let user;
        try { user = await newEmbyAccount(username, password); } catch (e) { return send(res, 502, { error: e.message }); }
        if (trial) {
          store.users[user.Id] = { limit: plan.connections, expires: addDays(today, 2), categories: plan.categories ? [...plan.categories] : null, name: username, updated: Date.now(), plan: { id: plan.id, name: plan.name, price: 0, connections: plan.connections, length: 2, unit: 'day', categories: plan.categories || null, since: today } };
        } else applyPlan(user.Id, username, plan, 'today');
        const rec = store.users[user.Id];
        if (trial && !rec.catsCustom) { const tc = await trialCategoriesFor(r); if (tc) rec.categories = Array.isArray(rec.categories) ? rec.categories.filter((x) => tc.includes(x)) : tc; }
        rec.reseller = r.id; rec.trial = trial; rec.created = Date.now(); if (body.vod === true || plan.vod) rec.vod = true;
        rec.contact = { full: cleanText(body.fullName, 60), email: cleanText(body.email, 80), phone: cleanText(body.phone, 30), note: cleanText(body.note, 300) };
        creditEntry(r, -cost, trial ? 'Free trial' : plan.name, by, { customer: username, plan: plan.id });
        recordAudit(by, `Created the customer ${username} on ${trial ? 'a free trial' : plan.name} (${cost} credits)`);
        saveStore();
        log('Reseller', r.name, 'created', username, trial ? '(trial)' : plan.name, '-', cost, 'credits');
        copyAppDefaults(user.Id).catch(() => {});
        try { await enforce(user.Id); } catch (e) { log('Applying', username, 'failed:', e.message); }
        return send(res, 200, { ok: true, password, credits: r.credits, customer: publicCustomer(user.Id, rec) });
      }
      if (url.pathname === '/reseller/credit-request' && req.method === 'POST') {
        if (r.parent) return send(res, 403, { error: `Ask your reseller (${resellerList()[r.parent]?.name || 'the one who added you'}) for credits.` });
        let body;
        try { body = await readBody(req); } catch (e) { return send(res, 400, { error: e.message }); }
        const amount = Number(body.amount);
        if (!Number.isInteger(amount) || amount < 1 || amount > 1000) return send(res, 400, { error: 'Ask for a whole number of credits from 1 to 1000.' });
        if ((store.creditRequests || []).some((x) => x.reseller === r.id && x.status === 'pending')) return send(res, 409, { error: 'You already have a request waiting. Your provider will answer it.' });
        const entry = { id: crypto.randomBytes(5).toString('hex'), reseller: r.id, amount, note: cleanText(body.note, 200), at: Date.now(), status: 'pending' };
        store.creditRequests = [entry, ...(store.creditRequests || [])].slice(0, 300);
        saveStore();
        sendAlert('Aurora: credit request', `${r.name} asked for ${amount} credits.${entry.note ? '\n"' + entry.note + '"' : ''}`, false);
        return send(res, 200, { ok: true, request: entry });
      }
      if (url.pathname === '/reseller/renew-many' && req.method === 'POST') {
        let body;
        try { body = await readBody(req); } catch (e) { return send(res, 400, { error: e.message }); }
        const ids = [...new Set(Array.isArray(body.ids) ? body.ids.map(String) : [])].filter((id) => owns(id)).slice(0, 50);
        if (!ids.length) return send(res, 400, { error: 'Choose at least one of your customers.' });
        const plans = ids.map((id) => ({ id, plan: sellable(body.planId || store.users[id].plan?.id) }));
        const missing = plans.find((x) => !x.plan);
        if (missing) return send(res, 400, { error: `${store.users[missing.id].name} is on a plan you can't sell. Renew them one by one.` });
        const total = plans.reduce((n, x) => n + planCredits(x.plan), 0);
        if (r.credits < total) return send(res, 402, { error: `Not enough credits: this costs ${total} and you have ${r.credits}.` });
        for (const { id, plan } of plans) {
          const rec = store.users[id], cost = planCredits(plan);
          applyPlan(id, rec.name, plan, 'extend'); rec.trial = false;
          creditEntry(r, -cost, 'Renewed ' + plan.name, by, { customer: rec.name, plan: plan.id });
        }
        recordAudit(by, `Renewed ${ids.length} customers (${total} credits)`);
        saveStore();
        for (const { id } of plans) { try { await enforce(id); } catch (e) { log('Applying', id, 'failed:', e.message); } }
        return send(res, 200, { ok: true, renewed: ids.length, spent: total, credits: r.credits });
      }
      // ===== Reseller tools, part 2 (guard 1.51.0): labels, timeline, payments, coupons, inactive customers, import, messages =====
      const lm = url.pathname.match(/^\/reseller\/customers\/([\w-]{1,64})\/(labels|timeline|payments)$/);
      if (lm) {
        const cid = lm[1];
        if (!owns(cid)) return send(res, 404, { error: 'No such customer.' });
        const crec = store.users[cid];
        let cbody = {};
        if (req.method !== 'GET') { try { cbody = await readBody(req); } catch (e) { return send(res, 400, { error: e.message }); } }
        if (lm[2] === 'labels' && req.method === 'PUT') {
          crec.labels = cleanLabels(cbody.labels); crec.updated = Date.now(); saveStore();
          return send(res, 200, { ok: true, labels: crec.labels });
        }
        if (lm[2] === 'timeline' && req.method === 'GET') {
          const events = [];
          if (crec.created) events.push({ at: crec.created, text: 'Customer created' + (crec.trial ? ' on a free trial' : '') });
          for (const e of store.creditLog || []) if (e.reseller === r.id && e.customer === crec.name) events.push({ at: e.at, text: e.delta < 0 ? `${e.why} (${-e.delta} credits)` : e.why });
          const nameRe = new RegExp('\\b' + crec.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\b', 'i'), me2 = `${r.name} (reseller)`.slice(0, 40);
          for (const a of store.audit || []) if (a.by === me2 && nameRe.test(a.text) && !/^Created the customer|^Renewed .* on /.test(a.text)) events.push({ at: a.at, text: a.text });
          for (const pm of store.payments || []) if (pm.reseller === r.id && pm.userId === cid) events.push({ at: pm.at, text: `${pm.paid ? 'Payment received' : 'Payment due'}: $${pm.amount}${pm.method ? ' by ' + pm.method : ''}${pm.note ? ' (' + pm.note + ')' : ''}` });
          events.sort((a, b) => b.at - a.at);
          return send(res, 200, { events: events.slice(0, 60) });
        }
        if (lm[2] === 'payments' && req.method === 'POST') {
          const amount = Math.round(Number(cbody.amount) * 100) / 100;
          if (!Number.isFinite(amount) || amount <= 0 || amount > 100000) return send(res, 400, { error: 'Enter the amount as a number above 0.' });
          const at = /^\d{4}-\d{2}-\d{2}$/.test(String(cbody.date || '')) && String(cbody.date) <= localDay(new Date()) ? new Date(cbody.date + 'T12:00:00').getTime() : Date.now();
          const entry = { id: crypto.randomBytes(5).toString('hex'), reseller: r.id, userId: cid, name: crec.name, at, amount, paid: cbody.paid !== false, method: cleanText(cbody.method, 20), note: cleanText(cbody.note, 80), plan: (crec.plan && crec.plan.name) || '' };
          store.payments = [entry, ...(store.payments || [])].slice(0, 5000);
          recordAudit(by, `Recorded ${entry.paid ? 'a payment' : 'an amount due'} of $${amount} for ${crec.name}`); saveStore();
          return send(res, 200, { ok: true, payment: entry });
        }
      }
      if (url.pathname === '/reseller/payments' && req.method === 'GET') {
        const nm = Math.min(12, Math.max(1, Number(url.searchParams.get('months')) || 3)), since = new Date(new Date().getFullYear(), new Date().getMonth() - (nm - 1), 1).getTime();
        const mine = (store.payments || []).filter((x) => x.reseller === r.id);
        const list = mine.filter((x) => x.at >= since).slice(0, 300);
        const byMonth = new Map();
        for (const x of list) { const k = monthKey(x.at), m = byMonth.get(k) || { key: k, paid: 0, unpaid: 0 }; if (x.paid) m.paid += x.amount; else m.unpaid += x.amount; byMonth.set(k, m); }
        const owed = new Map();
        for (const x of mine) if (!x.paid) { const o = owed.get(x.userId) || { userId: x.userId, name: x.name, amount: 0, since: x.at, count: 0 }; o.amount += x.amount; o.count++; o.since = Math.min(o.since, x.at); owed.set(x.userId, o); }
        const names = new Map(Object.entries(store.users).map(([id, u]) => [id, (u.contact && u.contact.full) || '']));
        return send(res, 200, { payments: list, months: [...byMonth.values()].sort((a, b) => a.key.localeCompare(b.key)), owed: [...owed.values()].map((o) => ({ ...o, full: names.get(o.userId) || '' })).sort((a, b) => a.since - b.since), owedTotal: [...owed.values()].reduce((n, o) => n + o.amount, 0) });
      }
      const pmm = url.pathname.match(/^\/reseller\/payments\/([0-9a-f]{10})(?:\/(paid))?$/);
      if (pmm) {
        const pm = (store.payments || []).find((x) => x.id === pmm[1] && x.reseller === r.id);
        if (!pm) return send(res, 404, { error: 'No such payment.' });
        if (pmm[2] === 'paid' && req.method === 'POST') { let b2 = {}; try { b2 = await readBody(req); } catch (e) { return send(res, 400, { error: e.message }); } pm.paid = b2.paid !== false; saveStore(); return send(res, 200, { ok: true, payment: pm }); }
        if (!pmm[2] && req.method === 'DELETE') { store.payments = store.payments.filter((x) => x.id !== pm.id); recordAudit(by, `Removed a recorded payment for ${pm.name}`); saveStore(); return send(res, 200, { ok: true }); }
      }
      if (url.pathname === '/reseller/coupons' && req.method === 'GET') return send(res, 200, { coupons: r.coupons || [] });
      if (url.pathname === '/reseller/coupons' && req.method === 'POST') {
        let body;
        try { body = await readBody(req); } catch (e) { return send(res, 400, { error: e.message }); }
        if ((r.coupons || []).length >= 20) return send(res, 400, { error: 'You can keep up to 20 coupons. Delete one first.' });
        const type = body.type === 'amount' ? 'amount' : 'percent', value = Math.round(Number(body.value) * 100) / 100;
        if (!Number.isFinite(value) || value <= 0 || (type === 'percent' ? value > 90 : value > 1000)) return send(res, 400, { error: type === 'percent' ? 'A percent discount is from 1 to 90.' : 'A money discount is from 0.01 to 1000.' });
        let code = String(body.code || '').trim().toUpperCase();
        if (!code) code = 'SAVE' + crypto.randomBytes(2).toString('hex').toUpperCase();
        if (!/^[A-Z0-9]{3,20}$/.test(code)) return send(res, 400, { error: 'A code is 3 to 20 letters and numbers.' });
        if ((r.coupons || []).some((c) => c.code === code)) return send(res, 409, { error: 'You already have a coupon with that code.' });
        const expires = /^\d{4}-\d{2}-\d{2}$/.test(String(body.expires || '')) ? String(body.expires) : null;
        if (expires && expires < localDay(new Date())) return send(res, 400, { error: 'The end date has already passed.' });
        const max = Number(body.max) > 0 ? Math.min(10000, Math.round(Number(body.max))) : 0;
        const planIds = (Array.isArray(body.planIds) ? body.planIds : []).filter((id) => resellerPlanIds(r).includes(id));
        const c = { id: crypto.randomBytes(5).toString('hex'), code, type, value, expires, max, used: 0, planIds, on: true, at: Date.now() };
        r.coupons = [c, ...(r.coupons || [])];
        recordAudit(by, `Made the coupon ${code} (${couponLabel(c)})`); saveStore();
        return send(res, 200, { ok: true, coupon: c, coupons: r.coupons });
      }
      const cpm = url.pathname.match(/^\/reseller\/coupons\/([0-9a-f]{10})(?:\/(toggle))?$/);
      if (cpm) {
        const c = (r.coupons || []).find((x) => x.id === cpm[1]);
        if (!c) return send(res, 404, { error: 'No such coupon.' });
        if (cpm[2] === 'toggle' && req.method === 'POST') { c.on = c.on === false; saveStore(); return send(res, 200, { ok: true, coupons: r.coupons }); }
        if (!cpm[2] && req.method === 'DELETE') { r.coupons = r.coupons.filter((x) => x.id !== c.id); recordAudit(by, `Deleted the coupon ${c.code}`); saveStore(); return send(res, 200, { ok: true, coupons: r.coupons }); }
      }
      if (url.pathname === '/reseller/inactive' && req.method === 'GET') {
        const days = Math.min(180, Math.max(1, Math.round(Number(url.searchParams.get('days')) || 14)));
        let users;
        try { users = await emby('GET', '/Users'); } catch (e) { return send(res, 502, { error: "Can't reach Emby: " + e.message }); }
        const byId = new Map((Array.isArray(users) ? users : []).map((u) => [u.Id, u]));
        const rows = Object.entries(store.users).filter(([, u]) => u.reseller === r.id && !u.hold && !isExpired(u)).map(([id, u]) => {
          const t = Date.parse((byId.get(id) || {}).LastActivityDate || '') || 0;
          return { id, name: u.name, full: (u.contact && u.contact.full) || '', lastActive: t ? new Date(t).toISOString() : null, daysSince: t ? Math.floor((Date.now() - t) / 86400000) : null, expires: u.expires || null, daysLeft: u.expires ? daysUntil(u.expires) : null };
        }).filter((x) => x.daysSince == null || x.daysSince >= days).sort((a, b) => (b.daysSince == null ? 9999 : b.daysSince) - (a.daysSince == null ? 9999 : a.daysSince));
        return send(res, 200, { days, customers: rows.slice(0, 200) });
      }
      if (url.pathname === '/reseller/import' && req.method === 'POST') {
        let body;
        try { body = await readBody(req, 200000); } catch (e) { return send(res, 400, { error: e.message }); }
        const rows = (Array.isArray(body.rows) ? body.rows : []).slice(0, 50);
        if (!rows.length) return send(res, 400, { error: 'Add at least one customer to import.' });
        const plan = sellable(body.planId);
        if (!plan) return send(res, 400, { error: 'Choose one of your plans.' });
        const cost = planCredits(plan);
        let existing;
        try { existing = await emby('GET', '/Users'); } catch (e) { return send(res, 502, { error: "Can't reach Emby: " + e.message }); }
        const taken = new Set((existing || []).map((u) => String(u.Name).toLowerCase()));
        const cands = rows.map((row, i) => {
          const full = cleanText(row && row.full, 60), email = cleanText(row && row.email, 80), phone = cleanText(row && row.phone, 30), note = cleanText(row && row.note, 300);
          let username = cleanUserName(row && row.username);
          if (!username) { const base = slugName(full || (row && row.username) || email.split('@')[0]); username = base; for (let n = 2; taken.has(username.toLowerCase()) && n < 100; n++) username = (base + n).slice(0, 32); }
          const bad = !cleanUserName(username) ? 'That username is not valid.' : taken.has(username.toLowerCase()) ? 'That username is taken.' : email && !emailOk(email) ? 'That email does not look right.' : phone && !phoneOk(phone) ? 'That phone number does not look right.' : '';
          if (!bad) taken.add(username.toLowerCase());
          return { i, full, email, phone, note, username, error: bad };
        });
        const good = cands.filter((c) => !c.error);
        if (!good.length) return send(res, 400, { error: 'None of those rows can be imported.', results: cands.map((c) => ({ row: c.i, username: c.username, ok: false, error: c.error })) });
        if (r.credits < cost * good.length) return send(res, 402, { error: `Not enough credits: ${good.length} customers cost ${cost * good.length} and you have ${r.credits}.` });
        const results = [];
        for (const c of cands) {
          if (c.error) { results.push({ row: c.i, username: c.username, ok: false, error: c.error }); continue; }
          try {
            const pw = genPassword(), user = await newEmbyAccount(c.username, pw);
            applyPlan(user.Id, c.username, plan, 'today');
            const rec = store.users[user.Id];
            rec.reseller = r.id; rec.trial = false; rec.created = Date.now(); if (plan.vod) rec.vod = true;
            rec.contact = { full: c.full, email: c.email, phone: c.phone, note: c.note };
            creditEntry(r, -cost, plan.name, by, { customer: c.username, plan: plan.id });
            copyAppDefaults(user.Id).catch(() => {});
            try { await enforce(user.Id); } catch (e) { log('Applying', c.username, 'failed:', e.message); }
            results.push({ row: c.i, username: c.username, ok: true, password: pw, full: c.full, plan: plan.name });
          } catch (e) { results.push({ row: c.i, username: c.username, ok: false, error: e.message }); }
        }
        const made = results.filter((x) => x.ok).length;
        recordAudit(by, `Imported ${made} customers on ${plan.name} (${made * cost} credits)`); saveStore();
        return send(res, 200, { ok: true, created: made, failed: results.length - made, results, credits: r.credits });
      }
      if (url.pathname === '/reseller/messages' && req.method === 'GET') {
        const groups = new Map();
        for (const m of store.directMsgs || []) if (m.reseller === r.id) { const g = groups.get(m.batch) || { id: m.batch, at: m.at, text: m.text, count: 0 }; g.count++; groups.set(m.batch, g); }
        return send(res, 200, { sent: [...groups.values()].sort((a, b) => b.at - a.at).slice(0, 30) });
      }
      if (url.pathname === '/reseller/messages' && req.method === 'POST') {
        let body;
        try { body = await readBody(req); } catch (e) { return send(res, 400, { error: e.message }); }
        const ids = [...new Set(Array.isArray(body.ids) ? body.ids.map(String) : [])].filter((id) => owns(id)).slice(0, 40), text = cleanText(body.text, 300);
        if (!ids.length) return send(res, 400, { error: 'Choose at least one of your customers.' });
        if (!text) return send(res, 400, { error: 'Write the message first.' });
        if (overLimit('rmsg', r.id, 10, 3600000)) return send(res, 429, { error: 'That is a lot of messages. Please wait a little before sending more.' });
        const batch = crypto.randomBytes(5).toString('hex'), now = Date.now();
        store.directMsgs = [...ids.map((userId) => ({ id: crypto.randomBytes(5).toString('hex'), batch, reseller: r.id, userId, from: r.name, text, at: now })), ...(store.directMsgs || [])].slice(0, 3000);
        recordAudit(by, `Sent a message to ${ids.length} customer${ids.length === 1 ? '' : 's'}`); saveStore();
        return send(res, 200, { ok: true, sent: ids.length });
      }
      // ===== Reseller tools (guard 1.50.0): support inbox, problems, reports, prices, templates, activity, ledger, trial link =====
      const myTickets = () => (store.tickets || []).filter((t) => store.users[t.userId] && store.users[t.userId].reseller === r.id);
      if (url.pathname === '/reseller/tickets' && req.method === 'GET') {
        const list = myTickets().slice(0, 60).map((t) => ({ ...ticketPublic(t), full: (store.users[t.userId].contact || {}).full || '' }));
        return send(res, 200, { tickets: list, open: list.filter((t) => t.status === 'open').length });
      }
      const tkm = url.pathname.match(/^\/reseller\/tickets\/([\w-]{1,32})\/(reply|solve|reopen)$/);
      if (tkm && req.method === 'POST') {
        const t = myTickets().find((x) => x.id === tkm[1]);
        if (!t) return send(res, 404, { error: 'No such message.' });
        if (tkm[2] === 'reply') {
          let body;
          try { body = await readBody(req); } catch (e) { return send(res, 400, { error: e.message }); }
          const text = cleanText(body.text, 1000);
          if (!text) return send(res, 400, { error: 'Write a reply.' });
          t.messages.push({ from: 'reseller', by: r.name, text, at: Date.now() }); if (t.messages.length > 100) t.messages.shift();
          t.updated = Date.now(); t.unseen = false; t.status = 'open';
        } else { t.status = tkm[2] === 'solve' ? 'solved' : 'open'; t.unseen = false; }
        saveStore();
        return send(res, 200, { ok: true, ticket: ticketPublic(t) });
      }
      if (url.pathname === '/reseller/problems' && req.method === 'GET') {
        const mineNames = new Map(Object.values(store.users).filter((u) => u.reseller === r.id).map((u) => [String(u.name).toLowerCase(), u.name]));
        const since = Date.now() - 7 * 86400000, by2 = new Map();
        for (const x of store.reports || []) {
          if (x.at < since || !mineNames.has(String(x.user).toLowerCase())) continue;
          const k = String(x.channel).toLowerCase() + '|' + x.reason, e = by2.get(k) || { channel: x.channel, reason: x.reason, count: 0, users: new Set(), last: 0 };
          e.count++; e.users.add(mineNames.get(String(x.user).toLowerCase())); e.last = Math.max(e.last, x.at); by2.set(k, e);
        }
        const rows = [...by2.values()].sort((a, b) => b.users.size - a.users.size || b.last - a.last).slice(0, 30).map((e) => ({ channel: e.channel, reason: e.reason, count: e.count, customers: [...e.users].slice(0, 8), last: e.last }));
        return send(res, 200, { days: 7, problems: rows, customersAffected: new Set(rows.flatMap((x) => x.customers)).size });
      }
      if (url.pathname === '/reseller/reports' && req.method === 'GET') {
        const nm = Math.min(12, Math.max(1, Number(url.searchParams.get('months')) || 6)), planById = new Map((store.plans || []).map((p) => [p.id, p])), prices = r.prices || {}, cc = Number(r.creditCost) || 0;
        const now = new Date(), months = [];
        for (let i = nm - 1; i >= 0; i--) { const d = new Date(now.getFullYear(), now.getMonth() - i, 1); months.push({ key: d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0'), label: d.toLocaleString('en-US', { month: 'short', year: 'numeric' }), added: 0, trials: 0, renewed: 0, used: 0, revenue: 0, cost: 0, cash: 0, newCustomers: 0, unpriced: 0 }); }
        const byKey = new Map(months.map((m) => [m.key, m]));
        for (const e of store.creditLog || []) {
          if (e.reseller !== r.id || !e.customer) continue;
          const m = byKey.get(monthKey(e.at)); if (!m) continue;
          const trial = e.why === 'Free trial', renewal = /^Renewed/.test(e.why || '');
          if (trial) { m.trials++; continue; }
          if (e.delta > 0) continue;
          if (renewal) m.renewed++; else m.added++;
          const used = -e.delta; m.used += used;
          const planId = e.plan || ((store.plans || []).find((p) => p.name === String(e.why || '').replace(/^Renewed /, '')) || {}).id;
          if (prices[planId] > 0) { m.revenue += Number(prices[planId]); m.cost += used * cc; } else m.unpriced++;
        }
        for (const pm of store.payments || []) { if (pm.reseller !== r.id || !pm.paid) continue; const m = byKey.get(monthKey(pm.at)); if (m) m.cash += pm.amount; }
        for (const u of Object.values(store.users)) { if (u.reseller !== r.id || !u.created) continue; const m = byKey.get(monthKey(u.created)); if (m) m.newCustomers++; }
        const total = months.reduce((t, m) => ({ added: t.added + m.added, renewed: t.renewed + m.renewed, trials: t.trials + m.trials, used: t.used + m.used, revenue: t.revenue + m.revenue, cost: t.cost + m.cost, cash: t.cash + m.cash }), { added: 0, renewed: 0, trials: 0, used: 0, revenue: 0, cost: 0, cash: 0 });
        const mine = Object.values(store.users).filter((u) => u.reseller === r.id);
        return send(res, 200, { months, total, customers: mine.length, activeNow: mine.filter((u) => !isExpired(u) && !u.hold).length, pricesSet: Object.values(prices).some((v) => v > 0), creditCost: cc, estimate: true });
      }
      if (url.pathname === '/reseller/activity' && req.method === 'GET') {
        const me2 = `${r.name} (reseller)`.slice(0, 40);
        return send(res, 200, { activity: (store.audit || []).filter((a) => a.by === me2).slice(0, 100) });
      }
      if (url.pathname === '/reseller/ledger' && req.method === 'GET') {
        return send(res, 200, { ledger: (store.creditLog || []).filter((e) => e.reseller === r.id).slice(0, 500), credits: r.credits });
      }
      if (url.pathname === '/reseller/prices' && req.method === 'PUT') {
        let body;
        try { body = await readBody(req); } catch (e) { return send(res, 400, { error: e.message }); }
        const allowed = new Set(resellerPlanIds(r)), prices = {};
        for (const [id, v] of Object.entries(body.prices && typeof body.prices === 'object' ? body.prices : {})) {
          if (!allowed.has(id)) continue;
          const n = Math.round(Number(v) * 100) / 100;
          if (v === '' || v === null || !Number.isFinite(n) || n < 0 || n > 100000) continue;
          prices[id] = n;
        }
        const cc = body.creditCost === '' || body.creditCost == null ? 0 : Math.round(Number(body.creditCost) * 100) / 100;
        if (!Number.isFinite(cc) || cc < 0 || cc > 100000) return send(res, 400, { error: 'The credit cost must be a number from 0 up.' });
        r.prices = prices; r.creditCost = cc;
        recordAudit(by, 'Updated their own prices'); saveStore();
        return send(res, 200, { ok: true, prices, creditCost: cc });
      }
      if (url.pathname === '/reseller/templates' && req.method === 'PUT') {
        let body;
        try { body = await readBody(req); } catch (e) { return send(res, 400, { error: e.message }); }
        const t = {};
        for (const k of ['welcome', 'reminder', 'ending', 'expired']) { const v = cleanText(body[k], 600); if (v) t[k] = v; }
        r.templates = t; recordAudit(by, 'Updated their message templates'); saveStore();
        return send(res, 200, { ok: true, templates: t });
      }
      if (url.pathname === '/reseller/page-link' && req.method === 'POST') {
        let body;
        try { body = await readBody(req); } catch (e) { return send(res, 400, { error: e.message }); }
        if (body.regenerate === true || !r.pageCode) r.pageCode = newTrialCode();
        recordAudit(by, body.regenerate === true ? 'Made a new customer page link' : 'Made their customer page link'); saveStore();
        return send(res, 200, { ok: true, pageCode: r.pageCode });
      }
      if (url.pathname === '/reseller/trial-link' && req.method === 'POST') {
        let body;
        try { body = await readBody(req); } catch (e) { return send(res, 400, { error: e.message }); }
        if ((body.on === true || body.regenerate === true) && trialsPaused(r)) return send(res, 403, { error: TRIALS_PAUSED_TEXT });
        const t = r.trialLink || (r.trialLink = { on: false, code: '', made: 0 });
        if (body.regenerate === true || !t.code) t.code = newTrialCode();
        if (typeof body.on === 'boolean') t.on = body.on;
        recordAudit(by, `${t.on ? 'Switched on' : 'Switched off'} their free-trial link${body.regenerate === true ? ' (new code)' : ''}`); saveStore();
        return send(res, 200, { ok: true, trialLink: trialLinkState(r) });
      }
      const cm = url.pathname.match(/^\/reseller\/customers\/([\w-]{1,64})(?:\/(renew|password|signout|hold|vod|live|radio|adult|remind|quality|devices|device-remove|details))?$/);
      if (cm) {
        const id = cm[1], act = cm[2];
        if (!owns(id)) return send(res, 404, { error: 'No such customer.' });
        const rec = store.users[id];
        let body = {};
        if (req.method !== 'GET') { try { body = await readBody(req); } catch (e) { return send(res, 400, { error: e.message }); } }
        // Edit the customer's name, email, phone and note (guard 1.50.0).
        if (act === 'details' && req.method === 'PUT') {
          const c = { full: cleanText(body.full, 60), email: cleanText(body.email, 80), phone: cleanText(body.phone, 30), note: cleanText(body.note, 300) };
          if (c.email && !emailOk(c.email)) return send(res, 400, { error: 'That email address does not look right.' });
          if (c.phone && !phoneOk(c.phone)) return send(res, 400, { error: 'The phone number can only have digits, spaces, + - ( ) and dots.' });
          rec.contact = c; rec.updated = Date.now();
          recordAudit(by, `Changed the details of ${rec.name}`); saveStore();
          return send(res, 200, { ok: true, customer: publicCustomer(id, rec) });
        }
        // How this customer's viewing has been going (guard 1.33.0): the same report an administrator sees.
        if (act === 'quality' && req.method === 'GET') return send(res, 200, await qualityReport(id));
        // The devices this customer is signed in on, and removing just one of them (guard 1.33.0).
        if (act === 'devices' && req.method === 'GET') {
          let list = [];
          try { const d = await emby('GET', '/Devices', { query: { UserId: id } }); list = ((d && d.Items) || []).filter((x) => !x.LastUserId || x.LastUserId === id); } catch (e) { return send(res, 502, { error: "Can't reach Emby: " + e.message }); }
          const live = activeByUser(await sessionsShared()).get(id);
          return send(res, 200, { devices: list.filter((x) => x.Id !== 'aurora-guard').map((x) => ({ id: x.Id, name: x.Name || 'Device', app: x.AppName || '', last: x.DateLastActivity || '', active: !!(live && live.has(x.Id)) })).sort((a, b) => String(b.last).localeCompare(String(a.last))).slice(0, 30) });
        }
        if (act === 'device-remove' && req.method === 'POST') {
          const did = String(body.deviceId || '');
          if (!/^[\w.:-]{1,128}$/.test(did) || did === 'aurora-guard') return send(res, 400, { error: 'Choose a device from the list.' });
          let list = [];
          try { const d = await emby('GET', '/Devices', { query: { UserId: id } }); list = ((d && d.Items) || []).filter((x) => !x.LastUserId || x.LastUserId === id); } catch (e) { return send(res, 502, { error: "Can't reach Emby: " + e.message }); }
          const dev = list.find((x) => x.Id === did);
          if (!dev) return send(res, 404, { error: "That device isn't on this customer's account." });
          const sessions = ((await emby('GET', '/Sessions')) || []).filter((x) => x.DeviceId === did && x.UserId === id).map((x) => x.Id);
          try { await signOutDevice({ Id: id, Name: rec.name }, { name: dev.Name || 'Device', client: dev.AppName || '', deviceId: did, sessions }, 'Signed out by your reseller'); } catch (e) { return send(res, 502, { error: 'Could not remove it: ' + e.message }); }
          recordAudit(by, `Removed the device ${dev.Name || did} from ${rec.name}`); saveStore();
          return send(res, 200, { ok: true });
        }
        // The provider's movies and TV shows for this customer (a reseller can always switch it).
        // Live TV on or off for one of this reseller's customers (guard 1.62.0). If the administrator switched it off, the reseller can't switch it back on.
        if (act === 'live' && req.method === 'POST') {
          if (rec.noLive) return send(res, 403, { error: 'Your provider switched Live TV off for this customer. Ask them to switch it on.' });
          if (body.on === true) delete rec.noLiveRes; else rec.noLiveRes = true;
          rec.updated = Date.now();
          recordAudit(by, `${rec.noLiveRes ? 'Switched off' : 'Switched on'} Live TV for ${rec.name}`); saveStore();
          return send(res, 200, { ok: true, live: !(rec.noLive || rec.noLiveRes) });
        }
        // Radio on or off for one of this reseller's customers (guard 1.63.0). If the administrator switched it off, the reseller can't switch it back on.
        if (act === 'radio' && req.method === 'POST') {
          if (rec.noRadio) return send(res, 403, { error: 'Your provider switched Radio off for this customer. Ask them to switch it on.' });
          if (body.on === true) delete rec.noRadioRes; else rec.noRadioRes = true;
          rec.updated = Date.now();
          recordAudit(by, `${rec.noRadioRes ? 'Switched off' : 'Switched on'} Radio for ${rec.name}`); saveStore();
          return send(res, 200, { ok: true, radio: !(rec.noRadio || rec.noRadioRes) });
        }
        if (act === 'vod' && req.method === 'POST') {
          rec.vod = body.on === true; rec.updated = Date.now();
          recordAudit(by, `${rec.vod ? 'Switched on' : 'Switched off'} provider movies and TV for ${rec.name}`); saveStore();
          return send(res, 200, { ok: true, vod: rec.vod });
        }
        // When this customer is reminded in the app that their plan is ending (guard 1.26.0).
        if (act === 'remind' && req.method === 'POST') {
          if (body.days === null) delete rec.remind;
          else { const days = cleanDays(body.days); if (!days) return send(res, 400, { error: 'Give 1 to 5 reminder days, each between 1 and 60.' }); rec.remind = days; }
          rec.updated = Date.now();
          recordAudit(by, rec.remind ? `Set reminders for ${rec.name} to ${rec.remind.join(', ')} days before the end` : `Reminders for ${rec.name} follow the default`); saveStore();
          return send(res, 200, { ok: true, remind: rec.remind || null });
        }
        // Adult Live TV categories for this customer (guard 1.23.0). Whoever switches it on vouches that the customer is an adult.
        if (act === 'adult' && req.method === 'POST') {
          const on = body.on === true;
          if (!!rec.adult !== on) rec.adultReset = Date.now();
          rec.adult = on; rec.updated = Date.now();
          recordAudit(by, `${on ? 'Switched on' : 'Switched off'} adult channels for ${rec.name}`); saveStore();
          return send(res, 200, { ok: true, adult: rec.adult });
        }
        // Put a customer on hold (sign-in is switched off and their devices are signed out; the end date keeps running), or release them.
        if (act === 'hold' && req.method === 'POST') {
          const hold = !!body.hold;
          let until = null;
          if (hold && body.until) {
            if (!optOf(r, 'scheduling')) return featureOff(res, 'Pausing until a date');
            until = /^\d{4}-\d{2}-\d{2}$/.test(String(body.until)) ? String(body.until) : '';
            if (!until || until <= localDay(new Date()) || daysBetween(localDay(new Date()), until) > 120) return send(res, 400, { error: 'Pick a date from tomorrow to 120 days away.' });
          }
          try { await holdCustomer(id, hold, by, { until, keepTime: body.keepTime !== false }); } catch (e) { return send(res, e.http || 502, { error: e.message }); }
          return send(res, 200, { ok: true, hold, until });
        }
        // Delete a customer's account for good (their credits are not refunded).
        if (!act && req.method === 'DELETE') {
          try { await emby('DELETE', `/Users/${id}`); } catch (e) { if (e.status !== 404) return send(res, 502, { error: 'Could not delete the account: ' + e.message }); }
          const name = rec.name;
          delete store.users[id]; delete store.disabledByGuard[id]; delete store.firstSeen[id];
          recordAudit(by, `Deleted the customer ${name}`); saveStore();
          log('Reseller', r.name, 'deleted', name);
          return send(res, 200, { ok: true });
        }
        if (!act && req.method === 'PUT') {
          rec.contact = { full: cleanText(body.fullName, 60), email: cleanText(body.email, 80), phone: cleanText(body.phone, 30), note: cleanText(body.note, 300) };
          rec.updated = Date.now(); saveStore();
          return send(res, 200, { ok: true });
        }
        if (act === 'renew' && req.method === 'POST') {
          const plan = sellable(body.planId || rec.plan?.id);
          if (!plan) return send(res, 400, { error: 'Choose one of your plans.' });
          const cost = planCredits(plan);
          if (r.credits < cost) return send(res, 402, { error: `Not enough credits: this costs ${cost} and you have ${r.credits}.` });
          applyPlan(id, rec.name, plan, 'extend');
          rec.trial = false;
          creditEntry(r, -cost, 'Renewed ' + plan.name, by, { customer: rec.name, plan: plan.id });
          recordAudit(by, `Renewed ${rec.name} on ${plan.name} (${cost} credits)`);
          saveStore();
          try { await enforce(id); } catch (e) { log('Applying', rec.name, 'failed:', e.message); }
          return send(res, 200, { ok: true, credits: r.credits, expires: rec.expires });
        }
        if (act === 'password' && req.method === 'POST') {
          const password = body.password ? String(body.password) : genPassword();
          if (password.length < 6 || password.length > 64) return send(res, 400, { error: 'The password must be 6 to 64 characters.' });
          try {
            await emby('POST', `/Users/${id}/Password`, { body: { Id: id, ResetPassword: true } });
            await emby('POST', `/Users/${id}/Password`, { body: { Id: id, CurrentPw: '', NewPw: password } });
          } catch (e) { return send(res, 502, { error: 'Could not change the password: ' + e.message }); }
          recordAudit(by, `Reset the password of ${rec.name}`); saveStore();
          return send(res, 200, { ok: true, password });
        }
        if (act === 'signout' && req.method === 'POST') {
          const devices = activeByUser(await emby('GET', '/Sessions')).get(id);
          let n = 0;
          for (const d of devices ? devices.values() : []) { try { await signOutDevice({ Id: id, Name: rec.name }, d, 'Signed out by your reseller'); n++; } catch { /* next */ } }
          return send(res, 200, { ok: true, signedOut: n });
        }
      }
      return send(res, 404, { error: 'Not found' });
    } finally { resellerBusy.delete(r.id); }
  }

  // ----- Speed test, upload half (guard 1.14.0): the app sends a few seconds of data and times it itself. The data is thrown away. -----
  if (url.pathname === '/speedtest/up' && req.method === 'POST') {
    const me = await userOfToken(token, url.searchParams.get('userId'));
    if (!me) { req.resume(); return send(res, 401, { error: 'Not signed in' }); }
    const c = speedCount.get(me.Id);
    if (!c || Date.now() - c.since > 3600000) speedCount.set(me.Id, { n: 1, since: Date.now() });
    else if (++c.n > 12) { req.resume(); return send(res, 429, { error: 'That is a lot of speed tests. Please try again in a little while.' }); }
    let size = 0, done = false;
    const cap = 48 * 1024 * 1024;
    const finish = () => { if (done) return; done = true; send(res, 200, { ok: true, bytes: size }); };
    req.on('data', (chunk) => { size += chunk.length; if (size > cap) { finish(); req.destroy(); } });
    req.on('end', finish);
    req.on('error', () => { /* the app stopped sending: nothing to answer */ });
    return;
  }
  // ----- Notifications, support, referrals and stats: the signed-in customer's own (guard 1.11.0) -----
  if (url.pathname === '/inbox' && req.method === 'GET') {
    const me = await userOfToken(token, url.searchParams.get('userId'));
    if (!me) return send(res, 401, { error: 'Not signed in' });
    return send(res, 200, await inboxFor(me));
  }
  if (url.pathname === '/inbox/read' && req.method === 'POST') {
    const me = await userOfToken(token, url.searchParams.get('userId'));
    if (!me) return send(res, 401, { error: 'Not signed in' });
    (store.inboxRead || (store.inboxRead = {}))[me.Id] = Date.now();
    saveStore();
    return send(res, 200, { ok: true });
  }
  if (url.pathname === '/support' && (req.method === 'GET' || req.method === 'POST') && url.searchParams.get('userId')) {
    const me = await userOfToken(token, url.searchParams.get('userId'));
    if (!me) return send(res, 401, { error: 'Not signed in' });
    const mine = (store.tickets || []).filter((x) => x.userId === me.Id);
    if (req.method === 'GET') return send(res, 200, { ticket: mine[0] ? ticketPublic(mine[0]) : null });
    let body;
    try { body = await readBody(req); } catch (e) { return send(res, 400, { error: e.message }); }
    const text = cleanText(body.text, 1000);
    if (!text) return send(res, 400, { error: 'Write a message first.' });
    const c = supportCount.get(me.Id);
    if (!c || Date.now() - c.since > 3600000) supportCount.set(me.Id, { n: 1, since: Date.now() });
    else if (++c.n > 10) return send(res, 429, { error: 'That is a lot of messages. Please wait a little.' });
    let t = mine[0] && mine[0].status === 'open' ? mine[0] : null;
    const rec = store.users[me.Id];
    if (!t) {
      t = { id: crypto.randomBytes(5).toString('hex'), userId: me.Id, name: me.Name, status: 'open', at: Date.now(), messages: [], resellerName: rec?.reseller ? (resellerList()[rec.reseller]?.name || '') : '' };
      store.tickets = [t, ...(store.tickets || [])].slice(0, 500);
    }
    t.messages.push({ from: 'user', text, at: Date.now() });
    if (t.messages.length > 100) t.messages.shift();
    if (body.diag) t.diag = cleanDiag(body.diag);
    t.updated = Date.now(); t.unseen = true;
    saveStore();
    if (t.messages.filter((m) => m.from === 'user').length === 1) sendAlert('Aurora: support message', `${me.Name}: ${text.slice(0, 200)}`, false);
    return send(res, 200, { ok: true, ticket: ticketPublic(t) });
  }
  if (url.pathname === '/referral' && req.method === 'GET') {
    const me = await userOfToken(token, url.searchParams.get('userId'));
    if (!me) return send(res, 401, { error: 'Not signed in' });
    const rec = store.users[me.Id];
    const friends = Object.values(store.users).filter((u) => u.referredBy === me.Id).map((u) => ({ name: u.name, at: u.referredAt || 0 }));
    const refR = rec && rec.reseller ? resellerList()[rec.reseller] : null, managed = !!(refR && refR.status === 'active' && optOf(refR, 'referrals')), rw = managed ? rewardOf(refR) : null;
    if (managed) return send(res, 200, { enabled: true, managed: true, by: refR.name, days: rw.type === 'days' ? rw.days : 0, reward: rw.type === 'days' ? `${rw.days} free days` : `${rw.percent}% off a renewal`, code: referralCode(me.Id, me.Name), friends: Object.values(store.users).filter((u) => u.referredBy === me.Id).map((u) => ({ name: u.name, at: u.referredAt || 0 })), earned: 0, canRedeem: false, trialLink: refR.trialLink && refR.trialLink.on ? refR.trialLink.code : '' });
    return send(res, 200, { enabled: cfg.referralDays > 0, days: cfg.referralDays, code: cfg.referralDays > 0 ? referralCode(me.Id, me.Name) : null, friends, earned: friends.length * cfg.referralDays, canRedeem: cfg.referralDays > 0 && !rec?.referredBy && !me.Policy?.IsAdministrator });
  }
  if (url.pathname === '/referral/redeem' && req.method === 'POST') {
    let body;
    try { body = await readBody(req); } catch (e) { return send(res, 400, { error: e.message }); }
    const me = await userOfToken(token, String(body.userId || ''));
    if (!me) return send(res, 401, { error: 'Not signed in' });
    if (!(cfg.referralDays > 0)) return send(res, 400, { error: 'Referrals are switched off.' });
    if (me.Policy?.IsAdministrator) return send(res, 400, { error: 'Administrator accounts cannot use a code.' });
    const code = String(body.code || '').trim().toUpperCase();
    const mine = store.users[me.Id] || (store.users[me.Id] = { limit: cfg.defaultLimit, expires: null, name: me.Name, updated: Date.now(), created: Date.now() });
    if (mine.trial) return send(res, 400, { error: 'Codes can be used once you have a paid plan.' });
    if (mine.referredBy) return send(res, 409, { error: 'You have already used a code.' });
    const refId = Object.keys(store.users).find((id) => store.users[id].refCode === code);
    if (!refId || refId === me.Id) return send(res, 404, { error: 'That code was not found.' });
    if (store.users[refId].trial) return send(res, 400, { error: 'That code can only be used once your friend has a paid plan.' });
    if (store.users[refId].referredBy === me.Id) return send(res, 409, { error: 'That friend already used your code, so you can\'t use theirs.' });
    if (!mine.created && !Object.keys(store.firstSeen[me.Id] || {}).length) mine.created = Date.now(); // first time we see this account: its 14 days start now
    const seen = Math.min(mine.created || Infinity, ...Object.values(store.firstSeen[me.Id] || {}));
    if (Number.isFinite(seen) && Date.now() - seen > 14 * 86400000) return send(res, 409, { error: 'Codes can be used in the first 14 days of an account.' });
    const yearAgo = Date.now() - 365 * 86400000;
    if (Object.values(store.users).filter((u) => u.referredBy === refId && (u.referredAt || 0) > yearAgo).length >= cfg.referralMaxPerYear) return send(res, 409, { error: 'That code has reached its limit.' });
    mine.referredBy = refId; mine.referredAt = Date.now();
    const refReseller = store.users[refId].reseller ? resellerList()[store.users[refId].reseller] : null;
    if (refReseller && refReseller.status === 'active' && optOf(refReseller, 'referrals')) {
      store.refRewards = [{ id: crypto.randomBytes(5).toString('hex'), reseller: refReseller.id, referrerId: refId, referrerName: store.users[refId].name, friendId: me.Id, friendName: me.Name, at: Date.now(), status: 'pending' }, ...(store.refRewards || [])].slice(0, 2000);
      recordAudit('Referral', `${me.Name} used the code of ${store.users[refId].name}; ${refReseller.name} will choose the reward`); saveStore();
      return send(res, 200, { ok: true, days: 0, managed: true, expires: mine.expires });
    }
    const gotYou = giveDays(me.Id, cfg.referralDays, 'referral code'), gotThem = giveDays(refId, cfg.referralDays, `referral: ${me.Name} joined`);
    recordAudit('Referral', `${me.Name} used the code of ${store.users[refId].name}${gotYou ? ` (+${cfg.referralDays} days each)` : ' (no end date to extend)'}`);
    saveStore();
    try { await enforce(me.Id); if (gotThem) await enforce(refId); } catch { /* applied at the next check */ }
    return send(res, 200, { ok: true, days: gotYou ? cfg.referralDays : 0, expires: mine.expires });
  }
  if (url.pathname === '/stats' && req.method === 'GET') {
    const me = await userOfToken(token, url.searchParams.get('userId'));
    if (!me) return send(res, 401, { error: 'Not signed in' });
    return send(res, 200, statsFor(me.Id));
  }

  // The channels admins and moderators added or fixed: every signed-in account reads them, so every app can show them (guard 1.28.0).
  if (url.pathname === '/channels' && req.method === 'GET') {
    const me = await userOfToken(token, url.searchParams.get('userId'));
    if (!me) return send(res, 401, { error: 'Not signed in' });
    return send(res, 200, chanPublic(false));
  }


  // Radio stations for the Radio tab (guard 1.63.0): any signed-in account that has Radio switched on.
  if (url.pathname === '/radio/stations' && req.method === 'GET') {
    const me = await userOfToken(token, url.searchParams.get('userId'));
    if (!me) return send(res, 401, { error: 'Not signed in' });
    if (!me.Policy?.IsAdministrator && !radioAllowed(store.users[me.Id])) return send(res, 403, { error: 'Radio is not switched on for this account.' });
    const c = radioCfg();
    if (!c.enabled) return send(res, 200, { enabled: false, stations: [], note: '' });
    const tag = cleanText(url.searchParams.get('tag'), 30).toLowerCase(), q = cleanText(url.searchParams.get('q'), 40).toLowerCase();
    const hidden = new Set(c.hidden.map((h) => h.id));
    const own = c.stations.filter((s) => (!tag || (s.genre || '').toLowerCase().includes(tag)) && (!q || s.name.toLowerCase().includes(q)));
    let dir = [], note = '';
    try { dir = (await radioDirectory(tag, q, c.country)).filter((s) => !hidden.has(s.id)); } catch (e) { note = 'The station directory did not answer. Your own stations are shown.'; }
    const ownUrls = new Set(own.map((s) => s.url));
    return send(res, 200, { enabled: true, country: c.country, stations: [...own.map((s) => radioPublic(s, true)), ...dir.filter((s) => !ownUrls.has(s.url)).map((s) => radioPublic(s, false))], note });
  }

  // The app says "still listening" while a station plays (guard 1.63.0). { id, name, device }, or { stop: true } when it stops.
  if (url.pathname === '/radio/now' && req.method === 'POST') {
    const me = await userOfToken(token, url.searchParams.get('userId'));
    if (!me) return send(res, 401, { error: 'Not signed in' });
    let body;
    try { body = await readBody(req); } catch (e) { return send(res, 400, { error: e.message }); }
    if (body.stop) { radioNow.delete(me.Id); return send(res, 200, { ok: true }); }
    if (!me.Policy?.IsAdministrator && !radioAllowed(store.users[me.Id])) return send(res, 403, { error: 'Radio is not switched on for this account.' });
    if (overLimit('radio-now', me.Id, 300, 3600000)) return send(res, 429, { error: 'Slow down.' });
    const id = cleanText(body.id, 50), name = cleanText(body.name, 60);
    if (!id || !name) return send(res, 400, { error: 'id and name are required' });
    const now = Date.now(), prev = radioNow.get(me.Id), same = prev && prev.id === id && now - prev.last < 120000;
    const secs = same ? Math.min(90, Math.round((now - prev.last) / 1000)) : 0;
    radioNow.set(me.Id, { userId: me.Id, name: me.Name, id, station: name, device: cleanText(body.device, 40), since: same ? prev.since : now, last: now });
    radioNoteDay(localDay(new Date()), id, name, me.Id, secs);
    return send(res, 200, { ok: true });
  }
  // The administrator's own stations with team names, for the Listen button on a game (guard 1.63.0).
  if (url.pathname === '/radio/teams' && req.method === 'GET') {
    const me = await userOfToken(token, url.searchParams.get('userId'));
    if (!me) return send(res, 401, { error: 'Not signed in' });
    if (!me.Policy?.IsAdministrator && !radioAllowed(store.users[me.Id])) return send(res, 200, { enabled: false, stations: [] });
    const c = radioCfg();
    return send(res, 200, { enabled: c.enabled, stations: c.enabled ? c.stations.filter((s) => (s.teams || []).length).map((s) => radioPublic(s, true)) : [] });
  }

  // Download progress for a person's own requests (guard 1.69.0). The app sends the titles the person asked for; the guard matches them
  // against SABnzbd and answers only about those titles, never the other release names in the queue.
  if (url.pathname === '/requests/progress' && req.method === 'POST') {
    const me = await userOfToken(token, url.searchParams.get('userId'));
    if (!me) return send(res, 401, { error: 'Not signed in' });
    if (overLimit('reqprog', me.Id, 1500, 3600000)) return send(res, 429, { error: 'Slow down.' });
    let body;
    try { body = await readBody(req, 64 * 1024); } catch (e) { return send(res, 400, { error: e.message }); }
    if (!sabBase()) return send(res, 200, { configured: false, items: {} });
    try {
      const snap = await sabSnapshot();
      return send(res, 200, { configured: true, at: Date.now(), items: requestProgress(Array.isArray(body.items) ? body.items.slice(0, 60) : [], snap) });
    } catch (e) { return send(res, 502, { configured: true, error: 'The downloader did not answer.' }); }
  }

  // A device sends its recent app log (guard 1.67.0).
  // A channel that would not play (guard 1.85.0): the apps send its name so the guard can warn everyone when several people hit the same one.
  // Remote Help, the customer's side (guard 1.89.0): start (get a code), beat (send a picture, take key presses), stop.
  if (/^\/help\/(start|beat|stop|keys)$/.test(url.pathname) && req.method === 'POST') {
    const me = await userOfToken(token, url.searchParams.get('userId'));
    if (!me) return send(res, 401, { error: 'Not signed in' });
    if (cfg.remoteHelp === false) return send(res, 404, { error: 'Remote Help is switched off on this server.' });
    let body;
    try { body = await readBody(req, 700 * 1024); } catch (e) { return send(res, 400, { error: e.message }); }
    if (url.pathname === '/help/start') {
      if (overLimit('help-start', me.Id, 12, 3600000)) return send(res, 429, { error: 'Too many help codes in an hour. Try again later.' });
      const x = helpStart(me, body);
      if (!x) return send(res, 503, { error: 'Support is busy right now. Try again in a few minutes.' });
      return send(res, 200, { code: x.code, minutes: HELP_CODE_MS / 60000 });
    }
    if (url.pathname === '/help/stop') { const x = helpSessions.get(String(body.code || '')); if (x && x.userId === me.Id) helpEnd(x, 'the customer stopped it'); return send(res, 200, { ok: true }); }
    if (url.pathname === '/help/keys') return send(res, 200, await helpKeysWait(me, body));
    return send(res, 200, helpBeat(me, body));
  }
  if (url.pathname === '/live-fail' && req.method === 'POST') {
    const me = await userOfToken(token, url.searchParams.get('userId'));
    if (!me) return send(res, 401, { error: 'Not signed in' });
    if (overLimit('live-fail', me.Id, 30, 3600000)) return send(res, 429, { error: 'Slow down.' });
    let body;
    try { body = await readBody(req, 4096); } catch (e) { return send(res, 400, { error: e.message }); }
    const name = cleanText(body.name, 60), kind = body.kind === 'stalling' ? 'stalling' : 'down';
    if (name) { liveTroubleNote(me.Id, name, kind); liveTroubleAutoReport(name, kind, { name: me.Name, device: cleanText(body.device, 60) }); }
    return send(res, 200, { ok: true });
  }
  if (url.pathname === '/guide' && req.method === 'GET') return guideRoute(req, res, url, token);
  if (url.pathname === '/applog' && req.method === 'POST') {
    const me = await userOfToken(token, url.searchParams.get('userId'));
    if (!me) return send(res, 401, { error: 'Not signed in' });
    if (overLimit('applog', me.Id, 24, 3600000)) return send(res, 429, { error: 'Slow down.' });
    let body;
    try { body = await readBody(req, 256 * 1024); } catch (e) { return send(res, 400, { error: e.message }); }
    return send(res, 200, { ok: true, kept: noteAppLog(me, body) });
  }

  // Subtitles from the internet (guard 1.66.0). The app asks; the guard searches and downloads through Emby with its own key, so it works for
  // every account whatever its Emby rights are. Emby needs a subtitle source set up (Emby, Settings, Subtitles: OpenSubtitles).
  if ((url.pathname === '/subtitles/search' || url.pathname === '/subtitles/download') && req.method === 'POST') {
    const me = await userOfToken(token, url.searchParams.get('userId'));
    if (!me) return send(res, 401, { error: 'Not signed in' });
    let body;
    try { body = await readBody(req); } catch (e) { return send(res, 400, { error: e.message }); }
    const itemId = String(body.itemId || '');
    if (!/^[\w-]{1,64}$/.test(itemId)) return send(res, 400, { error: 'itemId is required' });
    // The account must be allowed to see this title.
    try { await emby('GET', `/Users/${me.Id}/Items/${itemId}`, { token }); } catch { return send(res, 403, { error: 'That title is not available to this account.' }); }
    const noSource = { error: "Subtitle search isn't set up on the server yet. Ask your provider to turn on a subtitle source (OpenSubtitles) in Emby.", setup: true };
    if (url.pathname === '/subtitles/search') {
      const lang = String(body.language || 'eng').toLowerCase();
      if (!/^[a-z]{3}$/.test(lang)) return send(res, 400, { error: 'language must be a three-letter code, like eng' });
      if (overLimit('subs-search', me.Id, 60, 86400000)) return send(res, 429, { error: 'That is a lot of searches for one day. Try again tomorrow.' });
      let list;
      try { list = await emby('GET', `/Items/${itemId}/RemoteSearch/Subtitles/${lang}`, { query: { IsPerfectMatch: 'false' } }); } catch (e) { return send(res, 502, e.status === 404 || e.status === 400 || e.status === 500 ? noSource : { error: `The subtitle search failed: ${e.message}` }); }
      const out = (Array.isArray(list) ? list : []).filter((s) => s && s.Id).map((s) => ({
        id: String(s.Id), name: cleanText(s.Name, 140), provider: cleanText(s.ProviderName, 30), format: cleanText(s.Format, 8), lang: cleanText(s.ThreeLetterISOLanguageName || lang, 3),
        downloads: Number(s.DownloadCount) || 0, rating: Number(s.CommunityRating) || 0, hash: !!s.IsHashMatch, hearing: !!s.IsHearingImpaired,
      })).sort((a, b) => (b.hash - a.hash) || (b.downloads - a.downloads)).slice(0, 30);
      return send(res, 200, { results: out });
    }
    const subId = String(body.subtitleId || '');
    if (!subId || subId.length > 600) return send(res, 400, { error: 'subtitleId is required' });
    if (overLimit('subs-get', me.Id, 15, 86400000)) return send(res, 429, { error: "You've added the most subtitles allowed for one day. Try again tomorrow." });
    try { await emby('POST', `/Items/${itemId}/RemoteSearch/Subtitles/${encodeURIComponent(subId)}`); } catch (e) { return send(res, 502, e.status === 404 || e.status === 400 ? noSource : { error: `The subtitle could not be added: ${e.message}` }); }
    log(`${me.Name} added an online subtitle to ${itemId}`);
    return send(res, 200, { ok: true });
  }

  // Everything else: Emby administrators only.
  if (tooManyFailures(ip)) return send(res, 429, { error: 'Too many failed attempts. Try again in a few minutes.' });
  let admin = false, mod = null;
  try { admin = await isAdminToken(token); } catch (e) { return send(res, 502, { error: `Can't reach Emby to check who you are: ${e.message}` }); }
  if (!admin) {
    try { mod = await modOfToken(token, url.searchParams.get('modUser')); } catch { mod = null; }
    if (!mod) { noteFailure(ip); return send(res, 403, { error: 'Emby administrators only' }); }
    if (!modAllowed(req.method, url.pathname)) return send(res, 403, { error: "That isn't available to moderators." });
  }

  // Who changed what: every change made through the admin endpoints is written down with the admin's name (the app sends it).
  const auditBy = mod ? `${mod.Name} (moderator)`.slice(0, 40) : String(url.searchParams.get('by') || req.headers['x-aurora-user'] || '').replace(/[^\p{L}\p{N} ._'-]/gu, '').trim().slice(0, 40) || 'an admin';
  // Reseller PIN (guard 1.34.0): its own routes, and the lock on the Resellers tab and credit requests.
  if (url.pathname === '/reseller-pin' && req.method === 'GET') return send(res, 200, { set: !!store.resellerPin, unlocked: pinIsUnlocked(token) });
  if (url.pathname === '/reseller-pin/unlock' && req.method === 'POST') {
    let body;
    try { body = await readBody(req); } catch (e) { return send(res, 400, { error: e.message }); }
    if (!store.resellerPin) return send(res, 200, { ok: true, unlocked: true });
    const c = pinCheck(token, body.pin, ip);
    if (!c.ok) { if (c.wrong) recordAudit(auditBy, 'Entered a wrong Admin PIN'); return send(res, c.wait ? 429 : 403, { error: c.error }); }
    pinUnlocked.set(tokenKey(token), Date.now() + PIN_IDLE_MS);
    return send(res, 200, { ok: true, unlocked: true });
  }
  if (url.pathname === '/reseller-pin/lock' && req.method === 'POST') { pinUnlocked.delete(tokenKey(token)); return send(res, 200, { ok: true }); }
  if (url.pathname === '/reseller-pin' && req.method === 'PUT') {
    let body;
    try { body = await readBody(req); } catch (e) { return send(res, 400, { error: e.message }); }
    if (store.resellerPin) { const c = pinCheck(token, body.current, ip); if (!c.ok) return send(res, c.wait ? 429 : 403, { error: c.wrong ? 'The current PIN is not right.' : c.error }); }
    if (body.pin === null) {
      if (!store.resellerPin) return send(res, 200, { ok: true, set: false });
      delete store.resellerPin; pinUnlocked.clear(); recordAudit(auditBy, 'Removed the Admin PIN'); saveStore();
      return send(res, 200, { ok: true, set: false });
    }
    if (!/^\d{4}$/.test(String(body.pin || ''))) return send(res, 400, { error: 'The PIN must be exactly 4 digits.' });
    const had = !!store.resellerPin, salt = crypto.randomBytes(16).toString('hex');
    store.resellerPin = { salt, hash: pinHash(body.pin, salt), at: Date.now(), by: auditBy };
    pinUnlocked.clear(); pinUnlocked.set(tokenKey(token), Date.now() + PIN_IDLE_MS); // whoever sets it is let in
    recordAudit(auditBy, had ? 'Changed the Admin PIN' : 'Set an Admin PIN'); saveStore();
    return send(res, 200, { ok: true, set: true });
  }
  if (!mod && store.resellerPin && PIN_LOCKED_PATH.test(url.pathname) && !pinIsUnlocked(token)) return send(res, 423, { error: 'Enter the Admin PIN to open this.', pinRequired: true });
  if (url.pathname === '/audit' && req.method === 'POST') {
    let body;
    try { body = await readBody(req); } catch (e) { return send(res, 400, { error: e.message }); }
    const text = String(body.text || '').replace(/\s+/g, ' ').trim().slice(0, 240);
    if (!text) return send(res, 400, { error: 'text is required' });
    recordAudit(auditBy, text); saveStore();
    return send(res, 200, { ok: true });
  }
  if (url.pathname === '/mod/emby') {
    let body = null;
    if (req.method === 'POST') { try { body = await readBody(req); } catch (e) { return send(res, 400, { error: e.message }); } }
    try { return await modEmby(req, url, res, body); } catch (e) { return send(res, e.status === 404 ? 404 : 502, { error: e.message }); }
  }
  if (req.method !== 'GET') {
    const subjectId = (url.pathname.match(/^\/(?:limits|sharing)\/([\w-]{1,64})/) || [])[1];
    const subject = subjectId ? (store.users[subjectId]?.name || store.sharing?.[subjectId]?.name || '') : '';
    res.on('finish', () => {
      if (res.statusCode >= 400) return;
      const text = describeChange(req, url, subject);
      if (text) { recordAudit(auditBy, text); try { saveStore(); } catch (e) { log('Could not save the audit log:', e.message); } }
    });
  }
  if (await chanRoutes(req, url, res, auditBy)) return;
  // Requests (Seerr) import (admin): what is going on, and import now.
  if (url.pathname === '/requests-sync' && req.method === 'GET') {
    const st = requestsState();
    let pending = null;
    try {
      const users = (await emby('GET', '/Users')) || [];
      pending = users.filter((u) => !(u.Policy && u.Policy.IsDisabled) && !resellerOfUser(u.Id) && !st.done[u.Id]).length;
    } catch { /* unknown */ }
    return send(res, 200, { configured: !!cfg.requestsApiKey, imported: Object.keys(st.done).length, pending, failed: Object.keys(st.failed).length, last: st.last });
  }
  if (url.pathname === '/requests-sync/run' && req.method === 'POST') {
    const r = await syncRequestsUsers({ force: true });
    return send(res, 200, r);
  }
  // Daily summary (admin): its settings, and send one now.
  if (url.pathname === '/summary' && req.method === 'GET') return send(res, 200, { enabled: summaryOn(), hour: Math.min(23, Math.max(0, Number(cfg.dailySummaryHour) || 0)), lastDay: (store.summary || {}).lastDay || '', webhook: !!cfg.alertWebhookUrl, off: cfg.dailySummary === false });
  if (url.pathname === '/summary/send' && req.method === 'POST') {
    if (!cfg.alertWebhookUrl) return send(res, 400, { error: 'No alert webhook is set in config.json ("alertWebhookUrl"), so there is nowhere to send it.' });
    const r = await sendSummary();
    return send(res, r.ok ? 200 : 502, r.ok ? { ok: true } : { error: r.status ? `The webhook answered ${r.status}.` : (r.error || 'The webhook did not answer.') });
  }
  // Updating the guard (admin).
  if (url.pathname === '/update' && req.method === 'GET') return send(res, 200, publicUpdate());
  if (url.pathname === '/update/check' && req.method === 'POST') { await checkForUpdate(); return send(res, 200, publicUpdate()); }
  if (url.pathname === '/update/apply' && req.method === 'POST') {
    if (updateRun.busy) return send(res, 409, { error: 'An update is already running.' });
    if (!updateInfo.latest || !versionGreater(updateInfo.latest, VERSION)) return send(res, 409, { error: 'There is no newer version to install. Check again first.' });
    applyUpdate(auditBy); return send(res, 200, { ok: true, ...publicUpdate() });
  }
  if (url.pathname === '/update/rollback' && req.method === 'POST') {
    if (updateRun.busy) return send(res, 409, { error: 'An update is already running.' });
    rollbackUpdate(auditBy); return send(res, 200, { ok: true, ...publicUpdate() });
  }
  // The Dangerous tab (guard 1.64.0): restart things, stop things, sign people out. Administrators only (never moderators), each one written to the audit log.
  // The plain Restart button in Admin, Server health (no PIN: the same restart is also in the Dangerous tab behind its PIN).
  if (url.pathname === '/restart-guard' && req.method === 'POST') {
    if (!SUPERVISED_CHILD) return send(res, 409, { error: 'This guard was not started by its own watcher, so it cannot bring itself back. Restart the "Aurora Guard" task on the PC instead.' });
    recordAudit(auditBy, 'Restarted the guard'); restartGuard();
    return send(res, 200, { ok: true, message: 'Restarting. Admin may not answer for about a minute.' });
  }
  // The PIN in front of the Dangerous tab (guard 1.65.0): six digits, its own lock, kept apart from the Reseller PIN.
  if (url.pathname === '/danger-pin' && req.method === 'GET') return send(res, 200, { set: !!store.dangerPin, unlocked: dangerIsUnlocked(token) });
  if (url.pathname === '/danger-pin/lock' && req.method === 'POST') { dangerUnlocked.delete(tokenKey(token)); return send(res, 200, { ok: true }); }
  if (url.pathname === '/danger-pin/unlock' && req.method === 'POST') {
    let body;
    try { body = await readBody(req); } catch (e) { return send(res, 400, { error: e.message }); }
    if (!store.dangerPin) return send(res, 409, { error: 'No PIN is set yet.' });
    const c = pinCheck(token, body.pin, ip, 'danger');
    if (!c.ok) { if (c.wrong) recordAudit(auditBy, 'Entered a wrong Dangerous-tab PIN'); return send(res, c.wait ? 429 : 403, { error: c.error }); }
    dangerUnlocked.set(tokenKey(token), Date.now() + DANGER_IDLE_MS);
    return send(res, 200, { ok: true, unlocked: true });
  }
  if (url.pathname === '/danger-pin' && req.method === 'PUT') {
    let body;
    try { body = await readBody(req); } catch (e) { return send(res, 400, { error: e.message }); }
    if (store.dangerPin) { const c = pinCheck(token, body.current, ip, 'danger'); if (!c.ok) return send(res, c.wait ? 429 : 403, { error: c.wrong ? 'The current PIN is not right.' : c.error }); }
    if (body.pin === null) {
      if (!store.dangerPin) return send(res, 200, { ok: true, set: false });
      delete store.dangerPin; dangerUnlocked.clear(); recordAudit(auditBy, 'Removed the Dangerous-tab PIN'); saveStore();
      return send(res, 200, { ok: true, set: false });
    }
    if (!/^\d{6}$/.test(String(body.pin || ''))) return send(res, 400, { error: 'The PIN must be exactly 6 digits.' });
    if (/^(\d)\1{5}$/.test(body.pin) || '0123456789012345678909876543210'.includes(body.pin)) return send(res, 400, { error: 'That PIN is too easy to guess (like 111111 or 123456). Pick another.' });
    const had = !!store.dangerPin, salt = crypto.randomBytes(16).toString('hex');
    store.dangerPin = { salt, hash: pinHash(body.pin, salt), at: Date.now(), by: auditBy };
    dangerUnlocked.clear(); dangerUnlocked.set(tokenKey(token), Date.now() + DANGER_IDLE_MS);
    recordAudit(auditBy, had ? 'Changed the Dangerous-tab PIN' : 'Set a Dangerous-tab PIN'); saveStore();
    return send(res, 200, { ok: true, set: true });
  }
  // Everything under /danger needs the PIN: 423 tells the app to show the PIN pad (or the setup form when none is set).
  if (url.pathname === '/danger' || url.pathname.startsWith('/danger/')) {
    if (!store.dangerPin) return send(res, 423, { error: 'Set a 6-digit PIN first.', setup: true });
    if (!dangerIsUnlocked(token)) return send(res, 423, { error: 'Enter the PIN.', setup: false });
  }
  if (url.pathname === '/danger' && req.method === 'GET') {
    return send(res, 200, { version: VERSION, supervised: SUPERVISED_CHILD, uptime: Math.round(process.uptime()), radioEnabled: radioCfg().enabled, radioListening: radioNow.size, dryRun: !!cfg.dryRun });
  }
  const dangerMatch = url.pathname.match(/^\/danger\/([a-z-]{3,30})$/);
  if (dangerMatch && req.method === 'POST') {
    const what = dangerMatch[1];
    if (overLimit('danger', 'all', 30, 3600000)) return send(res, 429, { error: 'Slow down: too many of these in an hour.' });
    const adminIds = async () => new Set((((await emby('GET', '/Users')) || []).filter((u) => u.Policy && u.Policy.IsAdministrator)).map((u) => u.Id));
    const done = (text, extra) => { recordAudit(auditBy, text); return send(res, 200, { ok: true, message: text, ...(extra || {}) }); };
    try {
      if (what === 'restart-guard') {
        if (!SUPERVISED_CHILD) return send(res, 409, { error: 'This guard was not started by its own watcher, so it cannot bring itself back. Restart the "Aurora Guard" task on the PC instead.' });
        recordAudit(auditBy, 'Restarted the guard'); restartGuard();
        return send(res, 200, { ok: true, message: 'Restarting. Admin may not answer for about a minute.' });
      }
      if (what === 'rollback') {
        if (updateRun.busy) return send(res, 409, { error: 'An update is already running.' });
        rollbackUpdate(auditBy); return send(res, 200, { ok: true, message: 'Going back and restarting. Admin may not answer for about a minute.', ...publicUpdate() });
      }
      if (what === 'close-all' || what === 'open-all') {
        const was = store.maintenance || {}, tabs = {}; if (what === 'close-all') for (const k of MAINT_KEYS) tabs[k] = true;
        store.maintenance = { tabs, message: was.message || '', back: was.back || '', at: Date.now(), by: auditBy }; saveStore();
        return done(what === 'close-all' ? 'Closed everything for customers (maintenance mode)' : 'Opened everything (maintenance mode off)');
      }
      if (what === 'restart-emby') { await emby('POST', '/System/Restart'); return done('Restarted Emby'); }
      if (what === 'scan-libraries') { await emby('POST', '/Library/Refresh'); return done('Started a scan of all libraries'); }
      if (what === 'save-now') { saveStore(); return done("Saved the guard's data to disk"); }
      if (what === 'clear-caches') {
        identityCache.clear(); sessionsCache = { at: 0, data: null, pending: null }; radioCache.clear();
        return done('Cleared the guard\'s temporary memory');
      }
      if (what === 'test-alert') { sendAlert('Aurora Guard: test alert', `A test alert, sent by ${auditBy}.`, false); return done('Sent a test alert'); }
      if (what === 'radio-off' || what === 'radio-on') {
        const r = store.radio = store.radio || {}; r.enabled = what === 'radio-on'; if (!r.enabled) radioNow.clear(); saveStore();
        return done(`Switched Radio ${r.enabled ? 'on' : 'off'} for everyone`);
      }
      if (what === 'radio-clear') { store.radioDays = {}; radioNow.clear(); saveStore(); return done('Cleared the radio listening history'); }
      if (what === 'clear-feed') { const n = (store.actions || []).length; store.actions = []; saveStore(); return done(`Cleared the activity feed (${n} entries)`); }
      if (what === 'stop-streams' || what === 'sign-out-all') {
        if (cfg.dryRun) return send(res, 409, { error: 'The guard is in dry-run mode (config.json), so it will not do this.' });
        const admins = await adminIds();
        let stopped = 0, out = 0;
        const sessions = (await emby('GET', '/Sessions')) || [];
        for (const s of sessions) {
          if (!s.NowPlayingItem || admins.has(s.UserId)) continue;
          await emby('POST', `/Sessions/${encodeURIComponent(s.Id)}/Message`, { body: { Header: 'Stopped', Text: 'The server is being worked on. Please try again in a few minutes.', TimeoutMs: 15000 } }).catch(() => {});
          await emby('POST', `/Sessions/${encodeURIComponent(s.Id)}/Playing/Stop`).catch(() => {}); stopped++;
        }
        if (what === 'sign-out-all') {
          const list = await emby('GET', '/Devices');
          for (const d of ((list && list.Items) || []).slice(0, 5000)) {
            if (d.Id === 'aurora-guard' || !d.LastUserId || admins.has(d.LastUserId)) continue;
            try { await emby('DELETE', '/Devices', { query: { Id: d.Id } }); out++; } catch { /* next */ }
          }
          radioNow.clear();
        }
        return done(what === 'stop-streams' ? `Stopped ${stopped} streams` : `Signed everyone out (${out} devices) and stopped ${stopped} streams`, { stopped, out });
      }
    } catch (e) { return send(res, 502, { error: e.message || 'That failed.' }); }
    return send(res, 404, { error: 'Unknown action' });
  }
  // Discount codes for the website (admin).
  // Packages (guard 1.41.0): administrators make, change and remove them.
  if (url.pathname === '/packages' && req.method === 'GET') {
    let cats = { supported: false, categories: [] }, err = '';
    try { cats = await assignableCategories(); } catch (e) { err = e.message; }
    return send(res, 200, { packages: packList(), supported: cats.supported, categories: cats.categories, error: err });
  }
  {
    const pm = url.pathname.match(/^\/packages(?:\/([0-9a-f]{8}))?$/);
    if (pm && (req.method === 'POST' || req.method === 'PUT' || req.method === 'DELETE') && (pm[1] ? true : req.method === 'POST')) {
      if (req.method === 'DELETE') {
        const x = packList().find((q) => q.id === pm[1]);
        if (!x) return send(res, 404, { error: 'No such package' });
        store.packages = packList().filter((q) => q.id !== pm[1]); syncAllPacks();
        recordAudit(auditBy, `Deleted the package ${x.name}`); saveStore();
        return send(res, 200, { ok: true });
      }
      let body;
      try { body = await readBody(req); } catch (e) { return send(res, 400, { error: e.message }); }
      const name = String(body.name || '').replace(/[\u0000-\u001f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 40);
      if (!name) return send(res, 400, { error: 'Give the package a name.' });
      let cats;
      try { cats = await assignableCategories(); } catch (e) { return send(res, 502, { error: e.message }); }
      if (!cats.supported) return send(res, 400, { error: 'Packages need an Xtream TV provider.' });
      const ok = new Set(cats.categories.map((c) => c.id)), chosen = [...new Set((Array.isArray(body.categories) ? body.categories : []).map(String))].filter((c) => ok.has(c));
      if (!chosen.length) return send(res, 400, { error: 'Choose at least one category.' });
      if (packList().some((q) => q.name.toLowerCase() === name.toLowerCase() && q.id !== pm[1])) return send(res, 400, { error: 'There is already a package with that name.' });
      if (pm[1]) {
        const x = packList().find((q) => q.id === pm[1]);
        if (!x) return send(res, 404, { error: 'No such package' });
        x.name = name; x.categories = chosen; syncAllPacks();
        recordAudit(auditBy, `Changed the package ${name} (${chosen.length} categories)`); saveStore();
        return send(res, 200, { ok: true, package: x });
      }
      if (packList().length >= 30) return send(res, 400, { error: 'That is the most packages Aurora can keep.' });
      const x = { id: crypto.randomBytes(4).toString('hex'), name, categories: chosen };
      store.packages = [...packList(), x];
      recordAudit(auditBy, `Made the package ${name} (${chosen.length} categories)`); saveStore();
      return send(res, 200, { ok: true, package: x });
    }
  }
  // Content Manager (guard 1.98.0): Radarr and Sonarr for administrators, from the website (moderators were refused above). The setup
  // (/arr/connect) and deleting a movie, a show or a file ask for the administrator's own username and password again (/arr/confirm).
  if (url.pathname === '/arr/state' && req.method === 'GET') {
    return send(res, 200, { radarr: { connected: !!arrBase('radarr') }, sonarr: { connected: !!arrBase('sonarr') }, pinSet: !!store.resellerPin, commands: [...ARR_COMMANDS], version: VERSION });
  }
  if (url.pathname === '/arr/log' && req.method === 'GET') return send(res, 200, { log: (store.arrLog || []).slice(0, 200) });
  // Confirm it is really this administrator: their own Emby username and password (wrong tries count toward the usual sign-in lock).
  // 1.102.1: Content Manager's own sign-in is made by the Guard too, and Emby gives the same user on the same device the same session, so the
  // check's sign-in was this page's session, and signing the check out signed the page out: "Use your own username and password" every time.
  // Now the page is asked who it is first, the check signs in as a device of its own, and it never signs out the page's session.
  if (url.pathname === '/arr/confirm' && req.method === 'POST') {
    let me = null;
    try { me = await embyRequestRaw('GET', '/Users/Me', { token }); } catch { me = null; }
    const login = await embyLoginFor(req, ip, 'aurora-guard-check');
    if (login.error) return send(res, login.status, { error: login.error });
    const u = login.r.User;
    if (login.r.AccessToken && login.r.AccessToken !== token) emby('POST', '/Sessions/Logout', { token: login.r.AccessToken }).catch(() => {}); // the check leaves no session behind
    if (!u.Policy?.IsAdministrator) return send(res, 403, { error: 'That account is not an Aurora administrator.' });
    if (!me) { try { me = await userByIdProvingOwnership(token, u.Id); } catch { me = null; } } // some Emby versions won't answer /Users/Me for some sign-ins
    if (!me) { log('Password check: Emby could not say who this page is signed in as'); return send(res, 403, { error: 'Aurora couldn\'t tell which account this page is signed in with. Sign out of this page, sign in again, then try once more.' }); }
    if (String(me.Id).toLowerCase() !== String(u.Id).toLowerCase()) return send(res, 403, { error: `Use your own username and password${me.Name ? ` (you are signed in as ${me.Name})` : ''}.` });
    arrConfirmed.set(tokenKey(token), Date.now() + ARR_CONFIRM_MS);
    if (arrConfirmed.size > 500) arrConfirmed.delete(arrConfirmed.keys().next().value);
    return send(res, 200, { ok: true, minutes: ARR_CONFIRM_MS / 60000 });
  }
  // Fix the file (guard 1.101.0): the button on a movie's or a show's page in the Aurora app, for administrators (moderators were refused
  // above). Replacing, picking a copy and deleting ask for the administrator's password first, like deleting in Content Manager.
  if (url.pathname.startsWith('/arr/fix/')) {
    const seasonOf = (v) => (v == null || v === '' ? null : Number(v));
    const badSeason = (s) => s != null && !(Number.isInteger(s) && s >= 0 && s <= 300);
    try {
      if (url.pathname === '/arr/fix/info' && req.method === 'GET') {
        const season = seasonOf(url.searchParams.get('season'));
        if (badSeason(season)) return send(res, 400, { error: 'That season is not valid.' });
        const r = await fixResolve(url.searchParams.get('item'), season);
        return send(res, 200, { ...fixView(r), confirmed: arrPeekConfirmed(token), version: VERSION });
      }
      if (url.pathname === '/arr/fix/job' && req.method === 'GET') {
        const j = fixJobs().find((x) => x.id === url.searchParams.get('id'));
        if (!j) return send(res, 404, { error: 'That replacement is not being followed any more. Radarr and Sonarr still have it: see Content Manager, Activity.' });
        return send(res, 200, { job: await fixStatus(j, false) });
      }
      if (url.pathname === '/arr/fix/releases' && req.method === 'GET') {
        const season = seasonOf(url.searchParams.get('season'));
        if (badSeason(season)) return send(res, 400, { error: 'That season is not valid.' });
        const r = await fixResolve(url.searchParams.get('item'), season);
        if (r.notConnected || r.notIn || r.kind === 'series') return send(res, 409, { error: r.notConnected ? `${ARR_NAME[r.app]} is not connected yet.` : r.kind === 'series' ? 'Choose a season or an episode first.' : `${ARR_NAME[r.app]} doesn't have ${r.title}.` });
        if (overLimit('arr-fix-search', auditBy || 'admin', 40, 3600000)) return send(res, 429, { error: 'Too many searches in an hour. Wait a while.' });
        return send(res, 200, { releases: await fixReleases(r) });
      }
      if (req.method === 'POST' && ['/arr/fix/replace', '/arr/fix/pick', '/arr/fix/delete'].includes(url.pathname)) {
        let body;
        try { body = await readBody(req); } catch (e) { return send(res, 400, { error: e.message }); }
        if (!arrIsConfirmed(token)) return arrNeedConfirm(res);
        const season = seasonOf(body.season);
        if (badSeason(season)) return send(res, 400, { error: 'That season is not valid.' });
        if (overLimit('arr-fix', auditBy || 'admin', 60, 3600000)) return send(res, 429, { error: 'Too many changes in an hour. Wait a while.' });
        const r = await fixResolve(body.item, season);
        if (r.notConnected) return send(res, 409, { error: `${ARR_NAME[r.app]} is not connected yet. Connect it in Content Manager, Settings.` });
        if (r.notIn) return send(res, 409, { error: `${ARR_NAME[r.app]} doesn't have ${r.title}, so its file can't be fixed here.` });
        let me = null;
        try { me = await emby('GET', '/Users/Me', { token }); } catch { me = null; }
        if (url.pathname === '/arr/fix/delete') {
          const what = body.what === 'title' ? 'title' : 'files';
          if ((r.kind === 'movie' || r.kind === 'series') !== (what === 'title')) return send(res, 400, { error: 'That can’t be deleted from here.' });
          return send(res, 200, await fixDelete(r, what, body.noReAdd !== false, auditBy));
        }
        if (r.kind === 'series') return send(res, 400, { error: 'Choose a season or an episode first.' });
        if (url.pathname === '/arr/fix/replace') return send(res, 200, { ok: true, job: fixJobView(await fixReplace(r, auditBy, me?.Id || '')) });
        const c = fixReleaseCache.get(fixRelKey(r));
        const rel = c && Date.now() - c.at < 25 * 60000 ? c.list.find((x) => String(x.guid || '') === String(body.guid || '')) : null;
        if (!rel) return send(res, 409, { error: 'That list is too old. Search again and choose a copy.' });
        return send(res, 200, { ok: true, job: fixJobView(await fixPick(r, rel, auditBy, me?.Id || '')) });
      }
      return send(res, 404, { error: 'Not found' });
    } catch (e) { return send(res, e.http || 502, { error: e.message }); }
  }
  if (url.pathname.startsWith('/arr/connect') && !arrIsConfirmed(token)) return arrNeedConfirm(res);
  if (url.pathname === '/arr/connect' && req.method === 'GET') return send(res, 200, { radarr: arrPublic('radarr'), sonarr: arrPublic('sonarr'), pinSet: !!store.resellerPin });
  if (/^\/arr\/connect(\/test)?$/.test(url.pathname) && (req.method === 'POST' || req.method === 'PUT')) {
    let body;
    try { body = await readBody(req); } catch (e) { return send(res, 400, { error: e.message }); }
    const app = body.app === 'sonarr' ? 'sonarr' : body.app === 'radarr' ? 'radarr' : '';
    if (!app) return send(res, 400, { error: 'Say which one: radarr or sonarr.' });
    if (overLimit('arr-connect', 'admin', 60, 3600000)) return send(res, 429, { error: 'Too many tries. Wait a while.' });
    const urlIn = arrClean(body.url), keyIn = String(body.key || '').trim().slice(0, 100);
    if (keyIn && !/^[\w-]{8,100}$/.test(keyIn)) return send(res, 400, { error: 'That does not look like an API key. Copy it again from Settings, General, Security.' });
    const key = keyIn || arrCfg[app].key; // a new address alone keeps the saved key
    const t = await arrTest(app, urlIn, key);
    if (url.pathname === '/arr/connect/test' || !t.ok) return send(res, url.pathname === '/arr/connect/test' ? 200 : 400, url.pathname === '/arr/connect/test' ? t : { error: t.text });
    arrCfg[app] = { url: urlIn, key };
    saveArr();
    arrNote(auditBy, app, `connected at ${urlIn}${keyIn ? ' with a new API key' : ''}`);
    return send(res, 200, { ok: true, [app]: arrPublic(app), text: t.text });
  }
  if (url.pathname === '/arr/connect' && req.method === 'DELETE') {
    const app = url.searchParams.get('app') === 'sonarr' ? 'sonarr' : url.searchParams.get('app') === 'radarr' ? 'radarr' : '';
    if (!app) return send(res, 400, { error: 'Say which one: radarr or sonarr.' });
    arrCfg[app] = { url: arrCfg[app].url, key: '' };
    saveArr();
    arrNote(auditBy, app, 'disconnected (API key removed)');
    return send(res, 200, { ok: true, [app]: arrPublic(app) });
  }
  const arrM = url.pathname.match(/^\/arr\/(radarr|sonarr)\/api\/([\w/]{1,60})$/);
  if (arrM) {
    const app = arrM[1], sub = arrM[2], method = req.method;
    if (!arrBase(app)) return send(res, 409, { error: `${ARR_NAME[app]} is not connected yet. The owner connects it in Content Manager, Settings.`, notConnected: true });
    const allowed = method === 'GET' ? ARR_GET.test(sub) : ARR_WRITE.some(([m, re]) => m === method && re.test(sub));
    if (!allowed) return send(res, 403, { error: "Content Manager can't do that. It is a setting that stays in " + ARR_NAME[app] + '.' });
    if (method === 'DELETE' && ARR_PIN.test(sub) && !arrIsConfirmed(token)) return arrNeedConfirm(res);
    let bodyBuf = null;
    if (method === 'POST' || method === 'PUT') {
      let body;
      try { body = await readBody(req, 2 * 1024 * 1024); } catch (e) { return send(res, 400, { error: e.message }); }
      if (sub === 'command' && !ARR_COMMANDS.has(String(body.name || ''))) return send(res, 403, { error: `Content Manager can't run "${String(body.name || '').slice(0, 40)}".` });
      bodyBuf = Buffer.from(JSON.stringify(body));
    }
    if (method !== 'GET' && overLimit('arr-write', auditBy || 'admin', 300, 3600000)) return send(res, 429, { error: 'Too many changes in an hour. Wait a while.' });
    const search = url.search ? '?' + [...url.searchParams].filter(([k]) => k !== 'by' && k !== 'note').map(([k, v]) => encodeURIComponent(k) + '=' + encodeURIComponent(v)).join('&') : '';
    const note = cleanText(url.searchParams.get('note'), 140) || `${method} ${sub}`;
    // Searching every indexer for releases can take a minute or more.
    const timeoutMs = sub === 'release' && method === 'GET' ? 180000 : /lookup$/.test(sub) ? 45000 : 60000;
    await arrForward(res, app, method, sub, search === '?' ? '' : search, bodyBuf, timeoutMs, (status) => { if (method !== 'GET' && status < 400) arrNote(auditBy, app, note); });
    return;
  }
  // SABnzbd (guard 1.42.0): administrators only. The Guard calls SABnzbd with the API key from config.json.
  if (url.pathname === '/sab/status' && req.method === 'GET') {
    if (!sabBase()) return send(res, 200, { configured: false });
    try {
      // The three questions go to SABnzbd at the same time (one after another made a slow answer three times slower), and the warnings and
      // errors are always read: SABnzbd's own "have warnings" count is not a reliable reason to skip them.
      const fast = { timeoutMs: 9000 };
      const [qj, hj, wj] = await Promise.all([sabCall({ mode: 'queue' }, fast), sabCall({ mode: 'history', limit: 20 }, fast), sabCall({ mode: 'warnings' }, fast).catch(() => null)]);
      const q = qj.queue || {}, h = hj.history || {};
      const num = (v) => { const n = parseFloat(v); return Number.isFinite(n) ? n : null; };
      // Older SABnzbd answers with text lines, newer ones with { type, text, time }.
      const warnLine = (w) => (w && typeof w === 'object' ? `${w.type ? String(w.type).toUpperCase() + ': ' : ''}${w.text || w.message || ''}` : String(w || '')).replace(/\s+/g, ' ').trim().slice(0, 260);
      const warnings = (wj && Array.isArray(wj.warnings) ? wj.warnings : []).map(warnLine).filter(Boolean).slice(-12).reverse();
      const lastSeg = (v) => String(v || '').split(/[\\/]/).filter(Boolean).pop() || '';
      return send(res, 200, { configured: true, version: q.version || '', paused: !!q.paused, status: q.status || '', speed: q.speed || '', kbpersec: Number(q.kbpersec) || 0, sizeleft: q.sizeleft || '', timeleft: q.timeleft || '', eta: q.eta || '',
        total: Number(q.noofslots_total) || (q.slots || []).length, mb: num(q.mb), mbleft: num(q.mbleft), load: q.loadavg || '', speedlimit: q.speedlimit || '', speedlimitAbs: q.speedlimit_abs || '',
        disk: { free: num(q.diskspace1), total: num(q.diskspacetotal1), freeIncomplete: num(q.diskspace2), totalIncomplete: num(q.diskspacetotal2) },
        totals: { day: h.day_size || '', week: h.week_size || '', month: h.month_size || '', all: h.total_size || '' }, warnings, warningCount: Math.max(Number(q.have_warnings) || 0, warnings.length), at: Date.now(),
        queue: (q.slots || []).slice(0, 50).map((x) => ({ id: x.nzo_id, name: x.filename, status: x.status, pct: Number(x.percentage) || 0, size: x.size || '', left: x.sizeleft || '', eta: x.timeleft || '', cat: x.cat || '', priority: x.priority || 'Normal', age: x.avg_age || '', mb: num(x.mb), mbleft: num(x.mbleft), labels: Array.isArray(x.labels) ? x.labels.slice(0, 4).map(String) : [] })),
        history: (h.slots || []).slice(0, 20).map((x) => ({ id: x.nzo_id, name: x.name, status: x.status, size: x.size || '', at: x.completed || 0, fail: x.fail_message || '', cat: x.category || '', dl: Number(x.download_time) || 0, pp: Number(x.postproc_time) || 0, folder: lastSeg(x.storage) })) });
    } catch (e) { return send(res, 502, { configured: true, error: e.message }); }
  }
  if (url.pathname.startsWith('/sab/') && req.method === 'POST') {
    if (!sabBase()) return send(res, 400, { error: 'SABnzbd is not set up on the Guard yet (sabnzbdUrl and sabnzbdApiKey in config.json).' });
    let body;
    try { body = await readBody(req, 9 * 1024 * 1024); } catch (e) { return send(res, 400, { error: e.message }); }
    try {
      if (url.pathname === '/sab/add') {
        const link = String(body.url || '').trim();
        if (!/^https?:\/\/[^\s]{4,1990}$/i.test(link)) return send(res, 400, { error: 'Paste a link that starts with http:// or https://' });
        const j = await sabCall({ mode: 'addurl', name: link });
        if (j.status === false) return send(res, 400, { error: 'SABnzbd did not accept that link.' });
        recordAudit(auditBy, 'Added a link to SABnzbd'); saveStore();
        return send(res, 200, { ok: true });
      }
      if (url.pathname === '/sab/upload') {
        const name = String(body.filename || 'file.nzb').replace(/[^\w .()-]/g, '_').slice(0, 120), raw = Buffer.from(String(body.data || ''), 'base64');
        if (!raw.length || raw.length > 6 * 1024 * 1024) return send(res, 400, { error: 'That file is empty or too big (6 MB at most).' });
        if (!/<nzb[\s>]/i.test(raw.slice(0, 4000).toString('utf8'))) return send(res, 400, { error: 'That does not look like an NZB file.' });
        const boundary = '----aurora' + crypto.randomBytes(8).toString('hex');
        const payload = `--${boundary}\r\nContent-Disposition: form-data; name="name"; filename="${name}"\r\nContent-Type: application/x-nzb\r\n\r\n${raw.toString('utf8')}\r\n--${boundary}--\r\n`;
        const j = await sabCall({ mode: 'addfile' }, { method: 'POST', body: payload, headers: { 'Content-Type': 'multipart/form-data; boundary=' + boundary } });
        if (j.status === false) return send(res, 400, { error: 'SABnzbd did not accept that file.' });
        recordAudit(auditBy, `Added the file ${name} to SABnzbd`); saveStore();
        return send(res, 200, { ok: true });
      }
      if (url.pathname === '/sab/pause' || url.pathname === '/sab/resume') {
        await sabCall({ mode: url.pathname === '/sab/pause' ? 'pause' : 'resume' });
        return send(res, 200, { ok: true });
      }
      if (url.pathname === '/sab/clear-warnings') {
        await sabCall({ mode: 'warnings', name: 'clear' });
        recordAudit(auditBy, 'Cleared the SABnzbd warnings');
        return send(res, 200, { ok: true });
      }
      if (url.pathname === '/sab/limit') {
        // "0" means no limit; otherwise a speed such as 5M or 800K
        const v = String(body.limit == null ? '' : body.limit).trim();
        if (!/^(0|\d{1,5}[KkMm])$/.test(v)) return send(res, 400, { error: 'Not a valid speed limit.' });
        await sabCall({ mode: 'config', name: 'speedlimit', value: v });
        recordAudit(auditBy, `Set the SABnzbd speed limit to ${v === '0' ? 'none' : v.toUpperCase()}`); saveStore();
        return send(res, 200, { ok: true });
      }
      if (url.pathname === '/sab/item') {
        const id = String(body.id || ''), act = String(body.action || ''), kind = body.kind === 'history' ? 'history' : 'queue';
        if (!/^[\w-]{3,80}$/.test(id)) return send(res, 400, { error: 'Not a valid download.' });
        if (act === 'retry' && kind === 'history') { await sabCall({ mode: 'retry', value: id }); return send(res, 200, { ok: true }); }
        if (act === 'top' && kind === 'queue') { await sabCall({ mode: 'switch', value: id, value2: '0' }); return send(res, 200, { ok: true }); }
        if (act === 'priority' && kind === 'queue') {
          const pr = { force: 2, high: 1, normal: 0, low: -1 }[String(body.priority || '').toLowerCase()];
          if (pr === undefined) return send(res, 400, { error: 'Not a valid priority.' });
          await sabCall({ mode: 'queue', name: 'priority', value: id, value2: String(pr) });
          return send(res, 200, { ok: true });
        }
        if (!['pause', 'resume', 'delete'].includes(act) || (kind === 'history' && act !== 'delete')) return send(res, 400, { error: 'Not a valid action.' });
        await sabCall({ mode: kind, name: act, value: id, ...(act === 'delete' ? { del_files: '1' } : {}) });
        if (act === 'delete') { recordAudit(auditBy, `Removed a download from SABnzbd${kind === 'history' ? ' history' : ''}`); saveStore(); }
        return send(res, 200, { ok: true });
      }
    } catch (e) { return send(res, 502, { error: e.message }); }
    return send(res, 404, { error: 'Not found' });
  }
  if (url.pathname === '/feature-requests' && req.method === 'GET') return send(res, 200, { requests: store.featureRequests || [] });
  {
    const fr = url.pathname.match(/^\/feature-requests\/([0-9a-f]{10})$/);
    if (fr && (req.method === 'PUT' || req.method === 'DELETE')) {
      const list = store.featureRequests || [], item = list.find((x) => x.id === fr[1]);
      if (!item) return send(res, 404, { error: 'No such request' });
      if (req.method === 'DELETE') { store.featureRequests = list.filter((x) => x.id !== fr[1]); saveStore(); recordAudit(auditBy, 'Deleted a feature request'); return send(res, 200, { ok: true }); }
      let body;
      try { body = await readBody(req); } catch (e) { return send(res, 400, { error: e.message }); }
      if (!['new', 'planned', 'done', 'declined'].includes(body.status)) return send(res, 400, { error: 'Unknown status' });
      item.status = body.status; saveStore();
      return send(res, 200, { ok: true, request: item });
    }
  }
  if (url.pathname === '/survey/results' && req.method === 'GET') return send(res, 200, { responses: store.surveys || [] });
  if (url.pathname === '/survey/results' && req.method === 'DELETE') {
    const id = String(url.searchParams.get('id') || '');
    const before = (store.surveys || []).length; store.surveys = (store.surveys || []).filter((x) => x.id !== id);
    if (store.surveys.length === before) return send(res, 404, { error: 'No such response' });
    saveStore(); recordAudit(auditBy, 'Deleted a survey response'); return send(res, 200, { ok: true });
  }
  if (url.pathname === '/discounts' && req.method === 'GET') return send(res, 200, { discounts: (store.discounts || []).map(publicDiscount), plans: (store.plans || []).filter((x) => x.active).map((x) => ({ id: x.id, name: x.name, price: x.price })) });
  if (url.pathname === '/discounts' && req.method === 'POST') {
    let b;
    try { b = await readBody(req); } catch (e) { return send(res, 400, { error: e.message }); }
    const code = (String(b.code || '').trim().toUpperCase()) || genDiscountCode();
    if (!/^[A-Z0-9]{3,20}$/.test(code)) return send(res, 400, { error: 'A code can use letters and numbers only, 3 to 20 characters.' });
    if (findDiscount(code)) return send(res, 409, { error: 'That code already exists. Pick another.' });
    const type = b.type === 'usd' ? 'usd' : 'pct', value = Math.round(Number(b.value) * 100) / 100;
    if (!Number.isFinite(value) || value < 1 || (type === 'pct' && value > 100) || value > 100000) return send(res, 400, { error: type === 'pct' ? 'Percent must be between 1 and 100.' : 'Dollars off must be 1 or more.' });
    const activeIds = (store.plans || []).filter((x) => x.active).map((x) => x.id);
    const planIds = Array.isArray(b.planIds) ? [...new Set(b.planIds.map(String))].filter((id) => activeIds.includes(id)) : [];
    if (!planIds.length) return send(res, 400, { error: 'Pick at least one plan.' });
    let max = null;
    if (b.max !== undefined && b.max !== null && b.max !== '') { max = Number(b.max); if (!Number.isInteger(max) || max < 1 || max > 1000000) return send(res, 400, { error: 'Uses must be a whole number from 1 up, or blank for no limit.' }); }
    const ends = String(b.ends || '');
    if (ends && (!/^\d{4}-\d{2}-\d{2}$/.test(ends) || ends < localDay(new Date()))) return send(res, 400, { error: 'The end date must be today or later.' });
    if ((store.discounts || []).length >= 500) return send(res, 400, { error: 'That is a lot of codes. Delete some you no longer need first.' });
    const d = { code, type, value, planIds, max, used: 0, ends, on: true, note: cleanText(b.note, 80), created: Date.now(), by: auditBy };
    store.discounts = [d, ...(store.discounts || [])];
    b.code = code; b.type = type; b.value = value; // so the change log names the real code
    saveStore();
    return send(res, 200, { ok: true, discount: publicDiscount(d) });
  }
  const dm = url.pathname.match(/^\/discounts\/([A-Za-z0-9]{3,20})$/);
  if (dm && req.method === 'PUT') {
    const d = findDiscount(dm[1]);
    if (!d) return send(res, 404, { error: 'That code was not found.' });
    let b;
    try { b = await readBody(req); } catch (e) { return send(res, 400, { error: e.message }); }
    d.on = !!b.on; saveStore();
    return send(res, 200, { ok: true, discount: publicDiscount(d) });
  }
  if (dm && req.method === 'DELETE') {
    if (!findDiscount(dm[1])) return send(res, 404, { error: 'That code was not found.' });
    store.discounts = (store.discounts || []).filter((d) => d.code !== dm[1].toUpperCase()); saveStore();
    return send(res, 200, { ok: true });
  }
  if (url.pathname === '/audit' && req.method === 'GET') return send(res, 200, { audit: (store.audit || []).slice(0, 300) });

  // Hours watched per account and per title (from Emby's sessions, counted each minute; Aurora's own live player included).
  if (url.pathname === '/usage' && req.method === 'GET') {
    const days = Math.max(1, Math.min(60, parseInt(url.searchParams.get('days'), 10) || 30));
    return send(res, 200, usageReport(days));
  }
  // Why movies and shows get converted (guard 1.76.0): minutes by reason, device and format. Admins only.
  if (url.pathname === '/ratings/status' && req.method === 'GET') return send(res, 200, rtStatus());
  // Guard activity and health (guard 1.82.0): administrators only.
  if (url.pathname === '/guard-health' && req.method === 'GET') return send(res, 200, await healthView());
  const hh = url.pathname.match(/^\/guard-health\/errors\/([\w-]{1,40})\/hide$/);
  if (hh && req.method === 'POST') { const e = hlState().errors[hh[1]]; if (!e) return send(res, 404, { error: 'No such problem.' }); e.hidden = true; saveStore(); return send(res, 200, { ok: true }); }
  // The library fixer (guard 1.81.0): status, settings, run now, undo.
  // Update control (guard 1.83.0): the admin picks the build customers are offered.
  if (url.pathname === '/release/builds' && req.method === 'GET') {
    try { return send(res, 200, { releases: await releaseBuilds() }); } catch (e) { return send(res, 502, { error: String(e.message || e).slice(0, 100) }); }
  }
  // Remote Help, the administrator's side (guard 1.89.0).
  if (/^\/help\/(connect|view|key|end)$/.test(url.pathname)) {
    if (mod) return send(res, 403, { error: 'Remote Help is for administrators.' });
    if (cfg.remoteHelp === false) return send(res, 404, { error: 'Remote Help is switched off ("remoteHelp": false in config.json).' });
    helpSweep();
    let b = {};
    if (req.method === 'POST') { try { b = await readBody(req); } catch (e) { return send(res, 400, { error: e.message }); } }
    const code = String(b.code || url.searchParams.get('code') || '').replace(/\D/g, '');
    if (url.pathname === '/help/connect' && req.method === 'POST' && overLimit('help-connect', auditBy || 'admin', 30, 600000)) return send(res, 429, { error: 'Too many tries. Wait a few minutes.' });
    const x = helpSessions.get(code);
    if (!x || (x.ended && url.pathname !== '/help/view')) return send(res, 404, { error: 'That code is not in use. Ask the customer to open Settings, Get help again and read the new code.' });
    const who = { name: x.name, device: x.device, app: x.app };
    if (url.pathname === '/help/connect' && req.method === 'POST') {
      if (x.helper && x.helper !== (auditBy || 'Admin')) return send(res, 409, { error: `${x.helper} is already helping this customer.` });
      if (!x.helper) { x.helper = auditBy || 'Admin'; x.joined = Date.now(); recordAudit(x.helper, `Started Remote Help with ${x.name} (${x.device || 'device'})`); }
      return send(res, 200, { ok: true, ...who });
    }
    if (!x.helper) return send(res, 409, { error: 'Connect first.' });
    if (url.pathname === '/help/view' && req.method === 'GET') {
      const since = Number(url.searchParams.get('since')) || 0;
      return send(res, 200, { ...who, ended: x.ended, why: x.why, at: x.frameAt, page: x.page || '', quiet: Math.round((Date.now() - x.seen) / 1000), jpeg: !x.ended && x.frame && x.frameAt > since ? x.frame : null,
        appsAt: x.appsAt || 0, apps: x.apps && (x.appsAt || 0) > (Number(url.searchParams.get('appsSince')) || 0) ? x.apps : null, events: x.events || [] });
    }
    if (url.pathname === '/help/key' && req.method === 'POST') {
      const key = String(b.key || '');
      if (key === 'say') { const text = cleanText(b.text, 160); if (text) x.keys.push({ say: text }); }
      else if (key === 'apps') x.keys.push({ apps: true });
      else if (key === 'uninstall') {
        const pkg = String(b.pkg || ''), app = ((x.apps && x.apps.apps) || []).find((a) => a.pkg === pkg);
        if (!app || app.self) return send(res, 400, { error: 'That app is not on the list. Press Refresh and try again.' });
        x.keys.push({ uninstall: pkg, name: app.name });
        recordAudit(x.helper, `Remote Help: asked ${x.name} to uninstall ${app.name || pkg}`);
      } else if (key === 'install') {
        let t = null; try { t = await helpInstallTarget(String(b.id || '')); } catch { /* GitHub did not answer */ }
        if (!t) return send(res, 400, { error: "Couldn't find that app's download right now. Try again in a minute." });
        x.keys.push({ install: t });
        recordAudit(x.helper, `Remote Help: sent ${t.name} to ${x.name}'s device to install`);
      }
      else if (HELP_KEYS.has(key)) { if (x.keys.length < 40) x.keys.push(key); }
      else return send(res, 400, { error: 'Unknown button.' });
      helpWake(x);
      return send(res, 200, { ok: true });
    }
    if (url.pathname === '/help/end' && req.method === 'POST') { helpEnd(x, 'support ended it'); return send(res, 200, { ok: true }); }
    return send(res, 405, { error: 'Wrong method' });
  }
  if (url.pathname === '/release/admin' && req.method === 'GET') return send(res, 200, releaseState());
  if (url.pathname === '/release' && req.method === 'PUT') {
    let b;
    try { b = await readBody(req); } catch (e) { return send(res, 400, { error: e.message }); }
    const st = releaseState(), app = b.app === 'lite' ? 'lite' : 'full', rec = st[app];
    if (typeof b.paused === 'boolean') { st.paused = b.paused; recordAudit(auditBy, st.paused ? 'Paused all app update prompts' : 'Turned app update prompts back on'); }
    if (typeof b.on === 'boolean') {
      rec.on = b.on;
      if (b.on && !rec.code) { const c = Math.floor(Number(b.code)); if (c > 0) rec.code = c; }
      rec.at = Date.now(); rec.by = auditBy;
      recordAudit(auditBy, b.on ? `Update control on for the ${app === 'lite' ? 'Lite ' : ''}app: customers are offered build ${rec.code || 'none yet'} until you send another` : `Update control off for the ${app === 'lite' ? 'Lite ' : ''}app: every new build goes straight to customers`);
    }
    if (b.code !== undefined) {
      const c = Math.floor(Number(b.code));
      if (!(c > 0 && c < 100000000)) return send(res, 400, { error: 'Pick a build.' });
      rec.code = c; rec.on = true; if (typeof b.required === 'boolean') rec.required = b.required; rec.at = Date.now(); rec.by = auditBy;
      rec.notes = releaseNotesOf(b.notes); // what this update's prompt says; empty = the build's own notes
      rec.log = [{ code: c, name: String(b.name || '').slice(0, 40), required: !!rec.required, at: rec.at, by: auditBy }].concat(rec.log || []).slice(0, 20);
      recordAudit(auditBy, `Sent the ${app === 'lite' ? 'Lite ' : ''}app update ${String(b.name || c).slice(0, 40)} to customers${rec.required ? ' (required)' : ''}`);
    } else {
      if (typeof b.required === 'boolean') rec.required = b.required;
      if (b.notes !== undefined) { rec.notes = releaseNotesOf(b.notes); recordAudit(auditBy, `Changed what the ${app === 'lite' ? 'Lite ' : ''}app update prompt says (${rec.notes.length} ${rec.notes.length === 1 ? 'line' : 'lines'})`); }
    }
    saveStore();
    return send(res, 200, releaseState());
  }
  if (url.pathname === '/libfix' && req.method === 'GET') return send(res, 200, libFixView());
  if (url.pathname === '/libfix' && req.method === 'PUT') {
    let b;
    try { b = await readBody(req); } catch (e) { return send(res, 400, { error: e.message }); }
    const st = lfState();
    if (typeof b.on === 'boolean') st.on = b.on;
    if (b.hour !== undefined) { const h = Number(b.hour); if (!LF_HOURS.includes(h)) return send(res, 400, { error: 'Pick 2, 3, 4 or 5 in the morning.' }); st.hour = h; }
    if (b.sure !== undefined) { if (!LF_SURE.includes(b.sure)) return send(res, 400, { error: 'Pick very, sure or fairly.' }); st.sure = b.sure; }
    if (typeof b.tell === 'boolean') st.tell = b.tell;
    recordAudit(auditBy, `Library fixer: ${st.on ? 'on' : 'off'}, at ${st.hour}:00, ${st.sure}`); saveStore();
    return send(res, 200, libFixView());
  }
  if (url.pathname === '/libfix/run' && req.method === 'POST') {
    if (lfRunning) return send(res, 409, { error: 'It is already working.' });
    libFixRun(true).catch(() => {});
    return send(res, 200, { ok: true });
  }
  const lfu = url.pathname.match(/^\/libfix\/undo\/([0-9a-f]{10})$/);
  if (lfu && req.method === 'POST') {
    let out;
    try { out = await libFixUndo(lfu[1]); } catch (e) { return send(res, 502, { error: `Emby would not do it (${String(e.message || e).slice(0, 80)}).` }); }
    if (out.error) return send(res, 400, { error: out.error });
    recordAudit(auditBy, 'Library fixer: undid a rename');
    return send(res, 200, libFixView());
  }
  if (url.pathname === '/convert-report' && req.method === 'GET') {
    const days = Math.max(1, Math.min(60, parseInt(url.searchParams.get('days'), 10) || 7));
    return send(res, 200, conversionReport(days));
  }
  // Possible shared logins: an account seen on many different networks, or playing from two at once.
  if (url.pathname === '/sharing' && req.method === 'GET') {
    const list = Object.entries(store.sharing || {}).map(([userId, rec]) => {
      const lv = sharingLevel(rec), week = Date.now() - 7 * 86400000;
      return { userId, name: rec.name, ...lv, limit: limitOf(userId), places: Object.values(rec.nets || {}).filter((v) => (v.at || 0) > week)
        .sort((a, b) => b.at - a.at).map((v) => ({ ip: mod ? maskIp(v.ip) : v.ip, local: !!v.local, device: v.device || '', last: new Date(v.at).toISOString(), seen: v.n })) };
    }).sort((a, b) => ({ likely: 0, watch: 1, ok: 2 }[a.level] - { likely: 0, watch: 1, ok: 2 }[b.level]) || (b.together - a.together) || (b.networks - a.networks));
    return send(res, 200, { list, networksAt: cfg.sharingNetworks, togetherAt: cfg.sharingSimultaneousMinutes });
  }
  const sh = url.pathname.match(/^\/sharing\/([\w-]{1,64})$/);
  if (sh && req.method === 'DELETE') { if (store.sharing) delete store.sharing[sh[1]]; saveStore(); return send(res, 200, { ok: true }); }
  // The PC the guard runs on (and so Emby): processor, memory, free disk space, streams now, and the last 24 hours.
  if (url.pathname === '/server' && req.method === 'GET') {
    const total = os.totalmem(), step = 5;
    const history = healthHistory.filter((_, i) => (healthHistory.length - 1 - i) % step === 0);
    return send(res, 200, {
      version: VERSION, now: new Date().toISOString(), hostname: os.hostname(), platform: `${os.type()} ${os.release()}`, cores: (os.cpus() || []).length,
      pcUptime: os.uptime(), guardUptime: Math.round(process.uptime()), node: process.version,
      cpu: health.cpu, mem: { pct: health.memPct, used: total - os.freemem(), total },
      streams: { playing: health.playing, transcoding: health.transcoding, direct: health.direct, live: connections.inUse || 0 },
      disks: diskInfo(), emby: { online: embyReach.ok, error: embyReach.error }, history,
    });
  }

  // The busiest programs on the PC (guard 1.99.0). A slow answer comes back after 8 seconds with what was last measured.
  if (url.pathname === '/server/top' && req.method === 'GET') {
    const r = await Promise.race([sampleCpuTop(), new Promise((ok) => setTimeout(() => ok(null), 8000))]);
    const cur = r || cpuTop;
    return send(res, 200, { at: cur.at, list: cur.list, error: cur.error, checking: !r, cores: (os.cpus() || []).length, guardPids: [process.pid, process.ppid].filter(Boolean), platform: process.platform });
  }

  // ----- Announcements, support inbox, credit requests (admin) -----
  if (url.pathname === '/announcements' && req.method === 'GET') {
    const now = Date.now();
    return send(res, 200, { announcements: (store.announcements || []).filter((a) => !a.expires || a.expires > now) });
  }
  if (url.pathname === '/announcements' && req.method === 'POST') {
    let body;
    try { body = await readBody(req); } catch (e) { return send(res, 400, { error: e.message }); }
    const text = cleanText(body.text, 200);
    if (!text) return send(res, 400, { error: 'Write the message.' });
    const level = ['info', 'warn', 'bad'].includes(body.level) ? body.level : 'info';
    const hours = Number(body.hours);
    if (!Number.isFinite(hours) || hours < 1 || hours > 24 * 30) return send(res, 400, { error: 'It must last between 1 hour and 30 days.' });
    let audience = { type: 'all' };
    if (body.audience && body.audience.type && body.audience.type !== 'all') {
      const ok = (body.audience.type === 'plan' && (store.plans || []).some((p) => p.id === body.audience.id)) || (body.audience.type === 'reseller' && resellerList()[body.audience.id]) || body.audience.type === 'resellers';
      if (!ok) return send(res, 400, { error: 'Choose who should get it: everyone, a plan, or a reseller that exists.' });
      audience = { type: body.audience.type, id: body.audience.id };
    }
    const a = { id: crypto.randomBytes(5).toString('hex'), text, level, at: Date.now(), expires: Date.now() + hours * 3600000, audience, by: auditBy };
    store.announcements = [a, ...(store.announcements || [])].slice(0, 100);
    saveStore();
    return send(res, 200, { ok: true, announcement: a });
  }
  const anm = url.pathname.match(/^\/announcements\/([\w-]{1,32})$/);
  if (anm && req.method === 'DELETE') { store.announcements = (store.announcements || []).filter((a) => a.id !== anm[1]); saveStore(); return send(res, 200, { ok: true }); }
  if (url.pathname === '/support' && req.method === 'GET') {
    return send(res, 200, { tickets: (store.tickets || []).slice(0, 100).map(ticketPublic) });
  }
  const spm = url.pathname.match(/^\/support\/([\w-]{1,32})(?:\/(reply))?$/);
  if (spm) {
    const t = (store.tickets || []).find((x) => x.id === spm[1]);
    if (!t) return send(res, 404, { error: 'No such message' });
    let body = {};
    if (req.method !== 'GET') { try { body = await readBody(req); } catch (e) { return send(res, 400, { error: e.message }); } }
    if (spm[2] === 'reply' && req.method === 'POST') {
      const text = cleanText(body.text, 1000);
      if (!text) return send(res, 400, { error: 'Write a reply.' });
      t.messages.push({ from: 'admin', by: auditBy, text, at: Date.now() }); t.updated = Date.now(); t.unseen = false; t.status = 'open';
      saveStore();
      return send(res, 200, { ok: true, ticket: ticketPublic(t) });
    }
    if (!spm[2] && req.method === 'PUT') {
      if (body.status === 'open' || body.status === 'solved') { t.status = body.status; t.unseen = false; }
      saveStore();
      return send(res, 200, { ok: true, ticket: ticketPublic(t) });
    }
  }
  if (url.pathname === '/credit-requests' && req.method === 'GET') {
    return send(res, 200, { requests: (store.creditRequests || []).slice(0, 60).map((x) => ({ ...x, resellerName: resellerList()[x.reseller]?.name || '', balance: resellerList()[x.reseller]?.credits ?? null })) });
  }
  const crm = url.pathname.match(/^\/credit-requests\/([\w-]{1,32})$/);
  if (crm && req.method === 'PUT') {
    let body;
    try { body = await readBody(req); } catch (e) { return send(res, 400, { error: e.message }); }
    const x = (store.creditRequests || []).find((q) => q.id === crm[1]);
    if (!x) return send(res, 404, { error: 'No such request' });
    if (x.status !== 'pending') return send(res, 409, { error: `Already ${x.status}.` });
    const r = resellerList()[x.reseller];
    if (body.action === 'approve') {
      if (!r) return send(res, 404, { error: 'That reseller no longer exists.' });
      const amount = body.amount === undefined ? x.amount : Number(body.amount);
      if (!Number.isInteger(amount) || amount < 1 || amount > 100000) return send(res, 400, { error: 'The credits must be a whole number from 1 up.' });
      creditEntry(r, amount, 'Request approved', auditBy);
      x.status = 'approved'; x.granted = amount;
    } else if (body.action === 'deny') x.status = 'denied';
    else return send(res, 400, { error: 'action must be approve or deny' });
    x.decidedAt = Date.now(); x.by = auditBy;
    saveStore();
    return send(res, 200, { ok: true, request: x });
  }
  // One number for the Admin menu, and what is in it.
  if (url.pathname === '/admin-inbox' && req.method === 'GET') {
    const pendingExt = (store.extensions || []).filter((e) => e.status === 'pending' && needsAdmin(e)).length;
    const requests = (store.creditRequests || []).filter((x) => x.status === 'pending').length;
    const tickets = (store.tickets || []).filter((t) => t.status === 'open' && t.unseen).length;
    const applications = (store.resellerApps || []).filter((a) => a.status === 'new').length;
    const low = Object.values(resellerList()).filter((r) => r.status === 'active' && r.credits <= cfg.resellerLowCredits).map((r) => ({ id: r.id, name: r.name, credits: r.credits }));
    if (mod) return send(res, 200, { total: tickets, extensions: 0, creditRequests: 0, tickets, lowResellers: [] });
    if (store.resellerPin && !pinIsUnlocked(token)) return send(res, 200, { total: pendingExt + tickets, extensions: pendingExt, creditRequests: 0, tickets, lowResellers: [], locked: true }); // credit requests wait behind the Reseller PIN
    return send(res, 200, { total: pendingExt + requests + tickets + low.length + applications, extensions: pendingExt, creditRequests: requests, tickets, applications, lowResellers: low });
  }
  // The applications themselves (administrators only, behind the Admin PIN when one is set).
  if (url.pathname === '/reseller-apps' && req.method === 'GET') return send(res, 200, { apps: (store.resellerApps || []).slice(0, 100) });
  const ram = url.pathname.match(/^\/reseller-apps\/([0-9a-f]{10})$/);
  if (ram && (req.method === 'PUT' || req.method === 'DELETE')) {
    const a = (store.resellerApps || []).find((x) => x.id === ram[1]);
    if (!a) return send(res, 404, { error: 'No such application.' });
    if (req.method === 'DELETE') { store.resellerApps = store.resellerApps.filter((x) => x !== a); recordAudit(auditBy, `Deleted the reseller application from ${a.name}`); saveStore(); return send(res, 200, { ok: true }); }
    let body;
    try { body = await readBody(req); } catch (e) { return send(res, 400, { error: e.message }); }
    if (body.status !== 'new' && body.status !== 'handled') return send(res, 400, { error: 'Choose new or handled.' });
    a.status = body.status; recordAudit(auditBy, `Marked the reseller application from ${a.name} as ${a.status}`); saveStore();
    return send(res, 200, { ok: true, status: a.status });
  }

  // ----- Resellers (admin): add a reseller, change their details and plans, add or remove credits, see the ledger. -----
  // Gift links (admin, behind the Admin PIN): list, make one, cancel one. Without a PIN set, nobody can make gifts.
  if (url.pathname === '/gifts' || /^\/gifts\/[0-9a-f]{10}$/.test(url.pathname)) {
    if (mod) return send(res, 403, { error: 'Gifts are for the owner.' });
    if (!store.resellerPin) return send(res, 409, { error: 'Set the Admin PIN first (on this page), so only you can send gifts.', needPin: true });
    if (url.pathname === '/gifts' && req.method === 'GET') return send(res, 200, { gifts: giftList().slice(0, 200).map(giftAdmin), looks: GIFT_LOOKS });
    if (url.pathname === '/gifts' && req.method === 'POST') {
      let b;
      try { b = await readBody(req); } catch (e) { return send(res, 400, { error: e.message }); }
      const credits = Math.floor(Number(b.credits)), days = Math.floor(Number(b.days) || 30);
      if (!(credits >= 1 && credits <= 1000)) return send(res, 400, { error: 'Credits must be between 1 and 1000.' });
      if (!(days >= 1 && days <= 365)) return send(res, 400, { error: 'The link must last between 1 and 365 days.' });
      const to = cleanText(b.to, 40), from = cleanText(b.from, 40), note = cleanText(b.note, 240);
      if (!to || !from) return send(res, 400, { error: 'Fill in To and From.' });
      const lockTo = String(b.lockTo || '');
      if (lockTo && !resellerList()[lockTo]) return send(res, 400, { error: 'Pick a reseller that exists, or "Any reseller".' });
      if (giftList().filter((g) => giftState(g) === 'ready').length >= 100) return send(res, 400, { error: 'There are already 100 gifts waiting. Cancel some first.' });
      const g = { id: crypto.randomBytes(5).toString('hex'), code: giftCode(), to, from, note, credits, look: GIFT_LOOKS.includes(b.look) ? b.look : 'aurora', lockTo, created: Date.now(), expires: Date.now() + days * 86400000, by: auditBy };
      store.gifts = [g, ...giftList()].slice(0, 500);
      recordAudit(auditBy, `Made a gift of ${credits} credits for "${to}"${lockTo ? ` (only ${resellerList()[lockTo].name} can claim it)` : ' (any reseller can claim it)'}`);
      saveStore();
      return send(res, 200, { ok: true, gift: giftAdmin(g) });
    }
    const g = giftList().find((x) => x.id === url.pathname.slice(7));
    if (!g) return send(res, 404, { error: 'No such gift' });
    if (req.method === 'DELETE') {
      if (g.claimedAt) return send(res, 400, { error: 'This gift was already claimed. Take the credits back on the reseller if you need to.' });
      g.cancelled = true; recordAudit(auditBy, `Cancelled the gift for "${g.to}" (${g.credits} credits)`); saveStore();
      return send(res, 200, { ok: true });
    }
    return send(res, 405, { error: 'Wrong method' });
  }
  if (url.pathname === '/resellers' && req.method === 'GET') {
    for (const r of Object.values(resellerList())) if (!r.limited) { try { await limitResellerAccount(r.userId); r.limited = true; saveStore(); } catch { /* try again next time */ } }
    const list = Object.values(resellerList()).map(publicReseller);
    return send(res, 200, { resellers: list, totalCredits: list.reduce((n, r) => n + r.credits, 0), lowCredits: cfg.resellerLowCredits, log: (store.creditLog || []).slice(0, 40).map((e) => ({ ...e, resellerName: resellerList()[e.reseller]?.name || '' })) });
  }
  if (url.pathname === '/resellers' && req.method === 'POST') {
    let body;
    try { body = await readBody(req); } catch (e) { return send(res, 400, { error: e.message }); }
    const name = cleanText(body.name, 60);
    if (!name) return send(res, 400, { error: 'Give the reseller a name.' });
    const userName = cleanUserName(body.userName);
    if (!userName) return send(res, 400, { error: 'The login name must be 3 to 32 letters, numbers, dots, dashes or underscores.' });
    const credits = body.credits === undefined || body.credits === '' ? 0 : Number(body.credits);
    if (!Number.isInteger(credits) || credits < 0 || credits > 100000) return send(res, 400, { error: 'Starting credits must be a whole number from 0 up.' });
    const planIds = (Array.isArray(body.plans) ? body.plans : []).filter((id) => (store.plans || []).some((p) => p.id === id));
    const password = body.password ? String(body.password) : genPassword();
    if (password.length < 6 || password.length > 64) return send(res, 400, { error: 'The password must be 6 to 64 characters.' });
    const existing = await emby('GET', '/Users');
    if ((existing || []).some((u) => String(u.Name).toLowerCase() === userName.toLowerCase())) return send(res, 409, { error: 'That login name is taken. Try another.' });
    let user;
    try { user = await newEmbyAccount(userName, password); } catch (e) { return send(res, 502, { error: e.message }); }
    const id = crypto.randomBytes(4).toString('hex');
    const r = { id, userId: user.Id, userName, name, contact: cleanText(body.contact, 100), credits: 0, status: 'active', plans: planIds, created: Date.now() };
    resellerList()[id] = r;
    try { await limitResellerAccount(user.Id); r.limited = true; } catch (e) { log('Could not limit the reseller account', userName, '-', e.message); }
    if (credits) creditEntry(r, credits, 'Starting credits', auditBy);
    saveStore();
    log('Reseller added:', name, `(${userName}) with`, credits, 'credits');
    copyAppDefaults(user.Id).catch(() => {});
    return send(res, 200, { ok: true, password, reseller: publicReseller(r) });
  }
  // Move a reseller's customers to another reseller (or to the owner): all of them, or just the ones named (guard 1.71.0). Administrators only.
  const xm = url.pathname.match(/^\/resellers\/([\w-]{1,32})\/transfer$/);
  if (xm && req.method === 'POST') {
    let body;
    try { body = await readBody(req); } catch (e) { return send(res, 400, { error: e.message }); }
    const from = resellerList()[xm[1]];
    if (!from) return send(res, 404, { error: 'No such reseller.' });
    const toId = String(body.to || '').trim();
    const to = toId ? resellerList()[toId] : null;
    if (toId && !to) return send(res, 404, { error: 'No such reseller to move them to.' });
    if (to && to.id === from.id) return send(res, 400, { error: 'Pick a different reseller.' });
    const mine = Object.entries(store.users).filter(([, u]) => u.reseller === from.id).map(([id]) => id);
    const wanted = Array.isArray(body.userIds) ? new Set(body.userIds.map(String)) : null; // no list = all of them
    const ids = wanted ? mine.filter((id) => wanted.has(id)) : mine;
    if (!ids.length) return send(res, 400, { error: wanted ? 'None of those customers belong to this reseller.' : `${from.name} has no customers to move.` });
    const now = Date.now();
    for (const id of ids) { const rec = store.users[id]; if (to) rec.reseller = to.id; else delete rec.reseller; rec.updated = now; }
    identityCache.clear();
    recordAudit(auditBy, `Moved ${ids.length === 1 ? store.users[ids[0]].name : ids.length + ' customers'} from ${from.name} to ${to ? to.name : 'your own customers'}${wanted ? '' : ' (all of them)'}`); saveStore();
    return send(res, 200, { ok: true, moved: ids.length, name: to ? to.name : '' });
  }
  // Warnings against a reseller (guard 1.49.0). Up to resellerWarningsMax count at once; one more suspends the reseller. Each lasts resellerWarningDays.
  const wm = url.pathname.match(/^\/resellers\/([\w-]{1,32})\/warnings(?:\/([0-9a-f]{10}))?$/);
  if (wm) {
    const r = resellerList()[wm[1]];
    if (!r) return send(res, 404, { error: 'No such reseller' });
    if (req.method === 'GET' && !wm[2]) return send(res, 200, { warnings: (r.warnings || []).slice(0, 30).map((w) => ({ id: w.id, at: w.at, reason: w.reason, by: w.by, expires: w.expires || null, active: !w.expires || w.expires > Date.now() })), max: cfg.resellerWarningsMax, rulesOk: rulesOk(r) });
    if (req.method === 'POST' && !wm[2]) {
      let body;
      try { body = await readBody(req); } catch (e) { return send(res, 400, { error: e.message }); }
      const reason = cleanText(body.reason, 300);
      if (!reason) return send(res, 400, { error: 'Say what the warning is for.' });
      r.warnings = [{ id: crypto.randomBytes(5).toString('hex'), at: Date.now(), reason, by: auditBy, expires: Date.now() + Math.max(1, Number(cfg.resellerWarningDays) || 90) * 86400000 }, ...(r.warnings || [])].slice(0, 50);
      const active = warnActive(r).length, max = Math.max(1, Number(cfg.resellerWarningsMax) || 3);
      const suspended = active > max && r.status === 'active';
      if (suspended) r.status = 'suspended';
      recordAudit(auditBy, `Warned the reseller ${r.name} (${active > max ? 'over the limit' : active + ' of ' + max}): ${reason}${suspended ? '. Suspended automatically.' : ''}`);
      queueAlert(`Reseller ${r.name}: warning ${Math.min(active, max)} of ${max}${suspended ? ' (suspended)' : ''}: ${reason}`);
      saveStore();
      return send(res, 200, { ok: true, active, max, suspended, reseller: publicReseller(r) });
    }
    if (req.method === 'DELETE' && wm[2]) {
      const before = (r.warnings || []).length;
      r.warnings = (r.warnings || []).filter((w) => w.id !== wm[2]);
      if (r.warnings.length === before) return send(res, 404, { error: 'No such warning.' });
      recordAudit(auditBy, `Removed a warning from the reseller ${r.name}`); saveStore();
      return send(res, 200, { ok: true, reseller: publicReseller(r) });
    }
  }
  const rm = url.pathname.match(/^\/resellers\/([\w-]{1,32})(?:\/(credits|log|password))?$/);
  if (rm) {
    const r = resellerList()[rm[1]];
    if (!r) return send(res, 404, { error: 'No such reseller' });
    if (rm[2] === 'log' && req.method === 'GET') return send(res, 200, { log: (store.creditLog || []).filter((e) => e.reseller === r.id).slice(0, 200) });
    let body = {};
    if (req.method !== 'GET') { try { body = await readBody(req); } catch (e) { return send(res, 400, { error: e.message }); } }
    if (!rm[2] && req.method === 'PUT') {
      if (body.name !== undefined) { const n = cleanText(body.name, 60); if (!n) return send(res, 400, { error: 'Give the reseller a name.' }); r.name = n; }
      if (body.contact !== undefined) r.contact = cleanText(body.contact, 100);
      if (Array.isArray(body.plans)) r.plans = body.plans.filter((id) => (store.plans || []).some((p) => p.id === id));
      if (body.status === 'active' || body.status === 'suspended') r.status = body.status;
      if (typeof body.trialsUnlimited === 'boolean') { if (!!r.trialsUnlimited !== body.trialsUnlimited) recordAudit(auditBy, `${body.trialsUnlimited ? 'Removed' : 'Restored'} the daily free trial limit for the reseller ${r.name}`); r.trialsUnlimited = body.trialsUnlimited; }
      saveStore();
      return send(res, 200, { ok: true, reseller: publicReseller(r) });
    }
    if (rm[2] === 'credits' && req.method === 'POST') {
      const amount = body.amount === undefined || body.amount === null || body.amount === '' ? NaN : Number(body.amount);
      if (!Number.isInteger(amount) || amount < 0 || amount > 100000) return send(res, 400, { error: 'The credits must be a whole number from 0 up.' });
      const mode = body.mode === 'remove' ? 'remove' : body.mode === 'set' ? 'set' : 'add';
      const next = mode === 'add' ? r.credits + amount : mode === 'remove' ? Math.max(0, r.credits - amount) : amount;
      const delta = next - r.credits;
      if (!delta) return send(res, 200, { ok: true, reseller: publicReseller(r) });
      creditEntry(r, delta, body.why || 'Credit change', auditBy);
      saveStore();
      log('Credits for', r.name, (delta > 0 ? '+' : '') + delta, '-> now', r.credits);
      return send(res, 200, { ok: true, reseller: publicReseller(r) });
    }
    if (rm[2] === 'password' && req.method === 'POST') {
      const password = body.password ? String(body.password) : genPassword();
      if (password.length < 6 || password.length > 64) return send(res, 400, { error: 'The password must be 6 to 64 characters.' });
      try {
        await emby('POST', `/Users/${r.userId}/Password`, { body: { Id: r.userId, ResetPassword: true } });
        await emby('POST', `/Users/${r.userId}/Password`, { body: { Id: r.userId, CurrentPw: '', NewPw: password } });
      } catch (e) { return send(res, 502, { error: 'Could not change the password: ' + e.message }); }
      return send(res, 200, { ok: true, password });
    }
  }

  // What is on for every reseller (guard 1.54.0): renewal reminders, payment instructions, bundles, referral rewards. A reseller can still change it for themselves.
  if (url.pathname === '/reseller-defaults' && req.method === 'GET') return send(res, 200, resDefaults());
  if (url.pathname === '/reseller-defaults' && req.method === 'PUT') {
    let body;
    try { body = await readBody(req); } catch (e) { return send(res, 400, { error: e.message }); }
    const d = store.resellerDefaults = store.resellerDefaults || {};
    for (const k of FEATURE_KEYS) if (typeof body[k] === 'boolean') d[k] = body[k];
    if (body.remindDays !== undefined) { const days = cleanDays(body.remindDays, 6); if (!days) return send(res, 400, { error: 'Pick up to 6 days, each from 1 to 60.' }); d.remindDays = days; }
    if (body.reward && typeof body.reward === 'object') d.reward = cleanReward(body.reward);
    if (body.subMinCredits !== undefined) {
      const n = Number(body.subMinCredits);
      if (!Number.isInteger(n) || n < 1 || n > 1000) return send(res, 400, { error: 'The smallest number of credits for a new sub-reseller must be a whole number from 1 to 1000.' });
      if (n !== subMinCredits()) recordAudit(auditBy, `Set the smallest number of credits for a new sub-reseller to ${n}`);
      d.subMinCredits = n;
    }
    recordAudit(auditBy, 'Changed what is on for every reseller (reminders, payment instructions, bundles, referral rewards)'); saveStore();
    return send(res, 200, resDefaults());
  }


  // ----- Radio (administrator, guard 1.63.0) -----

  // Administrators read any account's app log (guard 1.67.0).
  if (url.pathname === '/applogs' && req.method === 'GET') return send(res, 200, { users: appLogSummary() });
  const alMatch = url.pathname.match(/^\/applogs\/([\w-]{1,64})$/);
  if (alMatch && req.method === 'GET') {
    const u = appLogs[alMatch[1]];
    if (!u) return send(res, 404, { error: 'Nothing is kept for that account yet.' });
    return send(res, 200, { userId: alMatch[1], name: u.name, devices: Object.values(u.devices).sort((a, b) => b.at - a.at).map((d) => ({ device: d.device, version: d.version, at: d.at, entries: d.entries.slice().reverse() })) });
  }
  if (alMatch && req.method === 'DELETE') { delete appLogs[alMatch[1]]; appLogsDirty = true; saveAppLogs(); recordAudit(auditBy, 'Cleared the stored app log of ' + (alMatch[1])); return send(res, 200, { ok: true }); }
  if (url.pathname === '/radio/listening' && req.method === 'GET') return send(res, 200, radioListening());
  if (url.pathname === '/radio/admin' && req.method === 'GET') {
    const c = radioCfg();
    return send(res, 200, { enabled: c.enabled, country: c.country, stations: c.stations.map((s) => radioPublic(s, true)), hidden: c.hidden });
  }
  if (url.pathname === '/radio/config' && req.method === 'PUT') {
    let body;
    try { body = await readBody(req); } catch (e) { return send(res, 400, { error: e.message }); }
    const r = store.radio = store.radio || {};
    if (typeof body.enabled === 'boolean') r.enabled = body.enabled;
    if (body.country !== undefined) { if (!/^[A-Za-z]{2}$/.test(String(body.country))) return send(res, 400, { error: 'Use a two-letter country code, like US.' }); r.country = String(body.country).toUpperCase(); radioCache.clear(); }
    recordAudit(auditBy, `Radio is ${r.enabled === false ? 'off' : 'on'} for everyone, directory country ${radioCfg().country}`); saveStore();
    return send(res, 200, { ok: true, enabled: radioCfg().enabled, country: radioCfg().country });
  }
  if (url.pathname === '/radio/stations' && req.method === 'POST') {
    let body;
    try { body = await readBody(req); } catch (e) { return send(res, 400, { error: e.message }); }
    const name = cleanText(body.name, 60), link = String(body.url || '').trim(), logo = String(body.logo || '').trim();
    if (!name) return send(res, 400, { error: 'Give the station a name.' });
    if (!radioUrlOk(link)) return send(res, 400, { error: 'The stream link must start with https:// (a direct audio stream, not a web page).' });
    if (logo && !radioUrlOk(logo)) return send(res, 400, { error: 'The picture link must start with https://' });
    const teams = [...new Set(String(body.teams || '').split(',').map((t) => cleanText(t, 40)).filter(Boolean))].slice(0, 6);
    const r = store.radio = store.radio || {};
    r.stations = Array.isArray(r.stations) ? r.stations : [];
    if (r.stations.length >= 60) return send(res, 400, { error: 'You can keep up to 60 stations of your own.' });
    const st = { id: 'own:' + crypto.randomBytes(5).toString('hex'), name, url: link, logo, genre: cleanText(body.genre, 24), teams, at: Date.now() };
    r.stations.push(st);
    recordAudit(auditBy, `Added the radio station ${name}`); saveStore();
    return send(res, 200, { ok: true, station: radioPublic(st, true) });
  }
  { const rm = url.pathname.match(/^\/radio\/stations\/(own:[0-9a-f]{10})$/);
    if (rm && req.method === 'DELETE') {
      const r = store.radio || {}; const st = (r.stations || []).find((s) => s.id === rm[1]);
      if (!st) return send(res, 404, { error: 'No such station.' });
      r.stations = r.stations.filter((s) => s.id !== st.id);
      recordAudit(auditBy, `Removed the radio station ${st.name}`); saveStore();
      return send(res, 200, { ok: true });
    } }
  if (url.pathname === '/radio/hide' && req.method === 'POST') {
    let body;
    try { body = await readBody(req); } catch (e) { return send(res, 400, { error: e.message }); }
    const id = String(body.id || ''), r = store.radio = store.radio || {};
    if (!/^rb:[\w-]{4,40}$/.test(id)) return send(res, 400, { error: 'Only stations from the directory can be hidden.' });
    r.hidden = (Array.isArray(r.hidden) ? r.hidden : []).filter((h) => h.id !== id);
    if (body.hide !== false) r.hidden.push({ id, name: cleanText(body.name, 60) });
    r.hidden = r.hidden.slice(-300);
    recordAudit(auditBy, `${body.hide !== false ? 'Hid' : 'Showed'} the radio station ${cleanText(body.name, 60) || id}`); saveStore();
    return send(res, 200, { ok: true, hidden: r.hidden });
  }
  // Radio for one account (guard 1.63.0): on unless the administrator switches it off for that account.
  const rdm = url.pathname.match(/^\/limits\/([\w-]{1,64})\/radio$/);
  if (rdm && req.method === 'PUT') {
    let body;
    try { body = await readBody(req); } catch (e) { return send(res, 400, { error: e.message }); }
    let user;
    try { user = await emby('GET', `/Users/${rdm[1]}`); } catch (e) { return send(res, e.status === 404 ? 404 : 502, { error: e.status === 404 ? 'No such user' : e.message }); }
    if (user.Policy?.IsAdministrator) return send(res, 400, { error: 'Administrators always have Radio.' });
    const rec = store.users[rdm[1]] || (store.users[rdm[1]] = { limit: cfg.defaultLimit, expires: null, name: user.Name, updated: Date.now() });
    if (body.on === true) delete rec.noRadio; else rec.noRadio = true;
    rec.updated = Date.now();
    recordAudit(auditBy, `${rec.noRadio ? 'Switched off' : 'Switched on'} Radio for ${user.Name}`); saveStore();
    return send(res, 200, { ok: true, radio: !rec.noRadio });
  }

  if (url.pathname === '/maintenance' && req.method === 'PUT') {
    let body;
    try { body = await readBody(req); } catch (e) { return send(res, 400, { error: e.message }); }
    const tabs = {};
    for (const k of MAINT_KEYS) if (body.tabs && body.tabs[k]) tabs[k] = true;
    store.maintenance = { tabs, message: cleanText(body.message, 240), back: cleanText(body.back, 60), at: Date.now(), by: auditBy };
    saveStore();
    log('Maintenance mode:', Object.keys(tabs).join(', ') || 'off');
    return send(res, 200, { ok: true, ...maintenancePublic() });
  }
  // The message at the top of every customer's Status page ("Maintenance tonight 2-3 AM"). Empty clears it.
  if (url.pathname === '/status-note' && req.method === 'PUT') {
    let body;
    try { body = await readBody(req); } catch (e) { return send(res, 400, { error: e.message }); }
    const text = String(body.text || '').replace(/\s+/g, ' ').trim().slice(0, 200);
    store.statusNote = text ? { text, at: Date.now() } : null;
    saveStore();
    return send(res, 200, { ok: true, note: store.statusNote });
  }

  // Sports (admin): what the feed is doing, which leagues are on, and the name aliases.
  if (url.pathname === '/sports/status' && req.method === 'GET') {
    const c = sportsCfg();
    return send(res, 200, {
      enabled: c.enabled, configEnabled: cfg.scoresEnabled !== false, provider: 'ESPN public scoreboard (unofficial)', base: cfg.scoresBase, aliases: c.aliases,
      leagues: Object.entries(SPORTS_LEAGUES).map(([key, L]) => { const r = sportsState.leagues[key]; return { key, name: L.name, group: L.group, on: c.leagues.includes(key), ok: r ? r.ok : null, error: r ? r.error : '', games: r ? r.games.length : 0, live: r ? r.games.filter((g) => g.state === 'in').length : 0, at: r && r.at ? new Date(r.at).toISOString() : null }; }),
    });
  }
  if (url.pathname === '/sports/settings' && req.method === 'PUT') {
    let body;
    try { body = await readBody(req); } catch (e) { return send(res, 400, { error: e.message }); }
    store.sports = { ...(store.sports || {}), enabled: body.enabled !== false, leagues: (Array.isArray(body.leagues) ? body.leagues : SPORTS_DEFAULT_LEAGUES).filter((k) => SPORTS_LEAGUES[k]) };
    saveStore();
    pollSports(false).catch(() => {});
    return send(res, 200, { ok: true });
  }
  if (url.pathname === '/sports/aliases' && req.method === 'PUT') {
    let body;
    try { body = await readBody(req); } catch (e) { return send(res, 400, { error: e.message }); }
    const list = (Array.isArray(body.aliases) ? body.aliases : []).map((a) => ({ from: String((a && a.from) || '').trim().slice(0, 40), to: String((a && a.to) || '').trim().slice(0, 40) })).filter((a) => a.from && a.to).slice(0, 200);
    store.sports = { ...(store.sports || {}), aliases: list };
    saveStore();
    return send(res, 200, { ok: true, aliases: list });
  }
  if (url.pathname === '/sports/refresh' && req.method === 'POST') { await pollSports(true); return send(res, 200, { ok: true }); }

  // Clean-up of old accounts (guard 1.38.0): customers whose end date is at least N days in the past. Administrators, moderators and
  // resellers are never listed, and an account with no end date never expires, so it is never listed either. The list is a preview;
  // deleting only touches the ids sent, and each one is checked again first. Behind the Admin PIN like the rest of Users.
  if (url.pathname === '/limits/expired' && (req.method === 'GET' || req.method === 'POST')) {
    const expiredFor = async (days) => {
      const cutoff = addDays(localDay(new Date()), -days), users = (await emby('GET', '/Users')) || [], out = [];
      for (const u of users) {
        const rec = store.users[u.Id];
        if (!rec || !rec.expires || rec.expires > cutoff) continue;
        if (u.Policy?.IsAdministrator || rec.mod || resellerOfUser(u.Id)) continue;
        const rs = rec.reseller ? resellerList()[rec.reseller] : null;
        out.push({ id: u.Id, name: u.Name, expires: rec.expires, daysAgo: Math.round((new Date(localDay(new Date()) + 'T12:00:00') - new Date(rec.expires + 'T12:00:00')) / 86400000), trial: !!rec.trial, reseller: rs ? rs.name : null });
      }
      return out.sort((a, b) => a.expires.localeCompare(b.expires));
    };
    if (req.method === 'GET') {
      const days = Math.max(1, Math.min(3650, parseInt(url.searchParams.get('days'), 10) || 30));
      return send(res, 200, { days, users: await expiredFor(days) });
    }
    let body;
    try { body = await readBody(req); } catch (e) { return send(res, 400, { error: e.message }); }
    const days = Math.max(1, Math.min(3650, parseInt(body.days, 10) || 30)), ids = Array.isArray(body.ids) ? body.ids.map(String).slice(0, 2000) : [];
    if (!ids.length) return send(res, 400, { error: 'Choose at least one account.' });
    const ok = new Map((await expiredFor(days)).map((x) => [x.id, x])), gone = [], failed = [];
    for (const id of ids) {
      const x = ok.get(id);
      if (!x) { failed.push({ id, error: 'No longer qualifies' }); continue; }
      try { await emby('DELETE', `/Users/${id}`); } catch (e) { if (e.status !== 404) { failed.push({ id, name: x.name, error: e.message }); continue; } }
      delete store.users[id]; delete store.disabledByGuard[id]; delete store.firstSeen[id];
      gone.push(x.name);
    }
    if (gone.length) { recordAudit(auditBy, `Deleted ${gone.length} account${gone.length === 1 ? '' : 's'} that ended ${days}+ days ago: ${gone.join(', ')}`); saveStore(); }
    return send(res, 200, { ok: true, deleted: gone.length, failed });
  }
  if (url.pathname === '/limits' && req.method === 'GET') {
    return send(res, 200, {
      defaultLimit: cfg.defaultLimit, dryRun: !!cfg.dryRun, users: store.users, remindDefault: remindDefault(),
      disabledByGuard: store.disabledByGuard, lastRun, intervalSeconds: cfg.intervalSeconds,
      migrated: !!store.migratedOldLimits,
    });
  }
  // Aurora moves limits saved by its older versions into the guard once, then marks it done here, so values
  // written later into user-writable preferences are never imported.
  if (url.pathname === '/migrated' && req.method === 'PUT') { store.migratedOldLimits = true; saveStore(); return send(res, 200, { ok: true }); }
  if (url.pathname === '/actions' && req.method === 'GET') return send(res, 200, { actions: store.actions.slice(0, 100) });

  // Live device counts, for Admin → Users. "Managed" accounts are the ones with a saved limit or expiration, plus any
  // account with a device in use right now (the guard enforces those with the default limit). Administrators are never
  // limited, so they aren't listed.
  if (url.pathname === '/status/users' && req.method === 'GET') {
    let users, sessions;
    try { [users, sessions] = await Promise.all([emby('GET', '/Users'), emby('GET', '/Sessions')]); } catch (e) { return send(res, 502, { error: `Can't reach Emby: ${e.message}` }); }
    const active = activeByUser(sessions);
    const list = [];
    for (const u of Array.isArray(users) ? users : []) {
      if (u.Policy?.IsAdministrator) continue;
      const rec = store.users[u.Id], devs = active.get(u.Id);
      if (!rec && !devs) continue;
      const limit = limitOf(u.Id), devices = devs ? [...devs.values()].sort((a, b) => b.at - a.at) : [];
      list.push({
        userId: u.Id, name: u.Name, managed: !!rec, limit, activeDevices: devices.length, playingDevices: countedDevices(u.Id, devs).length, over: countedDevices(u.Id, devs).length > limit,
        disabled: !!u.Policy?.IsDisabled, expires: rec?.expires || null, expired: isExpired(rec),
        devices: devices.map((d) => ({ name: d.name, client: d.client, playing: d.playing, lastActive: new Date(d.at).toISOString() })),
      });
    }
    list.sort((a, b) => (b.over - a.over) || String(a.name).localeCompare(String(b.name)));
    return send(res, 200, {
      version: VERSION, now: new Date().toISOString(), dryRun: !!cfg.dryRun, activeWindowMinutes: cfg.activeWindowMinutes, defaultLimit: cfg.defaultLimit,
      emby: { online: embyReach.ok, checkedAt: embyReach.at ? new Date(embyReach.at).toISOString() : null, error: embyReach.error },
      lastRun, totals: { accounts: list.length, over: list.filter((x) => x.over).length, activeDevices: list.reduce((n, x) => n + x.activeDevices, 0) }, users: list,
    });
  }

  // Subscription plans (admin): the list, the history and what came in this month and last.
  if (url.pathname === '/plans' && req.method === 'GET') {
    return send(res, 200, { plans: store.plans || [], subscriptions: (store.subscriptions || []).slice(0, 100), totals: subscriptionTotals() });
  }
  if (url.pathname === '/plans' && req.method === 'POST') {
    let body;
    try { body = await readBody(req); } catch (e) { return send(res, 400, { error: e.message }); }
    const c = cleanPlan(body, 'p' + crypto.randomBytes(4).toString('hex'));
    if (c.error) return send(res, 400, { error: c.error });
    store.plans = [...(store.plans || []), c.plan];
    recordAction({ type: 'plans', why: `plan added: ${c.plan.name}, $${c.plan.price}` });
    saveStore();
    return send(res, 200, { plan: c.plan });
  }
  const pm = url.pathname.match(/^\/plans\/([\w-]{1,40})$/);
  if (pm && req.method === 'PUT') {
    let body;
    try { body = await readBody(req); } catch (e) { return send(res, 400, { error: e.message }); }
    const i = (store.plans || []).findIndex((x) => x.id === pm[1]);
    if (i < 0) return send(res, 404, { error: 'No such plan' });
    const c = cleanPlan(body, pm[1]);
    if (c.error) return send(res, 400, { error: c.error });
    store.plans[i] = c.plan;
    recordAction({ type: 'plans', why: `plan changed: ${c.plan.name}` });
    saveStore();
    return send(res, 200, { plan: c.plan });
  }
  if (pm && req.method === 'DELETE') {
    const had = (store.plans || []).find((x) => x.id === pm[1]);
    store.plans = (store.plans || []).filter((x) => x.id !== pm[1]);
    if (had) { recordAction({ type: 'plans', why: `plan deleted: ${had.name}` }); saveStore(); }
    return send(res, 200, { ok: true });
  }
  // Put a plan on an account: { planId, mode: "extend" | "today", price? (a different price than the plan's, for this one) }.
  const lp = url.pathname.match(/^\/limits\/([\w-]{1,64})\/plan$/);
  if (lp && req.method === 'POST') {
    let body;
    try { body = await readBody(req); } catch (e) { return send(res, 400, { error: e.message }); }
    const plan = (store.plans || []).find((x) => x.id === body.planId);
    if (!plan) return send(res, 404, { error: 'No such plan' });
    if (body.price !== undefined && body.price !== null && body.price !== '' && !(Number(body.price) >= 0 && Number(body.price) <= 100000)) return send(res, 400, { error: 'The price must be a number from 0 up.' });
    let user;
    try { user = await emby('GET', `/Users/${lp[1]}`); } catch (e) { return send(res, e.status === 404 ? 404 : 502, { error: e.status === 404 ? 'No such user' : e.message }); }
    if (user.Policy?.IsAdministrator) return send(res, 400, { error: 'Administrator accounts have no plan.' });
    const { rec, entry } = applyPlan(lp[1], user.Name, plan, body.mode === 'today' ? 'today' : 'extend', body.price);
    saveStore();
    log('Plan', plan.name, 'for', user.Name, 'until', rec.expires);
    let applied = true;
    try { await enforce(lp[1]); } catch (e) { applied = false; log('Applying', user.Name, 'failed:', e.message); }
    return send(res, 200, { ok: true, applied, record: rec, subscription: entry });
  }

  // Extension requests, for Admin -> Users.
  if (url.pathname === '/extensions' && req.method === 'GET') {
    const list = (store.extensions || []).map((x) => ({ ...x, currentExpires: store.users[x.userId]?.expires || null, resellerName: x.reseller && resellerList()[x.reseller] ? resellerList()[x.reseller].name : '', needsAdmin: needsAdmin(x) }));
    return send(res, 200, { pending: list.filter((x) => x.status === 'pending').reverse(), decided: list.filter((x) => x.status !== 'pending').slice(0, 30) });
  }
  const ex = url.pathname.match(/^\/extensions\/([\w-]{1,32})$/);
  if (ex && req.method === 'PUT') {
    let body;
    try { body = await readBody(req); } catch (e) { return send(res, 400, { error: e.message }); }
    const r = (store.extensions || []).find((x) => x.id === ex[1]);
    if (!r) return send(res, 404, { error: 'No such request' });
    if (r.status !== 'pending') return send(res, 409, { error: `Already ${r.status}.` });
    const message = String(body.message || '').slice(0, 200).trim();
    if (body.action === 'deny') {
      r.status = 'denied'; r.decidedAt = Date.now(); r.message = message;
      recordAction({ type: 'extensionDenied', userId: r.userId, name: r.name, why: 'extension denied' });
      saveStore();
      return send(res, 200, { ok: true, request: r });
    }
    if (body.action !== 'approve') return send(res, 400, { error: 'action must be approve or deny' });
    // Approving with a plan (what the customer asked for, or another): it sets their connections, end date and categories.
    const planChosen = body.planId ? (store.plans || []).find((x) => x.id === body.planId) : null;
    if (body.planId && !planChosen) return send(res, 404, { error: 'No such plan' });
    const days = planChosen ? 0 : Number(body.days);
    if (!planChosen && (!Number.isInteger(days) || days < 1 || days > 730)) return send(res, 400, { error: 'days must be a whole number from 1 to 730' });
    let user;
    try { user = await emby('GET', `/Users/${r.userId}`); } catch (e) { return send(res, e.status === 404 ? 404 : 502, { error: e.status === 404 ? 'That account no longer exists' : e.message }); }
    // The admin may have made the account permanent since it asked: approving would put an end date back on it.
    if (!store.users[r.userId]?.expires) {
      r.status = 'denied'; r.decidedAt = Date.now(); r.message = 'This account no longer has an end date.';
      saveStore();
      return send(res, 409, { error: 'This account no longer has an end date, so there is nothing to extend. The request was closed.' });
    }
    const rec = store.users[r.userId];
    const today = localDay(new Date());
    if (planChosen) {
      applyPlan(r.userId, user.Name, planChosen, 'extend', body.price);
      r.status = 'approved'; r.decidedAt = Date.now(); r.days = null; r.message = message; r.newExpires = rec.expires; r.planName = planChosen.name;
    } else {
      const from = rec.expires && rec.expires > today ? rec.expires : today; // time already left is kept, never lost
      rec.expires = addDays(from, days); rec.name = user.Name; rec.updated = Date.now();
      r.status = 'approved'; r.decidedAt = Date.now(); r.days = days; r.message = message; r.newExpires = rec.expires;
      recordAction({ type: 'extended', userId: r.userId, name: r.name, why: `extended ${days} days, now ends ${rec.expires}` });
    }
    saveStore();
    log('Extended', r.name, planChosen ? planChosen.name : days + ' days', 'now ends', rec.expires);
    let applied = true;
    try { await enforce(r.userId); } catch (e) { applied = false; log('Applying', r.name, 'failed:', e.message); }
    return send(res, 200, { ok: true, applied, request: r });
  }

  // TV provider connections in use (counted every minute), today's peak, and the limit and warning level.
  if (url.pathname === '/connections' && req.method === 'GET') {
    const c = connCfg();
    return send(res, 200, { ...connections, checkedAt: connections.at ? new Date(connections.at).toISOString() : null, limit: c.limit, alertAt: c.alertAt, peak: c.peakDay === new Date().toDateString() ? c.peak : 0, peakAt: c.peakAt ? new Date(c.peakAt).toISOString() : null });
  }
  if (url.pathname === '/connections' && req.method === 'PUT') {
    let body;
    try { body = await readBody(req); } catch (e) { return send(res, 400, { error: e.message }); }
    const limit = Number(body.limit), alertAt = Number(body.alertAt || 0);
    if (!Number.isInteger(limit) || limit < 0 || limit > 1000) return send(res, 400, { error: 'limit must be a whole number from 0 to 1000' });
    if (!Number.isInteger(alertAt) || alertAt < 0 || (limit && alertAt > limit)) return send(res, 400, { error: 'the warning level must be a whole number no higher than the limit' });
    const c = connCfg();
    c.limit = limit; c.alertAt = alertAt; c.warned = false; c.full = false;
    recordAction({ type: 'connections', why: limit ? `provider connections: limit ${limit}, warn at ${alertAt || 'off'}` : 'provider connection limit cleared' });
    saveStore();
    log('TV provider connections: limit', limit || 'not set', '- warn at', alertAt || 'off');
    return send(res, 200, { ok: true, limit, alertAt });
  }

  // The TV provider's reporting API (the key is write-only: never returned).
  if (url.pathname === '/provider' && req.method === 'GET') return send(res, 200, publicProvider());
  if (url.pathname === '/provider' && req.method === 'PUT') {
    let body;
    try { body = await readBody(req); } catch (e) { return send(res, 400, { error: e.message }); }
    const u = String(body.url || '').trim();
    if (u && !/^https?:\/\//i.test(u)) return send(res, 400, { error: 'The address must start with https:// or http://' });
    if (body.method && !['GET', 'POST'].includes(body.method)) return send(res, 400, { error: 'method must be GET or POST' });
    if (body.keyIn && !['header', 'bearer', 'query'].includes(body.keyIn)) return send(res, 400, { error: 'keyIn must be header, bearer or query' });
    if (body.keyName && !/^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,60}$/.test(String(body.keyName).trim())) return send(res, 400, { error: 'The key name can only use letters, numbers and - _ . (no spaces), like X-API-Key.' });
    if (typeof body.key === 'string' && body.key.trim() && !/^[\x21-\x7E]+$/.test(body.key.trim())) return send(res, 400, { error: 'The key has a space or a character that can\'t be sent. Paste it again without spaces or line breaks.' });
    if (body.body && String(body.body).trim()) {
      // A JSON template must still be valid JSON once filled in.
      try { JSON.parse(fillTemplate(body.body, { channel: 'x', channelId: '1', reason: 'r', note: 'n', device: 'd', user: 'u', group: 'g', time: 't' }, 'json')); } catch { return send(res, 400, { error: 'The body is not valid JSON. Check the quotes and commas.' }); }
    }
    if (body.mode !== undefined) {
      if (!['api', 'login'].includes(body.mode)) return send(res, 400, { error: 'mode must be api or login' });
      provider.mode = body.mode;
    }
    if (body.site !== undefined) {
      const site = String(body.site || '').trim().replace(/\/+$/, '');
      if (site && !/^https:\/\/[a-z0-9.-]+(:\d+)?$/i.test(site)) return send(res, 400, { error: 'The Report Center address must look like https://reports.example.org (https, no path).' });
      provider.site = site || PROVIDER_DEFAULTS.site;
    }
    if (body.loginUser !== undefined) provider.loginUser = String(body.loginUser || '').trim().slice(0, 80);
    if (typeof body.loginPass === 'string' && body.loginPass) provider.loginPass = body.loginPass.slice(0, 200);
    rcSession = { token: '', until: 0, site: '', user: '' }; // sign in afresh with whatever was saved
    rcWake();
    provider.url = u;
    if (body.method) provider.method = body.method;
    if (body.keyIn) provider.keyIn = body.keyIn;
    provider.keyName = String(body.keyName || '').trim().slice(0, 60) || provider.keyName;
    provider.body = String(body.body || '').slice(0, 4000);
    provider.enabled = !!body.enabled;
    if (body.autoRequests !== undefined) provider.autoRequests = !!body.autoRequests;
    if (typeof body.key === 'string' && body.key.trim()) provider.key = body.key.trim().slice(0, 500);
    provider.updated = Date.now();
    saveProvider();
    recordAction({ type: 'provider', why: `provider reporting ${provider.enabled ? 'on' : 'off'}${provider.mode === 'login' ? ' (Report Center login)' : ''}${body.key ? ', key changed' : ''}${body.loginPass ? ', password changed' : ''}` });
    saveStore();
    log('Provider settings saved (reporting', provider.enabled ? 'on' : 'off', body.key ? ', key changed)' : ')');
    return send(res, 200, publicProvider());
  }
  if (url.pathname === '/provider/key' && req.method === 'DELETE') {
    provider.key = ''; provider.loginPass = ''; rcSession = { token: '', until: 0, site: '', user: '' }; provider.enabled = false; provider.updated = Date.now();
    saveProvider();
    recordAction({ type: 'provider', why: 'provider key removed' });
    saveStore();
    log('Provider key removed');
    return send(res, 200, publicProvider());
  }
  if (url.pathname === '/provider/fuse/reset' && req.method === 'POST') { fuseReset(); recordAction({ type: 'provider', why: 'automatic sending to the provider turned back on after it stopped itself' }); saveStore(); return send(res, 200, publicProvider()); }
  if (url.pathname === '/provider/test' && req.method === 'POST') {
    rcWake();
    if (provider.mode === 'login') return send(res, 200, await testLogin());
    const r = await sendToProvider({ channel: 'Aurora test channel', channelId: 'test', reason: 'Other', note: 'Test report from Aurora. Please ignore.', device: 'Aurora admin', user: 'admin', group: 'Test', time: new Date().toISOString() });
    return send(res, 200, r);
  }
  // Channel requests for the owner: the list, send one to the provider (the words can be changed first), decline, remove.
  if (url.pathname === '/channel-requests' && req.method === 'GET') {
    await Promise.race([trackChanReqs(url.searchParams.get('fresh') === '1', url.searchParams.get('fresh') === '1').catch(() => {}), new Promise((done) => setTimeout(done, 6000))]);
    return send(res, 200, { requests: (store.chanReqs || []).slice(0, 100).map((q) => crPublic(q, true)), ready: provider.mode === 'login' && providerSet(), checkedAt: crTrack.at, error: crTrack.error });
  }
  const chq = url.pathname.match(/^\/channel-requests\/([a-f0-9]{12})(?:\/(send|decline))?$/);
  if (chq && (req.method === 'POST' || req.method === 'DELETE')) {
    const q = (store.chanReqs || []).find((x) => x.id === chq[1]);
    if (!q) return send(res, 404, { error: 'That request is no longer on the list.' });
    if (req.method === 'DELETE' && !chq[2]) { store.chanReqs = store.chanReqs.filter((x) => x !== q); saveStore(); return send(res, 200, { ok: true }); }
    if (req.method !== 'POST' || !chq[2]) return send(res, 405, { error: 'Not allowed' });
    let body;
    try { body = await readBody(req, 8192); } catch (e) { return send(res, 400, { error: e.message }); }
    if (chq[2] === 'decline') {
      if (q.sent === 'sent') return send(res, 400, { error: 'It was already sent to the provider. Their answer will show here.' });
      q.sent = 'declined'; q.status = 'declined'; q.statusLabel = 'Declined'; q.reply = cleanText(body.note, 300); q.statusAt = Date.now();
      crTell(q); saveStore();
      return send(res, 200, { ok: true, request: crPublic(q, true) });
    }
    if (q.sent === 'sent') return send(res, 200, { ok: false, status: 0, text: 'This one was already sent.' });
    if (overLimit('crsend', 'admin', 20, 3600000)) return send(res, 429, { error: 'Too many requests in an hour. Try again later.' });
    const title = cleanText(body.title, 80) || q.title, info = cleanText(body.info === undefined ? q.info : body.info, 300);
    const r = await crSend(title, info);
    if (r.ok) { q.sent = 'sent'; q.sentAt = Date.now(); q.sentTitle = title; q.rcId = r.rcId || 0; q.status = 'pending'; q.statusLabel = CR_STATUS.pending; q.error = ''; }
    else { q.error = String(r.text || '').slice(0, 200); log('Channel request to the provider failed:', r.status || '', q.error); }
    saveStore();
    return send(res, 200, { ok: r.ok, status: r.status, text: r.text, request: crPublic(q, true) });
  }
  // Channel checks in VLC (guard 1.100.0): the settings, whether VLC was found, and a test of any channel now (nothing is sent).
  if (url.pathname === '/check/info' && req.method === 'GET') {
    const v = await findVlc(url.searchParams.get('fresh') === '1');
    const now = Date.now(), list = store.reports || [];
    return send(res, 200, { cfg: checkCfg(), vlc: { found: !!v.path, path: v.path, version: v.version, error: v.error }, testsLastHour: checkTests.filter((t) => now - t < 3600000).length,
      waiting: list.filter((e) => e.check && ['queued', 'waiting'].includes(e.check.state)).length, running: checkRunning,
      autoSend: !!provider.enabled, providerSet: providerSet(), fuse: !!provider.fuse, notices: activeNotices().map(noticeAdmin),
      paused: checkPause.until > now ? { until: checkPause.until, why: checkPause.why } : null,
      cleared: chanNotices().filter((n) => n.clearedAt).slice(0, 10).map((n) => ({ channel: n.channel, at: n.clearedAt, why: n.clearedWhy })) });
  }
  if (url.pathname === '/check/notice' && req.method === 'POST') {
    let body;
    try { body = await readBody(req, 4096); } catch (e) { return send(res, 400, { error: e.message }); }
    const n = activeNotices().find((x) => x.key === String(body.key || ''));
    if (!n) return send(res, 404, { error: 'That message is not showing any more.' });
    if (body.action === 'remove') { noticeClear(n, 'admin'); recordAudit(auditBy, `Took down the message on ${n.channel}`); saveStore(); return send(res, 200, { ok: true }); }
    if (body.action === 'test') { n.next = 0; n.testNow = true; saveStore(); setTimeout(() => checkTick().catch(() => {}), 200).unref?.(); return send(res, 200, { ok: true, queued: true, running: checkRunning }); }
    return send(res, 400, { error: 'Say remove or test.' });
  }
  if (url.pathname === '/check/settings' && req.method === 'PUT') {
    let body;
    try { body = await readBody(req, 4096); } catch (e) { return send(res, 400, { error: e.message }); }
    const vlcPath = String(body.vlcPath || '').trim().slice(0, 300);
    if (vlcPath && !/^([a-z]:\\|\/)[^<>|"*?\r\n]+$/i.test(vlcPath)) return send(res, 400, { error: 'Type the full address of vlc.exe, like C:\\Program Files\\VideoLAN\\VLC\\vlc.exe.' });
    // Two cards save here: the VLC test (on, seconds, twice, tell, vlcPath) and Automatic channel reports (auto, autoUsers, notice, autoSend).
    const was = checkCfg(), has = (k) => Object.prototype.hasOwnProperty.call(body, k);
    store.checkCfg = { ...was,
      ...(has('on') || has('seconds') || has('vlcPath') ? { on: body.on !== false, seconds: [10, 15, 20, 30].includes(Number(body.seconds)) ? Number(body.seconds) : 15, twice: body.twice !== false, tell: body.tell !== false, vlcPath } : {}),
      ...(has('auto') ? { auto: body.auto !== false } : {}), ...(has('autoUsers') ? { autoUsers: Math.min(5, Math.max(1, Math.round(Number(body.autoUsers)) || 1)) } : {}), ...(has('notice') ? { notice: body.notice !== false } : {}) };
    if (has('autoSend') && !!body.autoSend !== !!provider.enabled) {
      if (body.autoSend && provider.fuse) fuseReset(); else { provider.enabled = !!body.autoSend; if (provider.enabled) provider.fuseResetAt = Date.now(); saveProvider(); }
      recordAudit(auditBy, `Automatic sending of confirmed channel problems ${provider.enabled ? 'on' : 'off'}`);
    }
    if (was.notice !== false && store.checkCfg.notice === false) for (const n of activeNotices()) noticeClear(n, 'admin');
    if ((was.on === false && store.checkCfg.on !== false) || (was.auto === false && store.checkCfg.auto !== false)) setTimeout(() => { try { checkCatchUp('switched back on'); } catch { /* next start */ } }, 500).unref?.();
    recordAction({ type: 'provider', why: `channel tests in VLC ${store.checkCfg.on ? 'on' : 'off'}, ${store.checkCfg.seconds} s${store.checkCfg.twice ? ', twice' : ''}; find by itself ${store.checkCfg.auto ? `on (${store.checkCfg.autoUsers})` : 'off'}; messages ${store.checkCfg.notice ? 'on' : 'off'}` });
    saveStore();
    const v = await findVlc(true);
    return send(res, 200, { ok: true, cfg: checkCfg(), vlc: { found: !!v.path, path: v.path, version: v.version, error: v.error } });
  }
  if (url.pathname === '/check/test' && req.method === 'POST') {
    let body;
    try { body = await readBody(req, 4096); } catch (e) { return send(res, 400, { error: e.message }); }
    const channel = String(body.channel || '').slice(0, 120).trim();
    if (!channel) return send(res, 400, { error: 'Type the channel name.' });
    if (checkRunning) return send(res, 200, { ok: false, text: 'A test is running right now. Try again in half a minute.' });
    if (overLimit('checktest', 'admin', 20, 3600000)) return send(res, 429, { error: 'Too many tests in an hour. Try again later.' });
    let target;
    try { target = await checkTarget({ channel, channelId: String(body.channelId || '') }); } catch (e) { return send(res, 200, { ok: false, text: `Could not read the provider's channel list: ${String(e.message).slice(0, 160)}` }); }
    if (!target) return send(res, 200, { ok: false, text: `"${channel}" was not found in your provider's channel list. Type its name as the app shows it.` });
    checkRunning = true;
    let t;
    try { t = await runChannelTest(target); checkTests.push(Date.now()); } finally { checkRunning = false; }
    if (t.verdict !== 'busy' && t.verdict !== 'error') checkRecent.set(rcNorm(target.name), t);
    return send(res, 200, { ok: true, channel: target.name, test: t, text: `${target.name}: ${t.verdict === 'plays' ? 'plays' : t.verdict === 'busy' ? "couldn't test" : t.verdict === 'error' ? "couldn't test" : CHECK_WORDS[t.verdict]}. ${testLine(t)}.` });
  }
  // One report sent by hand, from Admin → Playback problems or Channel reports. Works with automatic sending off.
  if (url.pathname === '/provider/send' && req.method === 'POST') {
    let body;
    try { body = await readBody(req); } catch (e) { return send(res, 400, { error: e.message }); }
    const channel = String(body.channel || '').slice(0, 120).trim();
    if (!channel) return send(res, 400, { error: 'channel is needed' });
    if (!providerSet()) return send(res, 200, { ok: false, status: 0, text: 'No provider login or key is saved yet. Add it in Admin → Channel reports.' });
    if (overLimit('provsend', 'admin', 40, 3600000)) return send(res, 429, { error: 'Too many reports in an hour. Try again later.' });
    const reason = REASONS.includes(body.reason) ? body.reason : 'Other';
    rcWake(); // the owner asked for this one
    const at = Number(body.reportAt), kept = at ? (store.reports || []).find((x) => x.at === at && x.channel === channel) : null;
    // The server's test readings go first (the Report Center keeps 400 characters), then the owner's note.
    const proof = kept && body.withTest !== false ? checkSummary(kept) : '';
    const r = await sendToProvider({ channel, channelId: String(body.channelId || '').slice(0, 120), reason, note: [proof, String(body.note || '').slice(0, 300)].filter(Boolean).join(' '), device: '', user: 'admin', group: '', time: new Date().toISOString() });
    if (kept) { kept.forwarded = r.ok ? 'sent' : 'failed'; kept.byHand = true; kept.providerStatus = r.status; if (r.ok) { kept.sentAt = Date.now(); kept.sentReason = reason; kept.stillBroken = false; } if (r.ok && r.rcName) { kept.rcName = r.rcName; kept.rcId = r.rcId || 0; } saveStore(); }
    else if (r.ok) { // sent from Playback problems: kept too, so its status can be followed
      store.reports = [{ at: Date.now(), channel, channelId: '', reason, note: String(body.note || '').slice(0, 300), user: 'Admin', device: 'sent by hand', group: '', auto: false, forwarded: 'sent', providerStatus: r.status, rcName: r.rcName || '', rcId: r.rcId || 0 }, ...(store.reports || [])].slice(0, 1000);
      saveStore();
    }
    if (!r.ok) log('Report to the provider failed:', r.status || '', String(r.text || '').slice(0, 120));
    return send(res, 200, r);
  }
  if (url.pathname === '/reports' && req.method === 'GET') {
    // Fresh statuses for the page, but never a long wait for them.
    await Promise.race([trackReports(url.searchParams.get('fresh') === '1', url.searchParams.get('fresh') === '1').catch(() => {}), new Promise((done) => setTimeout(done, 6000))]);
    const list = store.reports || [];
    const byChannel = new Map();
    for (const r of list) {
      const k = r.channelId || r.channel;
      const e = byChannel.get(k) || { channel: r.channel, channelId: r.channelId, count: 0, users: new Set(), last: 0, reasons: {} };
      e.count++; e.users.add(r.user); e.last = Math.max(e.last, r.at); e.reasons[r.reason] = (e.reasons[r.reason] || 0) + 1;
      byChannel.set(k, e);
    }
    const channels = [...byChannel.values()].map((e) => ({ ...e, users: e.users.size })).sort((a, b) => b.count - a.count || b.last - a.last).slice(0, 50);
    const counts = {};
    for (const r of list) if (r.status && Date.now() - r.at < 14 * 86400000) counts[r.statusLabel || r.status] = (counts[r.statusLabel || r.status] || 0) + 1;
    return send(res, 200, { reports: list.slice(0, 100), channels, total: list.length, tracking: { on: provider.mode === 'login' && providerSet(), checkedAt: rcTrack.at, error: rcTrack.error, counts, quietUntil: rcQuietNow() ? rcQuiet.until : 0 } });
  }
  if (url.pathname === '/reports' && req.method === 'DELETE') { store.reports = []; saveStore(); return send(res, 200, { ok: true }); }

  const m = url.pathname.match(/^\/limits\/([\w-]{1,64})$/);
  if (m && req.method === 'PUT') {
    let body;
    try { body = await readBody(req); } catch (e) { return send(res, 400, { error: e.message }); }
    const limit = Number(body.limit);
    if (!Number.isInteger(limit) || limit < 1 || limit > 50) return send(res, 400, { error: 'limit must be a whole number from 1 to 50' });
    if (body.expires !== null && body.expires !== undefined && body.expires !== '' && !isDate(body.expires)) return send(res, 400, { error: 'expires must be YYYY-MM-DD or null' });
    let user;
    try { user = await emby('GET', `/Users/${m[1]}`); } catch (e) { return send(res, e.status === 404 ? 404 : 502, { error: e.status === 404 ? 'No such user' : e.message }); }
    // Keep the plan and the Live TV categories it set: changing the limit or the date by hand doesn't remove them.
    store.users[m[1]] = { ...(store.users[m[1]] || {}), limit, expires: body.expires || null, name: user.Name, updated: Date.now() };
    recordAction({ type: 'limits', userId: m[1], name: user.Name, why: `limit ${limit}, ${body.expires ? 'expires ' + body.expires : 'no expiration'}` });
    saveStore();
    log('Limits for', user.Name, 'set to', limit, body.expires ? `expiring ${body.expires}` : 'no expiration');
    // Apply it now rather than at the next minute.
    let applied = true;
    try { await enforce(m[1]); } catch (e) { applied = false; log('Applying', user.Name, 'failed:', e.message); }
    const fresh = await emby('GET', `/Users/${m[1]}`).catch(() => user);
    return send(res, 200, { ok: true, applied, record: store.users[m[1]], disabled: !!fresh.Policy?.IsDisabled, disabledByGuard: !!store.disabledByGuard[m[1]] });
  }
  // The provider's movies and TV shows: one customer, or everyone at once ({ on: true | false }).
  // Live TV for one account (guard 1.61.0): on for everyone unless the administrator switches it off for that account.
  const lvm = url.pathname.match(/^\/limits\/([\w-]{1,64})\/live$/);
  if (lvm && req.method === 'PUT') {
    let body;
    try { body = await readBody(req); } catch (e) { return send(res, 400, { error: e.message }); }
    let user;
    try { user = await emby('GET', `/Users/${lvm[1]}`); } catch (e) { return send(res, e.status === 404 ? 404 : 502, { error: e.status === 404 ? 'No such user' : e.message }); }
    if (user.Policy?.IsAdministrator) return send(res, 400, { error: 'Administrators always have Live TV.' });
    const rec = store.users[lvm[1]] || (store.users[lvm[1]] = { limit: cfg.defaultLimit, expires: null, name: user.Name, updated: Date.now() });
    if (body.on === true) delete rec.noLive; else rec.noLive = true;
    rec.updated = Date.now();
    recordAudit(auditBy, `${rec.noLive ? 'Switched off' : 'Switched on'} Live TV for ${user.Name}`); saveStore();
    return send(res, 200, { ok: true, live: !rec.noLive });
  }
  const vm = url.pathname.match(/^\/limits\/([\w-]{1,64})\/vod$/);
  if (vm && req.method === 'PUT') {
    let body;
    try { body = await readBody(req); } catch (e) { return send(res, 400, { error: e.message }); }
    let user;
    try { user = await emby('GET', `/Users/${vm[1]}`); } catch (e) { return send(res, e.status === 404 ? 404 : 502, { error: e.status === 404 ? 'No such user' : e.message }); }
    const rec = store.users[vm[1]] || (store.users[vm[1]] = { limit: cfg.defaultLimit, expires: null, name: user.Name, updated: Date.now() });
    rec.vod = body.on === true; rec.updated = Date.now();
    recordAudit(auditBy, `${rec.vod ? 'Switched on' : 'Switched off'} provider movies and TV for ${user.Name}`); saveStore();
    return send(res, 200, { ok: true, vod: rec.vod });
  }
  // Adult Live TV categories for one customer (guard 1.23.0). Switching it either way also clears their PIN (they choose a new one).
  const am = url.pathname.match(/^\/limits\/([\w-]{1,64})\/adult$/);
  if (am && req.method === 'PUT') {
    let body;
    try { body = await readBody(req); } catch (e) { return send(res, 400, { error: e.message }); }
    let user;
    try { user = await emby('GET', `/Users/${am[1]}`); } catch (e) { return send(res, e.status === 404 ? 404 : 502, { error: e.status === 404 ? 'No such user' : e.message }); }
    const rec = store.users[am[1]] || (store.users[am[1]] = { limit: cfg.defaultLimit, expires: null, name: user.Name, updated: Date.now() });
    const on = body.on === true;
    if (!!rec.adult !== on) rec.adultReset = Date.now();
    rec.adult = on; rec.updated = Date.now();
    recordAudit(auditBy, `${on ? 'Switched on' : 'Switched off'} adult channels for ${user.Name}`); saveStore();
    return send(res, 200, { ok: true, adult: rec.adult });
  }
  // Live TV categories for one customer, set by the administrator (guard 1.75.0): their own list ({ categories: [ids] }), packages
  // ({ packs: [ids] }), or back to what their plan allows ({ categories: null }). Works for any account, whoever owns it, an administrator's too
  // (their own Live TV screens only; the Admin tools always show everything). Admins only (not in MOD_ROUTES). An account set by hand keeps
  // the choice through renewals, like a reseller's choice does.
  const ucm = url.pathname.match(/^\/limits\/([\w-]{1,64})\/categories$/);
  if (ucm && req.method === 'PUT') {
    let body;
    try { body = await readBody(req); } catch (e) { return send(res, 400, { error: e.message }); }
    let user;
    try { user = await emby('GET', `/Users/${ucm[1]}`); } catch (e) { return send(res, e.status === 404 ? 404 : 502, { error: e.status === 404 ? 'No such user' : e.message }); }
    const rec = store.users[ucm[1]] || (store.users[ucm[1]] = { limit: cfg.defaultLimit, expires: null, name: user.Name, updated: Date.now() });
    if (Array.isArray(body.packs)) {
      const ids = [...new Set(body.packs.map(String))];
      if (ids.some((id) => !packList().some((x) => x.id === id))) return send(res, 400, { error: 'One of those packages no longer exists.' });
      rec.packs = ids; syncPacks(rec);
      const names = ids.map((id) => packList().find((x) => x.id === id).name);
      recordAudit(auditBy, ids.length ? `Gave ${user.Name} the package${ids.length === 1 ? '' : 's'}: ${names.join(', ')}` : `Took the packages off ${user.Name} (back to their plan)`); saveStore();
      return send(res, 200, { ok: true, packs: rec.packs, categories: rec.categories ?? null, custom: !!rec.catsCustom });
    }
    if (body.categories === null || body.categories === undefined) {
      rec.packs = []; rec.packsOn = false; rec.catsCustom = false; rec.categories = rec.plan && Array.isArray(rec.plan.categories) ? [...rec.plan.categories] : null; rec.updated = Date.now();
      recordAudit(auditBy, `Gave ${user.Name} the categories from their plan`); saveStore();
      return send(res, 200, { ok: true, packs: [], categories: rec.categories, custom: false });
    }
    if (!Array.isArray(body.categories) || body.categories.length > 5000) return send(res, 400, { error: 'The categories are not valid.' });
    let allowed;
    try { allowed = await assignableCategories(); } catch (e) { return send(res, 502, { error: e.message }); }
    if (!allowed.supported) return send(res, 400, { error: 'Your TV provider does not support choosing categories.' });
    const okIds = new Set(allowed.categories.map((x) => x.id)), chosen = [...new Set(body.categories.map(String))].filter((x) => okIds.has(x));
    if (!chosen.length) return send(res, 400, { error: 'Choose at least one category, or put the customer back on their plan.' });
    rec.packs = []; rec.packsOn = false; rec.categories = chosen; rec.catsCustom = true; rec.updated = Date.now();
    recordAudit(auditBy, `Set ${chosen.length} Live TV categor${chosen.length === 1 ? 'y' : 'ies'} for ${user.Name}`); saveStore();
    return send(res, 200, { ok: true, packs: [], categories: rec.categories, custom: true });
  }
  // Move a customer to a reseller, or back to the owner's own customers (guard 1.71.0). Admins only (not in MOD_ROUTES, and resellers
  // only reach /reseller/...). Nothing about the account changes: plan, end date and limits stay; the reseller sees them from now on.
  const trm = url.pathname.match(/^\/limits\/([\w-]{1,64})\/reseller$/);
  if (trm && req.method === 'PUT') {
    let body;
    try { body = await readBody(req); } catch (e) { return send(res, 400, { error: e.message }); }
    let user;
    try { user = await emby('GET', `/Users/${trm[1]}`); } catch (e) { return send(res, e.status === 404 ? 404 : 502, { error: e.status === 404 ? 'No such user' : e.message }); }
    if (user.Policy?.IsAdministrator) return send(res, 400, { error: 'An administrator can\'t be moved to a reseller.' });
    if (resellerOfUser(user.Id)) return send(res, 400, { error: 'That account is a reseller, not a customer.' });
    const rec0 = store.users[trm[1]];
    if (rec0 && rec0.mod) return send(res, 400, { error: 'A moderator can\'t be moved to a reseller.' });
    const to = String(body.reseller || '').trim();
    const target = to ? resellerList()[to] : null;
    if (to && !target) return send(res, 404, { error: 'No such reseller.' });
    const rec = store.users[trm[1]] || (store.users[trm[1]] = { limit: cfg.defaultLimit, expires: null, name: user.Name, updated: Date.now() });
    const from = rec.reseller ? (resellerList()[rec.reseller]?.name || 'a reseller') : 'your own customers';
    if ((rec.reseller || '') === (target ? target.id : '')) return send(res, 200, { ok: true, reseller: rec.reseller || '', unchanged: true });
    if (target) rec.reseller = target.id; else delete rec.reseller;
    rec.updated = Date.now();
    identityCache.clear();
    recordAudit(auditBy, `Moved ${user.Name} from ${from} to ${target ? target.name : 'your own customers'}`); saveStore();
    return send(res, 200, { ok: true, reseller: rec.reseller || '', name: target ? target.name : '' });
  }
  const modm = url.pathname.match(/^\/limits\/([\w-]{1,64})\/mod$/);
  if (modm && req.method === 'PUT') {
    let body;
    try { body = await readBody(req); } catch (e) { return send(res, 400, { error: e.message }); }
    let user;
    try { user = await emby('GET', `/Users/${modm[1]}`); } catch (e) { return send(res, e.status === 404 ? 404 : 502, { error: e.status === 404 ? 'No such user' : e.message }); }
    const on = body.on === true;
    if (on && user.Policy?.IsAdministrator) return send(res, 400, { error: 'That account is already an administrator.' });
    if (on && resellerOfUser(user.Id)) return send(res, 400, { error: 'A reseller can\'t also be a moderator.' });
    const rec = store.users[modm[1]] || (store.users[modm[1]] = { limit: cfg.defaultLimit, expires: null, name: user.Name, updated: Date.now() });
    if (on) rec.mod = true; else delete rec.mod;
    rec.updated = Date.now();
    identityCache.clear();
    recordAudit(auditBy, `${on ? 'Made' : 'Removed'} ${user.Name} ${on ? 'a moderator' : 'as a moderator'}`); saveStore();
    return send(res, 200, { ok: true, mod: !!rec.mod });
  }
  // Make an account an Emby administrator, or take that away (guard 1.35.0). Behind the Reseller PIN when one is set.
  const adm = url.pathname.match(/^\/limits\/([\w-]{1,64})\/admin$/);
  if (adm && req.method === 'PUT') {
    if (mod) return send(res, 403, { error: "That isn't available to moderators." });
    if (store.resellerPin && !pinIsUnlocked(token)) return send(res, 423, { error: 'Enter the Admin PIN to add or remove an administrator.', pinRequired: true });
    let body;
    try { body = await readBody(req); } catch (e) { return send(res, 400, { error: e.message }); }
    let user, me;
    try { user = await emby('GET', `/Users/${adm[1]}`); } catch (e) { return send(res, e.status === 404 ? 404 : 502, { error: e.status === 404 ? 'No such user' : e.message }); }
    try { me = await emby('GET', '/Users/Me', { token }); } catch { me = null; }
    const on = body.on === true, already = !!user.Policy?.IsAdministrator;
    if (on === already) return send(res, 200, { ok: true, admin: already });
    if (on) {
      if (resellerOfUser(user.Id)) return send(res, 400, { error: "A reseller can't also be an administrator." });
    } else {
      if (me && me.Id === user.Id) return send(res, 400, { error: "You can't remove your own administrator access." });
      const admins = ((await emby('GET', '/Users').catch(() => [])) || []).filter((u) => u.Policy?.IsAdministrator && !u.Policy?.IsDisabled);
      if (admins.filter((u) => u.Id !== user.Id).length < 1) return send(res, 400, { error: 'There has to be at least one administrator.' });
    }
    try { await emby('POST', `/Users/${user.Id}/Policy`, { body: { ...(user.Policy || {}), IsAdministrator: on } }); } catch (e) { return send(res, 502, { error: 'Emby would not change it: ' + e.message }); }
    const rec = store.users[user.Id];
    if (on && rec && rec.mod) { delete rec.mod; rec.updated = Date.now(); } // an administrator needs no moderator flag
    adminCache.clear(); identityCache.clear();
    recordAudit(auditBy, `${on ? 'Made' : 'Removed'} ${user.Name} ${on ? 'an administrator' : 'as an administrator'}`); saveStore();
    return send(res, 200, { ok: true, admin: on });
  }
  // Reminder days for one customer (guard 1.26.0): { days: [10, 5, 2] }, or { days: null } to use the default.
  const rmm = url.pathname.match(/^\/limits\/([\w-]{1,64})\/remind$/);
  if (rmm && req.method === 'PUT') {
    let body;
    try { body = await readBody(req); } catch (e) { return send(res, 400, { error: e.message }); }
    let user;
    try { user = await emby('GET', `/Users/${rmm[1]}`); } catch (e) { return send(res, e.status === 404 ? 404 : 502, { error: e.status === 404 ? 'No such user' : e.message }); }
    const rec = store.users[rmm[1]] || (store.users[rmm[1]] = { limit: cfg.defaultLimit, expires: null, name: user.Name, updated: Date.now() });
    if (body.days === null) delete rec.remind;
    else { const days = cleanDays(body.days); if (!days) return send(res, 400, { error: 'Give 1 to 5 reminder days, each between 1 and 60.' }); rec.remind = days; }
    rec.updated = Date.now();
    recordAudit(auditBy, rec.remind ? `Set reminders for ${user.Name} to ${rec.remind.join(', ')} days before the end` : `Reminders for ${user.Name} follow the default`); saveStore();
    return send(res, 200, { ok: true, remind: rec.remind || null, remindDefault: remindDefault() });
  }
  // How this customer's viewing has gone for the last 7 days, next to everyone else's (guard 1.32.0).
  const qm = url.pathname.match(/^\/limits\/([\w-]{1,64})\/quality$/);
  if (qm && req.method === 'GET') return send(res, 200, await qualityReport(qm[1]));
  // The default for everyone who has no list of their own.
  if (url.pathname === '/remind-default' && (req.method === 'PUT' || req.method === 'GET')) {
    if (req.method === 'GET') return send(res, 200, { days: remindDefault() });
    let body;
    try { body = await readBody(req); } catch (e) { return send(res, 400, { error: e.message }); }
    if (body.days === null) delete store.remindDefault;
    else { const days = cleanDays(body.days); if (!days) return send(res, 400, { error: 'Give 1 to 5 reminder days, each between 1 and 60.' }); store.remindDefault = days; }
    recordAudit(auditBy, `Set the default reminder days to ${remindDefault().join(', ')}`); saveStore();
    return send(res, 200, { ok: true, days: remindDefault() });
  }
  if (url.pathname === '/vod/all' && req.method === 'POST') {
    let body;
    try { body = await readBody(req); } catch (e) { return send(res, 400, { error: e.message }); }
    let users;
    try { users = await emby('GET', '/Users'); } catch (e) { return send(res, 502, { error: e.message }); }
    let n = 0;
    for (const u of users || []) {
      if (u.Policy?.IsAdministrator || resellerOfUser(u.Id)) continue; // administrators and resellers aren't customers here
      if (!store.users[u.Id] && body.on !== true) continue; // nothing to turn off, so no record is made
      const rec = store.users[u.Id] || (store.users[u.Id] = { limit: cfg.defaultLimit, expires: null, name: u.Name, updated: Date.now() });
      if (!!rec.vod !== (body.on === true)) { rec.vod = body.on === true; rec.updated = Date.now(); n++; }
    }
    recordAudit(auditBy, `${body.on === true ? 'Switched on' : 'Switched off'} provider movies and TV for everyone (${n} changed)`); saveStore();
    return send(res, 200, { ok: true, changed: n });
  }
  if (m && req.method === 'DELETE') {
    const had = store.users[m[1]];
    delete store.users[m[1]]; delete store.disabledByGuard[m[1]]; delete store.firstSeen[m[1]];
    if (had) recordAction({ type: 'removed', userId: m[1], name: had.name, why: 'limits removed' });
    saveStore();
    return send(res, 200, { ok: true });
  }
  // The admin switched an account on or off by hand: the guard stops treating it as its own doing.
  const mm = url.pathname.match(/^\/limits\/([\w-]{1,64})\/manual$/);
  if (mm && req.method === 'PUT') {
    delete store.disabledByGuard[mm[1]];
    saveStore();
    return send(res, 200, { ok: true });
  }
  return send(res, 404, { error: 'Not found' });
}

// ---------- HTTPS certificate ----------
const legacyProviderOn = () => process.execArgv.includes('--openssl-legacy-provider') || /--openssl-legacy-provider/.test(process.env.NODE_OPTIONS || '');

// What went wrong with the certificate, in words that say what to do about it.
function explainCertError(e) {
  const msg = String((e && e.message) || e);
  const file = cfg.pfxPath;
  if (e && e.code === 'ENOENT') return `The certificate file "${file}" doesn't exist. Check "pfxPath" in config.json (in a JSON file every backslash is doubled, like "C:\\\\certs\\\\emby.pfx", or use forward slashes).`;
  if (e && (e.code === 'EACCES' || e.code === 'EPERM')) return `The certificate file "${file}" can't be read by the account the guard runs as (the scheduled task runs as SYSTEM, which can't open files inside a user's own folders). Copy the .pfx into this folder and point "pfxPath" at the copy.`;
  if (e && e.code === 'EISDIR') return `"pfxPath" points at a folder, not at the .pfx file: ${file}`;
  if (/mac verify failure|bad decrypt|invalid password|wrong password|mac check/i.test(msg)) return 'The certificate password is wrong. Check "pfxPassphrase" in config.json.';
  if ((e && e.code === 'ERR_OSSL_EVP_UNSUPPORTED') || /unsupported|digital envelope|PKCS12/i.test(msg)) {
    return legacyProviderOn()
      ? `Node.js can't read this certificate even with the OpenSSL legacy provider switched on (${msg}). Re-export it with modern encryption: openssl pkcs12 -legacy -in old.pfx -nodes -out all.pem, then openssl pkcs12 -export -in all.pem -out new.pfx (OpenSSL comes with Git for Windows).`
      : 'The certificate uses an older encryption (RC2 / 3DES) that Node.js no longer opens by default. Start the guard with --openssl-legacy-provider (install-windows.ps1 does this), or re-export the .pfx with modern encryption.';
  }
  return `The certificate "${file}" couldn't be loaded: ${msg}. Check that it is a .pfx (PKCS#12) file and not damaged.`;
}

// Opens the .pfx the way the https server will, so a certificate problem is found here and explained,
// not as a stack trace from inside Node.
function loadCertificate() {
  try {
    const pfx = fs.readFileSync(cfg.pfxPath);
    require('tls').createSecureContext({ pfx, passphrase: cfg.pfxPassphrase || undefined });
    return { pfx };
  } catch (e) {
    return { error: explainCertError(e) };
  }
}

const isLocalHost = () => ['127.0.0.1', 'localhost', '::1'].includes(cfg.host);

// node aurora-guard.js --check: tries the certificate and the Emby API key, prints what it found and exits
// with 0 (all good), 1 (a problem to fix) or 2 (only a warning: Emby couldn't be reached right now).
async function selfCheck() {
  let problems = 0, warnings = 0;
  console.log(`Aurora Guard ${VERSION}`);
  if (cfg.pfxPath) {
    const cert = loadCertificate();
    if (cert.error) { console.log('PROBLEM: ' + cert.error); problems++; }
    else console.log(`OK: the certificate "${cfg.pfxPath}" loads${legacyProviderOn() ? ' (OpenSSL legacy provider is on)' : ''}.`);
  } else if (!isLocalHost() && !cfg.allowInsecureHttp) {
    console.log('PROBLEM: no certificate is set. Admin tokens must not travel over plain http on the internet: set "pfxPath" (the same .pfx certificate Emby uses for https).');
    problems++;
  }
  try {
    const info = await emby('GET', '/System/Info');
    console.log(`OK: Emby answered at ${cfg.embyUrl} (${(info && info.ServerName) || 'server'} ${(info && info.Version) || ''}), and the API key works.`);
  } catch (e) {
    if (e.status === 401 || e.status === 403) { console.log('PROBLEM: Emby refused the API key. Create one in the Emby dashboard (Advanced → API Keys) and put it in "apiKey" in config.json.'); problems++; }
    else { console.log(`WARNING: couldn't reach Emby at ${cfg.embyUrl}: ${e.message}. Is Emby running, and is "embyUrl" right? The guard will keep trying.`); warnings++; }
  }
  process.exit(problems ? 1 : warnings ? 2 : 0);
}

// ---------- Start ----------
function start() {
  const handler = (req, res) => handle(req, res).catch((e) => { log('Request failed:', e.message); try { send(res, 500, { error: 'Internal error' }); } catch {} });
  let server = null;
  if (cfg.pfxPath) {
    const cert = loadCertificate();
    if (cert.error) {
      // No https endpoint without a certificate, and never plain http instead: admin tokens would cross the
      // internet unencrypted. The every-minute job doesn't need the endpoint, so by default it keeps running
      // with the limits already saved, and says loudly what is wrong.
      log('CERTIFICATE PROBLEM: the https endpoint is NOT running.', cert.error);
      sendAlert('Aurora Guard: certificate problem', `The https endpoint is NOT running, so Aurora's Admin screen can't reach the guard.\n${cert.error}`, true);
      if (cfg.exitOnCertError) { log('Stopping (exitOnCertError is on).'); process.exit(1); }
      log('Aurora cannot reach the guard until this is fixed, so Admin → Users can\'t change limits. The every-minute check carries on with the limits already saved. Fix config.json or the certificate and restart the "Aurora Guard" task.');
      setInterval(() => log('REMINDER: the https endpoint is still NOT running.', cert.error), 10 * 60000).unref();
    } else {
      log(`Certificate loaded${legacyProviderOn() ? ' (OpenSSL legacy provider on)' : ''}.`);
      server = https.createServer({ pfx: cert.pfx, passphrase: cfg.pfxPassphrase || undefined, connectionsCheckingInterval: 5000 }, handler);
    }
  } else {
    if (!isLocalHost() && !cfg.allowInsecureHttp) {
      console.error('No certificate configured. Admin tokens must not travel over plain http on the internet: set "pfxPath" (the same .pfx certificate Emby uses for https), or "host": "127.0.0.1" for local testing.');
      process.exit(1);
    }
    server = http.createServer({ connectionsCheckingInterval: 5000 }, handler);
  }
  if (server) {
    // Close connections that start a request and never finish it (a slow or broken client must not hold a socket for minutes).
    server.headersTimeout = 15000; server.requestTimeout = 120000; server.keepAliveTimeout = 5000; server.maxHeadersCount = 60;
    server.on('clientError', (e, socket) => { try { socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n'); } catch { /* already closed */ } });
    server.on('error', (e) => {
      log(e.code === 'EADDRINUSE'
        ? `Port ${cfg.port} is already in use. Is another copy of the guard already running (Task Manager → node.exe), or another program on that port? Change "port" in config.json, or stop the other one.`
        : e.code === 'EACCES' ? `Not allowed to listen on port ${cfg.port}. Use a port above 1024, or run as Administrator.`
          : `The server stopped: ${e.message}`);
      process.exit(1);
    });
    server.listen(cfg.port, cfg.host, () => {
      log(`Aurora Guard ${VERSION} listening on ${cfg.pfxPath ? 'https' : 'http'}://${cfg.host}:${cfg.port}; Emby at ${cfg.embyUrl};`,
        `checking every ${cfg.intervalSeconds}s${cfg.dryRun ? ' (DRY RUN: nothing is changed, only logged)' : ''}`);
    });
  }
  tick();
  setInterval(tick, cfg.intervalSeconds * 1000);
  if (cfg.updateCheck !== false) { setTimeout(() => checkForUpdate().catch(() => {}), 6000); setInterval(() => checkForUpdate().catch(() => {}), 24 * 3600000).unref(); }
  setInterval(() => sweepUnpaidOrders().catch(() => {}), 3600000).unref();
  setInterval(libFixTick, 5 * 60000).unref();
  setInterval(() => runSchedules().catch((e) => log('Scheduled changes failed:', e.message)), 60000).unref(); setTimeout(() => runSchedules().catch(() => {}), 20000).unref();
  try { noticeRulesChanged(); } catch (e) { log('Could not tell the resellers about the new rules:', e.message); }
  setTimeout(() => sweepIdleDevices().catch(() => {}), (Number(cfg.idleSweepStartSeconds) || 300) * 1000); setInterval(() => sweepIdleDevices().catch(() => {}), 6 * 3600000).unref();
  setTimeout(() => watchRequests().catch(() => {}), 90000); setInterval(() => watchRequests().catch(() => {}), 10 * 60000).unref();
  fuseFirstRun();
  autoFirstRun();
  setTimeout(() => { try { checkCatchUp('the Guard started'); } catch (e) { log('Testing the waiting reports failed:', e.message); } }, 20000).unref?.();
  setTimeout(() => trackReports(true).catch(() => {}), 120000); setInterval(() => trackReports(true).catch(() => {}), 30 * 60000).unref();
  setTimeout(() => trackChanReqs(true).catch(() => {}), 150000); setInterval(() => trackChanReqs(true).catch(() => {}), 30 * 60000).unref();
  setTimeout(() => syncAllImports().catch(() => {}), 120000); setInterval(() => syncAllImports().catch(() => {}), 6 * 3600000).unref();
  setTimeout(() => maybeSendSummary().catch(() => {}), 20000); setInterval(() => maybeSendSummary().catch(() => {}), 60000);
  setTimeout(() => syncRequestsUsers().catch(() => {}), 25000); setInterval(() => syncRequestsUsers().catch(() => {}), 2 * 60000).unref();
  setTimeout(() => endingTick().catch(() => {}), 40000); setInterval(() => endingTick().catch(() => {}), 30 * 60000).unref();
  setTimeout(() => pollSports(false).catch((e) => log('Sports scores failed:', e.message)), 4000);
  setInterval(() => pollSports(false).catch((e) => log('Sports scores failed:', e.message)), 15000);
}

// node aurora-guard.js --test-alert: sends one test message to alertWebhookUrl and says whether it arrived.
// node aurora-guard.js --test-summary: sends yesterday's summary to the webhook now and says whether it arrived.
async function testSummary() {
  if (!cfg.alertWebhookUrl) { console.log('No "alertWebhookUrl" is set in config.json, so there is nowhere to send the summary.'); process.exit(1); }
  const r = await sendSummary();
  console.log(r.ok ? `OK: the webhook accepted it (${r.status}).` : `FAILED: ${r.status ? 'the webhook answered ' + r.status : r.error}`);
  process.exit(r.ok ? 0 : 1);
}
async function testAlert() {
  if (!cfg.alertWebhookUrl) { console.log('No "alertWebhookUrl" is set in config.json, so there is nowhere to send an alert.'); process.exit(1); }
  const r = await postAlert('Aurora Guard: test alert', `This is a test from ${os.hostname()} (guard ${VERSION}). If you can read it, alerts work.`, false);
  console.log(r.ok ? `OK: the webhook accepted it (${r.status}).` : `FAILED: ${r.status ? 'the webhook answered ' + r.status : r.error}`);
  process.exit(r.ok ? 0 : 1);
}

// A bug in one timer or request must never stop the service for everyone: log it and carry on.
process.on('uncaughtException', (e) => { try { log('UNEXPECTED ERROR (carrying on):', (e && e.stack) || e); } catch { /* nothing more to do */ } });
process.on('unhandledRejection', (e) => { try { log('UNEXPECTED ERROR in the background (carrying on):', (e && e.stack) || e); } catch { /* nothing more to do */ } });

// Usage and sharing are saved every 5 minutes; save once more when the service is stopped.
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => { try { saveStore(); } catch {} process.exit(0); });

if (require.main === module) { if (process.argv.includes('--check')) selfCheck(); else if (process.argv.includes('--test-alert')) testAlert(); else if (process.argv.includes('--test-summary')) testSummary(); else if (process.argv.includes('--test-scores')) testScores(); else start(); }
module.exports = { enforce, isExpired, activeByUser, normalizeSportsEvent };
