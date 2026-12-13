/**
 * Bank Transfer & Financial Safety Configuration
 *
 * Implements strict live-money safety gates and feature flags for manual bank
 * transfers, UTR deposits, and withdrawal approvals.
 *
 * Security Invariants:
 * - Production NEVER activates test mode (even if BANK_TRANSFER_TEST_MODE=true).
 * - BANK_TRANSFER_ENABLED acts as the global kill switch.
 * - Deposit and withdrawal flags independently control their features.
 * - Missing bank configuration fails safely (no fabricated fallback account numbers,
 *   IFSC codes, or UPI IDs are ever exposed).
 */

import { isFinancialOperationsEnabled } from './validateEnv.js';
import { isIntegrityIndexesReady } from './db.js';

const PLACEHOLDER_VALUE_RE = /^(placeholder|dummy|test_only_invalid|change_me|your_)/i;

export const DEFAULT_MIN_WITHDRAWAL_AMOUNT = 100;
export const MAX_WITHDRAWAL_AMOUNT = 500000;

export const getMinWithdrawalConfig = () => {
  const raw = process.env.MIN_WITHDRAWAL_AMOUNT;
  if (raw === undefined || raw === null || String(raw).trim() === '') {
    return {
      minWithdrawalAmount: DEFAULT_MIN_WITHDRAWAL_AMOUNT,
      minWithdrawalPaise: DEFAULT_MIN_WITHDRAWAL_AMOUNT * 100,
    };
  }

  const trimmed = String(raw).trim();
  const parsed = Number(trimmed);
  if (
    !Number.isFinite(parsed) ||
    parsed <= 0 ||
    parsed > MAX_WITHDRAWAL_AMOUNT ||
    Math.abs(Math.round(parsed * 100) - parsed * 100) > 1e-6
  ) {
    throw new Error(
      `Invalid MIN_WITHDRAWAL_AMOUNT="${trimmed}". Must be a positive finite number <= ${MAX_WITHDRAWAL_AMOUNT} with at most 2 decimal places.`
    );
  }

  const minWithdrawalPaise = Math.round(parsed * 100);
  return {
    minWithdrawalAmount: minWithdrawalPaise / 100,
    minWithdrawalPaise,
  };
};

export const getMinWithdrawalAmount = () => getMinWithdrawalConfig().minWithdrawalAmount;
export const getMinWithdrawalPaise = () => getMinWithdrawalConfig().minWithdrawalPaise;

const sanitizeEnvString = (val) => {
  if (typeof val !== 'string') return '';
  const trimmed = val.trim();
  if (!trimmed || PLACEHOLDER_VALUE_RE.test(trimmed)) return '';
  return trimmed;
};

