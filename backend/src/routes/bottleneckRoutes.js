const express = require('express');
const bottleneckController = require('../controllers/bottleneckController');
const { requireAdminToken, createManagementRateLimiter } = require('../middleware/adminAuth');

const router = express.Router();
const mgmtLimiter = createManagementRateLimiter();

// Read-only status endpoints (safe for dashboard polling)
router.get('/bottlenecks', bottleneckController.getBottlenecks);
router.get('/optimizations', bottleneckController.getOptimizationStatus);

// Protected mutation endpoints (require X-PEDP-Admin-Token + rate limit + demo-env guard)
router.put('/bottlenecks', mgmtLimiter, requireAdminToken, bottleneckController.updateBottlenecks);
router.post('/bottlenecks/reset', mgmtLimiter, requireAdminToken, bottleneckController.resetBottlenecks);
router.post('/optimizations/indexes', mgmtLimiter, requireAdminToken, bottleneckController.toggleDatabaseIndexes);
router.post('/optimizations/cache', mgmtLimiter, requireAdminToken, bottleneckController.toggleReportCache);

module.exports = router;
