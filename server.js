#!/usr/bin/env node
/*
 * Cassini bridge (NMEA 2000 dashboard for the Actisense W2K-2)
 * ----------------------
 * Browsers cannot open raw TCP or UDP sockets, so this small zero-dependency
 * Node server does it for them:
 *
 *   W2K-2 data server (TCP or UDP, "N2K ASCII" format)
 *        -> this bridge -> Server-Sent Events (/events) -> dashboard in the browser
 *
 * It also serves the dashboard files and proxies a few read-only W2K-2 REST
 * endpoints (GET only) so the page can show gateway status without CORS issues.
 *
 * Usage:  node server.js [--port 8642] [--lan]
 *   --lan   listen on all interfaces so tablets/phones on the boat network can view it
 */
'use strict';
const http = require('http');
const net = require('net');
const dgram = require('dgram');
const fs = require('fs');
const path = require('path');
const { Simulator } = require('./sim');
const N2K = require('./public/n2k.js');
const { History } = require('./history');

const args = process.argv.slice(2);
// Start with Windows: Windows runs Cassini-background.exe (a windowless copy of Cassini) as "--run <program> <arguments>".
// It only starts the installed Cassini without a window and exits, so the copy never needs to match the installed version.
if (args[0] === '--run' && args[1]) {
  require('child_process').spawn(args[1], args.slice(2), { detached: true, windowsHide: true, stdio: 'ignore', cwd: path.dirname(args[1]) }).unref();
  process.exit(0);
}
const APP_VERSION = '2026.12.14';   // a newer Cassini started while an older one runs takes over from it
const argVal = (name, def) => { const i = args.indexOf(name); return i >= 0 && args[i + 1] ? args[i + 1] : def; };
const HTTP_PORT = parseInt(argVal('--port', process.env.PORT || '8642'), 10);
const BIND = args.includes('--lan') ? '0.0.0.0' : '127.0.0.1';
// When built as a single executable (node build.js --exe) the dashboard files are embedded in the program
// and settings are kept next to the .exe.
let sea = null;
try { const s = require('node:sea'); if (s.isSea()) sea = s; } catch { /* plain Node.js */ }
const APP_DIR = sea ? path.dirname(process.execPath) : __dirname;
// Settings, layout, history, map tiles and the start-up copy are kept next to the program when that folder can be written
// to (a portable folder, e.g. Documents\Cassini). Folders such as C:\Program Files cannot be written to by normal programs,
// so then they are kept in the user's own app-data folder instead (%LOCALAPPDATA%\Cassini), starting from any files
// already next to the program. --data <folder> chooses the folder.
const canWrite = (dir) => { const p = path.join(dir, `.cassini-write-test-${process.pid}`); try { fs.writeFileSync(p, ''); fs.unlinkSync(p); return true; } catch { return false; } };
function chooseDataDir() {
  const asked = (() => { const i = args.indexOf('--data'); return i >= 0 && args[i + 1] ? path.resolve(args[i + 1]) : null; })();
  if (asked) { fs.mkdirSync(asked, { recursive: true }); return asked; }
  if (canWrite(APP_DIR)) return APP_DIR;
  const own = path.join(process.env.LOCALAPPDATA || (process.platform === 'win32' ? path.join(require('os').homedir(), 'AppData', 'Local') : path.join(require('os').homedir(), '.local', 'share')), 'Cassini');
  fs.mkdirSync(own, { recursive: true });
  for (const f of ['config.json', 'prefs.json', 'history.json']) {
    const from = path.join(APP_DIR, f), to = path.join(own, f);
    if (fs.existsSync(from) && !fs.existsSync(to)) try { fs.copyFileSync(from, to); } catch { /* unreadable: start afresh */ }
  }
  return own;
}
const BASE = chooseDataDir();
const PUBLIC = path.join(__dirname, 'public');
const CONFIG_FILE = path.join(BASE, 'config.json');
const HOST_RE = /^[a-zA-Z0-9]([a-zA-Z0-9.\-]{0,253})$/;

/** write a file so that it is never left half-written (e.g. if Windows shuts down while saving): new file, then swap it in */
function writeAtomic(file, text) { fs.writeFileSync(file + '.tmp', text); fs.renameSync(file + '.tmp', file); }

