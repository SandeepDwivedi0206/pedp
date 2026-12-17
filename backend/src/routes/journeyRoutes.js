const express = require('express');
const journeyController = require('../controllers/journeyController');
const { requireAdminToken, createManagementRateLimiter } = require('../middleware/adminAuth');

const router = express.Router();
const mgmtLimiter = createManagementRateLimiter();

router.get('/', journeyController.listJourneys);
router.post('/validate', journeyController.validateJourney);
router.post('/', mgmtLimiter, requireAdminToken, journeyController.createJourney);
router.get('/:id/versions', journeyController.listJourneyVersions);
router.post('/:id/versions', mgmtLimiter, requireAdminToken, journeyController.createJourneyVersion);
router.get('/:id', journeyController.getJourneyById);
router.put('/:id', mgmtLimiter, requireAdminToken, journeyController.createJourneyVersion);
router.delete('/:id', mgmtLimiter, requireAdminToken, journeyController.deleteJourney);

module.exports = router;
