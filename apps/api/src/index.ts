import 'dotenv/config';

import express from 'express';
import helmet from 'helmet';
import { prisma } from './lib/prisma.js';

const app = express();
const port = Number(process.env.PORT ?? 4000);

app.use(helmet());
app.use(express.json());

// API process health
app.get('/health', (_req, res) => {
  res.status(200).json({
    status: 'ok',
    service: 'pulsewatch-api',
    timestamp: new Date().toISOString(),
  });
});

// Database connectivity health
app.get('/health/db', async (_req, res) => {
  try {
    await prisma.$queryRaw`SELECT 1`;

    res.status(200).json({
      status: 'ok',
      database: 'connected',
      timestamp: new Date().toISOString(),
    });
  } catch (error) {
    console.error('Database health check failed:', error);

    res.status(503).json({
      status: 'error',
      database: 'disconnected',
    });
  }
});

app.listen(port, () => {
  console.log(`PulseWatch API listening on http://localhost:${port}`);
});