// ---------------------------------------------------------------- config
let config = { mode: 'sim', host: '192.168.4.1', port: 60002 };
const DEMO = args.includes('--demo');   // always start on the simulator and never touch config.json
if (!DEMO) { try { Object.assign(config, JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'))); } catch { /* first run */ } }

function validateConfig(c) {
  const mode = ['sim', 'tcp', 'udp', 'ws'].includes(c.mode) ? c.mode : null;
  const port = parseInt(c.port, 10);
  const host = String(c.host || '').trim();
  if (!mode) return 'mode must be sim, tcp, udp or ws';
  if ((mode === 'tcp' || mode === 'udp') && !(port > 0 && port < 65536)) return 'port must be 1-65535';
  if ((mode === 'tcp' || mode === 'ws') && !HOST_RE.test(host)) return `a valid host name or IP address is required for ${mode === 'ws' ? 'WebSocket' : 'TCP'}`;
  if (host && !HOST_RE.test(host)) return 'invalid host';
  return { mode, host, port: port || config.port };
}

// ---------------------------------------------------------------- SSE clients
const clients = new Set();
let pending = [];
const status = { mode: config.mode, state: 'idle', detail: '', lines: 0, rate: 0, lastData: 0 };
let rateCount = 0;

function sendEvent(res, event, data) { res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`); }
function broadcast(event, data) { for (const c of clients) sendEvent(c, event, data); }
function setStatus(state, detail = '') {
  status.mode = config.mode; status.state = state; status.detail = detail;
  broadcast('status', publicStatus());
  console.log(`[${config.mode}] ${state}${detail ? ' - ' + detail : ''}`);
}
function publicStatus() { return { ...status, host: config.host, port: config.port }; }

function onLine(line) {
  line = line.trim();
  if (!line) return;
  history.ingest(line);
  status.lines++; rateCount++; status.lastData = Date.now();
  if (pending.length < 5000) pending.push(line);
}
setInterval(() => { // flush ~10x/s
  if (!pending.length) return;
  const batch = pending; pending = [];
  if (clients.size) broadcast('n2k', batch);
}, 100);
setInterval(() => { status.rate = rateCount; rateCount = 0; broadcast('status', publicStatus()); }, 1000);

// ---------------------------------------------------------------- data sources
let stopSource = () => {};

function startSource() {
  stopSource();
  history.setSource(config.mode === 'sim' ? 'sim' : config.mode === 'ws' ? `ws|${config.host}` : `${config.mode}|${config.host}|${config.port}`);   // new source = new history
  pending = [];
  if (config.mode === 'tcp') stopSource = startTcp();
  else if (config.mode === 'udp') stopSource = startUdp();
  else if (config.mode === 'ws') stopSource = startWs();
  else stopSource = startSim();
}

function startSim() {
  const sim = new Simulator(onLine);
  sim.start();
  setStatus('simulating', 'Demo data (built-in simulator)');
  return () => sim.stop();
}

function startTcp() {
  let sock = null, timer = null, stopped = false, buf = '';
  const connect = () => {
    if (stopped) return;
    buf = '';
    setStatus('connecting', `${config.host}:${config.port}`);
    sock = net.connect({ host: config.host, port: config.port });
    sock.setEncoding('latin1');
    sock.setKeepAlive(true, 5000);
    sock.setTimeout(15000);
    sock.on('connect', () => setStatus('connected', `TCP ${config.host}:${config.port}`));
    sock.on('data', (chunk) => {
      buf += chunk;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) { onLine(buf.slice(0, i)); buf = buf.slice(i + 1); }
      if (buf.length > 8192) buf = '';
    });
    sock.on('timeout', () => { setStatus('error', 'No data for 15 s - reconnecting'); sock.destroy(); });
    sock.on('error', (e) => setStatus('error', e.code || e.message));
    sock.on('close', () => { if (!stopped) timer = setTimeout(connect, 3000); });
  };
  connect();
  return () => { stopped = true; clearTimeout(timer); if (sock) sock.destroy(); };
}

// The gateway's built-in WebSocket (ws://<gateway>/api/websocket): no data server needs setting up on the gateway.
// Uses the WebSocket client built into Node.js (22 and later).
const WS_INIT = JSON.stringify({ t: 'ws_init', c: { subscriptions: [{ name: 'data', enabled: 'true' }] } });
function wsLines(data) {   // {"t":"data","c":{"m":[lines]}} -> lines
  let m; try { m = JSON.parse(String(data)); } catch { return []; }
  return m && m.t === 'data' && m.c && Array.isArray(m.c.m) ? m.c.m : [];
}
function startWs() {
  let sock = null, timer = null, idle = null, stopped = false;
  if (typeof WebSocket !== 'function') { setStatus('error', 'This version of Node.js has no WebSocket support (Node.js 22 or later is needed)'); return () => {}; }
  const connect = () => {
    if (stopped) return;
    setStatus('connecting', `WebSocket ${config.host}`);
    try { sock = new WebSocket(`ws://${config.host}/api/websocket`); } catch (e) { setStatus('error', e.message); return; }
    const s = sock;
    const watch = () => { clearTimeout(idle); idle = setTimeout(() => { setStatus('error', 'No data for 15 s - reconnecting'); try { s.close(); } catch { /* closed */ } }, 15000); };
    s.onopen = () => { setStatus('connected', `WebSocket ${config.host}`); s.send(WS_INIT); watch(); };
    s.onmessage = (e) => { watch(); for (const l of wsLines(e.data)) onLine(l); };
    s.onerror = () => { if (status.state !== 'connected') setStatus('error', `Could not open a WebSocket to ${config.host}`); };
    s.onclose = () => { clearTimeout(idle); if (sock === s && !stopped) timer = setTimeout(connect, 3000); };
  };
  connect();
  return () => { stopped = true; clearTimeout(timer); clearTimeout(idle); if (sock) try { sock.close(); } catch { /* closed */ } };
}

function startUdp() {
  const sock = dgram.createSocket({ type: 'udp4', reuseAddr: true });
  let announced = false;
  sock.on('error', (e) => setStatus('error', e.code || e.message));
  sock.on('message', (msg, rinfo) => {
    if (!announced) { announced = true; setStatus('connected', `UDP port ${config.port}, receiving from ${rinfo.address}`); }
    for (const l of msg.toString('latin1').split('\n')) onLine(l);
  });
  sock.bind(config.port, () => {
    try { sock.setBroadcast(true); } catch { /* ignore */ }
    setStatus('listening', `UDP port ${config.port} - waiting for data`);
  });
  return () => { try { sock.close(); } catch { /* already closed */ } };
}

// ---------------------------------------------------------------- connection test (Settings > Test connection)
const N2K_LINE = /^A\d{6}\.\d{3} [0-9A-F]{5} [0-9A-F]{5} (?:[0-9A-F]{2})*$/i;
function testWs(c) {
  return new Promise((resolve) => {
    let sock, open = false, done = false;
    const fin = (ok, message) => { if (done) return; done = true; clearTimeout(timer); try { sock.close(); } catch { /* closed */ } resolve({ ok, message }); };
    const timer = setTimeout(() => fin(false, open ? `Connected to ${c.host}, but no NMEA 2000 data arrived within 4 seconds. Check the NMEA 2000 network is powered.`
      : `No answer from ${c.host} within 4 seconds. Check the address, and that this computer is on the same network as the gateway.`), 4000);
    if (typeof WebSocket !== 'function') return fin(false, 'This version of Node.js has no WebSocket support (Node.js 22 or later is needed).');
    try { sock = new WebSocket(`ws://${c.host}/api/websocket`); } catch { return fin(false, 'That address is not valid.'); }
    sock.onopen = () => { open = true; sock.send(WS_INIT); };
    sock.onmessage = (e) => { const l = wsLines(e.data)[0]; if (l && N2K_LINE.test(String(l).trim())) fin(true, `Success - receiving NMEA 2000 data from ${c.host} over WebSocket.`); };
    sock.onerror = () => { if (!open) fin(false, `Could not open a WebSocket to ${c.host}. Check the address, and that this computer is on the same network as the gateway.`); };
  });
}
function testConnection(c) {
  if (c.mode === 'ws') return testWs(c);
  return new Promise((resolve) => {
    let done = false, connected = false, sock = null, buf = '';
    const where = c.mode === 'tcp' ? `${c.host}:${c.port}` : `UDP port ${c.port}`;
    const fin = (ok, message) => { if (done) return; done = true; clearTimeout(timer); try { c.mode === 'tcp' ? sock.destroy() : sock.close(); } catch { /* closed */ } resolve({ ok, message }); };
    const judge = (line) => {
      line = line.trim();
      if (N2K_LINE.test(line)) return fin(true, `Success - receiving N2K ASCII data from ${where}.`);
      const shown = /^[\x20-\x7e]+$/.test(line) ? `"${line.slice(0, 40)}"` : 'binary data';
      fin(false, `Connected to ${where}, but the data is not N2K ASCII (received ${shown}). Set this data server's format to N2K ASCII in the gateway's web interface.`);
    };
    const timer = setTimeout(() => fin(false, c.mode === 'udp' ? `No data arrived on UDP port ${c.port} within 4 seconds. Check the port number and that the gateway's UDP data server is enabled.`
      : connected ? `Connected to ${where}, but no data arrived within 4 seconds. Check the NMEA 2000 network is powered and the data server is enabled.`
        : `No answer from ${where} within 4 seconds. Check the address, and that this computer is on the same network as the gateway.`), 4000);
    const fail = (e) => fin(false, e.code === 'ECONNREFUSED' ? `${where} refused the connection - the address is reachable but nothing is listening on that port. Check the port number.`
      : e.code === 'ENOTFOUND' ? `The name "${c.host}" could not be found. Check the address.`
        : e.code === 'EADDRINUSE' ? `UDP port ${c.port} is already in use by another program on this computer.`
          : ['EHOSTUNREACH', 'ENETUNREACH', 'ETIMEDOUT'].includes(e.code) ? `${where} cannot be reached. Check this computer is on the same network as the gateway.` : `Could not connect to ${where} (${e.code || e.message}).`);
    if (c.mode === 'tcp') {
      sock = net.connect({ host: c.host, port: c.port });
      sock.setEncoding('latin1');
      sock.on('connect', () => { connected = true; });
      sock.on('data', (d) => { buf += d; const lines = buf.split('\n'); if (lines.length >= 3) judge(lines[1]); else if (buf.length > 4096) judge(buf); }); // 2nd line: the 1st may be partial
      sock.on('error', fail);
      sock.on('close', () => { if (connected) fin(false, `${where} accepted the connection and then closed it.`); });
    } else {
      sock = dgram.createSocket({ type: 'udp4', reuseAddr: true });
      sock.on('error', fail);
      sock.on('message', (m) => judge(m.toString('latin1').split('\n')[0]));
      sock.bind(c.port);
    }
  });
}

// ---------------------------------------------------------------- shared preferences (alarms, units, layout, source priority)
// Stored by the bridge so every device viewing the dashboard gets the same setup.
const PREFS_FILE = path.join(BASE, 'prefs.json');
let prefs = null;
if (!DEMO) { try { prefs = JSON.parse(fs.readFileSync(PREFS_FILE, 'utf8')); } catch { /* none saved yet */ } }

// history of the main values (charts: 24 h / 7 d / 30 d, and the vessel track)
const history = new History(N2K, { file: path.join(BASE, 'history.json'), persist: !DEMO, sources: () => (prefs && prefs.sources) || {} });
for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(sig, () => { history.stop(); process.exit(0); });

function readBody(req, limit, cb) {
  let body = '', over = false;
  req.on('data', (d) => { body += d; if (body.length > limit) { over = true; req.destroy(); } });
  req.on('end', () => { if (over) return; let v; try { v = JSON.parse(body); } catch { v = undefined; } cb(v); });
}

// ---------------------------------------------------------------- Start with Windows (Windows only)
// Cassini can add itself to the programs Windows starts when this user signs in, running with no window and nothing on the
// taskbar. Windows can only start a program without a window if the program is marked as windowless, so a copy of this
// program marked that way (Cassini-background.exe, next to the settings files) is what Windows starts: it launches the
// installed Cassini in the background (--background) and exits. The dashboard's Settings switch this on and off and can
// stop Cassini.
const { execFile, spawn } = require('child_process');
const RUN_KEY = process.env.CASSINI_RUN_KEY /* tests only */ || 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run', RUN_NAME = 'Cassini';
const BG_EXE = path.join(BASE, 'Cassini-background.exe');
const IS_BG = args.includes('--background');
const STARTUP_OK = process.platform === 'win32' && !DEMO;
const bgArgs = (lan = BIND === '0.0.0.0', port = HTTP_PORT) => [...(sea ? [] : [path.join(__dirname, 'server.js')]), '--no-open', '--background', ...(lan ? ['--lan'] : []), ...(port !== 8642 ? ['--port', String(port)] : [])];
// (the zip version runs node.exe with a script, so its copy is given the script first, then --run)
const bgCommand = (lan, port) => [BG_EXE, ...(sea ? [] : [path.join(__dirname, 'server.js')]), '--run', process.execPath, ...bgArgs(lan, port)].map((a) => `"${a}"`).join(' ');
const startBackground = () => spawn(process.execPath, bgArgs(), { detached: true, windowsHide: true, stdio: 'ignore', cwd: BASE }).unref();
const reg = (a) => new Promise((resolve) => execFile('reg', a, { windowsHide: true }, (err, out) => resolve({ ok: !err, out: String(out || '') })));
/** a copy of the running program that Windows starts without a console window (PE header "subsystem" set to Windows GUI) */
function refreshBackgroundCopy() {
  const src = fs.statSync(process.execPath);
  try { const cur = fs.statSync(BG_EXE); if (cur.size === src.size && cur.mtimeMs >= src.mtimeMs) return; } catch { /* not made yet */ }
  const tmp = BG_EXE + '.new';
  fs.copyFileSync(process.execPath, tmp);
  const fd = fs.openSync(tmp, 'r+');
  try {
    const b = Buffer.alloc(4); fs.readSync(fd, b, 0, 4, 0x3C); const pe = b.readUInt32LE(0);
    const sig = Buffer.alloc(4); fs.readSync(fd, sig, 0, 4, pe);
    if (sig.toString('latin1') !== 'PE\0\0') throw new Error('not a Windows program');
    fs.writeSync(fd, Buffer.from([2, 0]), 0, 2, pe + 24 + 68);   // optional header "Subsystem" = 2 (Windows GUI): no console window
  } finally { fs.closeSync(fd); }
  fs.renameSync(tmp, BG_EXE);
}
async function startupState() {
  if (!STARTUP_OK) return { supported: false };
  const q = await reg(['query', RUN_KEY, '/v', RUN_NAME]);
  const entry = q.ok ? (/REG_SZ\s+(.*)/.exec(q.out) || [])[1] || '' : '';
  const mine = [BG_EXE, path.join(APP_DIR, 'Cassini-background.exe')].some((x) => entry.toLowerCase().includes(x.toLowerCase()));
  const other = entry && !mine ? (/^"([^"]+)"/.exec(entry) || [])[1] || entry : null;   // set up for a Cassini in another folder
  return { supported: true, enabled: mine, background: IS_BG, folder: BASE, other: other ? path.dirname(other) : null, entry };
}
/** keep the start-up entry in the current form (older versions started Cassini-background.exe as Cassini itself) */
async function upgradeStartupEntry(s) {
  if (!s.enabled || s.entry === bgCommand(/"--lan"/.test(s.entry), parseInt((/"--port" "(\d+)"/.exec(s.entry) || [])[1] || '8642', 10))) return;
  const port = parseInt((/"--port" "(\d+)"/.exec(s.entry) || [])[1] || '8642', 10);
  await reg(['add', RUN_KEY, '/v', RUN_NAME, '/t', 'REG_SZ', '/d', bgCommand(/"--lan"/.test(s.entry), port), '/f']);
}
async function setStartup(on) {
  if (on) { refreshBackgroundCopy(); return (await reg(['add', RUN_KEY, '/v', RUN_NAME, '/t', 'REG_SZ', '/d', bgCommand(), '/f'])).ok; }
  const r = await reg(['delete', RUN_KEY, '/v', RUN_NAME, '/f']); return r.ok || !(await startupState()).enabled;
}
/** close everything down cleanly (history saved), then run `next` and exit */
function shutdown(next) {
  try { stopSource(); } catch { /* already stopped */ }
  history.stop();
  for (const c of clients) try { c.end(); } catch { /* gone */ }
  server.close(() => { if (next) next(); process.exit(0); });
  if (server.closeAllConnections) server.closeAllConnections();
  setTimeout(() => { if (next) next(); process.exit(0); }, 3000).unref();
}
const isLocal = (req) => ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress);
// keep the start-up copy and entry up to date (a new version unzipped over an old one). Called once this Cassini is running,
// so no older copy can still be using the file.
const updateStartup = () => { if (STARTUP_OK) startupState().then(async (s) => { if (!s.enabled) return; try { refreshBackgroundCopy(); } catch (e) { console.warn('could not update the start-up copy:', e.message); } await upgradeStartupEntry(s); }).catch(() => {}); };

