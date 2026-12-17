const paymentService = require('../services/paymentService');
const {
  validateListPaymentsQuery,
  validateCreatePaymentBody,
} = require('../validators/paymentValidator');

async function listPayments(req, res, next) {
  try {
    const filters = validateListPaymentsQuery(req.query);
    const result = await paymentService.listPayments(filters);
    res.status(200).json(result);
  } catch (err) {
    next(err);
  }
}

async function createPayment(req, res, next) {
  try {
    const payload = validateCreatePaymentBody(req.body);
    const result = await paymentService.createPayment(payload);
    res.status(201).json({
      data: result.payment,
      claimSummary: result.claimSummary,
    });
  } catch (err) {
    next(err);
  }
}

module.exports = {
  listPayments,
  createPayment,
};
