#!/usr/bin/env node
/*
 Copyright 2024-2026 PostalPortal LLC. All rights reserved.
 */

/*
 * postalpoint-sd-backup
 *
 * Copies PostalPoint database snapshots from the NVMe data volume to the
 * appliance's microSD card, for physical disaster recovery:
 *
 *  - skips a snapshot that is byte-identical to one already on the card
 *    (no SD writes at all while the database isn't changing)
 *  - prunes the oldest copies when the card runs low on space, and never
 *    prunes the most recent copy of a database
 *  - formats a blank card as exFAT, readable on Windows and macOS as shipped
 *  - leaves plain-text restore instructions on the card for whoever pulls it
 *  - checks card wear with sdmon (github.com/Ognian/sdmon) and reports
 *    problems through a configurable command
 *  - mounts the card only while copying (see the systemd unit for why)
 *  - writes a status file the server reads to show a front-panel warning
 *
 * One file, no npm dependencies, CommonJS. Node >= 18.
 */

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');

const PROG = 'postalpoint-sd-backup';
const DEFAULT_CONFIG = '/etc/postalpoint-server-embedded/sd-backup.json';
const MARKER = '.postalpoint-sd-backup-volume';
const NEWEST = 'NEWEST_';
// NEWEST_postalpoint_2026-12-14_1405Z_3f9a1c07b2de.db
const COPY_RE = /^(?:NEWEST_)?(.+)_(\d{4}-\d{2}-\d{2})_(\d{4}(?:\d{2})?)Z_([0-9a-f]{12})(\.[^.]*)?$/;
const RESTORE_DOC = 'READ-ME-FIRST-restore-instructions.txt';
const INDEX_DOC = 'backup-index.txt';

/* ------------------------------------------------------------------ *
 * CLI
 * ------------------------------------------------------------------ */

const argv = process.argv.slice(2);
const opts = {
  config: DEFAULT_CONFIG,
  dryRun: false,
  verbose: false,
  healthOnly: false,
  status: false,
  testAlert: false,
  forceFormat: false,
  noUnmount: false,
  reportFailure: false,
};

for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a === '--config' || a === '-c') opts.config = argv[++i];
  else if (a.startsWith('--config=')) opts.config = a.slice(9);
  else if (a === '--dry-run' || a === '-n') opts.dryRun = true;
  else if (a === '--verbose' || a === '-v') opts.verbose = true;
  else if (a === '--health-only') opts.healthOnly = true;
  else if (a === '--status') opts.status = true;
  else if (a === '--test-alert') opts.testAlert = true;
  else if (a === '--force-format') opts.forceFormat = true;
  else if (a === '--no-unmount') opts.noUnmount = true;
  else if (a === '--report-failure') opts.reportFailure = true;
  else if (a === '--help' || a === '-h') { usage(); process.exit(0); }
  else { die(`unknown argument: ${a}`); }
}

function usage() {
  process.stdout.write(
    `${PROG} - copy PostalPoint database backups to the SD card\n\n` +
    `  --config PATH     config file (default ${DEFAULT_CONFIG})\n` +
    `  --dry-run         report what would happen; make no changes\n` +
    `  --verbose         debug logging\n` +
    `  --health-only     run only the card health check\n` +
    `  --status          mount read-only, print an inventory, unmount\n` +
    `  --test-alert      fire the alert command with a test message\n` +
    `  --force-format    permit formatting a non-blank card (needs SBS_CONFIRM=yes)\n` +
    `  --no-unmount      leave the card mounted when finished\n` +
    `  --report-failure  fire the alert command for a failed service run\n`);
}

/* ------------------------------------------------------------------ *
 * Logging (journald priority prefixes)
 * ------------------------------------------------------------------ */

const PRI = { debug: '<7>', info: '<6>', notice: '<5>', warn: '<4>', error: '<3>' };
function log(level, msg) {
  if (level === 'debug' && !opts.verbose) return;
  const line = `${PRI[level] || ''}${msg}\n`;
  if (level === 'error' || level === 'warn') process.stderr.write(line);
  else process.stdout.write(line);
}
const debug = (m) => log('debug', m);
const info = (m) => log('info', m);
const notice = (m) => log('notice', m);
const warn = (m) => log('warn', m);
const error = (m) => log('error', m);

function die(msg) { error(`fatal: ${msg}`); process.exit(1); }

/* ------------------------------------------------------------------ *
 * Config
 * ------------------------------------------------------------------ */

const DEFAULTS = {
  // --- what to copy ---------------------------------------------------
  sources: [],
  // --- the destination card -------------------------------------------
  // Stable name from 71-postalpoint-sd-backup.rules. The SD slot is NOT
  // /dev/mmcblk0 on the M1S: mmc0 is the eMMC, mmc1 is the SD slot.
  device: '/dev/ppbackupsd',         // null => destination is a plain folder, no device management
  partition: null,                   // null => derived from the device (mmcblk1 -> mmcblk1p1)
  mountPoint: '/run/postalpoint-sd-backup/mnt',
  mountOptions: 'rw,noatime,umask=0022',
  filesystem: 'exfat',
  label: 'POSTALPOINT',              // exFAT labels are at most 11 characters
  destSubdir: 'database-backups',
  allowFormat: true,
  formatPolicy: 'if-blank',          // if-blank | if-label-mismatch | never
  unmountAfterRun: true,
  // --- retention -------------------------------------------------------
  minFreePercent: 12,
  minFreeBytes: 268435456,
  keepMinPerDatabase: 3,
  maxAgeDays: 0,
  // --- integrity -------------------------------------------------------
  verifyAfterCopy: true,
  hashAlgorithm: 'sha256',
  writeChecksumSidecars: true,
  // --- disaster-recovery ergonomics ------------------------------------
  writeRestoreGuide: true,
  restoreNotes: [],
  serviceName: 'PostalPoint Server appliance',
  // --- health ----------------------------------------------------------
  sdmon: {
    enabled: true,
    command: '/usr/lib/postalpoint-server-embedded/bin/sdmon',
    args: [],
    required: false,
    warnPercentUsed: 80,
    warnPercentRemaining: 20,
    alertOnBadBlockIncrease: true,
  },
  // --- reporting -------------------------------------------------------
  alertCommand: null,
  alertRepeatHours: 24,
  alertTimeoutSeconds: 60,
  statusFile: '/var/lib/postalpoint-sd-backup/status.json',
  // --- bookkeeping -----------------------------------------------------
  stateFile: '/var/lib/postalpoint-sd-backup/state.json',
  lockFile: '/run/postalpoint-sd-backup/lock',
  commandTimeoutSeconds: 300,
};

function stripJsonComments(txt) {
  let out = '', inStr = false, esc = false, i = 0;
  while (i < txt.length) {
    const c = txt[i], d = txt[i + 1];
    if (inStr) {
      out += c;
      if (esc) esc = false;
      else if (c === '\\') esc = true;
      else if (c === '"') inStr = false;
      i++; continue;
    }
    if (c === '"') { inStr = true; out += c; i++; continue; }
    if (c === '/' && d === '/') { while (i < txt.length && txt[i] !== '\n') i++; continue; }
    if (c === '/' && d === '*') { i += 2; while (i < txt.length && !(txt[i] === '*' && txt[i + 1] === '/')) i++; i += 2; continue; }
    out += c; i++;
  }
  return out;
}