// ---------------------------------------------------------------- device REST proxy (GET, read-only)
const DEVICE_ENDPOINTS = new Set(['about', 'info', 'wifi', 'installation', 'sensei_stats', 'data_server_config',
  'data_server_status', 'data_routing', 'nmea2000_info', 'can', 'date_time', 'paths', 'data_logs', 'data_logging_config']);
const DEVICE_QUERY = ['object', 'method', 'folder'];   // query parameters passed on to the gateway, e.g. data_logs?method=fileList&folder=EBL000003

function proxyDevice(endpoint, host, res, params) {
  if (!DEVICE_ENDPOINTS.has(endpoint)) return json(res, 404, { error: 'endpoint not allowed' });
  if (!HOST_RE.test(host || '')) return json(res, 400, { error: 'no gateway host configured' });
  const q = DEVICE_QUERY.filter((k) => /^[\w-]{1,32}$/.test(params.get(k) || '')).map((k) => `${k}=${params.get(k)}`);
  const query = q.length ? `?${q.join('&')}` : '';
  const req = http.get({ host, port: 80, path: `/api/${endpoint}${query}`, timeout: 4000 }, (r) => {
    let body = '';
    r.setEncoding('utf8');
    r.on('data', (d) => { body += d; if (body.length > 1e6) req.destroy(); });
    r.on('end', () => {
      try { json(res, r.statusCode === 200 ? 200 : 502, r.statusCode === 200 ? JSON.parse(body) : { error: `device returned ${r.statusCode}` }); }
      catch { json(res, 502, { error: 'device returned invalid JSON' }); }
    });
  });
  req.on('timeout', () => req.destroy(new Error('timeout')));
  req.on('error', (e) => { if (!res.headersSent) json(res, 502, { error: e.code || e.message }); });
}

