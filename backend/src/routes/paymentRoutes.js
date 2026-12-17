const express = require('express');
const paymentController = require('../controllers/paymentController');

const router = express.Router();

router.get('/', paymentController.listPayments);
router.post('/', paymentController.createPayment);

module.exports = router;
