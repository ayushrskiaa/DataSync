# Google Sheets ↔ MySQL Sync - Backend

Production-grade bidirectional synchronization system between Google Sheets and MySQL database with real-time change detection, conflict resolution, and multiplayer support.

## Architecture

- **Node.js/TypeScript** - Type-safe backend
- **Express** - REST API server
- **Socket.io** - Real-time WebSocket communication
- **MySQL** - Primary database with triggers for change detection
- **Redis** - Legacy snapshot migration and existing application services
- **Google Sheets API v4** - Sheet operations
- **Bull Queue** - Async job processing

## Features

- ✅ Schema-agnostic table synchronization
- ✅ Real-time bidirectional sync
- ✅ Conflict resolution with vector clocks
- ✅ Multiplayer support with operational transforms
- ✅ MySQL triggers for instant change detection
- ✅ Automatic retry with exponential backoff
- ✅ Rate limiting compliance
- ✅ Comprehensive error handling
- ✅ Horizontal scalability

## Prerequisites

- Node.js 18+ and npm
- Docker and Docker Compose
- Google Cloud Project with Sheets API enabled
- Google OAuth 2.0 credentials

## Setup

### 1. Install Dependencies

```bash
cd Backend
npm install
```

### 2. Configure Environment

Copy `.env.example` to `.env` and fill in your credentials:

```bash
cp .env.example .env
```

Required environment variables:

```env
# Server
PORT=3001
NODE_ENV=development
FRONTEND_URL=http://localhost:3000

# MySQL
DB_HOST=localhost
DB_PORT=3307
DB_USER=superjoin_user
DB_PASSWORD=superjoin_pass
DB_NAME=superjoin_db

# Redis
REDIS_HOST=localhost
REDIS_PORT=6379

# Google OAuth
GOOGLE_CLIENT_ID=your-client-id.apps.googleusercontent.com
GOOGLE_CLIENT_SECRET=your-client-secret
GOOGLE_REDIRECT_URI=http://localhost:3001/api/auth/google/callback
GOOGLE_REFRESH_TOKEN=your-refresh-token

# Sync Configuration
SYNC_INTERVAL_MS=2000
BATCH_SIZE=100
MAX_RETRIES=3

# Logging
LOG_LEVEL=info
```

### 3. Get Google OAuth Credentials

