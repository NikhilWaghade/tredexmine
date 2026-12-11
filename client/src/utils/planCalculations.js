/**
 * Investment Plan Yield Calculation Utility (Single Source of Truth)
 *
 * Uses exact integer-paise arithmetic matching the backend calculation model:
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

/**
 * Dynamically calculate approved plan metrics from authoritative plan terms.
 * Supports both positional `(price, durationDays, dailyRoiRate, dailyAmountPaise)` and object
 * `{ price, durationDays, dailyRoiRate, dailyAmountPaise }` arguments.
 *
 * @param {number|string|Object} priceOrPlan
 * @param {number|string} [durationDays=30]
 * @param {number|string} [dailyRoiRate=0]
 * @param {number|null} [explicitDailyAmountPaise=null]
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

export const MIN_WALLET_DEPOSIT_PAISE = 10000; // ₹100.00
export const MAX_WALLET_DEPOSIT_PAISE = 50000000; // ₹500,000.00
export const PENDING_PLAN_CHECKOUT_STORAGE_KEY = 'minetrades_pending_plan_checkout';

export const formatInrCompact = (amountOrPaise, { isPaise = false } = {}) => {
  const rupees = isPaise ? fromPaise(amountOrPaise) : fromPaise(toPaise(amountOrPaise));
  const hasCents = Math.abs(Math.round(rupees * 100) % 100) > 0;
  return `₹${rupees.toLocaleString('en-IN', {
    minimumFractionDigits: hasCents ? 2 : 0,
    maximumFractionDigits: hasCents ? 2 : 0,
  })}`;
};

/**
 * Authoritative integer-paise calculation of additional wallet top-up needed
 * to fund a plan purchase from the internal wallet.
 */
export const calculateWalletTopUpRequirement = (
  planPrice,
  availableWalletBalance,
  {
    minDepositPaise = MIN_WALLET_DEPOSIT_PAISE,
    maxDepositPaise = MAX_WALLET_DEPOSIT_PAISE,
  } = {}
) => {
  const planPricePaise = Math.max(0, toPaise(planPrice));
  const availableWalletBalancePaise = Math.max(0, toPaise(availableWalletBalance));
  const requiredAmountPaise = Math.max(0, planPricePaise - availableWalletBalancePaise);
  const isSufficientWalletBalance = availableWalletBalancePaise >= planPricePaise;
  const isBelowMinimumDeposit =
    requiredAmountPaise > 0 && requiredAmountPaise < minDepositPaise;
  const isAboveMaximumDeposit = requiredAmountPaise > maxDepositPaise;
  const suggestedDepositPaise =
    requiredAmountPaise <= 0
      ? 0
      : Math.min(maxDepositPaise, Math.max(minDepositPaise, requiredAmountPaise));

  return {
    planPricePaise,
    availableWalletBalancePaise,
    requiredAmountPaise,
    planPrice: fromPaise(planPricePaise),
    availableWalletBalance: fromPaise(availableWalletBalancePaise),
    requiredAmount: fromPaise(requiredAmountPaise),
    isSufficientWalletBalance,
    isBelowMinimumDeposit,
    isAboveMaximumDeposit,
    minDepositPaise,
    maxDepositPaise,
    minDepositAmount: fromPaise(minDepositPaise),
    maxDepositAmount: fromPaise(maxDepositPaise),
    suggestedDepositPaise,
    suggestedDepositAmount: fromPaise(suggestedDepositPaise),
  };
};

