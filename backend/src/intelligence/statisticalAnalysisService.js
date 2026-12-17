/**
 * PEDP P6 — Deterministic Statistical Analysis Service
 *
 * Provides mathematically sound, reproducible statistical functions with strict
 * guards against null/missing values, zero-division, sparse samples, and
 * false statistical significance claims.
 */

const { STATISTICAL_FLOORS } = require('./intelligencePolicy');

function toFinite(val) {
  if (val === null || val === undefined || val === '') return null;
  const n = Number(val);
  return Number.isFinite(n) ? n : null;
}

function round(val, digits = 3) {
  const n = toFinite(val);
  return n === null ? null : Number(n.toFixed(digits));
}

function cleanNumbers(values = []) {
  return (Array.isArray(values) ? values : []).map(toFinite).filter((v) => v !== null);
}

function mean(values = []) {
  const nums = cleanNumbers(values);
  if (nums.length === 0) return null;
  return nums.reduce((acc, v) => acc + v, 0) / nums.length;
}

function median(values = []) {
  const nums = cleanNumbers(values).sort((a, b) => a - b);
  if (nums.length === 0) return null;
  const mid = Math.floor(nums.length / 2);
  return nums.length % 2 === 1 ? nums[mid] : (nums[mid - 1] + nums[mid]) / 2;
}

function percentile(values = [], p = 95) {
  const nums = cleanNumbers(values).sort((a, b) => a - b);
  if (nums.length === 0) return null;
  if (nums.length === 1) return nums[0];
  const rank = (Math.max(0, Math.min(100, p)) / 100) * (nums.length - 1);
  const low = Math.floor(rank);
  const high = Math.ceil(rank);
  const weight = rank - low;
  return nums[low] * (1 - weight) + nums[high] * weight;
}

function stdDev(values = [], { sample = true } = {}) {
  const nums = cleanNumbers(values);
  const minLen = sample ? 2 : 1;
  if (nums.length < minLen) return null;
  const avg = mean(nums);
  const variance = nums.reduce((sum, v) => sum + (v - avg) ** 2, 0) / (sample ? nums.length - 1 : nums.length);
  return Math.sqrt(Math.max(0, variance));
}

function computeMAD(values = []) {
  const nums = cleanNumbers(values);
  if (nums.length < 3) return { median: median(nums), mad: null, sampleCount: nums.length };
  const med = median(nums);
  const absDevs = nums.map((v) => Math.abs(v - med));
  const mad = median(absDevs);
  return { median: round(med), mad: round(mad), sampleCount: nums.length };
}

/**
 * Iglewicz & Hoaglin Modified Z-Score robust outlier detection.
 * Safely handles null entries, sparse arrays, and MAD === 0 (zero spread).
 */
function detectMadOutliers(values = [], { threshold = STATISTICAL_FLOORS.madOutlierThreshold, minSamples = STATISTICAL_FLOORS.minBucketsForAnomaly, direction = 'high' } = {}) {
  const raw = Array.isArray(values) ? values.map(toFinite) : [];
  const validCount = raw.filter((v) => v !== null).length;
  if (validCount < minSamples) {
    return {
      algorithm: 'mad-modified-zscore-v1',
      evaluated: false,
      reason: `Insufficient samples (${validCount} < ${minSamples})`,
      median: median(raw),
      mad: null,
      outliers: [],
    };
  }
  const { median: med, mad } = computeMAD(raw);
  if (mad === null || mad === 0) {
    return {
      algorithm: 'mad-modified-zscore-v1',
      evaluated: true,
      reason: 'Zero MAD spread (constant or near-constant series); no statistical outliers',
      median: med,
      mad: 0,
      outliers: [],
    };
  }

  const outliers = [];
  raw.forEach((v, index) => {
    if (v === null) return;
    const modZ = (0.6745 * (v - med)) / mad;
    const flagged =
      direction === 'high'
        ? modZ > threshold
        : direction === 'low'
          ? modZ < -threshold
          : Math.abs(modZ) > threshold;
    if (flagged) {
      outliers.push({
        index,
        value: round(v),
        median: med,
        mad,
        modifiedZ: round(modZ, 2),
      });
    }
  });

  return {
    algorithm: 'mad-modified-zscore-v1',
    evaluated: true,
    reason: null,
    median: med,
    mad,
    outliers,
  };
}