function isPlainObject(v) { return v && typeof v === 'object' && !Array.isArray(v); }

function mergeDeep(base, over) {
  const out = Object.assign({}, base);
  for (const k of Object.keys(over || {})) {
    if (isPlainObject(out[k]) && isPlainObject(over[k])) out[k] = mergeDeep(out[k], over[k]);
    else out[k] = over[k];
  }
  return out;
}

function loadConfig(file) {
  let raw;
  try { raw = fs.readFileSync(file, 'utf8'); }
  catch (e) { die(`cannot read config ${file}: ${e.message}`); }
  let parsed;
  try { parsed = JSON.parse(stripJsonComments(raw)); }
  catch (e) { die(`config ${file} is not valid JSON: ${e.message}`); }
  const cfg = mergeDeep(DEFAULTS, parsed);

  if (!Array.isArray(cfg.sources) || cfg.sources.length === 0) {
    die('config: "sources" must be a non-empty array');
  }
  cfg.sources = cfg.sources.map((s, i) => {
    const src = typeof s === 'string' ? { path: s } : Object.assign({}, s);
    if (!src.path) die(`config: sources[${i}] has no "path"`);
    src.include = src.include || ['*.sqlite', '*.sqlite3', '*.db', '*.db3'];
    if (typeof src.include === 'string') src.include = [src.include];
    src.exclude = src.exclude || ['.*', '*.part', '*.tmp', '*-journal', '*-wal', '*-shm'];
    if (typeof src.exclude === 'string') src.exclude = [src.exclude];
    src.recursive = !!src.recursive;
    // "all": every matching file is its own database. "newest": the folder
    // holds timestamped snapshots of one database; copy only the latest.
    src.pick = src.pick || 'all';
    if (!['all', 'newest'].includes(src.pick)) die(`config: sources[${i}].pick must be "all" or "newest"`);
    if (src.pick === 'newest' && !src.name) die(`config: sources[${i}] uses pick "newest" and needs a "name"`);
    return src;
  });

  if (!['if-blank', 'if-label-mismatch', 'never'].includes(cfg.formatPolicy)) {
    die('config: formatPolicy must be if-blank, if-label-mismatch or never');
  }
  if (!cfg.mountPoint) die('config: mountPoint is required');
  if (opts.noUnmount) cfg.unmountAfterRun = false;
  return cfg;
}

/* ------------------------------------------------------------------ *
 * Small helpers
 * ------------------------------------------------------------------ */

function run(cmd, args, o) {
  o = o || {};
  debug(`exec: ${cmd} ${args.join(' ')}`);
  const r = spawnSync(cmd, args, {
    encoding: 'utf8',
    input: o.input,
    timeout: (o.timeout || CFG.commandTimeoutSeconds) * 1000,
    env: o.env || process.env,
  });
  if (r.error && r.error.code === 'ENOENT') return { ok: false, code: 127, stdout: '', stderr: `${cmd}: not found`, missing: true };
  if (r.error) return { ok: false, code: -1, stdout: r.stdout || '', stderr: String(r.error.message) };
  return { ok: r.status === 0, code: r.status, stdout: r.stdout || '', stderr: r.stderr || '' };
}

function have(cmd) { return run('sh', ['-c', 'command -v "$1" >/dev/null 2>&1', 'sh', cmd]).ok; }
function sleep(sec) { run('sleep', [String(sec)]); }

function globToRe(g) {
  let re = '';
  for (const ch of g) {
    if (ch === '*') re += '[^/]*';
    else if (ch === '?') re += '[^/]';
    else re += ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${re}$`);
}
function matchAny(name, globs) { return globs.some((g) => globToRe(g).test(name)); }

function human(n) {
  if (n === null || n === undefined) return 'n/a';
  const u = ['B', 'KiB', 'MiB', 'GiB', 'TiB'];
  let i = 0, v = Number(n);
  while (v >= 1024 && i < u.length - 1) { v /= 1024; i++; }
  return `${v.toFixed(i === 0 ? 0 : 1)} ${u[i]}`;
}

const pad = (x, w) => String(x).padStart(w || 2, '0');

// Human-sortable and human-readable: 2026-12-14_1405Z (UTC)
function stamp(d, withSeconds) {
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}_` +
         `${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${withSeconds ? pad(d.getUTCSeconds()) : ''}Z`;
}

function parseStamp(date, time) {
  const d = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  if (!d) return null;
  const hh = +time.slice(0, 2), mm = +time.slice(2, 4), ss = time.length >= 6 ? +time.slice(4, 6) : 0;
  return Date.UTC(+d[1], +d[2] - 1, +d[3], hh, mm, ss);
}

function utcStr(ms) {
  const d = new Date(ms);
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ` +
         `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())} UTC`;
}

// Local time without relying on ICU data being present.
function localStr(ms) {
  const d = new Date(ms);
  const off = -d.getTimezoneOffset();
  const a = Math.abs(off);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ` +
         `${pad(d.getHours())}:${pad(d.getMinutes())} (UTC${off >= 0 ? '+' : '-'}${pad(Math.floor(a / 60))}:${pad(a % 60)})`;
}