export const getBankTransferConfig = () => {
  const isProd = process.env.NODE_ENV === 'production';

  // Production must NEVER activate test mode or default test mode to enabled
  const isTestMode = !isProd && process.env.BANK_TRANSFER_TEST_MODE !== 'false';

  // Global kill switch:
  // - If explicitly 'false', ALWAYS disabled across all environments.
  // - In production, requires explicit 'true'.
  // - In dev/test, allowed when explicitly 'true' OR when test mode is active (unless killed).
  const bankTransferEnabled = isProd
    ? process.env.BANK_TRANSFER_ENABLED === 'true'
    : process.env.BANK_TRANSFER_ENABLED !== 'false' &&
      (process.env.BANK_TRANSFER_ENABLED === 'true' || isTestMode);

  // Independent deposit and withdrawal feature flags
  const bankDepositFlag = isProd
    ? process.env.BANK_DEPOSIT_ENABLED === 'true'
    : process.env.BANK_DEPOSIT_ENABLED !== 'false' &&
      (process.env.BANK_DEPOSIT_ENABLED === 'true' || isTestMode);

  const manualWithdrawalFlag = isProd
    ? process.env.MANUAL_WITHDRAWAL_ENABLED === 'true'
    : process.env.MANUAL_WITHDRAWAL_ENABLED !== 'false' &&
      (process.env.MANUAL_WITHDRAWAL_ENABLED === 'true' || isTestMode);

  // Read business bank account details strictly from environment variables (NO fabricated fallbacks)
  const accountHolderName = sanitizeEnvString(process.env.BUSINESS_ACCOUNT_NAME);
  const bankName = sanitizeEnvString(process.env.BUSINESS_BANK_NAME);
  const accountNumber = sanitizeEnvString(process.env.BUSINESS_ACCOUNT_NUMBER);
  const ifscCode = sanitizeEnvString(process.env.BUSINESS_ACCOUNT_IFSC).toUpperCase();
  const accountType = sanitizeEnvString(process.env.BUSINESS_ACCOUNT_TYPE) || 'Current Account';
  const upiId = sanitizeEnvString(process.env.BUSINESS_UPI_ID);

  const hasValidBankConfiguration = Boolean(
    accountHolderName && bankName && accountNumber && ifscCode
  );

  const integrityIndexesReady = isIntegrityIndexesReady();
  const financialOperationsFlagEnabled = isFinancialOperationsEnabled();
  const financialOperationsEnabled = financialOperationsFlagEnabled && integrityIndexesReady;

  // Deposit fails safely if global switch, integrity indexes, deposit flag, or required bank configuration is missing
  const depositActive =
    financialOperationsEnabled && bankTransferEnabled && bankDepositFlag && hasValidBankConfiguration;
  // Manual withdrawals are controlled independently by financialOperationsEnabled and MANUAL_WITHDRAWAL_ENABLED
  const withdrawalActive =
    financialOperationsEnabled && manualWithdrawalFlag;

  let unavailableReason = null;
  let unavailableMessage = null;

  if (!integrityIndexesReady) {
    unavailableReason = 'INTEGRITY_INDEXES_MISSING';
    unavailableMessage =
      'Payments are temporarily unavailable. Please try again later or contact support.';
  } else if (!financialOperationsFlagEnabled) {
    unavailableReason = 'FINANCIAL_OPERATIONS_DISABLED';
    unavailableMessage =
      'Financial operations are currently paused pending operational activation.';
  } else if (!bankTransferEnabled) {
    unavailableReason = 'GLOBAL_DISABLED';
    unavailableMessage = 'Bank transfer deposits are currently disabled on the server.';
  } else if (!bankDepositFlag) {
    unavailableReason = 'DEPOSIT_DISABLED';
    unavailableMessage = 'Manual bank transfer deposits are currently disabled on the server.';
  } else if (!hasValidBankConfiguration) {
    unavailableReason = 'MISSING_BANK_DETAILS';
    unavailableMessage =
      'Company bank account details have not been configured on the server yet.';
  }

  const businessBankDetails = depositActive
    ? {
        accountHolderName,
        bankName,
        accountNumber,
        ifscCode,
        accountType,
        ...(upiId ? { upiId } : {}),
        instructions: [
          'Transfer the exact deposit amount from your registered bank account or UPI application.',
          'Copy the bank-generated 12-digit UTR (Unique Transaction Reference) number upon successful payment.',
          'Submit the deposit confirmation with your UTR, payment date, and payer name.',
          'Your wallet will be credited only after our finance team verifies the transfer against the bank statement.',
        ],
      }
    : null;

  const { minWithdrawalAmount, minWithdrawalPaise } = getMinWithdrawalConfig();

  return {
    isProd,
    isTestMode,
    financialOperationsEnabled,
    bankTransferEnabled,
    bankDepositEnabled: depositActive,
    manualWithdrawalEnabled: withdrawalActive,
    hasValidBankConfiguration,
    bankDepositFlag,
    minWithdrawalAmount,
    minWithdrawalPaise,
    unavailableReason,
    unavailableMessage,
    businessBankDetails,
  };
};

export const isBankDepositEnabled = () => {
  const cfg = getBankTransferConfig();
  return cfg.bankDepositEnabled;
};

export const isManualWithdrawalEnabled = () => {
  const cfg = getBankTransferConfig();
  return cfg.manualWithdrawalEnabled;
};

export const isTestModeActive = () => {
  const cfg = getBankTransferConfig();
  return cfg.isTestMode;
};

export default {
  getBankTransferConfig,
  isBankDepositEnabled,
  isManualWithdrawalEnabled,
  isTestModeActive,
};
