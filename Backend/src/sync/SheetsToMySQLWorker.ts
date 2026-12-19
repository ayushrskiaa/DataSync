import { PoolConnection, RowDataPacket } from 'mysql2/promise';
import { Server as SocketServer } from 'socket.io';
import { DatabaseManager } from '../database/DatabaseManager';
import { GoogleSheetsService } from '../services/GoogleSheetsService';
import { RedisClient } from '../services/RedisClient';
import { SyncState, TableSchema } from '../types';
import { logger } from '../utils/logger';
import {
  columnLetter, inTransaction, primaryKeyValue, readCheckpoint, rowDigest,
  saveCheckpoint, SyncRow, withSyncLock
} from './SyncCheckpointStore';
import type { MySQLBatch } from './MySQLToSheetsWorker';

interface KeyWrite {
  rowIndex: number;
  key: number;
  digest: string;
}

const METADATA = new Set(['created_at', 'updated_at']);

export class SheetsToMySQLWorker {
  private inFlight: Promise<void> | undefined;

  constructor(
    private readonly state: SyncState,
    private readonly db: DatabaseManager,
    private readonly sheets: GoogleSheetsService,
    private readonly redis: RedisClient,
    private readonly io: SocketServer
  ) {}

  syncNow(): Promise<void> {
    if (!this.inFlight) {
      this.inFlight = withSyncLock(this.db, this.state, connection => this.sync(connection))
        .finally(() => { this.inFlight = undefined; });
    }
    return this.inFlight;
  }