/** Streams one EBL log file from the gateway's SD card to the browser (GET, read-only).
 *  Only a log folder name and an .ebl file name are accepted; where the logs live is asked from the gateway (/api/paths). */
function proxyDeviceFile(host, folder, file, res) {
  if (!HOST_RE.test(host || '')) return json(res, 400, { error: 'no gateway host configured' });
  if (!/^EBL\d{1,10}$/.test(folder || '') || !/^[\w-]{1,40}\.ebl$/.test(file || '')) return json(res, 400, { error: 'not a log file' });
  const fail = (e) => { if (!res.headersSent) json(res, 502, { error: e.code || e.message }); else res.destroy(); };
  const paths = http.get({ host, port: 80, path: '/api/paths', timeout: 4000 }, (r) => {
    let body = '';
    r.setEncoding('utf8');
    r.on('data', (d) => { body += d; if (body.length > 1e5) paths.destroy(); });
    r.on('end', () => {
      let base = null;
      try { base = (JSON.parse(body).paths.find((x) => x.name === 'ebl_logs') || {}).path; } catch { /* handled below */ }
      if (!/^\/[\w/-]{1,100}$/.test(base || '')) return fail(new Error('the gateway did not report a log folder'));
      const dl = http.get({ host, port: 80, path: `/api/download?file_name=${base}/${folder}/${file}` }, (f) => {
        if (f.statusCode !== 200) { f.resume(); return fail(new Error(`device returned ${f.statusCode}`)); }
        const head = { 'Content-Type': 'application/octet-stream', 'Content-Disposition': `attachment; filename="${file}"`, 'Cache-Control': 'no-store' };
        if (f.headers['content-length']) head['Content-Length'] = f.headers['content-length'];
        res.writeHead(200, head);
        f.pipe(res);
        f.on('error', fail);
      });
      dl.setTimeout(15000, () => dl.destroy(new Error('timeout')));   // no data for 15 s
      dl.on('error', fail);
      res.on('close', () => dl.destroy());                             // browser cancelled the download
    });
  });
  paths.on('timeout', () => paths.destroy(new Error('timeout')));
  paths.on('error', fail);
}

