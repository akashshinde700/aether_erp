import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import net from "node:net";
import { spawn, spawnSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";

export const sha256 = (file) => crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");

export function sanitize(value) {
  return String(value ?? "")
    .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, "[email-redacted]")
    .replace(/https?:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?/gi, "[local-training-server]")
    .replace(/\/tmp\/[^\s"']+/g, "[external-local-path]")
    .replace(/\/home\/[^\s"']+/g, "[workspace-path]")
    .replace(/((?:password|passwd|token|secret|cookie)["']?\s*[:=]\s*)["']?[^\s,"'}]+/gi, "$1[redacted]");
}

export function normalizeValue(value) {
  if (typeof value === "bigint") return { $bigint: String(value) };
  if (value instanceof Uint8Array) return { $bytes: Buffer.from(value).toString("hex") };
  if (Array.isArray(value)) return value.map(normalizeValue);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, normalizeValue(value[key])]));
  }
  return value;
}

export const stable = (value) => JSON.stringify(normalizeValue(value));
export const plainRow = (row) => normalizeValue({ ...row });

export function withReadOnlyDb(dbPath, callback) {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    return callback(db);
  } finally {
    db.close();
  }
}

function tableNames(db) {
  const names = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map((row) => row.name);
  const internal = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='sqlite_sequence'").get();
  if (internal) names.push("sqlite_sequence");
  return names;
}

