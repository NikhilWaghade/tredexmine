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

export const formatDailyPercentageDisplay = (dailyPercentageExact) => {
  const num = Number(dailyPercentageExact);
  if (!Number.isFinite(num) || num <= 0) return '0.00';
  return (Math.round(num * 100 + 1e-9) / 100).toFixed(2);
};

export const calculateDailyEarning = (
  eligiblePrincipal,
  approvedDailyRate,
  explicitDailyAmountPaise = null
) => {
  const principalPaise = Math.max(0, toPaise(eligiblePrincipal));
  const hasExplicitPaise =
    explicitDailyAmountPaise !== undefined &&
    explicitDailyAmountPaise !== null &&
    Number.isInteger(Number(explicitDailyAmountPaise)) &&
    Number(explicitDailyAmountPaise) >= 0;

  const dailyAmountPaise = hasExplicitPaise
    ? Number(explicitDailyAmountPaise)
    : Math.max(0, Math.round(principalPaise * normalizeDailyRate(approvedDailyRate)));

  const rate =
    hasExplicitPaise && principalPaise > 0
      ? dailyAmountPaise / principalPaise
      : normalizeDailyRate(approvedDailyRate);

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
 * Supports both positional `(price, durationDays, dailyRoiRate, dailyAmountPaise)` and object
 * `{ price, durationDays, dailyRoiRate, dailyAmountPaise }` arguments.
 *
 * When `dailyAmountPaise` is provided, it serves as the authoritative daily payout in paise
 * so rounded display percentages (e.g. 4.33% or 5.13%) never alter settled amounts.
 *
 * @param {number|string|Object} priceOrPlan - Plan price or plan object
 * @param {number|string} [durationDays=30] - Plan contract duration in days
 * @param {number|string} [dailyRoiRate=0] - Approved decimal daily rate (e.g. 0.01 = 1%/day)
 * @param {number|null} [explicitDailyAmountPaise=null] - Authoritative integer paise per day
 * @returns {Object} Calculated metrics
 */
export const calculatePlanMetrics = (
  priceOrPlan,
  durationDays = 30,
  dailyRoiRate = 0,
  explicitDailyAmountPaise = null
) => {
  let rawPrice = priceOrPlan;
  let rawDays = durationDays;
  let rawRate = dailyRoiRate;
  let rawPaise = explicitDailyAmountPaise;

  if (priceOrPlan && typeof priceOrPlan === 'object') {
    rawPrice = priceOrPlan.eligiblePrincipal ?? priceOrPlan.price ?? 0;
    rawDays = priceOrPlan.durationDays ?? 30;
    rawRate = priceOrPlan.dailyRoiRate ?? 0;
    rawPaise =
      priceOrPlan.dailyAmountPaise ??
      priceOrPlan.dailyEarningPaise ??
      explicitDailyAmountPaise;
  }

  const principalPaise = Math.max(0, toPaise(rawPrice));
  const principal = fromPaise(principalPaise);
  const parsedDays = parseInt(rawDays, 10);
  const days = Number.isInteger(parsedDays) && parsedDays > 0 ? parsedDays : 30;

  const hasExplicitPaise =
    rawPaise !== undefined &&
    rawPaise !== null &&
    rawPaise !== '' &&
    Number.isInteger(Number(rawPaise)) &&
    Number(rawPaise) >= 0;

  const dailyAmountPaise = hasExplicitPaise
    ? Number(rawPaise)
    : Math.max(0, Math.round(principalPaise * normalizeDailyRate(rawRate)));
  const dailyAmount = fromPaise(dailyAmountPaise);

  const approvedDailyRate =
    hasExplicitPaise && principalPaise > 0
      ? dailyAmountPaise / principalPaise
      : normalizeDailyRate(rawRate);

  const dailyPercentageExact = approvedDailyRate * 100;
  const dailyPercentageDisplay = formatDailyPercentageDisplay(dailyPercentageExact);
  const dailyPercentage = Number(dailyPercentageDisplay);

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
    dailyPercentageDisplay,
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
  formatDailyPercentageDisplay,
  calculateDailyEarning,
  calculatePlanMetrics,
};
