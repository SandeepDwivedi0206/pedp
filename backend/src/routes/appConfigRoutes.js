const express = require('express');
const appConfigController = require('../controllers/appConfigController');
const { requireAdminToken, createManagementRateLimiter } = require('../middleware/adminAuth');

const router = express.Router();
const mgmtLimiter = createManagementRateLimiter();

router.get('/', appConfigController.listApps);
router.post('/', mgmtLimiter, requireAdminToken, appConfigController.createApp);
router.put('/:appId', mgmtLimiter, requireAdminToken, appConfigController.updateApp);
router.post('/:appId/environments', mgmtLimiter, requireAdminToken, appConfigController.createEnvironment);
router.delete('/:appId', mgmtLimiter, requireAdminToken, appConfigController.deleteApp);
router.post('/:appId/test-connection', mgmtLimiter, requireAdminToken, appConfigController.testConnection);

module.exports = router;
