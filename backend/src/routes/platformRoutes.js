const express = require('express');
const platformController = require('../controllers/platformController');
const { requireAdminToken, createManagementRateLimiter } = require('../middleware/adminAuth');

const router = express.Router();
const mgmtLimiter = createManagementRateLimiter();

router.get('/queue', platformController.getQueueStatus);
router.get('/sla-profiles', platformController.listSlaProfiles);
router.post('/sla-profiles', mgmtLimiter, requireAdminToken, platformController.createSlaProfile);
router.get('/baselines', platformController.listBaselines);
router.post('/baselines', mgmtLimiter, requireAdminToken, platformController.promoteBaseline);
router.get('/audit', mgmtLimiter, requireAdminToken, platformController.getAuditEvents);
router.post('/retention/run', mgmtLimiter, requireAdminToken, platformController.triggerRetention);
router.get('/migrations', mgmtLimiter, requireAdminToken, platformController.getMigrationsInfo);

module.exports = router;