// ---------------------------------------------------------------- map tiles: caching proxy
// Tiles the dashboard asks for are fetched once and kept on disk (tile-cache/), so areas that have been viewed
// keep working with no internet connection. Only tiles actually viewed are stored - nothing is bulk-downloaded.
const TILE_DIR = path.join(BASE, 'tile-cache');
const TILE_FRESH_MS = 30 * 24 * 3600000;
const TILE_SOURCES = { osm: 'https://tile.openstreetmap.org/{z}/{x}/{y}.png', sea: 'https://tiles.openseamap.org/seamark/{z}/{x}/{y}.png' };
function tileType(buf) { return buf[0] === 0xFF && buf[1] === 0xD8 ? 'image/jpeg' : buf.slice(0, 4).toString('latin1') === 'RIFF' ? 'image/webp' : 'image/png'; }
function serveTile(layer, z, x, y, res) {
  const zi = +z, xi = +x, yi = +y;
  if (!['base', 'sea'].includes(layer) || !Number.isInteger(zi) || !Number.isInteger(xi) || !Number.isInteger(yi) || zi < 0 || zi > 20 || xi < 0 || yi < 0 || xi >= 2 ** zi || yi >= 2 ** zi) { res.writeHead(400); return res.end(); }
  const custom = layer === 'base' && prefs && prefs.tiles && /^https:\/\/[^\s]+\{z\}[^\s]+\{x\}[^\s]+\{y\}/.test(prefs.tiles.url || '') ? prefs.tiles.url : null;
  const tpl = layer === 'sea' ? TILE_SOURCES.sea : custom || TILE_SOURCES.osm;
  const tag = layer === 'sea' ? 'sea' : custom ? 'custom-' + require('crypto').createHash('sha1').update(custom).digest('hex').slice(0, 10) : 'osm';
  const file = path.join(TILE_DIR, tag, String(zi), String(xi), `${yi}.tile`);
  const send = (buf) => { res.writeHead(200, { 'Content-Type': tileType(buf), 'Cache-Control': 'public, max-age=86400' }); res.end(buf); };
  fs.readFile(file, (err, cached) => {
    let age = Infinity;
    if (!err) { try { age = Date.now() - fs.statSync(file).mtimeMs; } catch { /* treat as stale */ } }
    if (!err && age < TILE_FRESH_MS) return send(cached);
    const url = tpl.replace('{s}', 'a').replace('{r}', '').replace('{z}', zi).replace('{x}', xi).replace('{y}', yi);
    fetch(url, { headers: { 'User-Agent': 'Cassini-Dashboard/1.0' }, signal: AbortSignal.timeout(8000) })
      .then(async (r) => {
        if (!r.ok || !/^image\//.test(r.headers.get('content-type') || '')) throw new Error(`tile server returned ${r.status}`);
        const buf = Buffer.from(await r.arrayBuffer());
        if (buf.length > 2e6) throw new Error('tile too large');
        fs.mkdir(path.dirname(file), { recursive: true }, (e) => { if (!e) fs.writeFile(file, buf, () => {}); });
        send(buf);
      })
      .catch(() => { if (!err) return send(cached); res.writeHead(502); res.end(); });   // offline: fall back to an old copy if there is one
  });
}

// ---------------------------------------------------------------- HTTP server
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.json': 'application/json', '.woff2': 'font/woff2' };

function json(res, code, obj) {
  res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(obj));
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const p = url.pathname;

  if (p === '/events') {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
    res.write('retry: 2000\n\n');
    sendEvent(res, 'status', publicStatus());
    clients.add(res);
    req.on('close', () => clients.delete(res));
    return;
  }
  if (p === '/api/config' && req.method === 'GET') return json(res, 200, { config, status: publicStatus() });
  if (p === '/api/config' && req.method === 'POST') {
    let body = '';
    req.on('data', (d) => { body += d; if (body.length > 4096) req.destroy(); });
    req.on('end', () => {
      let v;
      try { v = validateConfig(JSON.parse(body)); } catch { v = 'invalid JSON'; }
      if (typeof v === 'string') return json(res, 400, { error: v });
      config = v;
      if (!DEMO) try { writeAtomic(CONFIG_FILE, JSON.stringify(config, null, 2)); } catch (e) { console.warn('could not save config:', e.message); }
      startSource();
      json(res, 200, { config, status: publicStatus() });
    });
    return;
  }
  if (p === '/api/test' && req.method === 'POST') {
    return readBody(req, 4096, (b) => {
      const v = b && typeof b === 'object' ? validateConfig(b) : 'invalid request';
      if (typeof v === 'string') return json(res, 400, { ok: false, message: v });
      if (v.mode === 'sim') return json(res, 200, { ok: true, message: 'Demo data needs no connection.' });
      testConnection(v).then((r) => json(res, 200, r));
    });
  }
  if (p === '/api/history' && req.method === 'GET') return json(res, 200, { key: url.searchParams.get('key'), points: history.query(String(url.searchParams.get('key')), url.searchParams.get('range')) });
  if (p === '/api/track' && req.method === 'GET') return json(res, 200, { points: history.track(url.searchParams.get('range')) });
  if (p === '/api/clear' && req.method === 'POST') {   // forget all received data: stored history + every connected browser's live data
    history.clear(history.tag); history.save();
    broadcast('clear', {});
    return json(res, 200, { ok: true });
  }
  if (p === '/api/startup' && req.method === 'GET') return startupState().then((s) => json(res, 200, { ...s, entry: undefined, folder: isLocal(req) ? BASE : undefined, other: isLocal(req) ? s.other : undefined, local: isLocal(req), version: APP_VERSION }));
  if ((p === '/api/startup' || p === '/api/background' || p === '/api/stop') && req.method === 'POST') {
    if (!isLocal(req)) return json(res, 403, { error: 'Only possible on the computer running Cassini' });
    if (!STARTUP_OK && p !== '/api/stop') return json(res, 400, { error: 'Only available on Windows' });
    if (p === '/api/stop') { json(res, 200, { ok: true }); return setTimeout(() => shutdown(), 200); }
    if (p === '/api/background') {
      if (IS_BG) return json(res, 400, { error: 'Cassini is already running in the background' });
      json(res, 200, { ok: true });
      return setTimeout(() => shutdown(startBackground), 200);
    }
    return readBody(req, 1024, async (b) => {
      try { const ok = await setStartup(!!(b && b.enabled)); json(res, ok ? 200 : 500, ok ? await startupState() : { error: 'Windows did not accept the change' }); }
      catch (e) { json(res, 500, { error: e.message }); }
    });
  }
  if (p === '/api/prefs' && req.method === 'GET') return json(res, 200, { prefs });
  if (p === '/api/prefs' && req.method === 'PUT') {
    return readBody(req, 262144, (b) => {
      if (!b || typeof b !== 'object' || Array.isArray(b)) return json(res, 400, { error: 'preferences must be a JSON object' });
      prefs = b;
      if (!DEMO) try { writeAtomic(PREFS_FILE, JSON.stringify(prefs, null, 2)); } catch (e) { console.warn('could not save prefs:', e.message); }
      broadcast('prefs', { from: String(req.headers['x-client'] || ''), prefs });
      json(res, 200, { ok: true });
    });
  }
  if (p.startsWith('/api/device/') && req.method === 'GET') {
    return proxyDevice(p.slice('/api/device/'.length), url.searchParams.get('host') || config.host, res, url.searchParams);
  }
  if (p === '/api/device-file' && req.method === 'GET') {
    return proxyDeviceFile(url.searchParams.get('host') || config.host, url.searchParams.get('folder'), url.searchParams.get('file'), res);
  }
  if (req.method !== 'GET') { res.writeHead(405); return res.end(); }
  const tile = /^\/tiles\/(\w+)\/(\d+)\/(\d+)\/(\d+)$/.exec(p);
  if (tile) return serveTile(tile[1], tile[2], tile[3], tile[4], res);

  if (sea) {   // single-executable build: files are embedded assets, keyed by their path under public/
    const key = p === '/' ? 'index.html' : decodeURIComponent(p).replace(/^\/+/, '');
    let data;
    try { data = Buffer.from(sea.getAsset(key)); } catch { res.writeHead(404, { 'Content-Type': 'text/plain' }); return res.end('Not found'); }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(key)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
    return res.end(data);
  }
  const file = path.normalize(path.join(PUBLIC, p === '/' ? 'index.html' : decodeURIComponent(p)));
  if (!file.startsWith(PUBLIC)) { res.writeHead(403); return res.end(); }
  fs.readFile(file, (err, data) => {
    if (err) { res.writeHead(404, { 'Content-Type': 'text/plain' }); return res.end('Not found'); }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
    res.end(data);
  });
});