/**
 * Moving average and rolling standard-deviation band detector.
 */
function detectMovingAverageDeviations(values = [], { windowSize = 3, sigmaThreshold = STATISTICAL_FLOORS.zScoreOutlierThreshold, minSamples = STATISTICAL_FLOORS.minBucketsForAnomaly } = {}) {
  const raw = Array.isArray(values) ? values.map(toFinite) : [];
  const validCount = raw.filter((v) => v !== null).length;
  if (validCount < Math.max(minSamples, windowSize + 1)) {
    return {
      algorithm: 'rolling-ma-stddev-v1',
      evaluated: false,
      reason: `Insufficient samples (${validCount}) for windowSize=${windowSize}`,
      deviations: [],
    };
  }

  const deviations = [];
  for (let i = windowSize; i < raw.length; i += 1) {
    if (raw[i] === null) continue;
    const win = raw.slice(Math.max(0, i - windowSize), i).filter((v) => v !== null);
    if (win.length < Math.min(2, windowSize)) continue;
    const avg = mean(win);
    const sd = stdDev(win, { sample: true });
    if (sd === null || sd === 0) continue;
    const z = (raw[i] - avg) / sd;
    if (Math.abs(z) >= sigmaThreshold) {
      deviations.push({
        index: i,
        value: round(raw[i]),
        rollingMean: round(avg),
        rollingStdDev: round(sd),
        zScore: round(z, 2),
        direction: z > 0 ? 'spike' : 'drop',
      });
    }
  }

  return {
    algorithm: 'rolling-ma-stddev-v1',
    evaluated: true,
    reason: null,
    deviations,
  };
}

/**
 * Deterministic split-window mean-shift change-point detector.
 * Identifies the point maximizing standardized shift between pre- and post-segments.
 */
function detectChangePoint(values = [], { minSegmentSize = 2, minRelativeShiftPct = 25, minEffectZ = 1.8 } = {}) {
  const indexed = (Array.isArray(values) ? values : [])
    .map((v, index) => ({ index, value: toFinite(v) }))
    .filter((p) => p.value !== null);

  if (indexed.length < Math.max(STATISTICAL_FLOORS.minBucketsForChangePoint, minSegmentSize * 2)) {
    return {
      algorithm: 'split-window-changepoint-v1',
      evaluated: false,
      detected: false,
      reason: `Insufficient samples (${indexed.length}) for change-point analysis`,
    };
  }

  let best = null;
  for (let split = minSegmentSize; split <= indexed.length - minSegmentSize; split += 1) {
    const before = indexed.slice(0, split).map((p) => p.value);
    const after = indexed.slice(split).map((p) => p.value);
    const beforeMean = mean(before);
    const afterMean = mean(after);
    const beforeSd = stdDev(before, { sample: true }) ?? 0;
    const afterSd = stdDev(after, { sample: true }) ?? 0;
    const pooledSd = Math.sqrt((beforeSd ** 2 + afterSd ** 2) / 2);
    const absShift = afterMean - beforeMean;
    const relShiftPct = beforeMean > 0 ? (absShift / beforeMean) * 100 : null;
    const effectZ = pooledSd > 0 ? Math.abs(absShift) / pooledSd : (Math.abs(absShift) > 0 && Math.abs(relShiftPct || 0) >= minRelativeShiftPct ? minEffectZ + 0.5 : 0);

    if (!best || effectZ > best.effectZ) {
      best = {
        originalIndex: indexed[split].index,
        splitPosition: split,
        beforeMean: round(beforeMean),
        afterMean: round(afterMean),
        absoluteShift: round(absShift),
        relativeShiftPct: round(relShiftPct, 2),
        effectZ: round(effectZ, 2),
        direction: absShift >= 0 ? 'increase' : 'decrease',
      };
    }
  }

  const detected =
    Boolean(best) &&
    best.effectZ >= minEffectZ &&
    (best.relativeShiftPct === null ? Math.abs(best.absoluteShift) > 0 : Math.abs(best.relativeShiftPct) >= minRelativeShiftPct);

  return {
    algorithm: 'split-window-changepoint-v1',
    evaluated: true,
    detected,
    changePoint: detected ? best : null,
    reason: detected ? null : 'No statistically notable shift detected across series',
  };
}