  private async sync(connection: PoolConnection): Promise<void> {
    const { id, sheetId, sheetName, tableName } = this.state;
    const outbound = await readCheckpoint<MySQLBatch>(connection, id, 'mysql');
    if (outbound?.pending.changes.length) return;
    const checkpoint = await readCheckpoint<KeyWrite[] | null>(connection, id, 'sheets');
    const schema = await this.db.getTableSchema(tableName, connection);
    const primaryKey = schema.primaryKey[0];
    if (schema.primaryKey.length !== 1) throw new Error('Sync requires one primary key column');
    const range = GoogleSheetsService.buildRange(sheetName, 'A:ZZ');
    const sheet = await this.sheets.readSheet(sheetId, range);
    if (!sheet.headers.length && !checkpoint?.snapshot.length) {
      if (!checkpoint || checkpoint.pending === null) await saveCheckpoint(connection, id, 'sheets', []);
      return;
    }
    if (!sheet.headers.length) throw new Error('Restore the sheet headers before resuming sync');

    // Auto-created tables sanitize sheet headings. Keep sheet column positions intact.
    const rawHeaders = sheet.headers.map(String);
    const headers = rawHeaders.map(header => {
      const title = String(header);
      return schema.columns.find(column => column.name === title)?.name
        ?? schema.columns.find(column => column.name.toLowerCase() === title.replace(/[^a-zA-Z0-9_]/g, '_').toLowerCase())?.name
        ?? title;
    });
    let keyColumn = headers.indexOf(primaryKey);
    if (keyColumn === -1) {
      const autoIncrement = schema.columns.find(column => column.name === primaryKey)?.extra.includes('auto_increment');
      if (!autoIncrement || checkpoint?.pending?.length
        || checkpoint?.snapshot.some(row => primaryKeyValue(row[primaryKey]) !== undefined)) {
        throw new Error(`Missing primary key column "${primaryKey}" in ${sheetName}`);
      }
      keyColumn = headers.length;
      await this.sheets.writeSheet(sheetId, GoogleSheetsService.buildRange(sheetName, `${columnLetter(keyColumn)}1`), [[primaryKey]]);
      headers.push(primaryKey);
      rawHeaders.push(primaryKey);
    }
    const current = this.sheets.parseDataFromSheets(sheet.values, headers) as SyncRow[];

    if (checkpoint?.pending?.length) {
      await this.writeKeys(primaryKey, keyColumn, current, checkpoint.pending);
      await saveCheckpoint(connection, id, 'sheets', checkpoint.snapshot);
      return;
    }

    const previous = checkpoint?.snapshot
      ?? (await this.redis.getCache<{ data: SyncRow[] }>(`sheet_snapshot_${sheetId}`))?.data;
    if (!previous) {
      await saveCheckpoint(connection, id, 'sheets', current);
      return;
    }

    const keyed = new Map<string, SyncRow>();
    for (const row of previous) {
      const key = primaryKeyValue(row[primaryKey]);
      if (key !== undefined) keyed.set(key, row);
    }

    const seen = new Set<string>();
    const changed: Array<{ row: SyncRow; index: number; key: string | undefined }> = [];
    current.forEach((row, index) => {
      if (Object.values(row).every(value => primaryKeyValue(value) === undefined)) return;
      const key = primaryKeyValue(row[primaryKey]);
      if (key !== undefined) {
        if (seen.has(key)) throw new Error(`Duplicate primary key "${key}" in ${sheetName}`);
        seen.add(key);
      }
      const prior = key === undefined ? previous[index] : keyed.get(key);
      if (!prior || (key === undefined && primaryKeyValue(prior[primaryKey]) !== undefined)
        || rowDigest(prior, primaryKey) !== rowDigest(row, primaryKey)) {
        changed.push({ row, index, key });
      }
    });
    const removed = [...keyed.keys()].filter(key => !seen.has(key));
    if (!changed.length && !removed.length) {
      if (checkpoint?.pending === null) await saveCheckpoint(connection, id, 'sheets', current);
      return;
    }

    const [state] = await connection.query<RowDataPacket[]>(
      'SELECT last_sync_timestamp FROM _sync_state WHERE id = ?', [id]
    );
    const lastSync = state[0].last_sync_timestamp as Date | null;
    const [tables] = await connection.query<RowDataPacket[]>(
      "SELECT ENGINE FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?",
      [tableName]
    );
    if (tables[0]?.ENGINE !== 'InnoDB') throw new Error('Sync checkpoints require an InnoDB table');
    const pending: KeyWrite[] = [];
    const snapshot = current.slice();
    const mysqlSnapshot = outbound ? new Map(outbound.snapshot.map(row => [primaryKeyValue(row[primaryKey]), row])) : null;
    await inTransaction(connection, async () => {
      for (const { row, index, key } of changed) {
        const data = this.writableRow(row, schema, primaryKey);
        if (!Object.keys(data).length) continue;
        const dbKey = { [primaryKey]: key };
        const existing = key === undefined ? null : await this.db.getRowByPrimaryKey(tableName, dbKey, connection, true);
        if (existing && Object.entries(data).every(([column, value]) => String(existing[column] ?? '') === String(value ?? ''))) continue;
        if (existing && keyed.has(key!) && lastSync && existing.updated_at && new Date(existing.updated_at) > lastSync
          && await this.keepDatabaseValue(connection, key!, data, existing)) continue;

        const before = await this.db.latestChangeId(connection);
        if (existing) {
          await this.db.updateRow(tableName, dbKey, data, connection);
          await this.db.markLatestRowChangeSynced(tableName, key, 'UPDATE', before, connection);
        } else {
          const missing = schema.columns.filter(column => !column.nullable && column.defaultValue === null
            && !column.extra.includes('auto_increment') && primaryKeyValue(data[column.name]) === undefined);
          if (missing.length) {
            logger.warn(`Skipping invalid row ${index + 2}: missing ${missing.map(column => column.name).join(', ')}`);
            continue;
          }
          const result = await this.db.insertRow(tableName, data, connection);
          await this.db.markLatestRowChangeSynced(tableName, key ?? result.insertId, 'INSERT', before, connection);
          if (key === undefined) {
            if (!result.insertId) throw new Error('MySQL did not generate a primary key');
            pending.push({ rowIndex: index, key: result.insertId, digest: rowDigest(row, primaryKey) });
            snapshot[index] = { ...row, [primaryKey]: result.insertId };
          }
        }
        if (mysqlSnapshot) {
          const appliedKey = primaryKeyValue(snapshot[index][primaryKey]);
          const applied = await this.db.getRowByPrimaryKey(tableName, { [primaryKey]: appliedKey }, connection);
          if (applied) mysqlSnapshot.set(appliedKey, applied);
        }
      }
      for (const key of removed) {
        const before = await this.db.latestChangeId(connection);
        await this.db.deleteRow(tableName, { [primaryKey]: key }, connection);
        await this.db.markLatestRowChangeSynced(tableName, key, 'DELETE', before, connection);
        mysqlSnapshot?.delete(key);
      }

      await saveCheckpoint(connection, id, 'sheets', snapshot, pending);
      if (mysqlSnapshot) await saveCheckpoint(connection, id, 'mysql', [...mysqlSnapshot.values()], outbound!.pending);
      await connection.query(
        'UPDATE _sync_state SET last_sheet_sync = NOW(6), last_sync_timestamp = NOW(6), error_message = NULL WHERE id = ?', [id]
      );
    });

    if (pending.length) {
      const latest = await this.sheets.readSheet(sheetId, range);
      if (JSON.stringify(latest.headers.map(String)) !== JSON.stringify(rawHeaders)) {
        throw new Error('Sheet columns changed while generated keys were pending');
      }
      const latestRows = this.sheets.parseDataFromSheets(latest.values, headers);
      await this.writeKeys(primaryKey, keyColumn, latestRows, pending);
      await saveCheckpoint(connection, id, 'sheets', snapshot);
    }
    this.io.to(`sync_${sheetId}`).emit('data_changed', {
      source: 'sheets', changeCount: changed.length + removed.length, timestamp: new Date()
    });
  }

