import { DatabaseManager } from '../database/DatabaseManager';
import { RedisClient } from '../services/RedisClient';
import { GoogleSheetsService } from '../services/GoogleSheetsService';
import { Server as SocketServer } from 'socket.io';
import { logger } from '../utils/logger';
import { SyncConfig, SyncState } from '../types';
import { MySQLToSheetsWorker } from './MySQLToSheetsWorker';
import { SheetsToMySQLWorker } from './SheetsToMySQLWorker';
import { ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import { initializeCheckpoints, inTransaction, saveCheckpoint } from './SyncCheckpointStore';

interface ActiveSync {
  timer: NodeJS.Timeout;
  run: () => Promise<void>;
  drain: () => Promise<void>;
}

export class SyncOrchestrator {
  private dbManager: DatabaseManager;
  private redisClient: RedisClient;
  private googleSheets: GoogleSheetsService;
  private io: SocketServer;
  private activeWorkers = new Map<string, ActiveSync>();
  private running: boolean = false;

  constructor(dbManager: DatabaseManager, redisClient: RedisClient, io: SocketServer) {
    this.dbManager = dbManager;
    this.redisClient = redisClient;
    this.googleSheets = new GoogleSheetsService();
    this.io = io;
  }

  async initialize(): Promise<void> {
    try {
      if (this.running) {
        logger.warn('Sync Orchestrator already running, skipping initialize');
        return;
      }
      logger.info('Initializing Sync Orchestrator...');
      
      // Load all active sync configurations
      await initializeCheckpoints(this.dbManager);
      const activeSyncs = await this.getActiveSyncs();
      
      for (const sync of activeSyncs) {
        await this.startSyncWorkers(sync);
      }

      logger.info(`Sync Orchestrator initialized with ${activeSyncs.length} active syncs`);
      this.running = true;
    } catch (error) {
      logger.error('Failed to initialize Sync Orchestrator', error);
      throw error;
    }
  }

  async stop(): Promise<void> {
    if (!this.running) {
      logger.warn('Sync Orchestrator is not running, skip stop');
      return;
    }
    // Stop all workers
    for (const [sheetId, workers] of this.activeWorkers.entries()) {
      clearInterval(workers.timer);
      await workers.drain();
      logger.info(`Stopped workers for sheet: ${sheetId}`);
    }
    
    this.activeWorkers.clear();
    this.running = false;
    logger.info('Sync Orchestrator stopped');
  }

  async configureSync(config: SyncConfig): Promise<SyncState> {
    try {
      const requestedSheetName = (config.sheetName || 'Sheet1').trim();

      // Validate sheet access and capture canonical sheet title
      const canonicalSheetName = await this.googleSheets.verifySheetExists(
        config.sheetId,
        requestedSheetName
      );

      // Check if sync already exists
      const existing = await this.getSyncState(config.sheetId);
      if (existing) {
        throw new Error(`Sync already configured for sheet: ${config.sheetId}`);
      }

      // Check if table exists, if not create it from sheet headers
      const tables = await this.dbManager.listTables();
      if (!tables.includes(config.tableName)) {
        logger.info(`Table ${config.tableName} does not exist, creating from sheet headers...`);
        
        // Read sheet headers directly using Google Sheets API
        const range = GoogleSheetsService.buildRange(canonicalSheetName, 'A1:ZZ1');
        const response = await this.googleSheets.readSheet(config.sheetId, range);
        
        // The readSheet method extracts headers, so check the headers field
        if (!response || !response.headers || response.headers.length === 0) {
          throw new Error('Sheet is empty or has no headers. Please add column headers in the first row.');
        }

        const headers = response.headers.filter((h: any) => h && h.toString().trim() !== '');
        if (headers.length === 0) {
          throw new Error('No valid headers found in sheet. Please add column names in the first row.');
        }

        // Create table from headers
        await this.dbManager.createTableFromHeaders(config.tableName, headers);
      }

      // Create sync state in database
      const connection = await this.dbManager.getConnection();
      try {
        await inTransaction(connection, async () => {
          const [result] = await connection.query<ResultSetHeader>(
            `INSERT INTO _sync_state (sheet_id, sheet_name, table_name, conflict_resolution, status)
             VALUES (?, ?, ?, ?, 'active')`,
            [config.sheetId, canonicalSheetName, config.tableName, config.conflictResolution]
          );
          await saveCheckpoint(connection, result.insertId, 'sheets', [], null);
        });
      } finally {
        connection.release();
      }

      // Create change tracking triggers (optional - fails on free tier DBs)
      try {
        await this.dbManager.createChangeTrackingTriggers(config.tableName);
      } catch (error: any) {
        // Triggers are nice-to-have but not required - we can use polling instead
        if (error.code === 'ER_BINLOG_CREATE_ROUTINE_NEED_SUPER' || error.errno === 1419) {
          logger.warn(`Could not create triggers for ${config.tableName} - will use polling for change detection`);
        } else {
          // For other errors, log but continue (don't fail sync creation)
          logger.warn(`Trigger creation warning for ${config.tableName}:`, error.message);
        }
      }

      // Get the created sync state
      const syncState = await this.getSyncState(config.sheetId);
      if (!syncState) {
        throw new Error('Failed to create sync state');
      }

      // Start sync workers
      await this.startSyncWorkers(syncState);

      logger.info(`Configured sync for sheet ${config.sheetId} ↔ table ${config.tableName}`);
      
      // Notify via WebSocket
      this.io.emit('sync_configured', syncState);

      return syncState;
    } catch (error) {
      logger.error('Failed to configure sync', error);
      throw error;
    }
  }

  private async startSyncWorkers(syncState: SyncState): Promise<void> {
    if (this.activeWorkers.has(syncState.sheetId)) {
      logger.warn(`Workers already running for sheet: ${syncState.sheetId}`);
      return;
    }

    try {
      // Try to ensure triggers exist, but don't fail if we can't create them
      try {
        await this.dbManager.ensureChangeTrackingTriggers(syncState.tableName);
      } catch (triggerError) {
        logger.warn(`Could not ensure triggers for ${syncState.tableName}, continuing without them`);
      }

      // Create workers
      const mysqlWorker = new MySQLToSheetsWorker(
        syncState,
        this.dbManager,
        this.googleSheets,
        this.redisClient,
        this.io
      );

      const sheetsWorker = new SheetsToMySQLWorker(
        syncState,
        this.dbManager,
        this.googleSheets,
        this.redisClient,
        this.io
      );

      let inFlight: Promise<void> | undefined;
      const run = () => {
        if (!inFlight) {
          inFlight = this.runWorkers(syncState, sheetsWorker, mysqlWorker)
            .finally(() => { inFlight = undefined; });
        }
        return inFlight;
      };
      const timer = setInterval(() => {
        void run().catch(error => logger.error(`Sync failed for sheet ${syncState.sheetId}`, error));
      }, Number(process.env.SYNC_INTERVAL_MS || '2000'));
      this.activeWorkers.set(syncState.sheetId, {
        timer, run, drain: async () => { await inFlight?.catch(() => undefined); }
      });
      
      logger.info(`Started sync workers for sheet: ${syncState.sheetId}`);
    } catch (error) {
      logger.error(`Failed to start workers for sheet: ${syncState.sheetId}`, error);
      throw error;
    }
  }

  async pauseSync(sheetId: string): Promise<void> {
    const workers = this.activeWorkers.get(sheetId);
    if (workers) {
      clearInterval(workers.timer);
      this.activeWorkers.delete(sheetId);
      await workers.drain();
    }

    await this.dbManager.getPool().query(
      `UPDATE _sync_state SET status = 'paused' WHERE sheet_id = ?`,
      [sheetId]
    );

    this.io.emit('sync_paused', { sheetId });
    logger.info(`Paused sync for sheet: ${sheetId}`);
  }

  async resumeSync(sheetId: string): Promise<void> {
    const syncState = await this.getSyncState(sheetId);
    if (!syncState) {
      throw new Error(`Sync not found for sheet: ${sheetId}`);
    }

    await this.dbManager.getPool().query(
      `UPDATE _sync_state SET status = 'active' WHERE sheet_id = ?`,
      [sheetId]
    );

    await this.startSyncWorkers(syncState);
    
    this.io.emit('sync_resumed', { sheetId });
    logger.info(`Resumed sync for sheet: ${sheetId}`);
  }

  async deleteSyncConfiguration(sheetId: string): Promise<void> {
    // Stop workers
    const workers = this.activeWorkers.get(sheetId);
    if (workers) {
      clearInterval(workers.timer);
      this.activeWorkers.delete(sheetId);
      await workers.drain();
    }

    // Get sync state to drop triggers
    const syncState = await this.getSyncState(sheetId);
    if (syncState) {
      await this.dbManager.dropChangeTrackingTriggers(syncState.tableName);
    }

    // Delete from database
    await this.dbManager.getPool().query(
      `DELETE FROM _sync_state WHERE sheet_id = ?`,
      [sheetId]
    );

    this.io.emit('sync_deleted', { sheetId });
    logger.info(`Deleted sync configuration for sheet: ${sheetId}`);
  }

  async getSyncState(sheetId: string): Promise<SyncState | null> {
    const [rows] = await this.dbManager.getPool().query<RowDataPacket[]>(
      `SELECT * FROM _sync_state WHERE sheet_id = ? LIMIT 1`,
      [sheetId]
    );

    if (rows.length === 0) return null;

    const row = rows[0];
    return {
      id: row.id,
      sheetId: row.sheet_id,
      sheetName: row.sheet_name,
      tableName: row.table_name,
      lastSyncTimestamp: row.last_sync_timestamp,
      lastSheetSync: row.last_sheet_sync,
      status: row.status,
      errorMessage: row.error_message,
      conflictResolution: row.conflict_resolution,
      createdAt: row.created_at,
      updatedAt: row.updated_at
    };
  }

  async getActiveSyncs(): Promise<SyncState[]> {
    const [rows] = await this.dbManager.getPool().query<RowDataPacket[]>(
      `SELECT * FROM _sync_state WHERE status = 'active'`
    );

    return rows.map(row => ({
      id: row.id,
      sheetId: row.sheet_id,
      sheetName: row.sheet_name,
      tableName: row.table_name,
      lastSyncTimestamp: row.last_sync_timestamp,
      lastSheetSync: row.last_sheet_sync,
      status: row.status,
      errorMessage: row.error_message,
      conflictResolution: row.conflict_resolution,
      createdAt: row.created_at,
      updatedAt: row.updated_at
    }));
  }

  async getAllSyncs(): Promise<SyncState[]> {
    const [rows] = await this.dbManager.getPool().query<RowDataPacket[]>(
      `SELECT * FROM _sync_state ORDER BY created_at DESC`
    );

    return rows.map(row => ({
      id: row.id,
      sheetId: row.sheet_id,
      sheetName: row.sheet_name,
      tableName: row.table_name,
      lastSyncTimestamp: row.last_sync_timestamp,
      lastSheetSync: row.last_sheet_sync,
      status: row.status,
      errorMessage: row.error_message,
      conflictResolution: row.conflict_resolution,
      createdAt: row.created_at,
      updatedAt: row.updated_at
    }));
  }

  async getConflicts(sheetId: string): Promise<RowDataPacket[]> {
    const syncState = await this.getSyncState(sheetId);
    if (!syncState) {
      throw new Error(`Sync configuration not found for sheet: ${sheetId}`);
    }

    const [rows] = await this.dbManager.getPool().query<RowDataPacket[]>(
      `SELECT * FROM _sync_conflicts WHERE sync_state_id = ? ORDER BY created_at DESC`,
      [syncState.id]
    );

    return rows;
  }

  async resolveConflict(
    conflictId: number,
    resolution: string,
    resolvedData?: Record<string, unknown>,
    resolvedBy: string = 'manual'
  ): Promise<void> {
    const allowedResolutions = new Set(['sheet_wins', 'db_wins', 'merged', 'manual']);
    if (!allowedResolutions.has(resolution)) {
      throw new Error(`Unsupported conflict resolution value: ${resolution}`);
    }

    const [result] = await this.dbManager.getPool().query<ResultSetHeader>(
      `UPDATE _sync_conflicts 
         SET resolution = ?,
             resolved_data = ?,
             resolved_at = NOW(6),
             resolved_by = ?
       WHERE id = ?`,
      [
        resolution,
        resolvedData ? JSON.stringify(resolvedData) : null,
        resolvedBy,
        conflictId
      ]
    );

    if (result.affectedRows === 0) {
      throw new Error(`Conflict ${conflictId} not found`);
    }
  }

  private async runWorkers(state: SyncState, inbound: SheetsToMySQLWorker, outbound: MySQLToSheetsWorker): Promise<void> {
    try {
      await inbound.syncNow();
      await outbound.syncNow();
      await this.dbManager.getPool().query(
        "UPDATE _sync_state SET error_message = NULL WHERE id = ? AND status = 'active' AND error_message IS NOT NULL",
        [state.id]
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      await this.dbManager.getPool().query(
        "UPDATE _sync_state SET error_message = ? WHERE id = ? AND status = 'active'",
        [message, state.id]
      );
      this.io.to(`sync_${state.sheetId}`).emit('sync_error', { error: message });
      throw error;
    }
  }

  async triggerManualSync(sheetId: string): Promise<void> {
    const workers = this.activeWorkers.get(sheetId);
    if (!workers) {
      throw new Error(`No active workers for sheet: ${sheetId}`);
    }

    // Trigger both directions
    await workers.run();

    logger.info(`Manual sync triggered for sheet: ${sheetId}`);
  }

  getGoogleSheetsService(): GoogleSheetsService {
    return this.googleSheets;
  }
}
