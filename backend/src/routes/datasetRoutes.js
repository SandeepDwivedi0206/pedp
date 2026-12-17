const express = require('express');
const datasetController = require('../controllers/datasetController');
const { requireAdminToken, createManagementRateLimiter } = require('../middleware/adminAuth');

const router = express.Router();
const mgmtLimiter = createManagementRateLimiter();

router.get('/', datasetController.listDatasets);
router.post('/', mgmtLimiter, requireAdminToken, datasetController.createDataset);
router.get('/:id', datasetController.getDatasetById);
router.delete('/:id', mgmtLimiter, requireAdminToken, datasetController.deleteDataset);
router.post('/:id/validate', mgmtLimiter, requireAdminToken, datasetController.validateDataset);

module.exports = router;
