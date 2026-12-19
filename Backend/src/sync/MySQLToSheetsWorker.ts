import { PoolConnection } from 'mysql2/promise';
import { Server as SocketServer } from 'socket.io';
import { DatabaseManager } from '../database/DatabaseManager';
import { GoogleSheetsService } from '../services/GoogleSheetsService';
import { RedisClient } from '../services/RedisClient';
import { SyncState } from '../types';
import {
  columnLetter, inTransaction, primaryKeyValue, readCheckpoint, saveCheckpoint, SyncRow, withSyncLock
} from './SyncCheckpointStore';

const EXCLUDED_COLUMNS = new Set(['created_at', 'updated_at']);

export interface MySQLBatch {
  changes: Array<{ key: string; row: SyncRow | null }>;
  changeIds: number[];
}

const EMPTY_BATCH: MySQLBatch = { changes: [], changeIds: [] };

export class MySQLToSheetsWorker {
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
    const inbound = await readCheckpoint<unknown[] | null>(connection, id, 'sheets');
    const checkpoint = await readCheckpoint<MySQLBatch>(connection, id, 'mysql');
    if (inbound && (inbound.pending === null || inbound.pending.length)) return;

    const schema = await this.db.getTableSchema(tableName, connection);
    const primaryKey = schema.primaryKey[0];
    if (schema.primaryKey.length !== 1) throw new Error('Sync requires one primary key column');
    const columns = schema.columns.filter(({ name }) => !EXCLUDED_COLUMNS.has(name) || name === primaryKey).map(({ name }) => name);
    const range = GoogleSheetsService.buildRange(sheetName, 'A:ZZ');
    const sheet = await this.sheets.readSheet(sheetId, range);
    if (!inbound && sheet.headers.length) return;

    let batch = checkpoint?.pending ?? EMPTY_BATCH;
    let snapshot = checkpoint?.snapshot;
    if (!batch.changes.length) {
      const dbRows = await this.db.getTableData(tableName, undefined, connection) as SyncRow[];
      const previous = snapshot ?? await this.redis.getCache<SyncRow[]>(`mysql_snapshot_${sheetId}`)
        ?? (sheet.headers.length ? dbRows : []);
      const oldRows = new Map(previous.map(row => [String(row[primaryKey]), row]));
      const current = new Map(dbRows.map(row => [String(row[primaryKey]), row]));
      const changes = await this.db.getUnsyncedChanges(tableName, Number(process.env.BATCH_SIZE || '100'), connection);
      const keys = new Set<string>(changes.map(change => String(change.row_id)));
      for (const [key, row] of current) {
        if (JSON.stringify(row) !== JSON.stringify(oldRows.get(key))) keys.add(key);
      }
      for (const key of oldRows.keys()) if (!current.has(key)) keys.add(key);
      snapshot = dbRows;
      batch = { changes: [...keys].map(key => ({ key, row: current.get(key) ?? null })), changeIds: changes.map(change => change.id) };
      if (!batch.changes.length && checkpoint) return;
      await saveCheckpoint(connection, id, 'mysql', snapshot, batch);
      if (!batch.changes.length) return;
    }

    const headers = sheet.headers.length ? sheet.headers.map(String) : columns;
    if (!sheet.headers.length) {
      await this.sheets.updateCells(sheetId, [{ range: GoogleSheetsService.buildRange(sheetName, 'A1'), values: [headers] }], 'RAW');
    }
    const mappedHeaders = headers.map(header => columns.includes(header) ? header
      : columns.find(column => column.toLowerCase() === header.replace(/[^a-zA-Z0-9_]/g, '_').toLowerCase()) ?? header);
    const keyColumn = mappedHeaders.indexOf(primaryKey);
    if (keyColumn === -1) throw new Error(`Missing primary key column "${primaryKey}" in ${sheetName}`);

    const indexes = new Map<string, number>();
    sheet.values.forEach((row, index) => {
      const key = primaryKeyValue(row[keyColumn]);
      if (key === undefined) return;
      if (indexes.has(key)) throw new Error(`Duplicate primary key "${key}" in ${sheetName}`);
      indexes.set(key, index);
    });

    const updates = [];
    const inserts: any[][] = [];
    const deletions: number[] = [];
    const applied = new Map<string, SyncRow | null>();

    for (const { key, row } of batch.changes) {
      const index = indexes.get(key);
      if (!row) {
        if (index !== undefined) deletions.push(index + 1);
        applied.set(key, null);
        continue;
      }
      const values = this.sheets.formatDataForSheets([row], mappedHeaders)[0];
      if (index === undefined) inserts.push(values);
      const nextValues = index === undefined ? values : [...sheet.values[index]];
      for (const [column, name] of mappedHeaders.entries()) {
        if (index === undefined || !columns.includes(name) || (nextValues[column] ?? '') === values[column]) continue;
        nextValues[column] = values[column];
        updates.push({
          range: GoogleSheetsService.buildRange(sheetName, `${columnLetter(column)}${index + 2}`),
          values: [[values[column]]]
        });
      }
      const [parsed] = this.sheets.parseDataFromSheets([nextValues], mappedHeaders);
      // Trailing blank cells are omitted by the Sheets values API.
      applied.set(key, Object.fromEntries(Object.entries(parsed).map(([field, value]) => [field, value ?? null])));
    }

    if (updates.length) await this.sheets.updateCells(sheetId, updates, 'RAW');
    if (inserts.length) await this.sheets.appendRows(sheetId, sheetName, inserts, 'RAW');
    if (deletions.length) {
      const tabId = await this.sheets.getSheetIdByName(sheetId, sheetName);
      for (const index of deletions.sort((left, right) => right - left)) {
        await this.sheets.deleteRows(sheetId, tabId, index, index + 1);
      }
    }

    const baseline = (inbound?.snapshot ?? []).filter(row => !applied.has(String(row[primaryKey])));
    for (const row of applied.values()) if (row) baseline.push(row);
    await inTransaction(connection, async () => {
      await saveCheckpoint(connection, id, 'sheets', baseline);
      await saveCheckpoint(connection, id, 'mysql', snapshot!, EMPTY_BATCH);
      await this.db.markChangesSynced(batch.changeIds, connection);
      await connection.query('UPDATE _sync_state SET last_sync_timestamp = NOW(6), error_message = NULL WHERE id = ?', [id]);
    });
    this.io.to(`sync_${sheetId}`).emit('data_changed', {
      source: 'mysql', changeCount: batch.changes.length, timestamp: new Date()
    });
  }
}