server.listen(HTTP_PORT, BIND, () => {
  console.log(`Cassini is running at http://${BIND === '0.0.0.0' ? 'localhost' : BIND}:${HTTP_PORT}`);
  if (BASE !== APP_DIR) console.log(`Settings, layout and history are kept in ${BASE} (the program's own folder cannot be written to).`);
  if (BIND === '0.0.0.0') console.log('LAN access enabled - open http://<this-computer-ip>:' + HTTP_PORT + ' from other devices');
  if (!IS_BG) console.log('Keep this window open while you use the dashboard. Close it (or press Ctrl+C) to stop.');
  startSource();
  updateStartup();
  if ((sea && !args.includes('--no-open')) || args.includes('--open')) {   // used by the packaged launcher: open the dashboard in the default browser
    const url = `http://localhost:${HTTP_PORT}`;
    const cmd = process.platform === 'win32' ? `start "" "${url}"` : process.platform === 'darwin' ? `open "${url}"` : `xdg-open "${url}"`;
    require('child_process').exec(cmd, () => {});
  }
});
let takeover = 0;   // retries left while an older Cassini shuts down
server.on('error', (e) => {
  if (e.code === 'EADDRINUSE') {
    if (takeover) return setTimeout(() => takeover-- > 0 ? server.listen(HTTP_PORT, BIND) : (console.error('The older Cassini did not stop.'), process.exit(1)), 1000);
    return http.get({ host: '127.0.0.1', port: HTTP_PORT, path: '/api/startup', timeout: 2000 }, (r) => {
      let body = ''; r.setEncoding('utf8'); r.on('data', (d) => { body += d; });
      r.on('end', () => {
      if (r.statusCode !== 200) { console.error(`Port ${HTTP_PORT} is in use by another program. Start Cassini with --port <number> to use another port.`); process.exitCode = 1; return; }
      let other = {}; try { other = JSON.parse(body); } catch { /* not Cassini */ }
      if (!other.version || other.version < APP_VERSION) {   // an older Cassini: stop it and take its place
        console.log('An older version of Cassini is running. Stopping it and starting this version...');
        takeover = 10;
        const q = http.request({ host: '127.0.0.1', port: HTTP_PORT, path: '/api/stop', method: 'POST', timeout: 3000 }, (s) => { s.resume(); setTimeout(() => server.listen(HTTP_PORT, BIND), 1500); });
        q.on('error', () => setTimeout(() => server.listen(HTTP_PORT, BIND), 1500)); q.end();
        return;
      }
      console.log(`Cassini is already running. Opening the dashboard at http://localhost:${HTTP_PORT}`);
      if ((sea && !args.includes('--no-open')) || args.includes('--open')) require('child_process').exec(process.platform === 'win32' ? `start "" "http://localhost:${HTTP_PORT}"` : `open "http://localhost:${HTTP_PORT}"`, () => {});
      setTimeout(() => process.exit(0), 1500);
      });
    }).on('error', () => { console.error(`Port ${HTTP_PORT} is already in use. Start with --port <number>.`); process.exitCode = 1; });
  }
  console.error(e.code === 'EADDRINUSE' ? `Port ${HTTP_PORT} is already in use - the dashboard may already be running. Open http://localhost:${HTTP_PORT} or start with --port <number>.` : `Could not start: ${e.message}`);
  process.exitCode = 1;
});