export const resolveAvailabilityNotice = (gatewayConfig = {}) => {
  const reason = gatewayConfig?.unavailableReason || null;
  const serverMessage = gatewayConfig?.unavailableMessage || '';
  const financialOpsEnabled = gatewayConfig?.financialOperationsEnabled !== false;
  const gatewayAvailable =
    financialOpsEnabled &&
    Boolean(gatewayConfig?.gatewayAvailable ?? gatewayConfig?.isConfigured);

  if (!financialOpsEnabled || reason === 'INTEGRITY_INDEXES_MISSING' || reason === 'FINANCIAL_OPERATIONS_DISABLED') {
    if (reason === 'INTEGRITY_INDEXES_MISSING') {
      return {
        reason: 'INTEGRITY_INDEXES_MISSING',
        category: 'integrity_failure',
        title: 'Financial Operations Paused — Database Integrity Verification Failed',
        badge: 'Integrity Check Failed',
        description:
          serverMessage ||
          'Payments are temporarily unavailable because required database integrity indexes failed verification.',
      };
    }
    if (reason === 'SERVICE_UNAVAILABLE' || reason === 'CONFIG_LOAD_FAILED') {
      return {
        reason,
        category: 'network_error',
        title: 'Service Temporarily Unavailable',
        badge: 'Unavailable',
        description:
          serverMessage ||
          'Payments are temporarily unavailable. Please try again later or contact support.',
      };
    }
    return {
      reason: reason || 'FINANCIAL_OPERATIONS_DISABLED',
      category: 'maintenance',
      title: 'Financial Operations Paused (Maintenance Mode)',
      badge: 'Paused',
      description:
        serverMessage ||
        'Financial operations are currently paused pending operational activation.',
    };
  }

  if (!gatewayAvailable) {
    if (reason === 'GATEWAY_MODE_MISMATCH') {
      return {
        reason: 'GATEWAY_MODE_MISMATCH',
        category: 'gateway_mode_mismatch',
        title: 'UPI Gateway Unavailable (Environment Mode Mismatch)',
        badge: 'Mode Mismatch',
        description:
          serverMessage ||
          'Live Razorpay credentials cannot be used in sandbox/development mode. Configure rzp_test_ credentials.',
      };
    }
    if (reason === 'SERVICE_UNAVAILABLE' || reason === 'CONFIG_LOAD_FAILED') {
      return {
        reason,
        category: 'network_error',
        title: 'Unable to Verify Gateway Availability',
        badge: 'Network Error',
        description:
          serverMessage ||
          'Network or API error occurred while checking gateway status. Please retry.',
      };
    }
    return {
      reason: reason || 'GATEWAY_UNCONFIGURED',
      category: 'gateway_unavailable',
      title: 'Payment Gateway Unavailable',
      badge: 'Offline',
      description:
        serverMessage ||
        'Online UPI gateway is temporarily unavailable. You can use your internal wallet if sufficient funds are available.',
    };
  }

  return null;
};

/**
 * Derive independent checkout payment-method availability across all 5 states (A-E).
 */
export const deriveCheckoutAvailability = ({
  gatewayConfig = {},
  planPrice = 0,
  walletBalance = 0,
} = {}) => {
  const topUp = calculateWalletTopUpRequirement(planPrice, walletBalance);
  const financialOpsAllowed = gatewayConfig?.financialOperationsEnabled !== false;
  const gatewayEligible =
    financialOpsAllowed &&
    Boolean(gatewayConfig?.gatewayAvailable ?? gatewayConfig?.isConfigured);
  const walletAvailable =
    financialOpsAllowed && gatewayConfig?.walletAvailable !== false;
  const walletEligible = walletAvailable && topUp.isSufficientWalletBalance;
  const addMoneyAllowed = financialOpsAllowed && gatewayEligible;
  const availabilityNotice = resolveAvailabilityNotice(gatewayConfig);

  let checkoutStateMode = 'STATE_D_WALLET_INSUFFICIENT_GATEWAY_UNAVAILABLE';
  if (!financialOpsAllowed) {
    checkoutStateMode = 'STATE_E_FINANCIAL_OPS_PAUSED';
  } else if (gatewayEligible && !topUp.isSufficientWalletBalance) {
    checkoutStateMode = 'STATE_A_WALLET_INSUFFICIENT_GATEWAY_AVAILABLE';
  } else if (gatewayEligible && topUp.isSufficientWalletBalance) {
    checkoutStateMode = 'STATE_B_WALLET_SUFFICIENT_GATEWAY_AVAILABLE';
  } else if (!gatewayEligible && walletEligible) {
    checkoutStateMode = 'STATE_C_WALLET_SUFFICIENT_GATEWAY_UNAVAILABLE';
  }

  const preferredPaymentMethod = gatewayEligible
    ? 'upi'
    : walletEligible
      ? 'wallet'
      : 'upi';

  const upiButtonLabel = !financialOpsAllowed
    ? 'Financial Operations Paused'
    : !gatewayEligible
      ? 'UPI Gateway Temporarily Unavailable'
      : `Pay ${formatInrCompact(topUp.planPrice)} with UPI`;

  const walletButtonLabel = !financialOpsAllowed
    ? 'Financial Operations Paused'
    : !topUp.isSufficientWalletBalance
      ? 'Insufficient Wallet Funds'
      : 'Confirm & Activate Plan';

  const addMoneyButtonLabel =
    topUp.requiredAmountPaise > 0
      ? `Add ${formatInrCompact(topUp.suggestedDepositAmount)} to Wallet`
      : '';

  return {
    topUp,
    financialOpsAllowed,
    gatewayEligible,
    walletAvailable,
    walletEligible,
    addMoneyAllowed,
    availabilityNotice,
    checkoutStateMode,
    preferredPaymentMethod,
    upiButtonLabel,
    walletButtonLabel,
    addMoneyButtonLabel,
  };
};

