const reportService = require('../services/reportService');
const { reportCache } = require('../services/cacheService');
const { validateFinancialReportQuery } = require('../validators/paymentValidator');

async function getFinancialReport(req, res, next) {
  try {
    const filters = validateFinancialReportQuery(req.query);
    const cacheKey = `pedp:report:financial:${filters.fromDate || 'all'}:${filters.toDate || 'all'}:${filters.funderId || 'all'}`;

    if (reportCache.enabled) {
      const cached = await reportCache.get(cacheKey);
      if (cached) {
        res.setHeader('X-PEDP-Cache', 'HIT');
        return res.status(200).json({ data: cached, cached: true });
      }
      const report = await reportService.getFinancialReport(filters);
      await reportCache.set(cacheKey, report);
      res.setHeader('X-PEDP-Cache', 'MISS');
      return res.status(200).json({ data: report, cached: false });
    }

    const report = await reportService.getFinancialReport(filters);
    res.setHeader('X-PEDP-Cache', 'BYPASS');
    return res.status(200).json({ data: report, cached: false });
  } catch (err) {
    return next(err);
  }
}

module.exports = {
  getFinancialReport,
};