// exFAT-illegal characters: " * / : < > ? \ |
function safeName(s) { return s.replace(/["*/:<>?\\|]/g, '_').replace(/[\x00-\x1f]/g, '').trim() || 'db'; }

function hashFile(file, algo) {
  const h = crypto.createHash(algo);
  const fd = fs.openSync(file, 'r');
  const buf = Buffer.allocUnsafe(1024 * 1024);
  try {
    for (;;) {
      const n = fs.readSync(fd, buf, 0, buf.length, null);
      if (n <= 0) break;
      h.update(buf.subarray(0, n));
    }
  } finally { fs.closeSync(fd); }
  return h.digest('hex');
}

function freeSpace(dir) {
  try {
    const s = fs.statfsSync(dir);
    return { free: Number(s.bavail) * Number(s.bsize), total: Number(s.blocks) * Number(s.bsize) };
  } catch (e) {
    const r = run('df', ['-B1', '--output=size,avail', dir]);
    if (!r.ok) return null;
    const line = r.stdout.trim().split('\n').pop().trim().split(/\s+/);
    return { total: Number(line[0]), free: Number(line[1]) };
  }
}

function mkdirp(d) { fs.mkdirSync(d, { recursive: true, mode: 0o755 }); }

function groupBy(items) {
  const out = {};
  for (const i of items) (out[i.group] = out[i.group] || []).push(i);
  return out;
}

// Newest first, with a total order: filenames have minute resolution, so
// fall back to mtime and then name when two copies share a minute.
const newestFirst = (a, b) => (b.when - a.when) || ((b.mtime || 0) - (a.mtime || 0)) || (a.name < b.name ? 1 : -1);
const oldestFirst = (a, b) => -newestFirst(a, b);

/* ------------------------------------------------------------------ *
 * State (small, non-authoritative: the card itself is the record)
 * ------------------------------------------------------------------ */

function loadState() {
  try { return JSON.parse(fs.readFileSync(CFG.stateFile, 'utf8')); }
  catch (e) { return { alerts: {}, health: {}, lastRun: null }; }
}

function writeJsonAtomic(file, obj, mode) {
  mkdirp(path.dirname(file));
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2) + '\n', { mode: mode || 0o644 });
  fs.chmodSync(tmp, mode || 0o644);
  fs.renameSync(tmp, file);
}

function saveState(st) {
  if (opts.dryRun) return;
  try { writeJsonAtomic(CFG.stateFile, st, 0o600); }
  catch (e) { warn(`could not write state file: ${e.message}`); }
}

/* ------------------------------------------------------------------ *
 * Alerting
 * ------------------------------------------------------------------ */

const problems = [];

function alert(key, severity, message, detail) {
  problems.push({ key, severity, message, detail: detail || '' });
  log(severity === 'critical' ? 'error' : 'warn', `${severity.toUpperCase()}: ${message}${detail ? ` (${detail})` : ''}`);

  if (!CFG.alertCommand) return;
  const now = Date.now();
  const last = (STATE.alerts && STATE.alerts[key]) || 0;
  const repeatMs = Math.max(0, CFG.alertRepeatHours) * 3600 * 1000;
  if (last && now - last < repeatMs) { debug(`alert "${key}" suppressed (last sent ${new Date(last).toISOString()})`); return; }
  if (opts.dryRun) { info(`[dry-run] would run alert command for "${key}"`); return; }

  const sq = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;
  const cmd = CFG.alertCommand
    .replace(/\{\{severity\}\}/g, sq(severity))
    .replace(/\{\{message\}\}/g, sq(message))
    .replace(/\{\{detail\}\}/g, sq(detail || ''))
    .replace(/\{\{key\}\}/g, sq(key));

  const r = run('/bin/sh', ['-c', cmd], {
    timeout: CFG.alertTimeoutSeconds,
    env: Object.assign({}, process.env, {
      SBS_KEY: key,
      SBS_SEVERITY: severity,
      SBS_MESSAGE: message,
      SBS_DETAIL: detail || '',
      SBS_DEVICE: CFG.device || '',
      SBS_MOUNTPOINT: CFG.mountPoint,
      SBS_HOST: os.hostname(),
      SBS_TIME: new Date().toISOString(),
    }),
  });
  if (!r.ok) warn(`alert command failed (exit ${r.code}): ${(r.stderr || r.stdout).trim().slice(0, 400)}`);
  else { STATE.alerts[key] = now; saveState(STATE); }
}

function clearAlert(key) {
  if (STATE.alerts && STATE.alerts[key]) { delete STATE.alerts[key]; saveState(STATE); }
}

/* ------------------------------------------------------------------ *
 * Block device handling
 * ------------------------------------------------------------------ */

// The configured device is normally a udev symlink; findmnt, blkid and
// /proc/swaps all report kernel names, so every comparison uses this.
let REAL_DEV = null;

function realDevice() {
  if (REAL_DEV) return REAL_DEV;
  try { REAL_DEV = fs.realpathSync(CFG.device); }
  catch (e) { throw new Error(`backup card device ${CFG.device} is not present (is the SD card inserted?)`); }
  return REAL_DEV;
}

function partitionPath() {
  if (CFG.partition) {
    try { return fs.realpathSync(CFG.partition); } catch (e) { /* not created yet */ }
  }
  const d = realDevice();
  return /\d$/.test(d) ? `${d}p1` : `${d}1`;
}

// True when `source` is `dev` or one of its partitions. A plain prefix test
// would also match /dev/mmcblk10 against /dev/mmcblk1.
function belongsTo(source, dev) {
  if (!source || !dev) return false;
  if (source === dev) return true;
  if (!source.startsWith(dev)) return false;
  const rest = source.slice(dev.length);
  return /\d$/.test(dev) ? /^p\d+$/.test(rest) : /^\d+$/.test(rest);
}

function blkid(dev) {
  // -p = low-level probe; exit 2 means "nothing detected", which is not an error.
  const r = run('blkid', ['-p', '-o', 'export', dev]);
  if (!r.ok && r.code !== 2) debug(`blkid ${dev}: exit ${r.code} ${r.stderr.trim()}`);
  const out = {};
  for (const line of r.stdout.split('\n')) {
    const i = line.indexOf('=');
    if (i > 0) out[line.slice(0, i)] = line.slice(i + 1);
  }
  return out;
}

function mountedEntries() {
  const r = run('findmnt', ['-rno', 'SOURCE,TARGET,FSTYPE']);
  if (!r.ok) return [];
  return r.stdout.trim().split('\n').filter(Boolean).map((l) => {
    const p = l.split(/\s+/);
    return { source: p[0], target: p[1], fstype: p[2] };
  });
}

// Never touch a disk holding a mounted filesystem other than ours, the disk
// backing "/", or swap.
function assertSafeToFormat(dev) {
  const rootSrc = (run('findmnt', ['-rno', 'SOURCE', '/']).stdout || '').trim();
  if (belongsTo(rootSrc, dev)) throw new Error(`refusing to format ${dev}: it backs the root filesystem (${rootSrc})`);
  for (const m of mountedEntries()) {
    if (belongsTo(m.source, dev) && m.target !== CFG.mountPoint) {
      throw new Error(`refusing to format ${dev}: ${m.source} is mounted at ${m.target}`);
    }
  }
  let swaps = '';
  try { swaps = fs.readFileSync('/proc/swaps', 'utf8'); } catch (e) { /* none */ }
  if (swaps.split('\n').some((l) => belongsTo(l.split(/\s+/)[0], dev))) throw new Error(`refusing to format ${dev}: it is in use as swap`);
}

function deviceIsBlank(dev, part) {
  const d = blkid(dev);
  if (d.PTTYPE || d.TYPE) { debug(`${dev} not blank: ${JSON.stringify(d)}`); return false; }
  if (fs.existsSync(part)) {
    const p = blkid(part);
    if (p.TYPE) { debug(`${part} not blank: ${JSON.stringify(p)}`); return false; }
  }
  return true;
}

function waitForNode(dev, p, seconds) {
  run('udevadm', ['settle'], { timeout: 20 });
  const until = Date.now() + seconds * 1000;
  let nudged = false;
  while (Date.now() < until) {
    if (fs.existsSync(p)) return true;
    if (!nudged && Date.now() > until - seconds * 500) {
      // No udev, or the kernel did not re-read the table on its own.
      nudged = true;
      for (const [c, a] of [['partx', ['-a', '-v', dev]], ['blockdev', ['--rereadpt', dev]], ['partprobe', [dev]]]) {
        run(c, a, { timeout: 30 });
        if (fs.existsSync(p)) return true;
      }
    }
    sleep(0.5);
  }
  return fs.existsSync(p);
}

function mkfsToolFor(fsname) {
  return { exfat: 'mkfs.exfat', vfat: 'mkfs.vfat', fat32: 'mkfs.vfat', ntfs: 'mkfs.ntfs' }[fsname] || `mkfs.${fsname}`;
}

function formatCard(dev, part) {
  const tool = mkfsToolFor(CFG.filesystem);
  for (const t of ['sfdisk', 'wipefs', tool]) {
    if (!have(t)) throw new Error(`cannot format: "${t}" is not installed`);
  }
  assertSafeToFormat(dev);
  if (opts.dryRun) { notice(`[dry-run] would partition and ${tool} ${dev}`); return; }

  notice(`formatting ${dev}: MBR + single ${CFG.filesystem} partition labelled ${CFG.label}`);
  let r = run('wipefs', ['-a', dev]);
  if (!r.ok) throw new Error(`wipefs failed: ${r.stderr.trim()}`);

  // Type 07 (HPFS/NTFS/exFAT) is what Windows and macOS expect for exFAT.
  const ptype = /^(exfat|ntfs)$/.test(CFG.filesystem) ? '07' : /^ext[234]$/.test(CFG.filesystem) ? '83' : '0c';
  r = run('sfdisk', ['--wipe', 'always', '--label', 'dos', dev], { input: `start=2048, type=${ptype}\n` });
  if (!r.ok) throw new Error(`sfdisk failed: ${(r.stderr || r.stdout).trim()}`);

  if (!waitForNode(dev, part, 20)) throw new Error(`partition ${part} did not appear after partitioning ${dev}`);

  const args = CFG.filesystem === 'exfat' ? ['-n', CFG.label, part]
             : CFG.filesystem === 'ntfs' ? ['-f', '-L', CFG.label, part]
             : /^ext[234]$/.test(CFG.filesystem) ? ['-F', '-L', CFG.label.slice(0, 16), '-m', '0', part]
             : ['-F', '32', '-n', CFG.label.slice(0, 11), part];
  r = run(tool, args, { timeout: 600 });
  if (!r.ok) throw new Error(`${tool} failed: ${(r.stderr || r.stdout).trim()}`);
  run('sync', []);
  notice(`formatted ${part} as ${CFG.filesystem}`);
}

function isMountedAt(mp) {
  return mountedEntries().find((m) => m.target === mp) || null;
}

function prepareDestination() {
  // No device configured: the mount is managed elsewhere, or it's a plain folder.
  if (!CFG.device) {
    mkdirp(CFG.mountPoint);
    return { managed: false, root: CFG.mountPoint };
  }

  const dev = realDevice();
  const part = partitionPath();

  let st;
  try { st = fs.statSync(dev); }
  catch (e) { throw new Error(`backup card device ${CFG.device} is not present (is the SD card inserted?)`); }
  if (!st.isBlockDevice()) throw new Error(`${CFG.device} (${dev}) is not a block device`);
  debug(`card device ${CFG.device} -> ${dev}, partition ${part}`);

  const already = isMountedAt(CFG.mountPoint);
  if (already) {
    if (!belongsTo(already.source, dev)) throw new Error(`${CFG.mountPoint} already has ${already.source} mounted on it`);
    info(`${already.source} already mounted at ${CFG.mountPoint} (${already.fstype})`);
    return { managed: true, root: CFG.mountPoint, part: already.source, preMounted: true };
  }

  let pinfo = fs.existsSync(part) ? blkid(part) : {};
  const wantFs = CFG.filesystem === 'fat32' ? 'vfat' : CFG.filesystem;
  const fsOk = pinfo.TYPE === wantFs;
  const labelOk = !CFG.label || pinfo.LABEL === CFG.label;

  let reason = '';
  if (!fsOk) reason = pinfo.TYPE ? `filesystem is ${pinfo.TYPE}, want ${wantFs}` : 'no filesystem found';
  else if (!labelOk) reason = `label is "${pinfo.LABEL || ''}", want "${CFG.label}"`;

  if (reason) {
    const blank = deviceIsBlank(dev, part);
    let allowed = false;
    if (opts.forceFormat) {
      if (process.env.SBS_CONFIRM !== 'yes') throw new Error('--force-format requires SBS_CONFIRM=yes in the environment');
      allowed = true;
    } else if (!CFG.allowFormat || CFG.formatPolicy === 'never') {
      allowed = false;
    } else if (CFG.formatPolicy === 'if-blank') {
      allowed = blank;
    } else if (CFG.formatPolicy === 'if-label-mismatch') {
      allowed = true;
    }

    if (!allowed) {
      throw new Error(
        `${part} is not usable (${reason}) and formatPolicy="${CFG.formatPolicy}" does not permit reformatting` +
        (blank ? '' : '; the card is not blank and may hold data. Run with --force-format SBS_CONFIRM=yes to wipe it.'));
    }
    formatCard(dev, part);
    if (opts.dryRun) return { managed: true, root: CFG.mountPoint, part, formatted: true, simulated: true };
    pinfo = blkid(part);
  }

  mkdirp(CFG.mountPoint);
  // --status never writes, so mount read-only for it.
  const mopts = opts.status
    ? `ro,${(CFG.mountOptions || '').replace(/\brw,?/g, '')}`.replace(/,+$/, '')
    : (CFG.mountOptions || 'rw,noatime');
  let r = run('mount', ['-t', wantFs, '-o', mopts, part, CFG.mountPoint]);
  if (!r.ok) {
    // Fall back to letting mount(8) autodetect (e.g. exfat via fuse).
    const r2 = run('mount', ['-o', mopts, part, CFG.mountPoint]);
    if (!r2.ok) throw new Error(`mount ${part} -> ${CFG.mountPoint} failed: ${(r.stderr || r2.stderr).trim()}`);
  }
  info(`mounted ${part} at ${CFG.mountPoint} (${wantFs}, ${mopts})`);
  return { managed: true, root: CFG.mountPoint, part, mountedByUs: true };
}

function releaseDestination(dst) {
  if (!dst || !dst.mountedByUs || !CFG.unmountAfterRun || opts.dryRun) return;
  run('sync', []);
  let r = run('umount', [CFG.mountPoint]);
  if (!r.ok) { sleep(2); r = run('umount', [CFG.mountPoint]); }
  if (!r.ok) warn(`could not unmount ${CFG.mountPoint}: ${r.stderr.trim()}`);
  else info(`unmounted ${CFG.mountPoint}; card is offline until the next run`);
}

function prepareDestDir(root) {
  const dir = path.join(root, CFG.destSubdir);
  if (opts.status || opts.dryRun) return dir;
  mkdirp(dir);
  const probe = path.join(dir, `.write-probe-${process.pid}`);
  fs.writeFileSync(probe, 'ok');
  fs.unlinkSync(probe);
  const marker = path.join(root, MARKER);
  if (!fs.existsSync(marker)) {
    fs.writeFileSync(marker, JSON.stringify({
      created: new Date().toISOString(), host: os.hostname(), program: PROG, subdir: CFG.destSubdir,
    }, null, 2) + '\n');
  }
  return dir;
}

/* ------------------------------------------------------------------ *
 * Source discovery
 * ------------------------------------------------------------------ */

function listSources() {
  const files = [];
  for (const src of CFG.sources) {
    let st;
    try { st = fs.statSync(src.path); }
    catch (e) { alert(`source-missing:${src.path}`, 'warning', `backup source ${src.path} is missing`, e.message); continue; }
    clearAlert(`source-missing:${src.path}`);

    if (st.isFile()) { files.push({ file: src.path, group: groupFor(src.path, path.dirname(src.path), src) }); continue; }

    const found = [];
    const walk = (dir) => {
      let ents;
      try { ents = fs.readdirSync(dir, { withFileTypes: true }); }
      catch (e) { warn(`cannot read ${dir}: ${e.message}`); return; }
      for (const e of ents) {
        const full = path.join(dir, e.name);
        if (e.isDirectory()) { if (src.recursive) walk(full); continue; }
        if (!e.isFile()) continue;
        if (matchAny(e.name, src.exclude)) continue;
        if (!matchAny(e.name, src.include)) continue;
        found.push(full);
      }
    };
    walk(src.path);

    if (src.pick === 'newest') {
      let best = null, bestM = -1;
      for (const f of found) {
        let m;
        try { m = fs.statSync(f).mtimeMs; } catch (e) { continue; }
        if (m > bestM || (m === bestM && f > best)) { best = f; bestM = m; }
      }
      if (best) files.push({ file: best, group: safeName(src.name) });
    } else {
      for (const f of found) files.push({ file: f, group: groupFor(f, src.path, src) });
    }
  }
  return files;
}

function groupFor(file, base, src) {
  if (src.name) return safeName(src.name);
  const rel = path.relative(base, file) || path.basename(file);
  return safeName(rel.replace(/\.[^./]*$/, '').split(path.sep).join('__'));
}

/* ------------------------------------------------------------------ *
 * Destination inventory
 * ------------------------------------------------------------------ */

function inventory(destRoot) {
  const items = [];
  let groups;
  try { groups = fs.readdirSync(destRoot, { withFileTypes: true }); }
  catch (e) { return items; }
  for (const g of groups) {
    if (!g.isDirectory()) continue;
    const gdir = path.join(destRoot, g.name);
    let ents;
    try { ents = fs.readdirSync(gdir, { withFileTypes: true }); }
    catch (e) { continue; }
    for (const e of ents) {
      if (!e.isFile()) continue;
      if (e.name.endsWith('.part')) {
        if (!opts.status && !opts.dryRun) {
          try { fs.unlinkSync(path.join(gdir, e.name)); debug(`removed stale temp ${e.name}`); } catch (_) { /* ignore */ }
        }
        continue;
      }
      if (e.name.endsWith('.sha256')) continue;
      const m = COPY_RE.exec(e.name);
      if (!m) continue;
      let stat;
      try { stat = fs.statSync(path.join(gdir, e.name)); } catch (_) { continue; }
      items.push({
        group: g.name, file: path.join(gdir, e.name), name: e.name,
        when: parseStamp(m[2], m[3]) || stat.mtimeMs, mtime: stat.mtimeMs,
        short: m[4], ext: m[5] || '', size: stat.size,
        isNewest: e.name.startsWith(NEWEST),
      });
    }
  }
  return items;
}

/* ------------------------------------------------------------------ *
 * Pruning
 * ------------------------------------------------------------------ */

function removeCopy(item, why) {
  if (opts.dryRun) { info(`[dry-run] would prune (${why}) ${item.name}`); return true; }
  try {
    fs.unlinkSync(item.file);
    try { fs.unlinkSync(`${item.file}.sha256`); } catch (_) { /* none */ }
    info(`pruned (${why}) ${item.group}/${item.name} (${human(item.size)})`);
    return true;
  } catch (e) { warn(`could not remove ${item.file}: ${e.message}`); return false; }
}

function pruneByAge(items) {
  if (!(CFG.maxAgeDays > 0)) return;
  const cutoff = Date.now() - CFG.maxAgeDays * 86400000;
  const byGroup = groupBy(items);
  for (const g of Object.keys(byGroup)) {
    const all = byGroup[g].length;
    const list = byGroup[g].filter((i) => !i.isNewest).sort(oldestFirst);
    let remaining = all;
    for (const victim of list) {
      if (remaining <= Math.max(1, CFG.keepMinPerDatabase)) break;
      if (victim.when >= cutoff) break;
      if (removeCopy(victim, 'age')) remaining--;
    }
  }
}

/**
 * Delete oldest copies until enough space is free, never dropping a database
 * below keepMinPerDatabase copies unless unavoidable, and never deleting the
 * NEWEST_ copy of any database.
 */
function ensureFree(destRoot, extraBytes) {
  const sp = freeSpace(destRoot);
  if (!sp) { warn('cannot determine free space on the card; skipping prune'); return true; }
  const want = Math.max(Math.floor(sp.total * (CFG.minFreePercent / 100)), CFG.minFreeBytes) + (extraBytes || 0);
  let free = sp.free;
  if (free >= want) { clearAlert('dest-full'); return true; }

  info(`free ${human(free)} < needed ${human(want)}; pruning`);
  const items = inventory(destRoot);
  const counts = {};
  for (const i of items) counts[i.group] = (counts[i.group] || 0) + 1;
  const keepMin = Math.max(1, CFG.keepMinPerDatabase);

  // The most recent copy of a database is never a prune candidate.
  const candidates = items.filter((i) => !i.isNewest).sort(oldestFirst);

  for (const c of candidates) {
    if (free >= want) break;
    if (counts[c.group] <= keepMin) continue;
    if (removeCopy(c, 'space')) { counts[c.group]--; free += c.size; c.gone = true; }
  }
  for (const c of candidates) {
    if (free >= want) break;
    if (c.gone || counts[c.group] <= 1) continue;
    if (removeCopy(c, 'space, below minimum retention')) { counts[c.group]--; free += c.size; c.gone = true; }
  }

  if (!opts.dryRun) { const now = freeSpace(destRoot); if (now) free = now.free; }
  if (free < want) {
    alert('dest-full', 'critical', 'backup card cannot reach its free-space target',
      `free ${human(free)}, target ${human(want)}`);
    return false;
  }
  clearAlert('dest-full');
  return true;
}

/* ------------------------------------------------------------------ *
 * Copying
 * ------------------------------------------------------------------ */

function copyFile(src, dest) {
  const tmp = `${dest}.part`;
  const rfd = fs.openSync(src, 'r');
  const wfd = fs.openSync(tmp, 'w', 0o644);
  const buf = Buffer.allocUnsafe(1024 * 1024);
  try {
    for (;;) {
      const n = fs.readSync(rfd, buf, 0, buf.length, null);
      if (n <= 0) break;
      let off = 0;
      while (off < n) off += fs.writeSync(wfd, buf, off, n - off);
    }
    fs.fsyncSync(wfd);
  } finally {
    fs.closeSync(rfd);
    fs.closeSync(wfd);
  }
  fs.renameSync(tmp, dest);
}

/**
 * Exactly one file per database carries the NEWEST_ prefix: the most recent.
 * Renaming is metadata-only, so this costs no data writes, and running it at
 * the start of every run repairs anything an interrupted run left behind.
 */
function reconcileNewest(gdir, inv, group) {
  if (opts.dryRun || opts.status) return;
  const list = inv.filter((i) => i.group === group).sort(newestFirst);
  list.forEach((item, idx) => {
    const shouldBeNewest = idx === 0;
    if (item.isNewest === shouldBeNewest) return;
    const bare = item.name.startsWith(NEWEST) ? item.name.slice(NEWEST.length) : item.name;
    const target = shouldBeNewest ? NEWEST + bare : bare;
    const from = path.join(gdir, item.name);
    const to = path.join(gdir, target);
    try {
      fs.renameSync(from, to);
      try {
        const side = fs.readFileSync(`${from}.sha256`, 'utf8');
        fs.writeFileSync(`${to}.sha256`, side.replace(item.name, target));
        fs.unlinkSync(`${from}.sha256`);
      } catch (_) { /* no sidecar */ }
      debug(`renamed ${item.name} -> ${target}`);
      item.name = target; item.file = to; item.isNewest = shouldBeNewest;
    } catch (e) { warn(`could not rename ${item.name}: ${e.message}`); }
  });
}

function reconcileAll(destRoot, inv) {
  for (const g of Object.keys(groupBy(inv))) reconcileNewest(path.join(destRoot, g), inv, g);
}

function syncOne(entry, destRoot, inv) {
  const { file, group } = entry;
  let st;
  try { st = fs.statSync(file); }
  catch (e) { warn(`skipping ${file}: ${e.message}`); return { skipped: true }; }
  if (st.size === 0) { warn(`skipping ${file}: zero bytes`); return { skipped: true }; }

  // A database that cannot fit even on an empty card is a configuration
  // problem, not a transient one; say so plainly instead of hitting ENOSPC.
  const cap = freeSpace(destRoot);
  if (cap && st.size > cap.total * (1 - CFG.minFreePercent / 100) - CFG.minFreeBytes) {
    alert(`too-large:${group}`, 'critical', `${group} is too large for the backup card`,
      `${human(st.size)} database vs ${human(cap.total)} card with a ${CFG.minFreePercent}% reserve`);
    return { skipped: true };
  }
  clearAlert(`too-large:${group}`);

  const hash = entry.hash || hashFile(file, CFG.hashAlgorithm);
  const short = hash.slice(0, 12);
  const existing = inv.filter((i) => i.group === group).sort(newestFirst);

  if (existing[0] && existing[0].short === short) {
    info(`unchanged: ${group} matches ${existing[0].name}; not copied`);
    return { unchanged: true };
  }
  if (existing.some((i) => i.short === short)) {
    info(`identical copy of ${group} already on card; not copied`);
    return { unchanged: true };
  }

  // Name the copy after when the snapshot was taken, not when it was copied:
  // that is the time that matters to someone restoring from it.
  const taken = new Date(st.mtimeMs);
  const ext = path.extname(file) || '.db';
  const gdir = path.join(destRoot, group);
  let base = `${group}_${stamp(taken)}_${short}${ext}`;
  if (fs.existsSync(path.join(gdir, base)) || fs.existsSync(path.join(gdir, NEWEST + base))) {
    base = `${group}_${stamp(taken, true)}_${short}${ext}`;
  }
  const name = NEWEST + base;
  const dest = path.join(gdir, name);

  if (opts.dryRun) { notice(`[dry-run] would copy ${file} -> ${path.join(group, name)} (${human(st.size)})`); return { copied: true, size: st.size }; }

  mkdirp(gdir);
  const t0 = Date.now();
  try { copyFile(file, dest); }
  catch (e) {
    try { fs.unlinkSync(`${dest}.part`); } catch (_) { /* none */ }
    throw new Error(`copy of ${file} failed: ${e.message}`);
  }

  if (CFG.verifyAfterCopy) {
    const dh = hashFile(dest, CFG.hashAlgorithm);
    if (dh !== hash) {
      try { fs.unlinkSync(dest); } catch (_) { /* gone */ }
      throw new Error(`verification failed for ${name}: ${CFG.hashAlgorithm} mismatch after copy`);
    }
  }
  if (CFG.writeChecksumSidecars) {
    try { fs.writeFileSync(`${dest}.sha256`, `${hash}  ${name}\n`); }
    catch (e) { warn(`could not write checksum sidecar: ${e.message}`); }
  }

  const secs = Math.max(0.001, (Date.now() - t0) / 1000);
  notice(`copied ${group} -> ${name} (${human(st.size)}, ${human(st.size / secs)}/s${CFG.verifyAfterCopy ? ', verified' : ''})`);
  inv.push({ group, file: dest, name, when: taken.getTime(), mtime: Date.now(), short, ext, size: st.size, isNewest: true });
  reconcileNewest(gdir, inv, group);
  return { copied: true, size: st.size };
}

/* ------------------------------------------------------------------ *
 * Plain-text guidance left on the card for whoever pulls it out
 * ------------------------------------------------------------------ */

function writeCardDocs(mountRoot, inv, sp) {
  if (!CFG.writeRestoreGuide || opts.dryRun) return;
  const byGroup = groupBy(inv);
  const names = Object.keys(byGroup).sort();
  const now = Date.now();
  const rule = '='.repeat(70);
  const sub = '-'.repeat(70);
  const L = [];

  L.push(rule, '  EMERGENCY RESTORE - DATABASE BACKUP CARD', rule, '');
  L.push(`  Source machine : ${CFG.serviceName} (${os.hostname()})`);
  L.push(`  Card checked   : ${localStr(now)}`);
  L.push(`                   ${utcStr(now)}`);
  L.push(`  Backups held   : ${inv.length} file(s) across ${names.length} database(s)`);
  if (sp) L.push(`  Free space     : ${human(sp.free)} of ${human(sp.total)}`);
  L.push('');
  L.push('  This card holds automatic copies of the database from the machine');
  L.push('  above, and nothing else. It is safe to copy files off it. Do not');
  L.push('  write anything to it.');
  L.push('', sub, '  STEP 1 - FIND THE FILE YOU NEED', sub, '');
  L.push(`  Every database has its own folder inside the "${CFG.destSubdir}" folder.`);
  L.push('  In each folder, the file you want is the one whose name begins');
  L.push('  with NEWEST_ . It sorts to the top of the list. Everything else');
  L.push('  in the folder is an older copy kept only as a fallback.');
  L.push('');
  if (names.length === 0) L.push('  *** THIS CARD CURRENTLY HOLDS NO BACKUPS. ***', '');
  for (const g of names) {
    const list = byGroup[g].slice().sort(newestFirst);
    const newest = list[0];
    L.push(`  ${g}/`);
    L.push(`      ${newest.name}`);
    L.push(`      snapshot taken  ${utcStr(newest.when)}`);
    if (new Date().getTimezoneOffset() !== 0) L.push(`                      ${localStr(newest.when)}`);
    L.push(`      size            ${human(newest.size)}`);
    if (list.length > 1) L.push(`      older copies    ${list.length - 1}, back to ${utcStr(list[list.length - 1].when)}`);
    L.push('');
  }
  L.push('  The machine only takes a new snapshot when the data has changed.');
  L.push('  An old "snapshot taken" time with a recent "Card checked" time');
  L.push('  means nothing had changed since then: it is still the latest data.');
  L.push('', sub, '  STEP 2 - COPY IT OFF THE CARD', sub, '');
  if (/^(exfat|vfat|fat32)$/.test(CFG.filesystem)) {
    L.push(`  The card is formatted ${String(CFG.filesystem).toUpperCase()}, which Windows and macOS both read`);
    L.push('  and write with no extra software. Insert it, open the drive');
  } else {
    L.push(`  The card is formatted ${String(CFG.filesystem).toUpperCase()}, which needs a Linux machine (or`);
    L.push('  extra software on Windows/macOS) to read. Insert it, open the drive');
  }
  L.push(`  (volume name "${CFG.label}"), and drag the NEWEST_ file to the`);
  L.push('  machine you are recovering onto. Copy the whole file; do not');
  L.push('  open or edit it on the card.');
  L.push('', sub, '  STEP 3 - CHECK THE COPY ARRIVED INTACT  (optional, ~1 minute)', sub, '');
  L.push('  Each backup has a matching .sha256 file next to it.');
  L.push('');
  L.push('    macOS / Linux terminal, in the folder holding your copy:');
  L.push('        shasum -a 256 -c "NEWEST_....sha256"');
  L.push('      -> prints "OK" if the copy is good.');
  L.push('');
  L.push('    Windows Command Prompt:');
  L.push('        certutil -hashfile "NEWEST_...." SHA256');
  L.push('      -> compare the printed value against the text inside the');
  L.push('         matching .sha256 file (open it in Notepad).');
  L.push('', sub, '  STEP 4 - USE THE DATABASE', sub, '');
  L.push('  These are ordinary SQLite database files. Rename your copy to the');
  L.push('  name the software expects by removing the NEWEST_ prefix, the');
  L.push('  date and the checksum:');
  L.push('');
  const ex = names.length ? byGroup[names[0]].slice().sort(newestFirst)[0] : null;
  const exName = ex ? ex.name : 'NEWEST_postalpoint_2026-12-14_1405Z_3f9a1c07b2de.db';
  const exPlain = ex ? `${ex.group}${ex.ext}` : 'postalpoint.db';
  L.push(`      ${exName}`);
  L.push(`  becomes`);
  L.push(`      ${exPlain}`);
  L.push('');
  if (Array.isArray(CFG.restoreNotes) && CFG.restoreNotes.length) {
    L.push(sub, '  SITE-SPECIFIC NOTES', sub, '');
    for (const line of CFG.restoreNotes) L.push('  ' + String(line));
    L.push('');
  }
  L.push(sub, '  ABOUT THE FILE NAMES', sub, '');
  L.push('    NEWEST_postalpoint_2026-12-14_1405Z_3f9a1c07b2de.db');
  L.push('    ^^^^^^^ ^^^^^^^^^^^ ^^^^^^^^^^^^^^^^ ^^^^^^^^^^^^');
  L.push('    |       |           |                +- first 12 characters of');
  L.push('    |       |           |                   the SHA-256 checksum');
  L.push('    |       |           +- when the snapshot was taken, in UTC');
  L.push('    |       +- which database');
  L.push('    +- present only on the most recent copy');
  L.push('');
  L.push(`  A full listing of every copy is in ${INDEX_DOC}.`);
  L.push('', rule);

  writeTextFile(path.join(mountRoot, RESTORE_DOC), L.join('\n'));

  const I = [`Backup index - ${os.hostname()} - card checked ${utcStr(now)} / ${localStr(now)}`, ''];
  for (const g of names) {
    const list = byGroup[g].slice().sort(newestFirst);
    I.push(`${g}  (${list.length} copies, ${human(list.reduce((n, i) => n + i.size, 0))})`);
    for (const i of list) I.push(`    ${utcStr(i.when).padEnd(21)} ${human(i.size).padStart(10)}  ${i.name}`);
    I.push('');
  }
  writeTextFile(path.join(mountRoot, INDEX_DOC), I.join('\n'));
}

// CRLF so Windows Notepad renders it correctly.
function writeTextFile(file, body) {
  const text = body.replace(/\r?\n/g, '\r\n') + '\r\n';
  try {
    if (fs.existsSync(file) && fs.readFileSync(file, 'utf8') === text) return;
    fs.writeFileSync(file, text);
  } catch (e) { warn(`could not write ${path.basename(file)}: ${e.message}`); }
}

/* ------------------------------------------------------------------ *
 * Card health (sdmon - github.com/Ognian/sdmon)
 * ------------------------------------------------------------------ */

// sdmon reports different fields per card vendor; these are the ones it
// emits as of v0.9.0. Values may be numbers, "95%" or "0x02".
const SDMON_USED = ['healthStatusPercentUsed', 'Percentange step utilization'];
const SDMON_REMAINING = ['enduranceRemainLifePercent', 'remainLifeTime', 'Remaining life',
  'Remaining card life', 'Remaining Lifetime Percent'];
// Bad blocks that develop in service. Factory/initial counts are deliberately
// absent: they are normal and nonzero on most cards.
const SDMON_GROWN = ['increaseBadBlock', 'laterBadBlockCount', 'Grown bad block cnt', 'New bad blocks cnt',
  'Runtime bad blocks cnt', 'User area runtime bad blocks cnt', 'System area runtime bad blocks cnt'];

function sdmonNumber(v) {
  if (typeof v === 'number') return v;
  if (typeof v !== 'string') return NaN;
  const s = v.trim();
  if (/^0x[0-9a-f]+$/i.test(s)) return parseInt(s, 16);
  const m = /^(-?\d+(?:\.\d+)?)\s*%?$/.exec(s);
  return m ? Number(m[1]) : NaN;
}

function checkHealth() {
  const sd = CFG.sdmon || {};
  if (!sd.enabled) { debug('sdmon disabled in config'); return; }
  if (!CFG.device) { debug('no device configured; skipping health check'); return; }
  let dev;
  try { dev = realDevice(); } catch (e) { return; }   // already reported as dest-unavailable
  if (!have(sd.command)) {
    if (sd.required) alert('sdmon-missing', 'warning', `sdmon (${sd.command}) is not installed`, 'card health cannot be checked');
    else info(`sdmon (${sd.command}) not installed; skipping health check`);
    return;
  }

  const r = run(sd.command, (sd.args || []).concat([dev]), { timeout: 120 });
  const text = (r.stdout || '').trim();
  let data = null;
  try { data = JSON.parse(text); }
  catch (e) {
    const m = text.match(/\{[\s\S]*\}/);
    if (m) { try { data = JSON.parse(m[0]); } catch (_) { /* unparsable */ } }
  }
  if (!data) {
    alert('sdmon-failed', 'warning', `sdmon could not read ${dev}`, (r.stderr || text).trim().slice(0, 300));
    return;
  }
  clearAlert('sdmon-failed');
  if (data.success !== true) {
    // Normal for consumer cards without a health command.
    info(`card does not report health data (${data.error2 || data.error1 || data.error || 'unsupported'})`);
    return;
  }

  const prev = (STATE.health && STATE.health.fields) || {};
  const fields = {};
  const findings = [];

  for (const k of SDMON_USED) {
    const v = sdmonNumber(data[k]);
    if (!Number.isFinite(v)) continue;
    fields[k] = v;
    info(`card wear: ${k} = ${v}%`);
    if (v >= sd.warnPercentUsed) {
      findings.push({ key: 'sdmon-wear', severity: v >= 95 ? 'critical' : 'warning',
        message: `backup SD card has used ${v}% of its rated life`, detail: k });
    }
  }
  for (const k of SDMON_REMAINING) {
    const v = sdmonNumber(data[k]);
    if (!Number.isFinite(v)) continue;
    fields[k] = v;
    info(`card life remaining: ${k} = ${v}%`);
    if (v <= sd.warnPercentRemaining) {
      findings.push({ key: 'sdmon-life', severity: v <= 5 ? 'critical' : 'warning',
        message: `backup SD card has ${v}% of its rated life left`, detail: k });
    }
  }
  if (sd.alertOnBadBlockIncrease !== false) {
    for (const k of SDMON_GROWN) {
      const v = sdmonNumber(data[k]);
      if (!Number.isFinite(v)) continue;
      fields[k] = v;
      if (v > 0 && (prev[k] === undefined || v > prev[k])) {
        findings.push({ key: `sdmon-badblocks`, severity: 'warning',
          message: `backup SD card reports ${v} grown bad blocks${prev[k] === undefined ? '' : ` (was ${prev[k]})`}`, detail: k });
      }
    }
  }

  if (!findings.some((f) => f.key === 'sdmon-wear')) clearAlert('sdmon-wear');
  if (!findings.some((f) => f.key === 'sdmon-life')) clearAlert('sdmon-life');
  for (const f of findings) alert(f.key, f.severity, f.message, f.detail);
  if (findings.length === 0) info('card health check: no problems reported');

  STATE.health = { checked: new Date().toISOString(), fields, raw: data };
  saveState(STATE);
}

/* ------------------------------------------------------------------ *
 * Status file for the front panel
 * ------------------------------------------------------------------ */

function writeStatus(extra) {
  if (opts.dryRun || opts.status || opts.healthOnly || !CFG.statusFile) return;
  try {
    writeJsonAtomic(CFG.statusFile, Object.assign({
      updated: new Date().toISOString(),
      ok: !problems.some((p) => p.severity === 'critical'),
      problems: problems.map((p) => ({ key: p.key, severity: p.severity, message: p.message })),
    }, extra || {}), 0o644);
  } catch (e) { warn(`could not write status file: ${e.message}`); }
}

/* ------------------------------------------------------------------ *
 * Lock
 * ------------------------------------------------------------------ */

let lockFd = null;
function acquireLock() {
  try { mkdirp(path.dirname(CFG.lockFile)); } catch (_) { /* ignore */ }
  try {
    lockFd = fs.openSync(CFG.lockFile, 'wx');
    fs.writeSync(lockFd, `${process.pid}\n`);
    return true;
  } catch (e) {
    if (e.code !== 'EEXIST') { warn(`cannot create lock file: ${e.message}`); return true; }
    const pid = Number((fs.readFileSync(CFG.lockFile, 'utf8') || '').trim());
    if (pid && pid !== process.pid) {
      try { process.kill(pid, 0); error(`another ${PROG} run is active (pid ${pid})`); return false; }
      catch (_) { /* stale */ }
    }
    warn('removing stale lock file');
    try { fs.unlinkSync(CFG.lockFile); } catch (_) { /* ignore */ }
    return acquireLock();
  }
}
function releaseLock() {
  if (lockFd === null) return;
  try { fs.closeSync(lockFd); } catch (_) { /* ignore */ }
  try { fs.unlinkSync(CFG.lockFile); } catch (_) { /* ignore */ }
  lockFd = null;
}

/* ------------------------------------------------------------------ *
 * Main
 * ------------------------------------------------------------------ */

let CFG, STATE;

function printStatus(inv, sp) {
  const byGroup = groupBy(inv);
  process.stdout.write(`\n${PROG}: ${CFG.device || CFG.mountPoint}\n`);
  if (sp) process.stdout.write(`space: ${human(sp.free)} free of ${human(sp.total)}\n`);
  const names = Object.keys(byGroup).sort();
  if (names.length === 0) process.stdout.write('no backups on card\n');
  for (const g of names) {
    const list = byGroup[g].sort(newestFirst);
    const total = list.reduce((n, i) => n + i.size, 0);
    process.stdout.write(`\n${g}: ${list.length} copies, ${human(total)}\n`);
    for (const i of list.slice(0, 5)) {
      process.stdout.write(`  ${i.isNewest ? '*' : ' '} ${utcStr(i.when)}  ${human(i.size).padStart(10)}  ${i.name}\n`);
    }
    if (list.length > 5) process.stdout.write(`    ... ${list.length - 5} older\n`);
  }
  process.stdout.write('\n');
}

function main() {
  CFG = loadConfig(opts.config);
  STATE = loadState();
  if (!STATE.alerts) STATE.alerts = {};

  if (opts.reportFailure) {
    alert('service-failed', 'critical', 'the SD card backup job failed to complete',
      `see: journalctl -u postalpoint-sd-backup -n 50 on ${os.hostname()}`);
    writeStatus({ failedUnit: true });
    return 0;
  }

  if (opts.testAlert) {
    if (!CFG.alertCommand) die('no alertCommand configured');
    STATE.alerts = {};
    alert('test', 'info', 'test alert from the SD card backup service', `host ${os.hostname()}`);
    return 0;
  }

  if (!acquireLock()) return 0;   // another run is in progress; not an error
  process.on('exit', releaseLock);
  for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => { releaseLock(); process.exit(1); });

  if (opts.healthOnly) { checkHealth(); return problems.some((p) => p.severity === 'critical') ? 1 : 0; }

  let dst = null;
  let failed = false;
  let summary = {};
  try {
    dst = prepareDestination();
    if (dst.simulated) { notice('[dry-run] card would have been formatted; stopping here'); return 0; }
    const destRoot = prepareDestDir(dst.root);
    clearAlert('dest-unavailable');

    const sp = freeSpace(dst.root);
    if (sp) info(`card ${dst.root}: ${human(sp.free)} free of ${human(sp.total)}`);

    let inv = inventory(destRoot);

    if (opts.status) {
      printStatus(inv, sp);
    } else {
      reconcileAll(destRoot, inv);

      const sources = listSources();
      if (sources.length === 0) {
        alert('no-sources', 'warning', 'no database backups found to copy', CFG.sources.map((s) => s.path).join(', '));
      } else {
        clearAlert('no-sources');
        info(`${sources.length} backup file(s) to consider`);
      }

      pruneByAge(inv);
      inv = inventory(destRoot);

      // Hash each source once (eMMC/NVMe reads only), then reserve room for
      // just the files that are actually new to the card, plus 10%.
      const onCard = new Set(inv.map((i) => `${i.group}/${i.short}`));
      let incoming = 0;
      for (const s of sources) {
        try {
          s.hash = hashFile(s.file, CFG.hashAlgorithm);
          if (!onCard.has(`${s.group}/${s.hash.slice(0, 12)}`)) incoming += fs.statSync(s.file).size;
        } catch (_) { /* vanished; syncOne reports it */ }
      }
      ensureFree(destRoot, Math.ceil(incoming * 1.1));
      inv = inventory(destRoot);

      let copied = 0, unchanged = 0, bytes = 0;
      for (const s of sources) {
        try {
          const res = syncOne(s, destRoot, inv);
          if (res.copied) { copied++; bytes += res.size || 0; }
          else if (res.unchanged) unchanged++;
          clearAlert(`copy-failed:${s.group}`);
        } catch (e) {
          failed = true;
          alert(`copy-failed:${s.group}`, 'critical', `failed to copy ${s.group} to the backup card`, e.message);
        }
      }

      ensureFree(destRoot, 0);
      inv = inventory(destRoot);
      reconcileAll(destRoot, inv);
      const after = freeSpace(dst.root);
      writeCardDocs(dst.root, inv, after);
      notice(`run complete: ${copied} copied (${human(bytes)}), ${unchanged} unchanged, ` +
             `${inv.length} copies on card, ${after ? human(after.free) : '?'} free`);

      const newest = {};
      for (const [g, list] of Object.entries(groupBy(inv))) {
        const n = list.slice().sort(newestFirst)[0];
        newest[g] = { name: n.name, taken: new Date(n.when).toISOString(), size: n.size };
      }
      summary = { copied, unchanged, copies: inv.length, free: after ? after.free : null, total: after ? after.total : null, newest };
      STATE.lastRun = Object.assign({ at: new Date().toISOString() }, summary);
      saveState(STATE);
    }

    checkHealth();
  } catch (e) {
    failed = true;
    alert('dest-unavailable', 'critical', 'backup SD card is unavailable', e.message);
  } finally {
    try { releaseDestination(dst); } catch (e) { warn(`release failed: ${e.message}`); }
    if (!opts.status) writeStatus(summary);
    releaseLock();
  }

  return failed || problems.some((p) => p.severity === 'critical') ? 1 : 0;
}

process.exit(main());
