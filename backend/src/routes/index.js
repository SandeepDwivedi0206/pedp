const express = require('express');
const healthController = require('../controllers/healthController');
const claimRoutes = require('./claimRoutes');
const paymentRoutes = require('./paymentRoutes');
const reportRoutes = require('./reportRoutes');
const metricsRoutes = require('./metricsRoutes');
const testRoutes = require('./testRoutes');
const bottleneckRoutes = require('./bottleneckRoutes');
const appConfigRoutes = require('./appConfigRoutes');
const platformRoutes = require('./platformRoutes');
const workloadRoutes = require('./workloadRoutes');
const journeyRoutes = require('./journeyRoutes');
const datasetRoutes = require('./datasetRoutes');
const observabilityRoutes = require('./observabilityRoutes');
const intelligenceRoutes = require('./intelligenceRoutes');
const { bottleneckMiddleware } = require('../middleware/bottleneckMiddleware');

const router = express.Router();

// Health, telemetry, execution manager, target app registry, workload contracts, platform governance, observability, and admin controls are NEVER degraded
router.get('/health', healthController.getHealth);
router.use('/api/metrics', metricsRoutes);
router.use('/api/tests', testRoutes);
router.use('/api/apps', appConfigRoutes);
router.use('/api/workloads', workloadRoutes);
router.use('/api/journeys', journeyRoutes);
router.use('/api/datasets', datasetRoutes);
router.use('/api/observability', observabilityRoutes);
router.use('/api/intelligence', intelligenceRoutes);
router.use('/api/platform', platformRoutes);
router.use('/api/admin', bottleneckRoutes);

// Billing domain APIs support controlled bottleneck simulation when enabled
router.use('/api/claims', bottleneckMiddleware, claimRoutes);
router.use('/api/payments', bottleneckMiddleware, paymentRoutes);
router.use('/api/reports', bottleneckMiddleware, reportRoutes);

module.exports = router;
