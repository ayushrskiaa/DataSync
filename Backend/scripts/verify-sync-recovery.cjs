const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { mkdtempSync, readFileSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const mysql = require('mysql2/promise');
const { DatabaseManager } = require('../dist/database/DatabaseManager');
const { GoogleSheetsService } = require('../dist/services/GoogleSheetsService');
const { MySQLToSheetsWorker } = require('../dist/sync/MySQLToSheetsWorker');
const { SheetsToMySQLWorker } = require('../dist/sync/SheetsToMySQLWorker');
const { initializeCheckpoints, saveCheckpoint } = require('../dist/sync/SyncCheckpointStore');

const CRASH_EXIT = 86;
const state = { id: 1, sheetId: 'local-recovery-fixture', sheetName: 'Bench', tableName: 'bench', conflictResolution: 'last_write_wins' };
const db = DatabaseManager.getInstance();
const redis = { async getCache() { return null; } };
const io = { to() { return { emit() {} }; } };

class LocalSheet {
  constructor(file, fault) {
    this.file = file;
    this.fault = fault;
  }

  read() {
    return JSON.parse(readFileSync(this.file, 'utf8'));
  }

  write(grid) {
    writeFileSync(this.file, JSON.stringify(grid));
  }

  async readSheet() {
    const [headers, ...values] = this.read();
    return { headers, values };
  }

  async updateCells(_id, updates) {
    if (this.fault === 'before-key-write') process.exit(CRASH_EXIT);
    const grid = this.read();
    for (const { range, values } of updates) {
      const [, letters, rowNumber] = range.match(/!([A-Z]+)(\d+)$/);
      const column = [...letters].reduce((index, letter) => index * 26 + letter.charCodeAt(0) - 64, 0) - 1;
      const row = grid[Number(rowNumber) - 1];
      for (const [offset, value] of values[0].entries()) row[column + offset] = value;
    }
    this.write(grid);
    if (this.fault === 'after-key-write') process.exit(CRASH_EXIT);
  }

  async appendRows(_id, _name, rows) {
    this.write([...this.read(), ...rows]);
    if (this.fault === 'after-append') process.exit(CRASH_EXIT);
  }

  async getSheetIdByName(_id, name) {
    assert.equal(name, state.sheetName);
    return 42;
  }

  async deleteRows(_id, tab, start, end) {
    assert.equal(tab, 42);
    const grid = this.read();
    grid.splice(start, end - start);
    this.write(grid);
    if (this.fault === 'after-delete') process.exit(CRASH_EXIT);
  }

  async writeSheet(id, range, values) {
    await this.updateCells(id, [{ range, values }]);
  }

  parseDataFromSheets(values, headers) {
    return GoogleSheetsService.prototype.parseDataFromSheets(values, headers);
  }

  formatDataForSheets(rows, columns) {
    return GoogleSheetsService.prototype.formatDataForSheets(rows, columns);
  }
}

function workers(sheet) {
  return {
    inbound: new SheetsToMySQLWorker(state, db, sheet, redis, io),
    outbound: new MySQLToSheetsWorker(state, db, sheet, redis, io)
  };
}

async function crashWorker(file, fault) {
  await db.connect();
  const { inbound, outbound } = workers(new LocalSheet(file, fault));
  try {
    if (fault === 'before-db-commit') {
      const insert = db.insertRow.bind(db);
      db.insertRow = async (...args) => {
        await insert(...args);
        process.exit(CRASH_EXIT);
      };
    }
    if (['after-append', 'after-delete'].includes(fault)) await outbound.syncNow();
    else await inbound.syncNow();
    throw new Error(`Fault did not fire: ${fault}`);
  } finally {
    await db.disconnect();
  }
}

async function verifyCrashes(sheet) {
  let crashes = 0;
  const recoveryMs = [];
  const crash = async (fault, recover, beforeRecovery) => {
    const child = spawnSync(process.execPath, [__filename, '--crash-worker', sheet.file, fault], {
      env: process.env, encoding: 'utf8', timeout: 15000
    });
    assert.equal(child.status, CRASH_EXIT, child.error?.message ?? child.stderr);
    await beforeRecovery();
    const start = performance.now();
    await recover();
    recoveryMs.push(performance.now() - start);
    crashes++;
  };
  const count = async label => {
    const [[row]] = await db.getPool().query('SELECT COUNT(*) AS n FROM bench WHERE label = ?', [label]);
    return row.n;
  };

  for (const fault of ['before-db-commit', 'before-key-write', 'after-key-write']) {
    sheet.write([...sheet.read(), [null, fault]]);
    await crash(fault, () => workers(sheet).inbound.syncNow(), async () => {
      assert.equal(await count(fault), fault === 'before-db-commit' ? 0 : 1);
      assert.equal(Boolean(sheet.read().at(-1)[0]), fault === 'after-key-write');
    });
    await workers(sheet).inbound.syncNow();
    assert.equal(await count(fault), 1);
    assert.ok(sheet.read().at(-1)[0]);
  }

  // Exercise the same outbound replay with triggers present and with polling alone.
  for (const triggers of [true, false]) {
    if (triggers) await db.createChangeTrackingTriggers(state.tableName);
    else await db.dropChangeTrackingTriggers(state.tableName);
    const label = `outbound-${triggers}`;
    const [result] = await db.getPool().query('INSERT INTO bench (label) VALUES (?)', [label]);
    await crash('after-append', async () => {
      const { inbound, outbound } = workers(sheet);
      await inbound.syncNow();
      await outbound.syncNow();
    }, async () => assert.equal(sheet.read().filter(row => row[1] === label).length, 1));
    await workers(sheet).outbound.syncNow();
    assert.equal(sheet.read().filter(row => row[1] === label).length, 1);
    assert.equal(await count(label), 1);

    await db.getPool().query('DELETE FROM bench WHERE id = ?', [result.insertId]);
    await crash('after-delete', () => workers(sheet).outbound.syncNow(), async () => {
      assert.equal(sheet.read().some(row => row[1] === label), false);
    });
    await workers(sheet).inbound.syncNow();
    assert.equal(sheet.read().some(row => row[1] === label), false);
  }

  assert.equal(new Set(sheet.read().slice(1).map(row => row[0])).size, sheet.read().length - 1);
  return { crashes, duplicateRows: 0, maxRecoveryMs: Math.round(Math.max(...recoveryMs)) };
}

async function measureLag(sheet) {
  const intervalMs = 100;
  const pollMs = 40;
  const sampleCount = 80;
  const seed = [];
  for (let index = 0; index < sampleCount; index++) {
    const label = `seed-${index}`;
    const [result] = await db.getPool().query('INSERT INTO bench (label) VALUES (?)', [label]);
    seed.push(result.insertId);
  }
  const timings = new Map();
  const observations = [];
  const { inbound, outbound } = workers(sheet);
  await outbound.syncNow();
  let finish = false;
  const producer = async () => {
    for (let index = 0; index < sampleCount; index++) {
      const label = `benchmark-${index}`;
      if (index % 2 === 0) {
        const grid = sheet.read();
        grid.find(row => row[0] === seed[index])[1] = label;
        sheet.write(grid);
        timings.set(label, { from: 'sheets', start: performance.now() });
      } else {
        await db.getPool().query('UPDATE bench SET label = ? WHERE id = ?', [label, seed[index]]);
        timings.set(label, { from: 'mysql', start: performance.now() });
      }
      await delay(intervalMs);
    }
    finish = true;
  };
  const poll = async () => {
    const deadline = performance.now() + 20000;
    while ((!finish || observations.length < sampleCount) && performance.now() < deadline) {
      await inbound.syncNow();
      const [rows] = await db.getPool().query("SELECT label FROM bench WHERE label LIKE 'benchmark-%'");
      const receivedByMySQL = new Set(rows.map(row => row.label));
      await outbound.syncNow();
      const receivedBySheets = new Set(sheet.read().map(row => row[1]));
      for (const [label, { from, start }] of timings) {
        if (!(from === 'sheets' ? receivedByMySQL : receivedBySheets).has(label)) continue;
        observations.push(performance.now() - start);
        timings.delete(label);
      }
      await delay(pollMs);
    }
  };
  await Promise.all([producer(), poll()]);
  assert.equal(observations.length, sampleCount);
  const [duplicates] = await db.getPool().query('SELECT label FROM bench GROUP BY label HAVING COUNT(*) > 1');
  assert.deepEqual(duplicates, []);
  assert.equal(new Set(sheet.read().slice(1).map(row => row[0])).size, sheet.read().length - 1);
  observations.sort((a, b) => a - b);
  return { updatesPerMinute: 60000 / intervalMs, pollMs, sampleCount, p95SyncLagMs: Math.round(observations[Math.ceil(sampleCount * 0.95) - 1]) };
}

async function main() {
  const directory = mkdtempSync(join(tmpdir(), 'datasync-recovery-'));
  // Always create a disposable schema. The script never runs fixtures against an existing schema.
  const database = `datasync_recovery_${process.pid}`;
  const admin = await mysql.createConnection({
    host: process.env.DB_HOST || '127.0.0.1',
    port: Number(process.env.DB_PORT || 3307),
    user: process.env.DB_USER || 'root',
    password: process.env.DB_PASSWORD || ''
  });
  let created = false;
  try {
    await admin.query('CREATE DATABASE ??', [database]);
    created = true;
    process.env.DB_NAME = database;
    process.env.DB_HOST ||= '127.0.0.1';
    process.env.DB_PORT ||= '3307';
    await db.connect();
    for (const statement of readFileSync(join(__dirname, '../init.sql'), 'utf8').split(';').filter(sql => sql.trim())) {
      await db.getPool().query(statement);
    }
    await initializeCheckpoints(db);
    await db.getPool().query('CREATE TABLE bench (id INT AUTO_INCREMENT PRIMARY KEY, label VARCHAR(80) NOT NULL) ENGINE=InnoDB');
    await db.getPool().query("INSERT INTO _sync_state (id, sheet_id, sheet_name, table_name) VALUES (?, ?, ?, ?)",
      [state.id, state.sheetId, state.sheetName, state.tableName]);
    const conn = await db.getConnection();
    try {
      await saveCheckpoint(conn, state.id, 'sheets', [], null);
    } finally {
      conn.release();
    }
    const sheet = new LocalSheet(join(directory, 'sheet.json'));
    sheet.write([['label'], ['bootstrap']]);
    await workers(sheet).inbound.syncNow();
    assert.equal(sheet.read()[1][0], 'bootstrap');
    assert.ok(sheet.read()[1][1]);
    // Reorder once after the initial import to model a normal sheet with an ID in column A.
    const [header, ...rows] = sheet.read();
    sheet.write([header.reverse(), ...rows.map(row => row.reverse())]);
    await workers(sheet).outbound.syncNow();

    const recovery = await verifyCrashes(sheet);
    const benchmark = await measureLag(sheet);
    console.log(JSON.stringify({ ...recovery, ...benchmark }, null, 2));
  } finally {
    await db.disconnect();
    if (created) await admin.query('DROP DATABASE ??', [database]);
    await admin.end();
    rmSync(directory, { recursive: true, force: true });
  }
}

const [, , mode, file, fault] = process.argv;
(mode === '--crash-worker' ? crashWorker(file, fault) : main()).catch(error => {
  console.error(error);
  process.exitCode = 1;
});
