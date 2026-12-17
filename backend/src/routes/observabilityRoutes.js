const express = require('express');
const observabilityController = require('../controllers/observabilityController');
const { requireAdminToken, createManagementRateLimiter } = require('../middleware/adminAuth');

const router = express.Router();
const mgmtLimiter = createManagementRateLimiter();

// Capabilities & Operational Health
router.get('/capabilities', observabilityController.getCapabilities);
router.get('/health', observabilityController.getHealth);

// Provider Management
router.get('/providers', observabilityController.listProviders);
router.post('/providers', mgmtLimiter, requireAdminToken, observabilityController.createProvider);
router.get('/providers/:id', observabilityController.getProvider);
router.put('/providers/:id', mgmtLimiter, requireAdminToken, observabilityController.updateProvider);
router.delete('/providers/:id', mgmtLimiter, requireAdminToken, observabilityController.deleteProvider);
router.post('/providers/:id/health', mgmtLimiter, requireAdminToken, observabilityController.checkProviderHealth);

// Application & Environment Mappings
router.get('/mappings', observabilityController.listMappings);
router.post('/mappings', mgmtLimiter, requireAdminToken, observabilityController.createMapping);
router.put('/mappings/:id', mgmtLimiter, requireAdminToken, observabilityController.updateMapping);
router.delete('/mappings/:id', mgmtLimiter, requireAdminToken, observabilityController.deleteMapping);

// Run-Level Observability
router.get('/runs/:runId/metrics', observabilityController.getRunMetrics);
router.get('/runs/:runId/summary', observabilityController.getRunSummary);
router.get('/runs/:runId/traces', observabilityController.getRunTraces);
router.get('/runs/:runId/collection-status', observabilityController.getRunCollectionStatus);
router.post('/runs/:runId/collect', mgmtLimiter, requireAdminToken, observabilityController.collectForRun);

// Historical Application Observability
router.get('/applications/:applicationId/metrics', observabilityController.getApplicationMetrics);
router.get('/applications/:applicationId/summary', observabilityController.getApplicationSummary);

module.exports = router;