/**
 * Ordinary least-squares linear trend (used for endurance memory growth & drift).
 */
function computeLinearTrend(points = []) {
  // points: [{ x, y }] where x is numeric (e.g. seconds offset or index)
  const valid = (Array.isArray(points) ? points : [])
    .map((p, idx) => ({
      x: toFinite(p?.x) ?? idx,
      y: toFinite(p?.y ?? p),
    }))
    .filter((p) => p.y !== null);

  if (valid.length < STATISTICAL_FLOORS.minBucketsForMemoryTrend) {
    return {
      algorithm: 'ols-linear-trend-v1',
      evaluated: false,
      sampleCount: valid.length,
      reason: `Insufficient points (${valid.length} < ${STATISTICAL_FLOORS.minBucketsForMemoryTrend})`,
    };
  }

  const n = valid.length;
  const meanX = valid.reduce((s, p) => s + p.x, 0) / n;
  const meanY = valid.reduce((s, p) => s + p.y, 0) / n;
  let num = 0;
  let denX = 0;
  let denY = 0;
  for (const p of valid) {
    const dx = p.x - meanX;
    const dy = p.y - meanY;
    num += dx * dy;
    denX += dx * dx;
    denY += dy * dy;
  }

  if (denX === 0) {
    return {
      algorithm: 'ols-linear-trend-v1',
      evaluated: false,
      sampleCount: n,
      reason: 'Zero variance on time axis',
    };
  }

  const slope = num / denX;
  const intercept = meanY - slope * meanX;
  const rSquared = denY > 0 ? (num * num) / (denX * denY) : 0;

  const split = Math.max(1, Math.floor(n * 0.25));
  const earlyAvg = mean(valid.slice(0, split).map((p) => p.y));
  const lateAvg = mean(valid.slice(-split).map((p) => p.y));
  const growthPct = earlyAvg > 0 ? ((lateAvg - earlyAvg) / earlyAvg) * 100 : null;

  return {
    algorithm: 'ols-linear-trend-v1',
    evaluated: true,
    sampleCount: n,
    slopePerUnitX: round(slope, 5),
    intercept: round(intercept, 3),
    rSquared: round(rSquared, 4),
    earlyAvg: round(earlyAvg, 2),
    lateAvg: round(lateAvg, 2),
    growthPct: round(growthPct, 2),
  };
}

/**
 * Normal-distribution two-tailed p-value approximation (Abramowitz & Stegun 7.1.26)
 * used strictly as a large-df (df > 1000) fallback.
 */
function twoTailedPValueFromZ(z) {
  const absZ = Math.abs(z);
  if (!Number.isFinite(absZ)) return null;
  const t = 1 / (1 + 0.2316419 * absZ);
  const d = 0.3989422804014327 * Math.exp((-absZ * absZ) / 2);
  const pOneTail =
    d * t * (0.31938153 + t * (-0.356563782 + t * (1.781477937 + t * (-1.821255978 + t * 1.330274429))));
  return Math.max(0, Math.min(1, 2 * pOneTail));
}

/**
 * Lanczos approximation for ln(Gamma(z)) for z > 0.
 */
function logGamma(z) {
  const g = 7;
  const p = [
    0.99999999999980993,
    676.5203681218851,
    -1259.1392167224028,
    771.32342877765313,
    -176.61502916214059,
    12.507343278686905,
    -0.13857109526572012,
    9.9843695780195716e-6,
    1.5056327351493116e-7,
  ];
  if (z < 0.5) {
    return Math.log(Math.PI / Math.sin(Math.PI * z)) - logGamma(1 - z);
  }
  const zm1 = z - 1;
  let x = p[0];
  for (let i = 1; i < g + 2; i += 1) {
    x += p[i] / (zm1 + i);
  }
  const t = zm1 + g + 0.5;
  return 0.5 * Math.log(2 * Math.PI) + (zm1 + 0.5) * Math.log(t) - t + Math.log(x);
}

/**
 * Lentz's continued fraction for regularized incomplete beta function I_x(a, b).
 */
