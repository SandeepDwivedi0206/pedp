const express = require('express');
const workloadController = require('../controllers/workloadController');
const { requireAdminToken, createManagementRateLimiter } = require('../middleware/adminAuth');

const router = express.Router();
const mgmtLimiter = createManagementRateLimiter();

router.get('/', workloadController.listWorkloads);
router.post('/validate', workloadController.validateWorkload);
router.post('/preview', workloadController.previewExecution);
router.post('/', mgmtLimiter, requireAdminToken, workloadController.createWorkload);
router.get('/:id', workloadController.getWorkloadById);
router.put('/:id', mgmtLimiter, requireAdminToken, workloadController.createWorkloadVersion);
router.get('/:id/versions', workloadController.listWorkloadVersions);
router.post('/:id/versions', mgmtLimiter, requireAdminToken, workloadController.createWorkloadVersion);
router.delete('/:id', mgmtLimiter, requireAdminToken, workloadController.deleteWorkload);

module.exports = router;
