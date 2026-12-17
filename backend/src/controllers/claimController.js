const claimService = require('../services/claimService');
const {
  validateListClaimsQuery,
  validateCreateClaimBody,
  validateUpdateClaimBody,
} = require('../validators/claimValidator');

async function listClaims(req, res, next) {
  try {
    const filters = validateListClaimsQuery(req.query);
    const result = await claimService.listClaims(filters);
    res.status(200).json(result);
  } catch (err) {
    next(err);
  }
}

async function getClaimById(req, res, next) {
  try {
    const claim = await claimService.getClaimById(req.params.id);
    res.status(200).json({ data: claim });
  } catch (err) {
    next(err);
  }
}

async function createClaim(req, res, next) {
  try {
    const payload = validateCreateClaimBody(req.body);
    const created = await claimService.createClaim(payload);
    res.status(201).json({ data: created });
  } catch (err) {
    next(err);
  }
}

async function updateClaim(req, res, next) {
  try {
    const updates = validateUpdateClaimBody(req.body);
    const updated = await claimService.updateClaim(req.params.id, updates);
    res.status(200).json({ data: updated });
  } catch (err) {
    next(err);
  }
}

module.exports = {
  listClaims,
  getClaimById,
  createClaim,
  updateClaim,
};
