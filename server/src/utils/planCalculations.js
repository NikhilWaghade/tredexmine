/**
 * Investment Plan Yield Calculation Utility (Single Source of Truth)
 *
 * Uses exact integer-paise arithmetic to avoid IEEE-754 floating-point
 * accumulation errors:
 * - eligiblePrincipalPaise = round(price * 100)
 * - dailyAmountPaise = round(eligiblePrincipalPaise * approvedDailyRate)
 * - illustrativeTotalPaise = dailyAmountPaise * durationDays
 *
 * IMPORTANT LEGAL & FINANCIAL SAFETY DISCLOSURE:
 * Displayed rates and indicative amounts reflect the approved plan configuration
 * only and are not a guarantee of profit or fixed mining dividends. Actual returns
 * are recorded only when settled onto the verified ledger.
 */

export const PLAN_RISK_DISCLOSURE =
  'Indicative calculation based on approved plan terms. Cryptocurrency mining outputs depend on network difficulty and operational uptime, and are not guaranteed.';

export const toPaise = (amount) => {
  const numeric = Number(amount);
  if (!Number.isFinite(numeric)) return 0;
  return Math.round(numeric * 100);
};

export const fromPaise = (paise) => {
  const numeric = Number(paise);
  if (!Number.isFinite(numeric)) return 0;
  return Math.round(numeric) / 100;
};

export const normalizeDailyRate = (rawRate) => {
  const numeric = Number(rawRate);
  if (!Number.isFinite(numeric) || numeric < 0) return 0;
  return numeric;
};

export const calculateDailyEarning = (eligiblePrincipal, approvedDailyRate) => {
  const principalPaise = Math.max(0, toPaise(eligiblePrincipal));
  const rate = normalizeDailyRate(approvedDailyRate);
  const dailyAmountPaise = Math.max(0, Math.round(principalPaise * rate));
  return {
    eligiblePrincipal: fromPaise(principalPaise),
    eligiblePrincipalPaise: principalPaise,
    approvedDailyRate: rate,
    dailyAmountPaise,
    dailyAmount: fromPaise(dailyAmountPaise),
  };
};

/**
 * Dynamically calculate approved plan metrics from authoritative plan terms.
 * Supports both positional `(price, durationDays, dailyRoiRate)` and object
 * `{ price, durationDays, dailyRoiRate }` arguments.
 *
 * @param {number|string|Object} priceOrPlan - Plan price or plan object
 * @param {number|string} [durationDays=30] - Plan contract duration in days
 * @param {number|string} [dailyRoiRate=0] - Approved decimal daily rate (e.g. 0.01 = 1%/day)
 * @returns {Object} Calculated metrics
 */
export const calculatePlanMetrics = (priceOrPlan, durationDays = 30, dailyRoiRate = 0) => {
  let rawPrice = priceOrPlan;
  let rawDays = durationDays;
  let rawRate = dailyRoiRate;

  if (priceOrPlan && typeof priceOrPlan === 'object') {
    rawPrice = priceOrPlan.eligiblePrincipal ?? priceOrPlan.price ?? 0;
    rawDays = priceOrPlan.durationDays ?? 30;
    rawRate = priceOrPlan.dailyRoiRate ?? 0;
  }

  const principalPaise = Math.max(0, toPaise(rawPrice));
  const principal = fromPaise(principalPaise);
  const parsedDays = parseInt(rawDays, 10);
  const days = Number.isInteger(parsedDays) && parsedDays > 0 ? parsedDays : 30;
  const approvedDailyRate = normalizeDailyRate(rawRate);

  const dailyPercentageExact = approvedDailyRate * 100;
  const dailyPercentage = Number(dailyPercentageExact.toFixed(2));

  const dailyAmountPaise = Math.max(0, Math.round(principalPaise * approvedDailyRate));
  const dailyAmount = fromPaise(dailyAmountPaise);

  const illustrativeTotalPaise = dailyAmountPaise * days;
  const illustrativeTotal = fromPaise(illustrativeTotalPaise);

  const totalWithPrincipalPaise = illustrativeTotalPaise + principalPaise;
  const totalWithPrincipal = fromPaise(totalWithPrincipalPaise);

  return {
    price: principal,
    eligiblePrincipal: principal,
    eligiblePrincipalPaise: principalPaise,
    durationDays: days,
    dailyRoiRate: approvedDailyRate,
    approvedDailyRate,
    dailyPercentage,
    dailyPercentageExact,
    dailyAmount,
    dailyAmountPaise,
    illustrativeTotal,
    illustrativeTotalPaise,
    principal,
    totalWithPrincipal,
    totalWithPrincipalPaise,
    disclosure: PLAN_RISK_DISCLOSURE,
  };
};

export default {
  PLAN_RISK_DISCLOSURE,
  toPaise,
  fromPaise,
  normalizeDailyRate,
  calculateDailyEarning,
  calculatePlanMetrics,
};
