const config = require('../config/env');
const db = require('../db/pool');

async function getHealth(req, res) {
  const dbHealth = await db.checkHealth();
  const mem = process.memoryUsage();
  const healthy = dbHealth.status === 'up';

  res.status(healthy ? 200 : 503).json({
    status: healthy ? 'ok' : 'degraded',
    service: 'pedp-billing-api',
    version: config.appVersion,
    environment: config.nodeEnv,
    timestamp: new Date().toISOString(),
    uptimeSeconds: Number(process.uptime().toFixed(2)),
    database: dbHealth,
    memory: {
      rssMb: Number((mem.rss / (1024 * 1024)).toFixed(2)),
      heapUsedMb: Number((mem.heapUsed / (1024 * 1024)).toFixed(2)),
      heapTotalMb: Number((mem.heapTotal / (1024 * 1024)).toFixed(2)),
    },
  });
}

module.exports = {
  getHealth,
};
