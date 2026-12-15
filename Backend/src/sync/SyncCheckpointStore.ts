import { createHash } from 'node:crypto';
import { PoolConnection, RowDataPacket } from 'mysql2/promise';
import { DatabaseManager } from '../database/DatabaseManager';
import { SyncState } from '../types';

export type SyncRow = Record<string, any>;
type Direction = 'sheets' | 'mysql';

const CREATE_CHECKPOINTS = `
  CREATE TABLE IF NOT EXISTS _sync_checkpoints (
    sync_state_id INT NOT NULL,
    direction ENUM('sheets', 'mysql') NOT NULL,
    snapshot JSON NOT NULL,
    pending JSON NOT NULL,
    PRIMARY KEY (sync_state_id, direction),
    FOREIGN KEY (sync_state_id) REFERENCES _sync_state(id) ON DELETE CASCADE
  ) ENGINE=InnoDB
`;

export async function initializeCheckpoints(db: DatabaseManager): Promise<void> {
  await db.getPool().query(CREATE_CHECKPOINTS);
}

export async function readCheckpoint<T>(connection: PoolConnection, id: number, direction: Direction) {
  const [rows] = await connection.query<RowDataPacket[]>(
    'SELECT snapshot, pending FROM _sync_checkpoints WHERE sync_state_id = ? AND direction = ?',
    [id, direction]
  );
  if (!rows.length) return null;
  return {
    snapshot: decodeJSON<SyncRow[]>(rows[0].snapshot),
    pending: decodeJSON<T>(rows[0].pending)
  };
}

export function decodeJSON<T>(value: T | string): T {
  return typeof value === 'string' ? JSON.parse(value) : value;
}

export async function saveCheckpoint(
  connection: PoolConnection, id: number, direction: Direction, snapshot: SyncRow[], pending: object | null = []
): Promise<void> {
  const values = [JSON.stringify(snapshot), JSON.stringify(pending)];
  await connection.query(
    `INSERT INTO _sync_checkpoints (sync_state_id, direction, snapshot, pending)
     VALUES (?, ?, ?, ?) ON DUPLICATE KEY UPDATE snapshot = ?, pending = ?`,
    [id, direction, ...values, ...values]
  );
}

export async function withSyncLock(
  db: DatabaseManager, state: SyncState, work: (connection: PoolConnection) => Promise<void>
): Promise<void> {
  const connection = await db.getConnection();
  let lock: string | undefined;
  try {
    // Match the database and table across all workers (including separate app processes).
    const [rows] = await connection.query<RowDataPacket[]>(
      `SELECT SHA2(CONCAT(DATABASE(), ':', LOWER(?)), 256) AS lock_name`, [state.tableName]
    );
    const lockName = rows[0].lock_name as string;
    const [result] = await connection.query<RowDataPacket[]>('SELECT GET_LOCK(?, 0) AS acquired', [lockName]);
    if (Number(result[0].acquired) !== 1) return;
    lock = lockName;
    const [active] = await connection.query<RowDataPacket[]>(
      "SELECT id FROM _sync_state WHERE id = ? AND status = 'active'", [state.id]
    );
    if (active.length) await work(connection);
  } finally {
    try {
      if (lock) await connection.query('SELECT RELEASE_LOCK(?)', [lock]);
      connection.release();
    } catch (error) {
      connection.destroy();
      throw error;
    }
  }
}

export async function inTransaction(connection: PoolConnection, work: () => Promise<void>): Promise<void> {
  await connection.beginTransaction();
  try {
    await work();
    await connection.commit();
  } catch (error) {
    await connection.rollback();
    throw error;
  }
}

export function columnLetter(column: number): string {
  let letter = '';
  for (let index = column + 1; index > 0; index = Math.floor((index - 1) / 26)) {
    letter = String.fromCharCode(65 + (index - 1) % 26) + letter;
  }
  return letter;
}

export function primaryKeyValue(value: unknown): string | undefined {
  return value === null || value === undefined || value === '' ? undefined : String(value);
}

export function rowDigest(row: SyncRow, primaryKey: string): string {
  const cells = Object.keys(row).filter(key => key !== primaryKey && row[key] != null && row[key] !== '');
  return createHash('sha256').update(JSON.stringify(cells.sort().map(key => [key, row[key]]))).digest('hex');
}
