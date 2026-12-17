const express = require('express');
const claimController = require('../controllers/claimController');

const router = express.Router();

router.get('/', claimController.listClaims);
router.get('/:id', claimController.getClaimById);
router.post('/', claimController.createClaim);
router.put('/:id', claimController.updateClaim);

module.exports = router;