export function snapshotDatabase(dbPath) {
  return withReadOnlyDb(dbPath, (db) => {
    const tables = {};
    for (const name of tableNames(db)) {
      const escaped = name.replace(/"/g, '""');
      const info = db.prepare(`PRAGMA table_info("${escaped}")`).all();
      const columns = info.map((column) => column.name);
      const primaryKey = info.filter((column) => column.pk > 0).sort((a, b) => a.pk - b.pk).map((column) => column.name);
      // sqlite_sequence has no declared PK; its name column is the stable identity.
      // Keying the whole row would misreport a sequence update as delete + add.
      if (name === "sqlite_sequence") primaryKey.push("name");
      const rows = {};
      for (const raw of db.prepare(`SELECT * FROM "${escaped}"`).all()) {
        const row = plainRow(raw);
        const key = primaryKey.length
          ? primaryKey.map((column) => stable(row[column])).join("|")
          : stable(row);
        if (rows[key]) throw new Error(`Duplicate snapshot key in table ${name}`);
        rows[key] = row;
      }
      tables[name] = { columns, primaryKey, rows };
    }
    return { tables };
  });
}

export function diffSnapshots(before, after) {
  const differences = {};
  for (const table of new Set([...Object.keys(before.tables), ...Object.keys(after.tables)])) {
    const a = before.tables[table]?.rows ?? {};
    const b = after.tables[table]?.rows ?? {};
    const added = Object.keys(b).filter((key) => !a[key]).map((key) => ({ key, after: b[key] }));
    const deleted = Object.keys(a).filter((key) => !b[key]).map((key) => ({ key, before: a[key] }));
    const updated = Object.keys(b).filter((key) => a[key] && stable(a[key]) !== stable(b[key])).map((key) => ({ key, before: a[key], after: b[key] }));
    if (added.length || deleted.length || updated.length) differences[table] = { added, deleted, updated };
  }
  return differences;
}

function assertNoDeletions(differences) {
  for (const [table, difference] of Object.entries(differences)) {
    if (difference.deleted.length) throw new Error(`Unexpected deleted rows in ${table}: ${difference.deleted.length}`);
  }
}

export function assertPreflightDiff(before, after) {
  const differences = diffSnapshots(before, after);
  assertNoDeletions(differences);
  for (const [table, difference] of Object.entries(differences)) {
    if (!['AuditLog', 'sqlite_sequence'].includes(table)) throw new Error(`Preflight changed unexpected table ${table}`);
    if (table === 'AuditLog' && (difference.added.length !== 1 || difference.updated.length)) {
      throw new Error('Preflight must add exactly one LOGIN AuditLog row and update no existing audit row');
    }
    if (table === 'sqlite_sequence' && difference.added.length) throw new Error('Unexpected internal sequence addition during preflight');
  }
  const audit = differences.AuditLog?.added ?? [];
  if (audit.length !== 1 || audit[0].after.action !== 'LOGIN' || audit[0].after.entity !== 'User') {
    throw new Error('Preflight database diff is not exactly one disposable LOGIN audit');
  }
  return summarizeDiff(differences);
}

export function assertRecordDiff(before, after) {
  const differences = diffSnapshots(before, after);
  assertNoDeletions(differences);
  const expectedAdded = {
    Party: 1,
    Warehouse: 1,
    Item: 1,
    ItemRateHistory: 1,
    StockEntry: 2,
    StockEntryLine: 2,
    StockLedger: 2,
    AuditLog: 8,
  };
  for (const [table, difference] of Object.entries(differences)) {
    if (difference.added.length && !Object.hasOwn(expectedAdded, table)) throw new Error(`Unexpected added rows in ${table}`);
    if (difference.updated.length && !['NumberSequence', 'sqlite_sequence'].includes(table)) throw new Error(`Unexpected updated historical rows in ${table}`);
    if (Object.hasOwn(expectedAdded, table) && difference.added.length !== expectedAdded[table]) {
      throw new Error(`Unexpected added-row count in ${table}: ${difference.added.length} instead of ${expectedAdded[table]}`);
    }
  }
  for (const [table, count] of Object.entries(expectedAdded)) {
    if ((differences[table]?.added.length ?? 0) !== count) throw new Error(`Missing expected new rows in ${table}`);
  }
  const auditActions = {};
  for (const entry of differences.AuditLog.added) {
    const action = entry.after.action;
    auditActions[action] = (auditActions[action] ?? 0) + 1;
    if (!['LOGIN', 'CREATE', 'POST'].includes(action)) throw new Error(`Unexpected audit action ${action}`);
    if (!['User', 'Party', 'Warehouse', 'Item', 'StockEntry'].includes(entry.after.entity)) throw new Error(`Unexpected audit entity ${entry.after.entity}`);
  }
  if (stable(auditActions) !== stable({ LOGIN: 1, CREATE: 5, POST: 2 })) throw new Error(`Unexpected audit action counts ${stable(auditActions)}`);
  const sequenceUpdates = differences.NumberSequence?.updated ?? [];
  if (sequenceUpdates.length !== 1 || !String(sequenceUpdates[0].after.key).startsWith('SE-')) throw new Error('Expected exactly one stock number-sequence update');
  const sequenceDelta = Number(sequenceUpdates[0].after.current) - Number(sequenceUpdates[0].before.current);
  if (sequenceDelta !== 2) throw new Error(`Stock number sequence advanced by ${sequenceDelta}, expected 2`);
  return summarizeDiff(differences);
}

function publicRow(table, row) {
  if (!row) return null;
  if (table === 'AuditLog') return { action: row.action, entity: row.entity, entityId: row.entityId };
  if (table === 'NumberSequence') return { key: row.key, current: row.current };
  if (table === 'Party') return { id: row.id, code: row.code, name: row.name, type: row.type };
  if (table === 'Warehouse') return { id: row.id, code: row.code, name: row.name };
  if (table === 'Item') return { id: row.id, code: row.code, name: row.name, type: row.type };
  if (table === 'ItemRateHistory') return { id: row.id, itemId: row.itemId, source: row.source, purchaseRate: row.purchaseRate, saleRate: row.saleRate };
  if (table === 'StockEntry') return { id: row.id, number: row.number, type: row.type, status: row.status, warehouseId: row.warehouseId };
  if (table === 'StockEntryLine') return { id: row.id, stockEntryId: row.stockEntryId, itemId: row.itemId, qty: row.qty };
  if (table === 'StockLedger') return { id: row.id, itemId: row.itemId, warehouseId: row.warehouseId, refNo: row.refNo, refType: row.refType, qtyIn: row.qtyIn, qtyOut: row.qtyOut, balance: row.balance };
  return null;
}

export function summarizeDiff(differences) {
  return Object.fromEntries(Object.entries(differences).map(([table, difference]) => [table, {
    added: difference.added.length,
    updated: difference.updated.length,
    deleted: difference.deleted.length,
    addedRows: difference.added.map((entry) => ({ key: entry.key, row: publicRow(table, entry.after) })).filter((entry) => entry.row),
    updatedRows: difference.updated.map((entry) => ({ key: entry.key, before: publicRow(table, entry.before), after: publicRow(table, entry.after) })).filter((entry) => entry.before || entry.after),
  }]));
}

export function assertScenarioAbsent(dbPath, plan) {
  withReadOnlyDb(dbPath, (db) => {
    const checks = [
      ['Party', 'name', plan.values.party.name],
      ['Warehouse', 'code', plan.values.warehouse.code],
      ['Item', 'code', plan.values.item.code],
    ];
    for (const [table, column, value] of checks) {
      const row = db.prepare(`SELECT COUNT(*) AS count FROM "${table}" WHERE "${column}" = ?`).get(value);
      if (Number(row.count) !== 0) throw new Error(`Scenario already exists in ${table}; refusing to rerun it`);
    }
    const entries = db.prepare("SELECT COUNT(*) AS count FROM StockEntry WHERE notes LIKE 'Fictional %training%'").get();
    if (Number(entries.count) !== 0) throw new Error('Scenario stock entries already exist; refusing to rerun them');
  });
}

async function portAccepting(origin) {
  const url = new URL(origin);
  const port = Number(url.port || (url.protocol === 'https:' ? 443 : 80));
  return new Promise((resolve) => {
    const socket = net.connect({ host: '127.0.0.1', port });
    const finish = (value) => { socket.destroy(); resolve(value); };
    socket.once('connect', () => finish(true));
    socket.once('error', () => finish(false));
    socket.setTimeout(1500, () => finish(false));
  });
}

export async function startAppServer({ root, app, mode }) {
  const origin = process.env.BASE_URL;
  const url = new URL(origin);
  if (url.hostname !== '127.0.0.1' || url.protocol !== 'http:') throw new Error('Recording server must be explicit loopback HTTP only');
  if (await portAccepting(origin)) throw new Error('Configured loopback port is already occupied; refusing to attach to an unknown server');
  const logPath = path.join(root, 'config', `${mode}-server.log`);
  const logFd = fs.openSync(logPath, 'wx', 0o600);
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.startsWith('FLOW_')) delete env[key];
  }
  delete env.ALLOW_MUTATING_DIAGNOSTIC;
  delete env.MAX_STEPS;
  env.APP_ORIGIN = url.origin;
  env.BASE_URL = url.origin;
  env.NEXT_TELEMETRY_DISABLED = '1';
  const child = spawn(process.execPath, ['node_modules/next/dist/bin/next', 'dev', '--hostname', '127.0.0.1', '--port', url.port], {
    cwd: app,
    env,
    detached: true,
    stdio: ['ignore', logFd, logFd],
  });
  let exited = false;
  let exitDetail = null;
  const exitPromise = new Promise((resolve) => child.once('exit', (code, signal) => {
    exited = true;
    exitDetail = { code, signal };
    resolve(exitDetail);
  }));
  const stop = async () => {
    if (!exited) {
      try { process.kill(-child.pid, 'SIGTERM'); } catch { child.kill('SIGTERM'); }
      const result = await Promise.race([exitPromise, new Promise((resolve) => setTimeout(() => resolve(null), 10000))]);
      if (!result && !exited) {
        try { process.kill(-child.pid, 'SIGKILL'); } catch { child.kill('SIGKILL'); }
        await exitPromise;
      }
    }
    fs.closeSync(logFd);
    if (await portAccepting(origin)) throw new Error('Loopback server port remained open after recorder shutdown');
    return exitDetail;
  };
  const deadline = Date.now() + 120000;
  while (Date.now() < deadline) {
    if (exited) {
      fs.closeSync(logFd);
      throw new Error(`App server exited before readiness (${JSON.stringify(exitDetail)}); approved-local log preserved`);
    }
    try {
      const response = await fetch(`${url.origin}/login`, { redirect: 'manual', signal: AbortSignal.timeout(2500) });
      if (response.status < 500) return { origin: url.origin, stop };
    } catch { /* compile/start wait */ }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  await stop();
  throw new Error('App server readiness timed out; approved-local log preserved');
}

