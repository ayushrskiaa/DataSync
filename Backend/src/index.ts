import './config/env';
import { createServer, type Server as HttpServer } from 'node:http';
import { createApp } from './app';
import { Server as SocketServer } from 'socket.io';
import { logger } from './utils/logger';
import { DatabaseManager } from './database/DatabaseManager';
import { RedisClient } from './services/RedisClient';
import { SyncOrchestrator } from './sync/SyncOrchestrator';
import { setupWebSocket } from './websocket/socketHandler';

const PORT = process.env.PORT || 3001;

class DataSyncServer {
  private readonly dbManager = DatabaseManager.getInstance();
  private readonly redisClient = RedisClient.getInstance();
  private readonly httpServer: HttpServer;
  private readonly io: SocketServer;
  private readonly syncOrchestrator: SyncOrchestrator;

  constructor() {
    this.io = new SocketServer({
      cors: {
        origin: process.env.FRONTEND_URL || 'http://localhost:3000',
        methods: ['GET', 'POST']
      }
    });
    this.syncOrchestrator = new SyncOrchestrator(this.dbManager, this.redisClient, this.io);
    this.httpServer = createServer(createApp(this.dbManager, this.redisClient, this.syncOrchestrator));
    this.io.attach(this.httpServer);
  }

  async initialize(): Promise<void> {
    try {
      logger.info('Initializing application...');

      await this.dbManager.connect();
      logger.info('Database connected');

      await this.redisClient.connect();
      logger.info('Redis connected');

      setupWebSocket(this.io, this.syncOrchestrator);

      await this.syncOrchestrator.initialize();
      logger.info('Sync orchestrator initialized');
    } catch (error) {
      logger.error('Failed to initialize application', error);
      throw error;
    }
  }

  async start(): Promise<void> {
    await this.initialize();

    this.httpServer.listen(PORT, () => {
      logger.info(`Server running on port ${PORT}`);
      logger.info(`Environment: ${process.env.NODE_ENV || 'development'}`);
    });

    // Graceful shutdown
    process.on('SIGTERM', () => this.shutdown());
    process.on('SIGINT', () => this.shutdown());
  }

  private async shutdown(): Promise<void> {
    logger.info('Shutting down gracefully...');

    try {
      // Stop accepting new connections
      this.httpServer.close();

      // Stop sync orchestrator
      await this.syncOrchestrator.stop();

      // Close database connections
      await this.dbManager.disconnect();

      // Close Redis connection
      await this.redisClient.disconnect();

      logger.info('Shutdown complete');
      process.exit(0);
    } catch (error) {
      logger.error('Error during shutdown', error);
      process.exit(1);
    }
  }
}

// Start application
const server = new DataSyncServer();
server.start().catch((error) => {
  console.error('❌ FATAL ERROR - Application failed to start');
  console.error('Error message:', error.message);
  console.error('Stack trace:', error.stack);
  logger.error('Failed to start application', error);
  process.exit(1);
});
