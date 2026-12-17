const bottleneckService = require('../services/bottleneckService');
const { tagActiveSpan } = require('../monitoring/tracer');

/**
 * Applies active controlled bottleneck simulations ONLY to Billing API routes.
 * Never attached to /health, /api/metrics, /api/tests, or /api/admin.
 */
async function bottleneckMiddleware(req, res, next) {
  try {
    const current = bottleneckService.getState();
    if (current.activeCount === 0) {
      return next();
    }

    res.setHeader('X-PEDP-Active-Simulations', current.activeSimulations.join(','));
    tagActiveSpan({
      'pedp.bottleneck_active': true,
      'pedp.bottlenecks': current.activeSimulations.join(','),
    });

    // 1. Controlled Error Injection
    const injectedError = bottleneckService.checkErrorInjection();
    if (injectedError) {
      res.setHeader('X-PEDP-Simulated-Error', 'true');
      return res.status(injectedError.statusCode).json({
        error: 'SimulatedBottleneckError',
        simulated: true,
        message: `Controlled error injection triggered (${injectedError.errorRatePct}% configured rate)`,
        statusCode: injectedError.statusCode,
      });
    }

    // 2. Database Connection Contention (non-blocking pool pressure)
    bottleneckService.triggerDbPoolContention();

    // 3. Artificial API Latency
    await bottleneckService.applyArtificialLatency();

    // 4. Slow Database Query (real PostgreSQL pg_sleep visible in APM & DB metrics)
    await bottleneckService.applySlowDbQuery();

    // 5. CPU-Intensive Processing
    bottleneckService.applyCpuBurn();

    return next();
  } catch (err) {
    return next(err);
  }
}

module.exports = {
  bottleneckMiddleware,
};