export function ffmpegPreflight(binary) {
  const result = spawnSync(binary, ['-version'], { encoding: 'utf8', maxBuffer: 1024 * 1024 });
  if (result.error || result.status !== 0) throw new Error(`FFmpeg preflight failed: ${sanitize(result.error?.message || result.stderr).slice(0, 500)}`);
  return String(result.stdout).split('\n')[0].trim();
}

export function verifyRecordedVideo(binary, file) {
  const result = spawnSync(binary, ['-nostdin', '-hide_banner', '-i', file, '-f', 'null', '-'], {
    encoding: 'utf8',
    maxBuffer: 20 * 1024 * 1024,
    timeout: 600000,
  });
  const output = `${result.stdout ?? ''}\n${result.stderr ?? ''}`;
  if (result.error || result.status !== 0) throw new Error(`Recorded video full decode failed: ${sanitize(result.error?.message || output).slice(-1500)}`);
  const durationMatch = output.match(/Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/);
  const videoLine = output.split('\n').find((line) => line.includes('Video:')) ?? '';
  const dimensionMatch = videoLine.match(/\b(\d{2,5})x(\d{2,5})\b/);
  if (!durationMatch || !dimensionMatch) throw new Error('Could not parse recorded video duration/dimensions from FFmpeg metadata');
  const durationSeconds = Number(durationMatch[1]) * 3600 + Number(durationMatch[2]) * 60 + Number(durationMatch[3]);
  return {
    durationSeconds: Math.round(durationSeconds * 1000) / 1000,
    width: Number(dimensionMatch[1]),
    height: Number(dimensionMatch[2]),
    fullDecodePassed: true,
    bytes: fs.statSync(file).size,
    sha256: sha256(file),
    metadataParser: 'FFmpeg full-decode metadata; final human visual and frame-sync review still required',
  };
}
