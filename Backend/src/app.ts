import express, { Application } from 'express';
import cors from 'cors';
import type { DatabaseManager } from './database/DatabaseManager';
import type { RedisClient } from './services/RedisClient';
import type { SyncOrchestrator } from './sync/SyncOrchestrator';
import authRoutes from './routes/auth.routes';
import syncRoutes from './routes/sync.routes';
import tableRoutes from './routes/table.routes';
import { errorHandler } from './middleware/errorHandler';
import { logger } from './utils/logger';

export function createApp(
  dbManager: DatabaseManager,
  redisClient: Pick<RedisClient, 'isConnected'>,
  syncOrchestrator: SyncOrchestrator
): Application {
  const app = express();

  app.use(cors());
  app.use(express.json());
  app.use(express.urlencoded({ extended: true }));
  app.use((req, _res, next) => {
    logger.info(`${req.method} ${req.path}`, {
      ip: req.ip,
      userAgent: req.get('user-agent')
    });
    next();
  });

  app.get('/health', (_req, res) => {
    res.json({
      status: 'healthy',
      timestamp: new Date().toISOString(),
      uptime: process.uptime(),
      database: dbManager.isConnected() ? 'connected' : 'disconnected',
      redis: redisClient.isConnected() ? 'connected' : 'disconnected'
    });
  });

  app.use('/api/sync', syncRoutes(syncOrchestrator));
  app.use('/api/tables', tableRoutes(dbManager));
  app.use('/api/auth', authRoutes);
  app.use(errorHandler);

  return app;
}
