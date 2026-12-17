const express = require('express');
const healthController = require('../controllers/healthController');
const claimRoutes = require('./claimRoutes');
const paymentRoutes = require('./paymentRoutes');
const reportRoutes = require('./reportRoutes');
const metricsRoutes = require('./metricsRoutes');
const testRoutes = require('./testRoutes');
const bottleneckRoutes = require('./bottleneckRoutes');
const appConfigRoutes = require('./appConfigRoutes');
const { bottleneckMiddleware } = require('../middleware/bottleneckMiddleware');

const router = express.Router();

// Health, telemetry, execution manager, target app registry, and admin controls are NEVER degraded
router.get('/health', healthController.getHealth);
router.use('/api/metrics', metricsRoutes);
router.use('/api/tests', testRoutes);
router.use('/api/apps', appConfigRoutes);
router.use('/api/admin', bottleneckRoutes);

// Billing domain APIs support controlled bottleneck simulation when enabled
router.use('/api/claims', bottleneckMiddleware, claimRoutes);
router.use('/api/payments', bottleneckMiddleware, paymentRoutes);
router.use('/api/reports', bottleneckMiddleware, reportRoutes);

module.exports = router;