/**
 * Derive authoritative status indicators for Online Deposit Gateway on Wallet page.
 */
export const deriveDepositGatewayUiState = ({
  gatewayConfig = {},
  isDevSimulationAvailable = false,
} = {}) => {
  const financialOperationsEnabled = gatewayConfig?.financialOperationsEnabled !== false;
  const gatewayAvailable =
    financialOperationsEnabled &&
    Boolean(gatewayConfig?.gatewayAvailable ?? gatewayConfig?.isConfigured);
  const isSandbox = Boolean(gatewayConfig?.isSandbox);
  const availabilityNotice = resolveAvailabilityNotice(gatewayConfig);

  let statusText = 'Razorpay Secure Gateway — Offline';
  let badgeText = 'Offline';

  if (!financialOperationsEnabled) {
    if (gatewayConfig?.unavailableReason === 'INTEGRITY_INDEXES_MISSING') {
      statusText = 'Financial Operations Paused — Integrity Verification Failed';
      badgeText = 'Integrity Failed';
    } else {
      statusText = 'Financial Operations Paused';
      badgeText = 'Paused';
    }
  } else if (gatewayAvailable && isSandbox) {
    statusText = 'Razorpay Sandbox Gateway — Available';
    badgeText = 'Available';
  } else if (gatewayAvailable) {
    statusText = 'Razorpay Secure Gateway — Live Available';
    badgeText = 'Live Available';
  } else if (gatewayConfig?.unavailableReason === 'GATEWAY_MODE_MISMATCH') {
    statusText = 'Razorpay Secure Gateway — Offline (Mode Mismatch)';
    badgeText = 'Mode Mismatch';
  }

  return {
    financialOperationsEnabled,
    gatewayAvailable,
    isSandbox,
    statusText,
    badgeText,
    availabilityNotice,
    canSubmitRazorpay: financialOperationsEnabled && gatewayAvailable,
    canSubmitDeposit:
      financialOperationsEnabled && (isDevSimulationAvailable || gatewayAvailable),
  };
};

export default {
  PLAN_RISK_DISCLOSURE,
  MIN_WALLET_DEPOSIT_PAISE,
  MAX_WALLET_DEPOSIT_PAISE,
  PENDING_PLAN_CHECKOUT_STORAGE_KEY,
  toPaise,
  fromPaise,
  normalizeDailyRate,
  formatDailyPercentageDisplay,
  formatInrCompact,
  calculatePlanMetrics,
  calculateWalletTopUpRequirement,
  resolveAvailabilityNotice,
  deriveCheckoutAvailability,
  deriveDepositGatewayUiState,
};