function betacf(a, b, x) {
  const MAXIT = 200;
  const EPS = 3e-12;
  const FPMIN = 1e-30;
  const qab = a + b;
  const qap = a + 1;
  const qam = a - 1;
  let c = 1;
  let d = 1 - (qab * x) / qap;
  if (Math.abs(d) < FPMIN) d = FPMIN;
  d = 1 / d;
  let h = d;
  for (let m = 1; m <= MAXIT; m += 1) {
    const m2 = 2 * m;
    let aa = (m * (b - m) * x) / ((qam + m2) * (a + m2));
    d = 1 + aa * d;
    if (Math.abs(d) < FPMIN) d = FPMIN;
    c = 1 + aa / c;
    if (Math.abs(c) < FPMIN) c = FPMIN;
    d = 1 / d;
    h *= d * c;
    aa = (-(a + m) * (qab + m) * x) / ((a + m2) * (qap + m2));
    d = 1 + aa * d;
    if (Math.abs(d) < FPMIN) d = FPMIN;
    c = 1 + aa / c;
    if (Math.abs(c) < FPMIN) c = FPMIN;
    d = 1 / d;
    const del = d * c;
    h *= del;
    if (Math.abs(del - 1) < EPS) break;
  }
  return h;
}

function regularizedIncompleteBeta(x, a, b) {
  if (x <= 0) return 0;
  if (x >= 1) return 1;
  const bt = Math.exp(logGamma(a + b) - logGamma(a) - logGamma(b) + a * Math.log(x) + b * Math.log(1 - x));
  if (x < (a + 1) / (a + b + 2)) {
    return (bt * betacf(a, b, x)) / a;
  }
  return 1 - (bt * betacf(b, a, 1 - x)) / b;
}

/**
 * Exact Student's t-distribution two-tailed p-value using regularized incomplete beta I_x(df/2, 1/2).
 * Prevents small-sample overconfidence inherent in normal z-approximations.
 */
function twoTailedPValueFromT(tStat, df) {
  const absT = Math.abs(tStat);
  if (!Number.isFinite(absT) || !Number.isFinite(df) || df <= 0) return null;
  if (absT === 0) return 1;
  if (df > 1000) return twoTailedPValueFromZ(absT);
  const x = df / (df + absT * absT);
  const p = regularizedIncompleteBeta(x, df / 2, 0.5);
  return Math.max(0, Math.min(1, p));
}

/**
 * Computes sample lag-1 autocorrelation rho_1 for ordered time-bucketed measurements.
 * Detects violation of the i.i.d. independence assumption in consecutive performance buckets.
 */
function computeLag1Autocorrelation(values = []) {
  const nums = cleanNumbers(values);
  if (nums.length < 4) return null;
  const avg = mean(nums);
  let num = 0;
  let den = 0;
  for (let i = 0; i < nums.length; i += 1) {
    const d = nums[i] - avg;
    den += d * d;
    if (i > 0) {
      num += (nums[i] - avg) * (nums[i - 1] - avg);
    }
  }
  if (den === 0) return 0;
  return round(Math.max(-0.99, Math.min(0.99, num / den)), 4);
}

/**
 * Bartlett / Bretherton AR(1) effective sample size adjustment for positive autocorrelation.
 * Never inflates effective sample size above observed n (for negative or null rho_1, returns n).
 */
function computeEffectiveSampleSize(n, lag1Autocorrelation) {
  if (!Number.isFinite(n) || n <= 0) return 0;
  if (lag1Autocorrelation === null || lag1Autocorrelation === undefined || lag1Autocorrelation <= 0) {
    return n;
  }
  const rho = Math.min(0.95, lag1Autocorrelation);
  const nEff = n * ((1 - rho) / (1 + rho));
  return round(Math.max(1, Math.min(n, nEff)), 2);
}

/**
 * Compares two metric series using an autocorrelation-aware Welch's two-sample t-test
 * with Welch-Satterthwaite degrees of freedom and Student's t-distribution p-value.
 *
 * Explicitly guards against:
 *   - i.i.d. violations in consecutive time-bucketed measurements (lag-1 autocorrelation adjustment)
 *   - small-sample overconfidence (Student's t + effective sample size floor n_eff >= 4)
 *   - sparse samples / missing values
 *   - single-outlier distortion (MAD outlier check + median comparison)
 */
