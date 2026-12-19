export interface SyncConfig {
  sheetId: string;
  sheetName: string;
  tableName: string;
  conflictResolution: 'last_write_wins' | 'manual' | 'sheet_priority' | 'db_priority';
}

export interface SyncState {
  id: number;
  sheetId: string;
  sheetName: string;
  tableName: string;
  lastSyncTimestamp: Date | null;
  lastSheetSync: string | null;
  status: 'active' | 'paused' | 'error';
  errorMessage: string | null;
  conflictResolution: string;
  createdAt: Date;
  updatedAt: Date;
}

export interface TableSchema {
  tableName: string;
  columns: ColumnDefinition[];
  primaryKey: string[];
}

export interface ColumnDefinition {
  name: string;
  type: string;
  nullable: boolean;
  defaultValue: any;
  key: string;
  extra: string;
}

export interface SheetData {
  values: any[][];
  headers: string[];
}

export interface SheetRowChange {
  row: any;
  rowIndex: number;
}

export interface ChangeDetectionResult {
  added: SheetRowChange[];
  updated: SheetRowChange[];
  deleted: any[];
}