  private async writeKeys(primaryKey: string, column: number, rows: SyncRow[], pending: KeyWrite[]): Promise<void> {
    const { sheetId, sheetName } = this.state;
    const existing = new Set(rows.map(row => primaryKeyValue(row[primaryKey])));
    const updates = [];
    for (const { rowIndex, key, digest } of pending) {
      if (existing.has(String(key))) continue;
      const row = rows[rowIndex];
      if (!row || primaryKeyValue(row[primaryKey]) !== undefined || rowDigest(row, primaryKey) !== digest) {
        throw new Error(`Sheet row ${rowIndex + 2} changed before its generated key could be written. Restore the row or set its key to ${key} to resume.`);
      }
      updates.push({
        range: GoogleSheetsService.buildRange(sheetName, `${columnLetter(column)}${rowIndex + 2}`),
        values: [[key]]
      });
    }
    if (updates.length) await this.sheets.updateCells(sheetId, updates, 'RAW');
  }

  private writableRow(row: SyncRow, schema: TableSchema, primaryKey: string): SyncRow {
    return Object.fromEntries(schema.columns
      .filter(({ name }) => !METADATA.has(name) && row[name] !== undefined
        && (name !== primaryKey || primaryKeyValue(row[name]) !== undefined))
      .map(({ name }) => [name, row[name] === '' ? null : row[name]]));
  }

  private async keepDatabaseValue(connection: PoolConnection, key: string, sheetRow: SyncRow, dbRow: SyncRow): Promise<boolean> {
    const { id, sheetId, conflictResolution } = this.state;
    const resolution = conflictResolution === 'manual' ? 'pending'
      : conflictResolution === 'db_priority' ? 'db_wins' : 'sheet_wins';
    await connection.query(
      `INSERT INTO _sync_conflicts
       (sync_state_id, row_identifier, conflict_type, sheet_data, db_data, sheet_timestamp, db_timestamp, resolution)
       VALUES (?, ?, 'concurrent_update', ?, ?, NOW(6), ?, ?)`,
      [id, key, JSON.stringify(sheetRow), JSON.stringify(dbRow), dbRow.updated_at, resolution]
    );
    if (resolution === 'pending') {
      this.io.to(`sync_${sheetId}`).emit('conflict_detected', { rowId: key, sheetData: sheetRow, dbData: dbRow });
    }
    return resolution !== 'sheet_wins';
  }
}