function compareTwoSamples({
  baselineValue,
  currentValue,
  baselineSamples = [],
  currentSamples = [],
  baselineCount = null,
  currentCount = null,
  higherIsWorse = true,
} = {}) {
  const bVal = toFinite(baselineValue);
  const cVal = toFinite(currentValue);
  if (bVal === null || cVal === null) {
    return {
      comparable: false,
      baselineValue: bVal,
      currentValue: cVal,
      absoluteDelta: null,
      percentageDelta: null,
      statisticalSignificance: 'unavailable',
      confidenceLevel: 'unavailable',
      pValue: null,
      tStatistic: null,
      degreesOfFreedom: null,
      effectSize: null,
      sampleSizeBaseline: baselineCount ?? baselineSamples.length,
      sampleSizeCurrent: currentCount ?? currentSamples.length,
      autocorrelationDetected: false,
      outlierContaminated: false,
      testMethod: 'none',
      limitation: 'Baseline or current metric is unavailable',
    };
  }

  const absDelta = round(cVal - bVal, 3);
  const pctDelta = bVal !== 0 ? round(((cVal - bVal) / Math.abs(bVal)) * 100, 2) : null;
  const direction =
    absDelta === 0
      ? 'unchanged'
      : higherIsWorse
        ? (absDelta > 0 ? 'degraded' : 'improved')
        : (absDelta < 0 ? 'degraded' : 'improved');

  const rawBaselineCount = Array.isArray(baselineSamples) ? baselineSamples.length : 0;
  const rawCurrentCount = Array.isArray(currentSamples) ? currentSamples.length : 0;
  const bSeries = cleanNumbers(baselineSamples);
  const cSeries = cleanNumbers(currentSamples);
  const n1 = bSeries.length;
  const n2 = cSeries.length;
  const missingValuesDropped = (rawBaselineCount - n1) + (rawCurrentCount - n2);

  const totalRequestsOk =
    (baselineCount ?? 0) >= STATISTICAL_FLOORS.minSamplesForSignificance &&
    (currentCount ?? 0) >= STATISTICAL_FLOORS.minSamplesForSignificance;

  // If time-series buckets exist for both runs (n >= 4 each), run autocorrelation-adjusted Welch's t-test
  if (n1 >= 4 && n2 >= 4) {
    const m1 = mean(bSeries);
    const m2 = mean(cSeries);
    const med1 = median(bSeries);
    const med2 = median(cSeries);
    const medianShiftPct = med1 !== null && med1 !== 0 ? round(((med2 - med1) / Math.abs(med1)) * 100, 2) : null;

    const s1 = stdDev(bSeries, { sample: true }) ?? 0;
    const s2 = stdDev(cSeries, { sample: true }) ?? 0;

    // 1. Evaluate i.i.d. independence via lag-1 autocorrelation & compute effective sample sizes
    const rho1 = computeLag1Autocorrelation(bSeries);
    const rho2 = computeLag1Autocorrelation(cSeries);
    const autocorrelationDetected = (rho1 !== null && rho1 > 0.3) || (rho2 !== null && rho2 > 0.3);
    const nEff1 = autocorrelationDetected ? computeEffectiveSampleSize(n1, rho1) : n1;
    const nEff2 = autocorrelationDetected ? computeEffectiveSampleSize(n2, rho2) : n2;

    // 2. Check outlier contamination via robust MAD detector
    const bOutliers = detectMadOutliers(bSeries, { direction: 'both' });
    const cOutliers = detectMadOutliers(cSeries, { direction: 'both' });
    const outlierCount = (bOutliers.outliers?.length || 0) + (cOutliers.outliers?.length || 0);
    const outlierContaminated = outlierCount > 0;
    // Detect outlier-driven mean illusion: mean shifts strongly (>20%) while median barely moves (<5%)
    const meanShiftPct = m1 !== 0 ? Math.abs(((m2 - m1) / Math.abs(m1)) * 100) : 0;
    const outlierDrivenIllusion =
      outlierContaminated && meanShiftPct >= 20 && medianShiftPct !== null && Math.abs(medianShiftPct) < 5;

    const caveats = [];
    if (missingValuesDropped > 0) {
      caveats.push(`Dropped ${missingValuesDropped} missing/non-finite bucket value(s) before testing.`);
    }
    if (autocorrelationDetected) {
      caveats.push(
        `Positive lag-1 autocorrelation detected (baseline rho1=${rho1 ?? 'n/a'}, current rho1=${rho2 ?? 'n/a'}); effective independent bucket counts reduced from (${n1}, ${n2}) to (${nEff1}, ${nEff2}).`
      );
    }
    if (outlierDrivenIllusion) {
      caveats.push(
        `Detected ${outlierCount} MAD outlier(s) driving mean shift (${round(meanShiftPct, 1)}%) while median shift is only ${medianShiftPct}%; Welch mean test is unreliable under heavy outlier contamination.`
      );
    } else if (outlierContaminated) {
      caveats.push(`Detected ${outlierCount} outlier bucket(s) via MAD; interpret mean difference alongside robust median shift (${medianShiftPct ?? 'n/a'}%).`);
    }
    if (!totalRequestsOk) {
      caveats.push(
        `Total request sample count is below minimum significance floor (${STATISTICAL_FLOORS.minSamplesForSignificance}).`
      );
    }

    // Refuse to claim significance if autocorrelation collapses effective sample size below 4
    if (nEff1 < 4 || nEff2 < 4) {
      return {
        comparable: true,
        baselineValue: round(bVal, 3),
        currentValue: round(cVal, 3),
        absoluteDelta: absDelta,
        percentageDelta: pctDelta,
        direction,
        statisticalSignificance: 'inconclusive_autocorrelated',
        confidenceLevel: 'low',
        pValue: null,
        tStatistic: null,
        degreesOfFreedom: null,
        effectSize: null,
        sampleSizeBaseline: baselineCount ?? n1,
        sampleSizeCurrent: currentCount ?? n2,
        seriesBucketsBaseline: n1,
        seriesBucketsCurrent: n2,
        effectiveSampleSizeBaseline: nEff1,
        effectiveSampleSizeCurrent: nEff2,
        lag1AutocorrelationBaseline: rho1,
        lag1AutocorrelationCurrent: rho2,
        autocorrelationDetected,
        outlierContaminated,
        medianShiftPct,
        testMethod: 'welch_t_autocorrelation_adjusted',
        limitation: caveats.join(' ') + ' Effective independent sample size is < 4; statistical significance cannot be claimed.',
      };
    }

    const v1 = (s1 * s1) / nEff1;
    const v2 = (s2 * s2) / nEff2;
    const se = Math.sqrt(v1 + v2);
    const pooledSd = Math.sqrt(((n1 - 1) * s1 * s1 + (n2 - 1) * s2 * s2) / Math.max(1, n1 + n2 - 2));
    const cohensD = pooledSd > 0 ? (m2 - m1) / pooledSd : null;

    if (se > 0) {
      const tStat = (m2 - m1) / se;
      const dfDenom =
        (v1 * v1) / Math.max(1, nEff1 - 1) +
        (v2 * v2) / Math.max(1, nEff2 - 1);
      const df = dfDenom > 0 ? ((v1 + v2) ** 2) / dfDenom : Math.max(1, Math.min(nEff1, nEff2) - 1);
      const pValue = round(twoTailedPValueFromT(tStat, df), 4);
      const rawSignificant = pValue !== null && pValue < 0.05;

      // Never claim statistical significance if shift is an outlier-driven mean illusion
      const isSignificant = rawSignificant && !outlierDrivenIllusion;
      const lowDf = df < 6;
      if (lowDf) {
        caveats.push(`Low Welch-Satterthwaite degrees of freedom (df=${round(df, 2)}); statistical confidence capped.`);
      }

      let confidenceLevel = 'low';
      if (isSignificant) {
        if (totalRequestsOk && !autocorrelationDetected && !outlierContaminated && !lowDf) {
          confidenceLevel = 'high';
        } else if (totalRequestsOk && (!autocorrelationDetected || !lowDf)) {
          confidenceLevel = 'medium';
        } else {
          confidenceLevel = 'low';
        }
      }

      return {
        comparable: true,
        baselineValue: round(bVal, 3),
        currentValue: round(cVal, 3),
        absoluteDelta: absDelta,
        percentageDelta: pctDelta,
        direction,
        statisticalSignificance: outlierDrivenIllusion
          ? 'inconclusive_outlier_dominated'
          : isSignificant
            ? 'statistically_significant'
            : 'not_statistically_significant',
        confidenceLevel,
        pValue,
        tStatistic: round(tStat, 3),
        degreesOfFreedom: round(df, 2),
        effectSize: round(cohensD, 3),
        sampleSizeBaseline: baselineCount ?? n1,
        sampleSizeCurrent: currentCount ?? n2,
        seriesBucketsBaseline: n1,
        seriesBucketsCurrent: n2,
        effectiveSampleSizeBaseline: nEff1,
        effectiveSampleSizeCurrent: nEff2,
        lag1AutocorrelationBaseline: rho1,
        lag1AutocorrelationCurrent: rho2,
        autocorrelationDetected,
        outlierContaminated,
        medianShiftPct,
        testMethod: autocorrelationDetected ? 'welch_t_autocorrelation_adjusted' : 'welch_t_satterthwaite',
        limitation: caveats.length > 0 ? caveats.join(' ') : null,
      };
    }

    // Zero variance in both series (e.g. completely constant series)
    return {
      comparable: true,
      baselineValue: round(bVal, 3),
      currentValue: round(cVal, 3),
      absoluteDelta: absDelta,
      percentageDelta: pctDelta,
      direction,
      statisticalSignificance: 'zero_variance_series',
      confidenceLevel: 'low',
      pValue: null,
      tStatistic: null,
      degreesOfFreedom: null,
      effectSize: null,
      sampleSizeBaseline: baselineCount ?? n1,
      sampleSizeCurrent: currentCount ?? n2,
      seriesBucketsBaseline: n1,
      seriesBucketsCurrent: n2,
      effectiveSampleSizeBaseline: nEff1,
      effectiveSampleSizeCurrent: nEff2,
      lag1AutocorrelationBaseline: rho1,
      lag1AutocorrelationCurrent: rho2,
      autocorrelationDetected,
      outlierContaminated,
      medianShiftPct,
      testMethod: 'welch_t_satterthwaite',
      limitation: 'Zero within-series variance across time buckets; Welch t-statistic is undefined.',
    };
  }

  // Fallback: only aggregate summaries exist (no raw distribution or sparse buckets)
  const sampleLimited = !totalRequestsOk;
  return {
    comparable: true,
    baselineValue: round(bVal, 3),
    currentValue: round(cVal, 3),
    absoluteDelta: absDelta,
    percentageDelta: pctDelta,
    direction,
    statisticalSignificance: sampleLimited ? 'insufficient_sample_size' : 'aggregate_only_no_distribution_test',
    confidenceLevel: sampleLimited ? 'low' : 'medium',
    pValue: null,
    tStatistic: null,
    degreesOfFreedom: null,
    effectSize: null,
    sampleSizeBaseline: baselineCount ?? n1,
    sampleSizeCurrent: currentCount ?? n2,
    seriesBucketsBaseline: n1,
    seriesBucketsCurrent: n2,
    autocorrelationDetected: false,
    outlierContaminated: false,
    testMethod: 'aggregate_delta_only',
    limitation: sampleLimited
      ? `Sample size below minimum floor (${STATISTICAL_FLOORS.minSamplesForSignificance}); difference cannot be treated as a statistically proven regression.`
      : 'Only aggregate run summaries were available (raw per-request distribution or multi-bucket series unavailable); hypothesis test p-value could not be computed.',
  };
}

/**
 * Coefficient of variation (CV = stdDev / mean) for throughput stability evaluation.
 */
function computeCoefficientOfVariation(values = []) {
  const nums = cleanNumbers(values);
  if (nums.length < 3) return null;
  const avg = mean(nums);
  if (avg === null || avg === 0) return null;
  const sd = stdDev(nums, { sample: true });
  return sd === null ? null : round(Math.abs(sd / avg), 4);
}

module.exports = {
  toFinite,
  round,
  cleanNumbers,
  mean,
  median,
  percentile,
  stdDev,
  computeMAD,
  detectMadOutliers,
  detectMovingAverageDeviations,
  detectChangePoint,
  computeLinearTrend,
  twoTailedPValueFromZ,
  twoTailedPValueFromT,
  computeLag1Autocorrelation,
  computeEffectiveSampleSize,
  compareTwoSamples,
  computeCoefficientOfVariation,
};