1. Go to [Google Cloud Console](https://console.cloud.google.com/)
2. Create a new project or select existing
3. Enable **Google Sheets API**
4. Go to **Credentials** → **Create Credentials** → **OAuth 2.0 Client ID**
5. Application type: **Web application**
6. Authorized redirect URIs: `http://localhost:3001/api/auth/google/callback`
7. Download credentials and add to `.env`

### 4. Start Infrastructure

Start MySQL and Redis using Docker Compose:

```bash
docker-compose up -d
```

This will:
- Start MySQL on port 3306 with sync triggers
- Start Redis on port 6379
- Initialize database schema from `init.sql`

### 5. Run Backend Server

Development mode with hot reload:

```bash
npm run dev
```

Production mode:

```bash
npm run build
npm start
```

The server will start on `http://localhost:3001`

## API Endpoints

### Authentication

- `GET /api/auth/google` - Initiate Google OAuth flow
- `GET /api/auth/callback` - OAuth callback
- `GET /api/auth/status` - Check auth status
- `POST /api/auth/logout` - Logout

### Sync Configuration

- `POST /api/sync/configure` - Create new sync configuration
  ```json
  {
    "spreadsheetId": "1abc...",
    "sheetName": "Sheet1",
    "tableName": "users",
    "syncMode": "bidirectional"
  }
  ```

- `GET /api/sync/configurations` - List all sync configs
- `GET /api/sync/configurations/:id` - Get specific config
- `POST /api/sync/configurations/:id/start` - Start sync
- `POST /api/sync/configurations/:id/stop` - Stop sync
- `DELETE /api/sync/configurations/:id` - Delete config

### Table Operations

- `GET /api/tables` - List all MySQL tables
- `GET /api/tables/:name` - Get table schema
- `POST /api/tables` - Create new table
- `GET /api/tables/:name/data` - Get table data

### Sync Status

- `GET /api/sync/status/:id` - Get real-time sync status
- `GET /api/sync/conflicts/:id` - Get unresolved conflicts
- `POST /api/sync/conflicts/:id/resolve` - Resolve conflict

## WebSocket Events

Connect to `ws://localhost:3001` for real-time updates:

### Client → Server

- `subscribe:sync` - Subscribe to sync status
  ```json
  { "configId": "123" }
  ```

### Server → Client

- `sync:started` - Sync initiated
- `sync:progress` - Progress update
  ```json
  {
    "configId": "123",
    "progress": 75,
    "processed": 750,
    "total": 1000
  }
  ```
- `sync:completed` - Sync finished
- `sync:error` - Error occurred
- `conflict:detected` - Conflict needs resolution

## Database Schema

### Core Tables

**sync_configurations** - Sync settings
```sql
CREATE TABLE sync_configurations (
  id VARCHAR(36) PRIMARY KEY,
  spreadsheet_id VARCHAR(255) NOT NULL,
  sheet_name VARCHAR(255) NOT NULL,
  table_name VARCHAR(255) NOT NULL,
  sync_mode ENUM('bidirectional', 'sheets_to_mysql', 'mysql_to_sheets'),
  status ENUM('active', 'paused', 'error'),
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);
```

**sync_changelog** - Change tracking
```sql
CREATE TABLE sync_changelog (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  table_name VARCHAR(255) NOT NULL,
  operation ENUM('INSERT', 'UPDATE', 'DELETE'),
  row_id VARCHAR(255),
  old_data JSON,
  new_data JSON,
  timestamp TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  synced BOOLEAN DEFAULT FALSE,
  INDEX idx_synced (synced, timestamp)
);
```

**conflict_log** - Conflict tracking
```sql
CREATE TABLE conflict_log (
  id VARCHAR(36) PRIMARY KEY,
  config_id VARCHAR(36),
  row_identifier VARCHAR(255),
  sheets_data JSON,
  mysql_data JSON,
  sheets_timestamp BIGINT,
  mysql_timestamp BIGINT,
  resolved BOOLEAN DEFAULT FALSE,
  resolution_strategy VARCHAR(50),
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);
```

### MySQL Triggers

Automatically created for each synced table:

```sql
-- Example for 'users' table
CREATE TRIGGER users_after_insert
AFTER INSERT ON users FOR EACH ROW
BEGIN
  INSERT INTO sync_changelog (table_name, operation, row_id, new_data)
  VALUES ('users', 'INSERT', NEW.id, JSON_OBJECT(...));
END;
```

## Architecture Details

### Sync Flow

- **Sheets → MySQL** polls for edits and commits row changes, the sheet snapshot, and pending generated keys in one InnoDB transaction. A retry writes already-generated keys back to Sheets without inserting the rows into MySQL again.
- **MySQL → Sheets** combines trigger notifications with table polling. It persists a batch before writing to Sheets, locates rows by primary key on each attempt, and acknowledges the batch and changelog in MySQL after delivery.
- Both directions share a per-table MySQL advisory lock and prioritize replay of an unfinished batch. Redis snapshots from older deployments can seed the first MySQL checkpoint when available.

### Crash recovery and benchmark

The backend creates `_sync_checkpoints` on startup. Synced tables require InnoDB and a single-column primary key. Keep the primary key column in the sheet. If an unkeyed row moves or changes after MySQL commits its generated key, the worker reports the affected sheet row and assigned key. Restore the row to its original position or put the assigned key on the correct row to resume. Google Sheets is a separate system, so the database lock coordinates backend workers while spreadsheet editors can still change the sheet.

Run the verification script against a **local MySQL 8** instance with a test user that can create and drop temporary schemas and create triggers. The script creates its own database, terminates child worker processes at specific write boundaries, and uses a local file-backed Sheets stand-in. It uses the real backend workers and MySQL transactions.

```bash
cd Backend
DB_HOST=127.0.0.1 DB_PORT=3307 DB_USER="$DATASYNC_TEST_USER" DB_PASSWORD="$DATASYNC_TEST_PASSWORD" npm run verify:recovery
```

One local run with MySQL 8.0.46 recovered from **7 forced worker exits with 0 duplicate rows**, measured **94 ms p95 sync lag**, and replayed each pending operation within **25 ms** after worker exit.

The latency test runs 80 alternating updates in both directions, schedules one update per 100 ms (600 per minute), and polls every 40 ms between cycles. Lag is the time from the source write to observation at the destination. The reported recovery time measures replay after the terminated worker has exited. The numbers describe this local workload and omit Google API latency, rate limits, and production polling intervals.

## Testing

Run the test suite:

```bash
npm test
```

Load testing:

```bash
npm run test:load
```

## Monitoring

Logs are written to:
- Console (development)
- `logs/app.log` (production)
- `logs/error.log` (errors only)

Metrics exposed at `/metrics` (Prometheus format):
- Sync latency
- Conflict rate
- API throughput
- Error rate

## Troubleshooting

### "Google API rate limit exceeded"

- Increase `SYNC_POLL_INTERVAL` in `.env`
- Reduce `BATCH_SIZE`
- Implement request batching

### "MySQL connection pool exhausted"

- Increase pool size in `DatabaseManager.ts`
- Check for connection leaks
- Scale MySQL instance

### "Redis connection failed"

```bash
docker-compose restart redis
```

### "Sync stuck in 'processing'"

- Check worker processes: `pm2 list`
- Review logs: `tail -f logs/app.log`
- Restart sync: `POST /api/sync/configurations/:id/stop` then start

## Production Deployment

### Docker

Build and run:

```bash
docker build -t sheets-mysql-sync-backend .
docker run -p 3001:3001 --env-file .env sheets-mysql-sync-backend
```

### PM2

```bash
npm run build
pm2 start dist/index.js --name sync-backend -i max
```

### Environment Considerations

- Use managed MySQL (AWS RDS, Google Cloud SQL)
- Use managed Redis (ElastiCache, Redis Cloud)
- Set up SSL/TLS for all connections
- Enable Google Cloud Logging
- Configure auto-scaling policies
- Set up health checks (`/health` endpoint)

## Security

- OAuth tokens encrypted at rest
- SQL injection prevention via parameterized queries
- Rate limiting on all endpoints
- CORS configured for frontend origin only
- Input validation with Joi schemas
- Helmet.js security headers

## Contributing

1. Follow TypeScript strict mode
2. Add tests for new features
3. Update API documentation
4. Follow conventional commits

## License

MIT
