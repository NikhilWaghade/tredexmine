import { useState, useEffect, useCallback, useRef } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { useAuth } from '../../context';
import { walletService, paymentService } from '../../services';
import { Container, Button, Card, SectionHeader } from '../../components/common';
import { ROUTES } from '../../constants';
import {
  calculateWalletTopUpRequirement,
  deriveDepositGatewayUiState,
  PENDING_PLAN_CHECKOUT_STORAGE_KEY,
} from '../../utils/planCalculations';

// Helper to format currency
const formatINR = (val) => {
  const num = Number(val || 0);
  return new Intl.NumberFormat('en-IN', {
    style: 'currency',
    currency: 'INR',
    maximumFractionDigits: 2,
  }).format(num);
};

// Helper to format date
const formatDate = (dateStr) => {
  if (!dateStr) return 'N/A';
  try {
    const d = new Date(dateStr);
    return d.toLocaleString('en-IN', {
      day: '2-digit',
      month: 'short',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    });
  } catch {
    return String(dateStr);
  }
};

// Pure Status Badge Component
function StatusBadge({ status }) {
  const s = String(status || '').toUpperCase();
  let colorClasses = 'bg-gray-800 text-gray-300 border-gray-700';
  let label = s;

  if (s === 'COMPLETED' || s === 'CAPTURED') {
    colorClasses = 'bg-emerald-950/70 text-emerald-300 border-emerald-800/60 shadow-sm shadow-emerald-900/30';
    label = 'COMPLETED';
  } else if (s === 'PENDING_VERIFICATION') {
    colorClasses = 'bg-amber-950/70 text-amber-300 border-amber-800/60 shadow-sm shadow-amber-900/30 animate-pulse';
    label = 'PENDING VERIFICATION';
  } else if (s === 'PENDING_ADMIN_APPROVAL') {
    colorClasses = 'bg-amber-950/70 text-amber-300 border-amber-800/60 shadow-sm shadow-amber-900/30 animate-pulse';
    label = 'PENDING APPROVAL';
  } else if (s === 'ON_HOLD') {
    colorClasses = 'bg-yellow-950/70 text-yellow-300 border-yellow-800/60 shadow-sm shadow-yellow-900/30';
    label = 'ON HOLD';
  } else if (s === 'PENDING' || s === 'CREATED') {
    colorClasses = 'bg-amber-950/70 text-amber-300 border-amber-800/60 shadow-sm shadow-amber-900/30';
    label = 'PENDING';
  } else if (s === 'APPROVED' || s === 'AUTHORIZED') {
    colorClasses = 'bg-blue-950/70 text-blue-300 border-blue-800/60 shadow-sm shadow-blue-900/30';
    label = 'APPROVED';
  } else if (s === 'PROCESSING') {
    colorClasses = 'bg-purple-950/70 text-purple-300 border-purple-800/60 shadow-sm shadow-purple-900/30';
    label = 'PROCESSING';
  } else if (s === 'REJECTED' || s === 'FAILED') {
    colorClasses = 'bg-rose-950/70 text-rose-300 border-rose-800/60 shadow-sm shadow-rose-900/30';
    label = s === 'REJECTED' ? 'REJECTED' : 'FAILED';
  } else if (s === 'CANCELLED') {
    colorClasses = 'bg-zinc-900 text-zinc-400 border-zinc-800';
    label = 'CANCELLED';
  }

  return (
    <span className={`inline-flex items-center px-2.5 py-0.5 rounded-full text-xs font-semibold border ${colorClasses}`}>
      {label}
    </span>
  );
}

export function WalletPage() {
  const { user, wallet: contextWallet, refreshWallet } = useAuth();
  const location = useLocation();
  const navigate = useNavigate();

  const parsePendingPlanCheckout = useCallback(() => {
    const params = new URLSearchParams(location.search || '');
    const stateCtx =
      location.state && location.state.planId ? location.state : null;
    if (stateCtx) {
      return stateCtx;
    }
    try {
      const saved = sessionStorage.getItem(PENDING_PLAN_CHECKOUT_STORAGE_KEY);
      if (saved) {
        const parsed = JSON.parse(saved);
        const queryPlanId = params.get('planId');
        if (
          parsed?.planId &&
          (!queryPlanId || String(parsed.planId) === String(queryPlanId))
        ) {
          return parsed;
        }
      }
    } catch {
      // Ignore storage access errors
    }
    const queryPlanId = params.get('planId');
    const queryAmount = Number(params.get('amount'));
    if (queryPlanId) {
      return {
        planId: queryPlanId,
        planName: 'Selected Plan',
        planPrice: Number.isFinite(queryAmount) && queryAmount > 0 ? queryAmount : 0,
        suggestedDepositAmount:
          Number.isFinite(queryAmount) && queryAmount >= 100 ? queryAmount : 100,
        returnPath: ROUTES.PLANS,
      };
    }
    return null;
  }, [location.search, location.state]);

  const [pendingPlanCheckout, setPendingPlanCheckout] = useState(() =>
    parsePendingPlanCheckout()
  );

  // Active view tab: 'overview' | 'deposit' | 'withdraw' | 'history'
  const [activeTab, setActiveTab] = useState(() => {
    const params = new URLSearchParams(location.search || '');
    if (
      params.get('tab') === 'deposit' ||
      location.state?.openTab === 'deposit' ||
      Boolean(location.state?.planId)
    ) {
      return 'deposit';
    }
    return 'overview';
  });
  const [historySubTab, setHistorySubTab] = useState('withdrawals'); // 'deposits' | 'withdrawals' | 'transactions'

  // Is local development simulation enabled via environment
  const isDevSimulationAvailable =
    Boolean(import.meta.env.DEV) &&
    import.meta.env.VITE_ENABLE_TEST_PAYMENT_SIMULATION !== 'false';

  // Gateway config state
  const [gatewayConfig, setGatewayConfig] = useState({
    isConfigured: false,
    gatewayAvailable: false,
    walletAvailable: true,
    financialOperationsEnabled: true,
    financialOperationsFlagEnabled: true,
    integrityIndexesReady: true,
    razorpayConfigured: false,
    unavailableReason: null,
    unavailableMessage: null,
    keyId: '',
    isSandbox: false,
  });

  // Bank transfer configuration & feature flag state
  const [bankTransferConfig, setBankTransferConfig] = useState({
    enabled: false,
    manualWithdrawalEnabled: true,
    financialOperationsEnabled: true,
    testMode: false,
    minWithdrawalAmount: 100,
    bankDetails: null,
    unavailableReason: null,
    unavailableMessage: null,
  });
  const [bankConfigError, setBankConfigError] = useState(null);
  const [depositMethodTab, setDepositMethodTab] = useState('gateway'); // 'bank_transfer' | 'gateway'

  // Bank transfer deposit form state
  const [bankDepositAmount, setBankDepositAmount] = useState('1000');
  const [bankUtr, setBankUtr] = useState('');
  const [bankPayerName, setBankPayerName] = useState(user?.name || '');
  const [bankPaymentDate, setBankPaymentDate] = useState(() => new Date().toISOString().slice(0, 16));
  const [bankReceiptNotes, setBankReceiptNotes] = useState('');
  const [bankDepositSubmitting, setBankDepositSubmitting] = useState(false);
  const [copiedKey, setCopiedKey] = useState(null);

  // Loading & error states
  const [loading, setLoading] = useState(true);
  const [walletData, setWalletData] = useState(null);
  const [deposits, setDeposits] = useState([]);
  const [withdrawals, setWithdrawals] = useState([]);
  const [transactions, setTransactions] = useState([]);
  const [feedback, setFeedback] = useState(null); // { type: 'success' | 'error', message: '' }

  // Deposit form state - In production, defaults strictly to razorpay gateway
  const [depositAmount, setDepositAmount] = useState(() => {
    const params = new URLSearchParams(location.search || '');
    const explicitAmount =
      location.state?.suggestedDepositAmount ??
      Number(params.get('amount') || 0);
    if (Number.isFinite(Number(explicitAmount)) && Number(explicitAmount) >= 100) {
      return String(Math.min(500000, Math.round(Number(explicitAmount) * 100) / 100));
    }
    return '1000';
  });
  const [depositProvider, setDepositProvider] = useState(
    isDevSimulationAvailable ? 'mock' : 'razorpay'
  );
  const [depositSubmitting, setDepositSubmitting] = useState(false);

  // Withdrawal form state (supports both UPI and Full Bank Transfer)
  const [withdrawAmount, setWithdrawAmount] = useState('');
  const [payoutMethod, setPayoutMethod] = useState('upi'); // 'upi' | 'bank_transfer'
  const [upiId, setUpiId] = useState('');
  const [bankAccountHolder, setBankAccountHolder] = useState('');
  const [bankName, setBankName] = useState('');
  const [accountNumber, setAccountNumber] = useState('');
  const [confirmAccountNumber, setConfirmAccountNumber] = useState('');
  const [ifscCode, setIfscCode] = useState('');
  const [accountHolderName, setAccountHolderName] = useState('');
  const [withdrawSubmitting, setWithdrawSubmitting] = useState(false);
  const [confirmWithdrawModal, setConfirmWithdrawModal] = useState(false);
  const [withdrawErrors, setWithdrawErrors] = useState({});

  // Cancellation state
  const [cancellingId, setCancellingId] = useState(null);

  // Keep latest context wallet in a ref so wallet:updated does not re-trigger fetches
  const contextWalletRef = useRef(contextWallet);
  const isLoadingWalletRef = useRef(false);
  const hasLoadedOnceRef = useRef(false);
  const hasInitializedMethodRef = useRef(false);
  const hasUserSelectedMethodRef = useRef(false);
  const depositLockRef = useRef(false);
  const depositAttemptRef = useRef({ key: null, signature: null });

  const DEPOSIT_ATTEMPT_STORAGE_KEY = 'minetrades_active_deposit_attempt';

  const getOrCreateDepositIdempotencyKey = useCallback((provider, amountNum) => {
    const signature = `${provider}:${amountNum}`;
    if (
      depositAttemptRef.current.key &&
      depositAttemptRef.current.signature === signature
    ) {
      return depositAttemptRef.current.key;
    }
    try {
      const saved = sessionStorage.getItem(DEPOSIT_ATTEMPT_STORAGE_KEY);
      if (saved) {
        const parsed = JSON.parse(saved);
        if (parsed?.key && parsed?.signature === signature) {
          depositAttemptRef.current = { key: parsed.key, signature };
          return parsed.key;
        }
      }
    } catch {
      // Ignore storage access errors in restricted browsers
    }
    const nextKey = `dep_intent_${Date.now()}_${Math.random().toString(36).substring(2, 10)}`;
    depositAttemptRef.current = { key: nextKey, signature };
    try {
      sessionStorage.setItem(
        DEPOSIT_ATTEMPT_STORAGE_KEY,
        JSON.stringify({ key: nextKey, signature })
      );
    } catch {
      // Ignore storage quota errors
    }
    return nextKey;
  }, []);

  const resetDepositAttempt = useCallback(() => {
    depositAttemptRef.current = { key: null, signature: null };
    try {
      sessionStorage.removeItem(DEPOSIT_ATTEMPT_STORAGE_KEY);
    } catch {
      // Ignore storage access errors
    }
  }, []);

  useEffect(() => {
    contextWalletRef.current = contextWallet;
  }, [contextWallet]);

  const handleSelectDepositMethod = useCallback((method) => {
    hasUserSelectedMethodRef.current = true;
    hasInitializedMethodRef.current = true;
    setDepositMethodTab(method);
  }, []);

  const handleSelectDepositProvider = useCallback(
    (provider) => {
      if (!isDevSimulationAvailable && provider === 'mock') {
        setDepositProvider('razorpay');
        return;
      }
      setDepositProvider(provider);
    },
    [isDevSimulationAvailable]
  );

  // Fetch full wallet overview, gateway status, and histories
  const loadWalletDetails = useCallback(async () => {
    if (isLoadingWalletRef.current) return;
    isLoadingWalletRef.current = true;
    if (!hasLoadedOnceRef.current) {
      setLoading(true);
    }
    try {
      const [walletRes, depRes, withRes, txRes, configRes, bankConfigRes] = await Promise.allSettled([
        walletService.getWallet(),
        walletService.getDeposits({ limit: 20 }),
        walletService.getWithdrawals({ limit: 20 }),
        walletService.getTransactions({ limit: 20 }),
        paymentService.getPaymentConfig(),
        walletService.getBankTransferConfig(),
      ]);

      if (walletRes.status === 'fulfilled' && walletRes.value?.success && walletRes.value.wallet) {
        const nextWallet = walletRes.value.wallet;
        setWalletData(nextWallet);
        const prevWallet = contextWalletRef.current;
        const walletChanged =
          !prevWallet ||
          Number(prevWallet.balance) !== Number(nextWallet.balance) ||
          Number(prevWallet.lockedBalance) !== Number(nextWallet.lockedBalance) ||
          Number(prevWallet.totalWithdrawn) !== Number(nextWallet.totalWithdrawn);
        if (walletChanged) {
          window.dispatchEvent(new CustomEvent('wallet:updated', { detail: nextWallet }));
        }
      } else if (contextWalletRef.current) {
        setWalletData(contextWalletRef.current);
      }

      if (depRes.status === 'fulfilled' && depRes.value?.success) {
        setDeposits(depRes.value.deposits || []);
      }

      if (withRes.status === 'fulfilled' && withRes.value?.success) {
        setWithdrawals(withRes.value.withdrawals || []);
      }

      if (txRes.status === 'fulfilled' && txRes.value?.success) {
        setTransactions(txRes.value.transactions || []);
      }

      if (configRes.status === 'fulfilled') {
        const cfg = configRes.value?.data || configRes.value || {};
        const resolvedKeyId = cfg.keyId || '';
        const resolvedIsSandbox =
          typeof cfg.isSandbox === 'boolean'
            ? cfg.isSandbox
            : resolvedKeyId.startsWith('rzp_test_');
        const resolvedFinancialOps = cfg.financialOperationsEnabled !== false;
        const resolvedGatewayAvail =
          resolvedFinancialOps &&
          Boolean(cfg.gatewayAvailable ?? cfg.isConfigured);
        setGatewayConfig({
          isConfigured: resolvedGatewayAvail,
          gatewayAvailable: resolvedGatewayAvail,
          walletAvailable: resolvedFinancialOps && cfg.walletAvailable !== false,
          financialOperationsEnabled: resolvedFinancialOps,
          financialOperationsFlagEnabled: cfg.financialOperationsFlagEnabled !== false,
          integrityIndexesReady: cfg.integrityIndexesReady !== false,
          razorpayConfigured: Boolean(cfg.razorpayConfigured ?? resolvedKeyId),
          unavailableReason: cfg.unavailableReason || null,
          unavailableMessage: cfg.unavailableMessage || null,
          keyId: resolvedKeyId,
          isSandbox: resolvedIsSandbox,
        });
      } else {
        const is503 = configRes.reason?.response?.status === 503;
        setGatewayConfig((prev) => ({
          ...prev,
          isConfigured: false,
          gatewayAvailable: false,
          walletAvailable: !is503,
          financialOperationsEnabled: !is503,
          unavailableReason: is503 ? 'SERVICE_UNAVAILABLE' : 'CONFIG_LOAD_FAILED',
          unavailableMessage:
            configRes.reason?.response?.data?.message ||
            (is503
              ? 'Payments are temporarily unavailable. Please try again later or contact support.'
              : prev.unavailableMessage),
        }));
      }

      if (bankConfigRes.status === 'fulfilled' && bankConfigRes.value?.success) {
        const bData = bankConfigRes.value.config || bankConfigRes.value.data || {};
        const resolvedEnabled = Boolean(bData.bankDepositEnabled ?? bData.enabled);
        const resolvedTestMode = Boolean(bData.isTestMode ?? bData.testMode);
        const resolvedBankDetails = bData.businessBankDetails || bData.bankDetails || null;
        setBankConfigError(null);
        setBankTransferConfig({
          enabled: resolvedEnabled,
          manualWithdrawalEnabled: bData.manualWithdrawalEnabled !== false,
          financialOperationsEnabled: bData.financialOperationsEnabled !== false,
          testMode: resolvedTestMode,
          minWithdrawalAmount:
            Number.isFinite(Number(bData.minWithdrawalAmount)) && Number(bData.minWithdrawalAmount) > 0
              ? Number(bData.minWithdrawalAmount)
              : 100,
          bankDetails: resolvedBankDetails,
          unavailableReason: bData.unavailableReason || null,
          unavailableMessage: bData.unavailableMessage || null,
        });
        if (!hasInitializedMethodRef.current && !hasUserSelectedMethodRef.current) {
          hasInitializedMethodRef.current = true;
          if (resolvedEnabled && resolvedBankDetails) {
            setDepositMethodTab('bank_transfer');
          } else {
            setDepositMethodTab('gateway');
          }
        }
      } else {
        const errMsg =
          bankConfigRes.status === 'rejected'
            ? bankConfigRes.reason?.response?.data?.message ||
              bankConfigRes.reason?.message ||
              'Unable to load bank transfer configuration from server.'
            : bankConfigRes.value?.message ||
              'Unable to load bank transfer configuration from server.';
        setBankConfigError(errMsg);
        setBankTransferConfig({
          enabled: false,
          testMode: false,
          bankDetails: null,
          unavailableReason: 'CONFIG_FETCH_FAILED',
          unavailableMessage: errMsg,
        });
        if (!hasInitializedMethodRef.current && !hasUserSelectedMethodRef.current) {
          hasInitializedMethodRef.current = true;
          setDepositMethodTab('gateway');
        }
      }
    } catch (err) {
      console.error('[WalletPage] Error loading wallet details:', err);
    } finally {
      hasLoadedOnceRef.current = true;
      isLoadingWalletRef.current = false;
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    const params = new URLSearchParams(location.search || '');
    const shouldSyncPending =
      params.get('tab') === 'deposit' ||
      location.state?.openTab === 'deposit' ||
      Boolean(location.state?.planId);
    if (shouldSyncPending) {
      hasInitializedMethodRef.current = true;
      hasUserSelectedMethodRef.current = true;
      Promise.resolve().then(() => {
        const nextPending = parsePendingPlanCheckout();
        if (nextPending) {
          setPendingPlanCheckout(nextPending);
        }
        setActiveTab('deposit');
        setDepositMethodTab('gateway');
        const explicitAmount =
          location.state?.suggestedDepositAmount ??
          Number(params.get('amount') || 0);
        if (Number.isFinite(Number(explicitAmount)) && Number(explicitAmount) >= 100) {
          setDepositAmount(
            String(Math.min(500000, Math.round(Number(explicitAmount) * 100) / 100))
          );
        }
      });
    }
  }, [location.search, location.state, parsePendingPlanCheckout]);

  const handleClearPendingPlan = useCallback(() => {
    setPendingPlanCheckout(null);
    try {
      sessionStorage.removeItem(PENDING_PLAN_CHECKOUT_STORAGE_KEY);
    } catch {
      // Ignore storage access errors
    }
  }, []);

  const handleReturnToPlanCheckout = useCallback(() => {
    if (!pendingPlanCheckout?.planId) {
      navigate(ROUTES.PLANS);
      return;
    }
    const targetPath = pendingPlanCheckout.returnPath || ROUTES.PLANS;
    navigate(
      `${targetPath}?resumePlanId=${encodeURIComponent(pendingPlanCheckout.planId)}`,
      {
        state: {
          resumePlanId: pendingPlanCheckout.planId,
        },
      }
    );
  }, [navigate, pendingPlanCheckout]);

  useEffect(() => {
    let isMounted = true;
    Promise.resolve().then(() => {
      if (isMounted) {
        loadWalletDetails();
      }
    });
    return () => {
      isMounted = false;
    };
  }, [loadWalletDetails]);

  const copyToClipboard = (text, key) => {
    if (!text) return;
    navigator.clipboard.writeText(text);
    setCopiedKey(key);
    setTimeout(() => setCopiedKey(null), 2500);
  };

  // Handle Manual Bank Transfer Deposit Submission
  const handleBankDepositSubmit = async (e) => {
    e.preventDefault();
    setFeedback(null);

    if (!bankTransferConfig.enabled || !bankTransferConfig.bankDetails) {
      setFeedback({
        type: 'error',
        message:
          bankConfigError ||
          bankTransferConfig.unavailableMessage ||
          'Manual bank transfer deposits are currently disabled or bank account details have not been configured on the server.',
      });
      return;
    }

    const amountNum = Number(bankDepositAmount);
    if (!amountNum || isNaN(amountNum) || amountNum < 100 || amountNum > 500000) {
      setFeedback({
        type: 'error',
        message: 'Deposit amount must be between ₹100 and ₹500,000',
      });
      return;
    }

    const trimmedUtr = bankUtr.trim();
    if (!trimmedUtr || trimmedUtr.length < 6 || trimmedUtr.length > 30 || !/^[A-Za-z0-9_-]+$/.test(trimmedUtr)) {
      setFeedback({
        type: 'error',
        message: 'Please enter a valid Bank UTR / Transaction Reference number (6 to 30 alphanumeric characters)',
      });
      return;
    }

    if (!bankPayerName.trim() || bankPayerName.trim().length < 2) {
      setFeedback({
        type: 'error',
        message: 'Payer name is required and must be at least 2 characters as printed on bank records',
      });
      return;
    }

    if (!bankPaymentDate) {
      setFeedback({
        type: 'error',
        message: 'Payment transfer date is required',
      });
      return;
    }

    const parsedDate = new Date(bankPaymentDate);
    if (isNaN(parsedDate.getTime()) || parsedDate > new Date(Date.now() + 5 * 60 * 1000)) {
      setFeedback({
        type: 'error',
        message: 'Payment date cannot be in the future',
      });
      return;
    }

    setBankDepositSubmitting(true);
    try {
      const idempotencyKey = `dep_bank_${Date.now()}_${Math.random().toString(36).substring(2, 8)}`;
      const res = await walletService.submitBankDeposit({
        amount: amountNum,
        utr: trimmedUtr,
        payerName: bankPayerName.trim(),
        paymentDate: parsedDate.toISOString(),
        receiptNotes: bankReceiptNotes.trim() || undefined,
        idempotencyKey,
      });

      if (res.success) {
        setFeedback({
          type: 'success',
          message: `Bank deposit request for ${formatINR(amountNum)} submitted successfully! Status: PENDING_VERIFICATION. Funds will be credited to your authoritative wallet balance once our accounts team verifies receipt against the company bank statement.`,
        });
        setBankUtr('');
        setBankReceiptNotes('');
        await refreshWallet();
        await loadWalletDetails();
        setActiveTab('history');
        setHistorySubTab('deposits');
      } else {
        throw new Error(res.message || 'Failed to submit bank deposit request');
      }
    } catch (err) {
      const errMsg =
        err.response?.data?.message ||
        (Array.isArray(err.response?.data?.errors) ? err.response.data.errors.join(', ') : null) ||
        err.message ||
        'Failed to submit bank deposit. Please check your inputs and try again.';
      setFeedback({
        type: 'error',
        message: errMsg,
      });
    } finally {
      setBankDepositSubmitting(false);
    }
  };

  const gatewayUi = deriveDepositGatewayUiState({
    gatewayConfig,
    isDevSimulationAvailable,
  });

  // Handle Deposit Submission
  const handleDepositSubmit = async (e) => {
    e.preventDefault();
    if (depositLockRef.current || depositSubmitting) {
      return;
    }
    setFeedback(null);

    const amountNum = Number(depositAmount);
    if (
      !amountNum ||
      !Number.isFinite(amountNum) ||
      amountNum < 100 ||
      amountNum > 500000 ||
      Math.abs(Math.round(amountNum * 100) - amountNum * 100) > 1e-6
    ) {
      setFeedback({
        type: 'error',
        message: 'Deposit amount must be between ₹100 and ₹500,000 (up to 2 decimal places)',
      });
      return;
    }

    const effectiveProvider = isDevSimulationAvailable ? depositProvider : 'razorpay';
    if (!gatewayUi.financialOperationsEnabled) {
      setFeedback({
        type: 'error',
        message:
          gatewayConfig.unavailableMessage ||
          'Payments are temporarily unavailable. Please try again later or contact support.',
      });
      return;
    }
    if (effectiveProvider === 'razorpay' && !gatewayUi.canSubmitRazorpay) {
      setFeedback({
        type: 'error',
        message:
          gatewayConfig.unavailableMessage ||
          'Razorpay Secure Gateway is currently offline. Please try again later.',
      });
      return;
    }

    const idempotencyKey = getOrCreateDepositIdempotencyKey(effectiveProvider, amountNum);

    const releaseDepositLock = () => {
      depositLockRef.current = false;
      setDepositSubmitting(false);
    };

    depositLockRef.current = true;
    setDepositSubmitting(true);
    let keepSubmittingWhileModalOpen = false;

    try {
      // 1. Create or replay deposit intent (server-authoritative idempotency)
      const intentRes = await walletService.createDepositIntent({
        amount: amountNum,
        provider: effectiveProvider,
        idempotencyKey,
      });

      if (!intentRes.success || !intentRes.data) {
        throw new Error(intentRes.message || 'Failed to initiate deposit intent');
      }

      const intentData = intentRes.data;

      if (intentData.status === 'completed' || intentData.status === 'COMPLETED') {
        resetDepositAttempt();
        setFeedback({
          type: 'success',
          message: `Deposit of ${formatINR(intentData.amount ?? amountNum)} has already been verified and credited. Reference: ${intentData.depositReference}`,
        });
        await refreshWallet();
        await loadWalletDetails();
        setActiveTab('overview');
        return;
      }

      if (intentData.status === 'cancelled' || intentData.status === 'failed') {
        resetDepositAttempt();
        setFeedback({
          type: 'error',
          message: `Previous deposit attempt (${intentData.depositReference}) was ${intentData.status}. Please submit again to start a fresh deposit.`,
        });
        return;
      }

      // 2. In Development / Mock mode, complete server-side verification using secure mock token
      if (effectiveProvider === 'mock' && isDevSimulationAvailable) {
        const verifyRes = await walletService.verifyDeposit({
          depositReference: intentData.depositReference,
          orderId: intentData.orderId,
          signature: intentData.mockSignature,
        });

        resetDepositAttempt();
        if (verifyRes.success) {
          setFeedback({
            type: 'success',
            message: `Deposit of ${formatINR(amountNum)} credited successfully! Reference: ${intentData.depositReference}`,
          });
          await refreshWallet();
          await loadWalletDetails();
          if (!pendingPlanCheckout?.planId) {
            setActiveTab('overview');
          }
        } else {
          throw new Error(verifyRes.message || 'Deposit verification failed');
        }
      } else {
        // Razorpay checkout flow
        const keyId = intentData.keyId;
        if (!keyId || keyId.includes('placeholder')) {
          throw new Error(
            'Online payment gateway is currently unavailable for processing deposits. Please contact support or try again later.'
          );
        }

        const isScriptLoaded = await paymentService.loadRazorpayScript();
        if (!isScriptLoaded || typeof window.Razorpay === 'undefined') {
          throw new Error('Unable to load payment gateway checkout script. Please check your network connection.');
        }

        let checkoutSettled = false;

        const options = {
          key: keyId,
          amount: Math.round(Number(intentData.amount ?? amountNum) * 100),
          currency: intentData.currency || 'INR',
          name: 'Minetrades',
          description: `Wallet Deposit${gatewayConfig.isSandbox ? ' (Test Mode)' : ''} - Ref: ${intentData.depositReference}`,
          order_id: intentData.orderId,
          prefill: {
            name: user?.name || '',
            email: user?.email || '',
          },
          theme: {
            color: '#7A56D6',
          },
          handler: async (response) => {
            checkoutSettled = true;
            depositLockRef.current = true;
            setDepositSubmitting(true);
            try {
              const verifyRes = await walletService.verifyDeposit({
                depositReference: intentData.depositReference,
                orderId: response.razorpay_order_id,
                paymentId: response.razorpay_payment_id,
                signature: response.razorpay_signature,
              });

              resetDepositAttempt();
              if (verifyRes.success) {
                setFeedback({
                  type: 'success',
                  message: `Deposit of ${formatINR(amountNum)} credited successfully! Reference: ${intentData.depositReference}`,
                });
                await refreshWallet();
                await loadWalletDetails();
                if (!pendingPlanCheckout?.planId) {
                  setActiveTab('overview');
                }
              } else {
                throw new Error(verifyRes.message || 'Deposit verification failed');
              }
            } catch (verifyErr) {
              const verifyStatus = verifyErr.response?.status;
              if (verifyStatus && verifyStatus >= 400 && verifyStatus < 500 && verifyStatus !== 408 && verifyStatus !== 429) {
                resetDepositAttempt();
              }
              setFeedback({
                type: 'error',
                message: verifyErr.response?.data?.message || verifyErr.message || 'Deposit verification failed',
              });
            } finally {
              releaseDepositLock();
            }
          },
          modal: {
            ondismiss: async () => {
              if (checkoutSettled) return;
              checkoutSettled = true;
              try {
                await walletService.cancelDepositIntent(intentData.depositReference, {
                  outcome: 'cancelled',
                  reason: 'User dismissed Razorpay checkout modal',
                });
              } catch {
                // Best-effort cancellation notification; backend state remains authoritative
              }
              resetDepositAttempt();
              setFeedback({
                type: 'error',
                message: 'Deposit checkout was cancelled.',
              });
              releaseDepositLock();
              await loadWalletDetails();
            },
          },
        };

        const rzpInstance = new window.Razorpay(options);
        rzpInstance.on('payment.failed', async (resp) => {
          if (checkoutSettled) return;
          checkoutSettled = true;
          const reason = resp.error?.description || resp.error?.reason || 'Payment was declined by payment gateway';
          try {
            await walletService.cancelDepositIntent(intentData.depositReference, {
              outcome: 'failed',
              reason,
            });
          } catch {
            // Best-effort failure notification; backend state remains authoritative
          }
          resetDepositAttempt();
          setFeedback({
            type: 'error',
            message: `Deposit failed: ${reason}`,
          });
          releaseDepositLock();
          await loadWalletDetails();
        });

        rzpInstance.open();
        keepSubmittingWhileModalOpen = true;
      }
    } catch (err) {
      const status = err.response?.status;
      if (status && status >= 400 && status < 500 && status !== 408 && status !== 429) {
        resetDepositAttempt();
      }
      if (status === 503) {
        resetDepositAttempt();
        const friendly503 =
          'Payments are temporarily unavailable. Please try again later or contact support.';
        setGatewayConfig((prev) => ({
          ...prev,
          isConfigured: false,
          financialOperationsEnabled: false,
          unavailableMessage: friendly503,
        }));
        setFeedback({
          type: 'error',
          message: friendly503,
        });
      } else {
        setFeedback({
          type: 'error',
          message: err.response?.data?.message || err.message || 'Deposit failed. Please try again.',
        });
      }
    } finally {
      if (!keepSubmittingWhileModalOpen) {
        releaseDepositLock();
      }
    }
  };

  // Validate withdrawal fields for current method
  const validateWithdrawForm = () => {
    const errors = {};
    const amountNum = Number(withdrawAmount);
    const currentBalance = Number(walletData?.balance ?? balance ?? 0);

    const minWithdrawal = bankTransferConfig.minWithdrawalAmount || 100;
    if (!withdrawAmount || isNaN(amountNum)) {
      errors.amount = 'Please enter a valid withdrawal amount';
    } else if (amountNum <= 0) {
      errors.amount = 'Withdrawal amount must be greater than zero';
    } else if (amountNum < minWithdrawal) {
      errors.amount = `Minimum withdrawal amount is ₹${minWithdrawal}`;
    } else if (amountNum > 500000) {
      errors.amount = 'Maximum withdrawal amount per transaction is ₹500,000';
    } else if (amountNum > currentBalance) {
      errors.amount = `Insufficient available balance. Available: ${formatINR(currentBalance)}`;
    } else if (Math.abs(Math.round(amountNum * 100) - amountNum * 100) > 1e-6) {
      errors.amount = 'Withdrawal amount cannot have more than 2 decimal places';
    }

    if (payoutMethod === 'upi') {
      const upi = upiId.trim();
      if (!upi) {
        errors.upiId = 'UPI ID is required';
      } else if (!/^[a-zA-Z0-9.\-_]{2,256}@[a-zA-Z0-9]{2,64}$/.test(upi)) {
        errors.upiId = 'Invalid UPI ID format (expected username@bank or mobile@upi)';
      }
    } else {
      if (!bankAccountHolder.trim()) {
        errors.bankAccountHolder = 'Account holder name is required as printed on bank passbook';
      } else if (bankAccountHolder.trim().length < 2) {
        errors.bankAccountHolder = 'Account holder name must be at least 2 characters';
      }

      if (!bankName.trim()) {
        errors.bankName = 'Bank name is required (e.g. State Bank of India)';
      } else if (bankName.trim().length < 2) {
        errors.bankName = 'Bank name must be at least 2 characters';
      }

      if (!accountNumber.trim()) {
        errors.accountNumber = 'Account number is required';
      } else if (!/^\d{9,18}$/.test(accountNumber.trim())) {
        errors.accountNumber = 'Account number must be between 9 and 18 digits';
      }

      if (!confirmAccountNumber.trim()) {
        errors.confirmAccountNumber = 'Please re-enter your account number to confirm';
      } else if (confirmAccountNumber.trim() !== accountNumber.trim()) {
        errors.confirmAccountNumber = 'Account Number and Confirmation Account Number do not match';
      }

      if (!ifscCode.trim()) {
        errors.ifscCode = 'IFSC code is required';
      } else if (!/^[A-Z]{4}0[A-Z0-9]{6}$/.test(ifscCode.trim().toUpperCase())) {
        errors.ifscCode = 'Invalid 11-character IFSC code format (e.g. SBIN0001234)';
      }
    }

    setWithdrawErrors(errors);
    return Object.keys(errors).length === 0;
  };

  // Handle Withdrawal Request Submission
  const handleWithdrawalSubmit = async () => {
    if (withdrawSubmitting) return; // Prevent double submissions
    setFeedback(null);

    if (!validateWithdrawForm()) {
      setConfirmWithdrawModal(false);
      return;
    }

    const amountNum = Number(withdrawAmount);
    let payoutDetails;
    if (payoutMethod === 'upi') {
      const upi = upiId.trim();
      payoutDetails = {
        upiId: upi,
        identifier: upi,
        accountHolderName: accountHolderName.trim() || user?.name || '',
      };
    } else {
      payoutDetails = {
        accountHolderName: bankAccountHolder.trim(),
        bankName: bankName.trim(),
        accountNumber: accountNumber.trim(),
        confirmAccountNumber: confirmAccountNumber.trim(),
        ifscCode: ifscCode.trim().toUpperCase(),
        identifier: accountNumber.trim(),
      };
    }

    setWithdrawSubmitting(true);
    setConfirmWithdrawModal(false);

    try {
      const idempotencyKey = `wth_req_${Date.now()}_${Math.random().toString(36).substring(2, 8)}`;

      const res = await walletService.createWithdrawal({
        amount: amountNum,
        idempotencyKey,
        payoutMethod,
        payoutDetails,
      });

      if (res.success) {
        setFeedback({
          type: 'success',
          message: `Withdrawal request for ${formatINR(amountNum)} submitted successfully! Funds reserved.`,
          reference: res.withdrawal?.withdrawalReference,
          status: res.withdrawal?.status || 'PENDING',
        });
        setWithdrawAmount('');
        setUpiId('');
        setBankAccountHolder('');
        setBankName('');
        setAccountNumber('');
        setConfirmAccountNumber('');
        setIfscCode('');
        setWithdrawErrors({});
        await refreshWallet();
        await loadWalletDetails();
        setActiveTab('history');
        setHistorySubTab('withdrawals');
      } else {
        throw new Error(res.message || 'Failed to submit withdrawal request');
      }
    } catch (err) {
      if (err.response?.status === 401) {
        setFeedback({
          type: 'error',
          message: 'Your session has expired. Please log in again to request a withdrawal.',
        });
        window.dispatchEvent(new Event('auth:unauthorized'));
        return;
      }
      const errMsg =
        err.response?.data?.message ||
        (Array.isArray(err.response?.data?.errors) ? err.response.data.errors.join(', ') : null) ||
        err.message ||
        'Withdrawal failed. Please check your network and try again.';
      setFeedback({
        type: 'error',
        message: errMsg,
      });
    } finally {
      setWithdrawSubmitting(false);
    }
  };

  // Handle User Cancellation of Pending Withdrawal
  const handleCancelWithdrawal = async (withdrawalId) => {
    if (!window.confirm('Are you sure you want to cancel this pending withdrawal request? The reserved balance will be refunded immediately.')) {
      return;
    }

    setCancellingId(withdrawalId);
    setFeedback(null);
    try {
      const res = await walletService.cancelWithdrawal(withdrawalId);
      if (res.success) {
        setFeedback({
          type: 'success',
          message: 'Withdrawal request cancelled. Reserved funds have been restored to your available balance.',
        });
        await refreshWallet();
        await loadWalletDetails();
      } else {
        throw new Error(res.message || 'Cancellation failed');
      }
    } catch (err) {
      setFeedback({
        type: 'error',
        message: err.response?.data?.message || err.message || 'Failed to cancel withdrawal',
      });
    } finally {
      setCancellingId(null);
    }
  };


  const balance = Number(walletData?.balance || 0);
  const pendingAmount = Number(walletData?.pendingWithdrawalAmount || 0);
  const totalWithdrawn = Number(walletData?.totalWithdrawn || 0);

  return (
    <div className="min-h-screen bg-[#07050d] text-white pt-24 pb-20">
      <Container>
        {/* Page Header */}
        <div className="flex flex-col md:flex-row md:items-center justify-between gap-4 mb-8">
          <div>
            <SectionHeader
              title="Secure Wallet Hub"
              subtitle="Manage deposits, balance reservations, and withdrawal requests with complete ledger transparency."
              align="left"
              className="mb-0"
            />
          </div>

          <div className="flex items-center gap-3">
            <Button
              variant="secondary"
              size="sm"
              onClick={async () => {
                await refreshWallet();
                await loadWalletDetails();
              }}
              disabled={loading}
              className="text-xs"
            >
              <svg className={`w-3.5 h-3.5 mr-1.5 ${loading ? 'animate-spin' : ''}`} fill="none" viewBox="0 0 24 24" stroke="currentColor">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4 4v5h.582m15.356 2A8.001 8.001 0 004.582 9m0 0H9m11 11v-5h-.581m0 0a8.003 8.003 0 01-15.357-2m15.357 2H15" />
              </svg>
              Refresh Balance
            </Button>
          </div>
        </div>

        {/* Global Feedback Alert */}
        {feedback && (
          <div
            className={`mb-6 p-4 rounded-xl border flex items-center justify-between ${
              feedback.type === 'success'
                ? 'bg-emerald-950/60 border-emerald-800/80 text-emerald-200'
                : 'bg-rose-950/60 border-rose-800/80 text-rose-200'
            }`}
          >
            <div className="flex items-center gap-3">
              <span className="text-xl">
                {feedback.type === 'success' ? '✓' : '⚠'}
              </span>
              <div className="flex items-center gap-2 flex-wrap">
                <p className="text-sm font-medium">{feedback.message}</p>
                {feedback.reference && (
                  <span className="font-mono text-xs bg-black/50 px-2.5 py-0.5 rounded-md border border-white/20 text-white font-bold">
                    Ref: {feedback.reference}
                  </span>
                )}
                {feedback.status && <StatusBadge status={feedback.status} />}
              </div>
            </div>
            <button
              type="button"
              onClick={() => setFeedback(null)}
              className="text-gray-400 hover:text-white text-lg font-bold px-2"
            >
              ×
            </button>
          </div>
        )}

        {/* Balance Metric Cards */}
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4 mb-8">
          {/* Available / Withdrawable Balance */}
          <Card className="p-6 relative overflow-hidden bg-gradient-to-br from-purple-950/30 to-black/60 border-purple-800/30">
            <div className="flex items-center justify-between text-xs text-purple-300 font-medium mb-2 uppercase tracking-wider">
              <span>Available Balance</span>
              <span className="w-2 h-2 rounded-full bg-emerald-400 animate-pulse" />
            </div>
            <div className="text-2xl sm:text-3xl font-extrabold text-emerald-400 tracking-tight">
              {formatINR(balance)}
            </div>
            <p className="text-[11px] text-gray-400 mt-2">
              Unreserved funds available for plans or withdrawals
            </p>
          </Card>

          {/* Pending Reserved Withdrawals */}
          <Card className="p-6 relative overflow-hidden bg-white/[0.02] border-white/10">
            <div className="flex items-center justify-between text-xs text-amber-300 font-medium mb-2 uppercase tracking-wider">
              <span>Pending Withdrawals</span>
              <span className="w-2 h-2 rounded-full bg-amber-400" />
            </div>
            <div className="text-2xl sm:text-3xl font-bold text-amber-300 tracking-tight">
              {formatINR(pendingAmount)}
            </div>
            <p className="text-[11px] text-gray-400 mt-2">
              Reserved funds awaiting admin review / processing
            </p>
          </Card>

          {/* Total Lifetime Withdrawn */}
          <Card className="p-6 relative overflow-hidden bg-white/[0.02] border-white/10">
            <div className="flex items-center justify-between text-xs text-gray-400 font-medium mb-2 uppercase tracking-wider">
              <span>Total Withdrawn</span>
              <svg className="w-4 h-4 text-purple-400" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M5 13l4 4L19 7" />
              </svg>
            </div>
            <div className="text-2xl sm:text-3xl font-bold text-gray-200 tracking-tight">
              {formatINR(totalWithdrawn)}
            </div>
            <p className="text-[11px] text-gray-400 mt-2">
              Total completed historical payouts
            </p>
          </Card>

          {/* Plan & Referral Earnings */}
          <Card className="p-6 relative overflow-hidden bg-white/[0.02] border-white/10">
            <div className="flex items-center justify-between text-xs text-gray-400 font-medium mb-2 uppercase tracking-wider">
              <span>Verified Ledger Income</span>
              <span className="text-[10px] px-2 py-0.5 rounded-full bg-purple-900/50 text-purple-200 border border-purple-700/50">
                Ledger
              </span>
            </div>
            <div className="text-2xl sm:text-3xl font-bold text-purple-300 tracking-tight">
              {formatINR(Number(walletData?.planIncome || 0) + Number(walletData?.referralIncome || 0))}
            </div>
            <p className="text-[11px] text-gray-400 mt-2">
              Derived strictly from verified completed yield ledger entries
            </p>
          </Card>
        </div>

        {/* Navigation Tabs */}
        <div className="flex items-center gap-2 border-b border-white/10 mb-8 pb-3 overflow-x-auto">
          {[
            { id: 'overview', label: 'Wallet Overview' },
            { id: 'deposit', label: 'Deposit Funds' },
            { id: 'withdraw', label: 'Request Withdrawal' },
            { id: 'history', label: 'Audit History' },
          ].map((tab) => (
            <button
              key={tab.id}
              type="button"
              onClick={() => setActiveTab(tab.id)}
              className={`px-4 py-2 rounded-xl text-sm font-semibold transition-all whitespace-nowrap ${
                activeTab === tab.id
                  ? 'bg-[#7A56D6] text-white shadow-md shadow-[#7A56D6]/40'
                  : 'text-gray-400 hover:text-white hover:bg-white/5'
              }`}
            >
              {tab.label}
            </button>
          ))}
        </div>

        {/* TAB 1: OVERVIEW */}
        {activeTab === 'overview' && (
          <div className="space-y-6">
              {/* Quick Actions Card */}
              <Card className="p-6">
                <h3 className="text-lg font-bold text-white mb-2">Wallet Action Center</h3>
                <p className="text-sm text-gray-400 mb-6">
                  {isDevSimulationAvailable
                    ? 'Add testing funds to your balance or reserve available funds for withdrawal.'
                    : 'Manage wallet deposits or reserve available funds for withdrawal.'}
                </p>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                  <div
                    onClick={() => setActiveTab('deposit')}
                    className="p-5 rounded-xl bg-purple-950/20 border border-purple-800/40 hover:border-[#7A56D6] cursor-pointer transition-all group"
                  >
                    <div className="flex items-center justify-between mb-3">
                      <span className="p-2.5 rounded-lg bg-[#7A56D6]/20 text-[#7A56D6] group-hover:scale-110 transition-transform">
                        <svg className="w-5 h-5" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 4v16m8-8H4" />
                        </svg>
                      </span>
                      <span className="text-xs text-purple-400 font-semibold group-hover:translate-x-1 transition-transform">
                        Deposit →
                      </span>
                    </div>
                    <h4 className="font-bold text-white text-base">Deposit Funds</h4>
                    <p className="text-xs text-gray-400 mt-1">
                      {isDevSimulationAvailable
                        ? 'Add simulated development funds or initiate a gateway checkout order.'
                        : 'Initiate an online payment or manual bank transfer deposit.'}
                    </p>
                  </div>

                  <div
                    onClick={() => setActiveTab('withdraw')}
                    className="p-5 rounded-xl bg-purple-950/20 border border-purple-800/40 hover:border-[#7A56D6] cursor-pointer transition-all group"
                  >
                    <div className="flex items-center justify-between mb-3">
                      <span className="p-2.5 rounded-lg bg-emerald-500/20 text-emerald-400 group-hover:scale-110 transition-transform">
                        <svg className="w-5 h-5" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4 16v1a3 3 0 003 3h10a3 3 0 003-3v-1m-4-4l-4 4m0 0l-4-4m4 4V4" />
                        </svg>
                      </span>
                      <span className="text-xs text-emerald-400 font-semibold group-hover:translate-x-1 transition-transform">
                        Withdraw →
                      </span>
                    </div>
                    <h4 className="font-bold text-white text-base">Request Withdrawal</h4>
                    <p className="text-xs text-gray-400 mt-1">
                      Reserve available funds for admin review and payout tracking.
                    </p>
                  </div>
                </div>
              </Card>

              {/* Recent Ledger Entries */}
              <Card className="p-6">
                <div className="flex items-center justify-between mb-4">
                  <h3 className="text-base font-bold text-white">Recent Ledger Transactions</h3>
                  <button
                    type="button"
                    onClick={() => {
                      setActiveTab('history');
                      setHistorySubTab('transactions');
                    }}
                    className="text-xs text-[#7A56D6] hover:text-purple-300 font-semibold"
                  >
                    View All →
                  </button>
                </div>

                {transactions.length === 0 ? (
                  <div className="text-center py-8 text-gray-500 text-sm">
                    No transactions recorded yet.
                  </div>
                ) : (
                  <div className="divide-y divide-white/5">
                    {transactions.slice(0, 5).map((tx) => (
                      <div key={tx._id} className="py-3 flex items-center justify-between">
                        <div>
                          <div className="text-sm font-semibold text-white">
                            {tx.description || tx.type}
                          </div>
                          <div className="text-[11px] text-gray-400">
                            {formatDate(tx.createdAt)} • Ref: {tx.reference || 'N/A'}
                          </div>
                        </div>
                        <div className="text-right">
                          <div className={`text-sm font-bold ${tx.type === 'credit' ? 'text-emerald-400' : 'text-gray-300'}`}>
                            {tx.type === 'credit' ? '+' : '-'} {formatINR(tx.amount)}
                          </div>
                          <div className="text-[10px] text-gray-500">
                            Bal: {formatINR(tx.balanceAfter)}
                          </div>
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </Card>
          </div>
        )}

        {/* TAB 2: DEPOSIT FUNDS */}
        {activeTab === 'deposit' && (
          <div className="max-w-2xl mx-auto space-y-4">
            {/* Deposit Method Selector (Bank Transfer vs Online Gateway) */}
            <div className="flex items-center gap-2 p-1.5 rounded-2xl bg-black/40 border border-white/10">
              <button
                type="button"
                onClick={() => handleSelectDepositMethod('bank_transfer')}
                className={`flex-1 py-2.5 px-4 rounded-xl text-xs font-bold transition-all flex items-center justify-center gap-2 ${
                  depositMethodTab === 'bank_transfer'
                    ? 'bg-purple-600 text-white shadow-md shadow-purple-900/40'
                    : 'text-gray-400 hover:text-white hover:bg-white/5'
                }`}
              >
                <span>🏦</span>
                <span>Bank Transfer (NEFT/RTGS/IMPS/UPI)</span>
                <span
                  className={`text-[10px] px-1.5 py-0.2 rounded font-semibold border ${
                    bankTransferConfig.enabled && bankTransferConfig.bankDetails
                      ? 'bg-emerald-500/20 text-emerald-300 border-emerald-500/40'
                      : 'bg-amber-500/15 text-amber-300 border-amber-500/30'
                  }`}
                >
                  {bankTransferConfig.enabled && bankTransferConfig.bankDetails
                    ? 'Manual Verification'
                    : 'Unavailable'}
                </span>
              </button>

              <button
                type="button"
                onClick={() => handleSelectDepositMethod('gateway')}
                className={`flex-1 py-2.5 px-4 rounded-xl text-xs font-bold transition-all flex items-center justify-center gap-2 ${
                  depositMethodTab === 'gateway'
                    ? 'bg-purple-600 text-white shadow-md shadow-purple-900/40'
                    : 'text-gray-400 hover:text-white hover:bg-white/5'
                }`}
              >
                <span>⚡</span>
                <span>{isDevSimulationAvailable ? 'Dev Simulation / Razorpay' : 'Razorpay Gateway'}</span>
              </button>
            </div>

            {/* METHOD 1: MANUAL BANK TRANSFER WORKFLOW */}
            {depositMethodTab === 'bank_transfer' && (
              <Card className="p-6 sm:p-8 space-y-6">
                <div>
                  <div className="flex items-center justify-between mb-1">
                    <h3 className="text-xl font-bold text-white">Direct Bank Transfer</h3>
                    <span className="text-[11px] font-semibold text-purple-300 bg-purple-950/60 border border-purple-800/40 px-2.5 py-0.5 rounded-full">
                      Step 1: Transfer &bull; Step 2: Submit UTR
                    </span>
                  </div>
                  <p className="text-xs text-gray-400">
                    Transfer funds directly to our verified corporate bank account, then submit your transaction UTR / Reference number below.
                  </p>
                </div>

                {/* Company Verified Bank Account Details */}
                {bankTransferConfig.enabled && bankTransferConfig.bankDetails ? (
                  <div className="p-4 sm:p-5 rounded-2xl bg-gradient-to-br from-purple-950/30 via-black/40 to-blue-950/20 border border-purple-800/40 shadow-inner">
                    <div className="flex items-center justify-between pb-3 border-b border-white/10 mb-3">
                      <div className="text-xs font-bold text-purple-200 uppercase tracking-wider flex items-center gap-2">
                        <span className="text-base">🏢</span> Company Account Details
                      </div>
                      <span className="text-[10px] bg-emerald-950/80 text-emerald-300 border border-emerald-800/60 px-2 py-0.5 rounded-full font-bold">
                        {bankTransferConfig.testMode ? 'Test Mode Only' : 'Verified Business'}
                      </span>
                    </div>

                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
                      <div className="p-2.5 rounded-xl bg-white/[0.03] border border-white/5">
                        <div className="text-[10px] text-gray-400">Bank Name</div>
                        <div className="font-bold text-white text-sm">
                          {bankTransferConfig.bankDetails.bankName}
                        </div>
                      </div>

                      <div className="p-2.5 rounded-xl bg-white/[0.03] border border-white/5">
                        <div className="text-[10px] text-gray-400">Account Holder Name</div>
                        <div className="font-bold text-white text-sm">
                          {bankTransferConfig.bankDetails.accountHolderName || bankTransferConfig.bankDetails.accountName}
                        </div>
                      </div>

                      <div className="p-2.5 rounded-xl bg-white/[0.03] border border-white/5 flex items-center justify-between">
                        <div>
                          <div className="text-[10px] text-gray-400">Account Number</div>
                          <div className="font-mono font-bold text-emerald-300 text-sm">
                            {bankTransferConfig.bankDetails.accountNumber}
                          </div>
                        </div>
                        <button
                          type="button"
                          onClick={() => copyToClipboard(bankTransferConfig.bankDetails.accountNumber, 'accountNumber')}
                          className="px-2.5 py-1 rounded-lg bg-white/10 hover:bg-white/20 text-gray-200 text-[11px] font-semibold transition-colors"
                        >
                          {copiedKey === 'accountNumber' ? '✓ Copied' : 'Copy'}
                        </button>
                      </div>

                      <div className="p-2.5 rounded-xl bg-white/[0.03] border border-white/5 flex items-center justify-between">
                        <div>
                          <div className="text-[10px] text-gray-400">IFSC Code</div>
                          <div className="font-mono font-bold text-emerald-300 text-sm uppercase">
                            {bankTransferConfig.bankDetails.ifscCode}
                          </div>
                        </div>
                        <button
                          type="button"
                          onClick={() => copyToClipboard(bankTransferConfig.bankDetails.ifscCode, 'ifscCode')}
                          className="px-2.5 py-1 rounded-lg bg-white/10 hover:bg-white/20 text-gray-200 text-[11px] font-semibold transition-colors"
                        >
                          {copiedKey === 'ifscCode' ? '✓ Copied' : 'Copy'}
                        </button>
                      </div>

                      <div className="p-2.5 rounded-xl bg-white/[0.03] border border-white/5">
                        <div className="text-[10px] text-gray-400">Account Type</div>
                        <div className="font-bold text-white">
                          {bankTransferConfig.bankDetails.accountType || 'Current Account'}
                        </div>
                      </div>

                      {bankTransferConfig.bankDetails.upiId && (
                        <div className="p-2.5 rounded-xl bg-white/[0.03] border border-white/5 flex items-center justify-between">
                          <div>
                            <div className="text-[10px] text-gray-400">UPI ID / VPA</div>
                            <div className="font-mono font-bold text-purple-300 text-sm">
                              {bankTransferConfig.bankDetails.upiId}
                            </div>
                          </div>
                          <button
                            type="button"
                            onClick={() => copyToClipboard(bankTransferConfig.bankDetails.upiId, 'upiId')}
                            className="px-2.5 py-1 rounded-lg bg-white/10 hover:bg-white/20 text-gray-200 text-[11px] font-semibold transition-colors"
                          >
                            {copiedKey === 'upiId' ? '✓ Copied' : 'Copy'}
                          </button>
                        </div>
                      )}
                    </div>
                  </div>
                ) : (
                  <div className="p-4 rounded-xl bg-amber-950/40 border border-amber-600/50 text-amber-300 text-xs flex items-center gap-3">
                    <span className="text-xl">⚠</span>
                    <div>
                      <span className="font-bold text-white">Bank Transfer Unavailable: </span>
                      {bankConfigError ||
                        bankTransferConfig.unavailableMessage ||
                        'Manual bank transfer deposits are currently disabled or bank account details have not been configured on the server.'}
                    </div>
                  </div>
                )}

                {/* Safe Compliance Notice */}
                <div className="p-3.5 rounded-xl bg-amber-950/40 border border-amber-700/50 text-amber-300 text-xs flex items-start gap-2.5">
                  <span className="text-base">ℹ️</span>
                  <div className="leading-relaxed">
                    <strong className="text-white">Admin Approval Required: </strong>
                    Software submission does <strong>not</strong> automatically credit your wallet balance. Our finance team verifies every transaction against the official bank statement before balance is credited.
                  </div>
                </div>

                {/* Bank Transfer Submission Form */}
                <form onSubmit={handleBankDepositSubmit} className="space-y-4">
                  {/* Quick Amount Chips */}
                  <div>
                    <label className="block text-xs font-semibold text-gray-300 mb-2 uppercase tracking-wider">
                      Select Quick Amount
                    </label>
                    <div className="grid grid-cols-3 sm:grid-cols-5 gap-2">
                      {['500', '1000', '2500', '5000', '10000'].map((preset) => (
                        <button
                          key={preset}
                          type="button"
                          onClick={() => setBankDepositAmount(preset)}
                          className={`py-2 px-3 rounded-xl text-xs font-bold transition-all border ${
                            bankDepositAmount === preset
                              ? 'bg-purple-600 text-white border-purple-500 shadow-sm shadow-purple-600/40'
                              : 'bg-white/5 hover:bg-white/10 text-gray-300 border-white/10'
                          }`}
                        >
                          ₹{Number(preset).toLocaleString('en-IN')}
                        </button>
                      ))}
                    </div>
                  </div>

                  {/* Custom Amount Input */}
                  <div>
                    <label className="block text-xs font-semibold text-gray-300 mb-1.5 uppercase tracking-wider">
                      Transferred Amount (INR) *
                    </label>
                    <div className="relative">
                      <span className="absolute left-4 top-1/2 -translate-y-1/2 text-gray-400 font-bold text-lg">₹</span>
                      <input
                        type="number"
                        min={bankTransferConfig.minWithdrawalAmount || 100}
                        max="500000"
                        value={bankDepositAmount}
                        onChange={(e) => setBankDepositAmount(e.target.value)}
                        placeholder="e.g. 1000"
                        required
                        className="w-full pl-9 pr-4 py-3 rounded-xl bg-black/60 border border-white/10 text-white font-bold text-base focus:outline-none focus:border-purple-500 transition-colors"
                      />
                    </div>
                    <p className="text-[11px] text-gray-400 mt-1">Min: ₹100 &bull; Max: ₹500,000</p>
                  </div>

                  {/* UTR / Transaction Reference Number Input */}
                  <div>
                    <label className="block text-xs font-semibold text-gray-300 mb-1.5 uppercase tracking-wider">
                      Bank UTR / Transaction Reference Number *
                    </label>
                    <input
                      type="text"
                      value={bankUtr}
                      onChange={(e) => setBankUtr(e.target.value.toUpperCase())}
                      placeholder="e.g. 432109876543 or CMS12345678"
                      required
                      minLength={6}
                      maxLength={30}
                      className="w-full px-4 py-3 rounded-xl bg-black/60 border border-white/10 text-white font-mono font-bold text-sm focus:outline-none focus:border-purple-500 transition-colors"
                    />
                    <p className="text-[11px] text-gray-400 mt-1">
                      Available in your banking / UPI payment receipt (6 to 30 alphanumeric characters).
                    </p>
                  </div>

                  {/* Payer Name & Payment Date */}
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <div>
                      <label className="block text-xs font-semibold text-gray-300 mb-1.5 uppercase tracking-wider">
                        Sender / Payer Name *
                      </label>
                      <input
                        type="text"
                        value={bankPayerName}
                        onChange={(e) => setBankPayerName(e.target.value)}
                        placeholder="Name as in bank account"
                        required
                        minLength={2}
                        className="w-full px-3.5 py-2.5 rounded-xl bg-black/60 border border-white/10 text-white text-xs focus:outline-none focus:border-purple-500 transition-colors"
                      />
                    </div>

                    <div>
                      <label className="block text-xs font-semibold text-gray-300 mb-1.5 uppercase tracking-wider">
                        Transfer Date & Time *
                      </label>
                      <input
                        type="datetime-local"
                        value={bankPaymentDate}
                        onChange={(e) => setBankPaymentDate(e.target.value)}
                        required
                        className="w-full px-3.5 py-2.5 rounded-xl bg-black/60 border border-white/10 text-white text-xs focus:outline-none focus:border-purple-500 transition-colors"
                      />
                    </div>
                  </div>

                  {/* Receipt Notes / Remarks */}
                  <div>
                    <label className="block text-xs font-semibold text-gray-300 mb-1.5 uppercase tracking-wider">
                      Notes / Transfer Remarks (Optional)
                    </label>
                    <input
                      type="text"
                      value={bankReceiptNotes}
                      onChange={(e) => setBankReceiptNotes(e.target.value)}
                      placeholder="e.g. Transfer made via Google Pay / HDFC Netbanking"
                      className="w-full px-3.5 py-2.5 rounded-xl bg-black/60 border border-white/10 text-white text-xs focus:outline-none focus:border-purple-500 transition-colors"
                    />
                  </div>

                  {/* Submit Button */}
                  <Button
                    type="submit"
                    variant="primary"
                    size="lg"
                    disabled={bankDepositSubmitting || !bankTransferConfig.enabled || !bankTransferConfig.bankDetails}
                    className="w-full text-base font-bold shadow-lg shadow-purple-600/30 pt-3 pb-3"
                  >
                    {bankDepositSubmitting ? (
                      <span className="flex items-center gap-2">
                        <svg className="w-5 h-5 animate-spin" fill="none" viewBox="0 0 24 24">
                          <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
                          <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8v8H4z" />
                        </svg>
                        Submitting for Verification...
                      </span>
                    ) : (
                      `Submit Bank Deposit of ₹${Number(bankDepositAmount || 0).toLocaleString('en-IN')}`
                    )}
                  </Button>
                </form>
              </Card>
            )}

            {/* METHOD 2: ONLINE GATEWAY / DEV SIMULATION */}
            {depositMethodTab === 'gateway' && (
              <Card className="p-6 sm:p-8">
                <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 mb-2">
                  <h3 className="text-xl font-bold text-white">Online Deposit Gateway</h3>
                  <span className="text-xs text-emerald-400 font-semibold bg-emerald-950/60 border border-emerald-800/40 px-3 py-1 rounded-full w-fit">
                    Available Wallet Balance: {formatINR(balance)}
                  </span>
                </div>
                <p className="text-xs text-gray-400 mb-6">
                  Funds are added securely and credited immediately to your authoritative balance upon server verification.
                </p>

                {/* Pending Plan Checkout Return & Shortfall Context Banner */}
                {pendingPlanCheckout?.planId && (() => {
                  const ctxTopUp = calculateWalletTopUpRequirement(
                    pendingPlanCheckout.planPrice,
                    balance
                  );
                  return (
                    <div
                      id="wallet-pending-plan-banner"
                      className={`p-4 rounded-xl border text-xs mb-6 space-y-2.5 ${
                        ctxTopUp.isSufficientWalletBalance
                          ? 'bg-emerald-950/40 border-emerald-700/60 text-emerald-200'
                          : 'bg-purple-950/40 border-purple-700/50 text-purple-200'
                      }`}
                    >
                      <div className="flex items-start justify-between gap-3">
                        <div>
                          <div className="font-bold text-white text-sm">
                            {ctxTopUp.isSufficientWalletBalance
                              ? `Wallet Ready for ${pendingPlanCheckout.planName}`
                              : `Adding Funds for ${pendingPlanCheckout.planName}`}
                          </div>
                          <p className="text-[11px] text-gray-300 mt-0.5">
                            {ctxTopUp.isSufficientWalletBalance
                              ? `Your wallet balance (${formatINR(balance)}) now covers the ${formatINR(ctxTopUp.planPrice)} plan cost. Return to checkout to confirm manually.`
                              : `Plan Cost: ${formatINR(ctxTopUp.planPrice)} • Available: ${formatINR(balance)} • Additional Required: ${formatINR(ctxTopUp.requiredAmount)}`}
                          </p>
                          {ctxTopUp.isBelowMinimumDeposit && !ctxTopUp.isSufficientWalletBalance && (
                            <p className="text-[11px] text-amber-300 mt-1">
                              Shortfall ({formatINR(ctxTopUp.requiredAmount)}) is below the minimum gateway deposit of {formatINR(ctxTopUp.minDepositAmount)}. Deposit pre-filled to {formatINR(ctxTopUp.minDepositAmount)}.
                            </p>
                          )}
                        </div>
                        <button
                          type="button"
                          onClick={handleClearPendingPlan}
                          className="text-gray-400 hover:text-white text-base font-bold px-1.5"
                          title="Dismiss plan checkout banner"
                        >
                          ×
                        </button>
                      </div>
                      <div className="flex flex-wrap items-center gap-2">
                        <Button
                          id="return-to-plan-checkout-btn"
                          type="button"
                          variant={ctxTopUp.isSufficientWalletBalance ? 'primary' : 'outline'}
                          size="sm"
                          onClick={handleReturnToPlanCheckout}
                          className="text-xs"
                        >
                          ← Return to Plan Checkout
                        </Button>
                      </div>
                    </div>
                  );
                })()}

                {/* Dev Simulation Banner - Local Development Only */}
                {isDevSimulationAvailable && (
                  <div className="p-3.5 rounded-xl bg-purple-950/50 border border-purple-700/60 text-purple-200 text-xs mb-6 flex items-center gap-3">
                    <span className="text-lg">⚡</span>
                    <div>
                      <span className="font-bold text-white">[Dev Simulation Mode]: </span>
                      Simulates a verified test deposit callback with cryptographic signature. (Visible only in local development).
                    </div>
                  </div>
                )}

                {/* Show Payment Gateway or Financial Operations Pause banner */}
                {!isDevSimulationAvailable && !gatewayUi.gatewayAvailable && (
                  <div
                    id="wallet-gateway-unavailable-banner"
                    className="p-4 rounded-xl bg-amber-950/40 border border-amber-600/50 text-amber-300 text-xs mb-6 flex items-center gap-3"
                  >
                    <span className="text-xl">⚠</span>
                    <div>
                      <span className="font-bold text-white block mb-0.5">
                        {gatewayUi.availabilityNotice?.title ||
                          (!gatewayUi.financialOperationsEnabled
                            ? 'Financial Operations Paused'
                            : 'Payment Gateway Offline')}
                      </span>
                      <span>
                        {gatewayUi.availabilityNotice?.description ||
                          gatewayConfig.unavailableMessage ||
                          'Payments are temporarily unavailable. Please try again later or contact support.'}{' '}
                        {gatewayUi.financialOperationsEnabled &&
                        bankTransferConfig.enabled &&
                        bankTransferConfig.bankDetails
                          ? 'Bank Transfer may still be available if enabled.'
                          : ''}
                      </span>
                    </div>
                  </div>
                )}

                {deposits.some((d) => d.status === 'PENDING_VERIFICATION' || d.status === 'ON_HOLD') && (
                  <div className="p-3.5 rounded-xl bg-amber-950/30 border border-amber-700/40 text-amber-200 text-xs mb-6 flex items-center justify-between gap-2">
                    <span>
                      <strong>Payment Verification Pending:</strong> You have deposit request(s) awaiting server/finance confirmation.
                    </span>
                    <button
                      type="button"
                      onClick={() => {
                        setActiveTab('history');
                        setHistorySubTab('deposits');
                      }}
                      className="text-amber-300 underline font-semibold whitespace-nowrap"
                    >
                      View Status
                    </button>
                  </div>
                )}

                <form onSubmit={handleDepositSubmit} className="space-y-6">
                  {/* Quick Amount Chips */}
                  <div>
                    <label className="block text-xs font-semibold text-gray-300 mb-2 uppercase tracking-wider">
                      Select Quick Amount
                    </label>
                    <div className="grid grid-cols-3 sm:grid-cols-5 gap-2">
                      {['500', '1000', '2500', '5000', '10000'].map((preset) => (
                        <button
                          key={preset}
                          type="button"
                          onClick={() => setDepositAmount(preset)}
                          className={`py-2 px-3 rounded-xl text-xs font-bold transition-all border ${
                            depositAmount === preset
                              ? 'bg-[#7A56D6] text-white border-[#7A56D6] shadow-sm shadow-[#7A56D6]/40'
                              : 'bg-white/5 hover:bg-white/10 text-gray-300 border-white/10'
                          }`}
                        >
                          ₹{Number(preset).toLocaleString('en-IN')}
                        </button>
                      ))}
                    </div>
                  </div>

                  {/* Amount Input */}
                  <div>
                    <label className="block text-xs font-semibold text-gray-300 mb-2 uppercase tracking-wider">
                      Custom Amount (INR)
                    </label>
                    <div className="relative">
                      <span className="absolute left-4 top-1/2 -translate-y-1/2 text-gray-400 font-bold text-lg">
                        ₹
                      </span>
                      <input
                        type="number"
                        min={bankTransferConfig.minWithdrawalAmount || 100}
                        max="500000"
                        value={depositAmount}
                        onChange={(e) => setDepositAmount(e.target.value)}
                        placeholder="e.g. 5000"
                        required
                        className="w-full pl-9 pr-4 py-3 rounded-xl bg-black/60 border border-white/10 text-white font-bold text-lg focus:outline-none focus:border-[#7A56D6] transition-colors"
                      />
                    </div>
                    <p className="text-[11px] text-gray-400 mt-1.5">
                      Minimum deposit: ₹100 &bull; Maximum: ₹500,000 per transaction
                    </p>
                  </div>

                  {/* Provider Selection - Only rendered in Dev Environment */}
                  {isDevSimulationAvailable ? (
                    <div>
                      <label className="block text-xs font-semibold text-gray-300 mb-2 uppercase tracking-wider">
                        Provider (Local Dev Only)
                      </label>
                      <div className="grid grid-cols-2 gap-3">
                        <label
                          className={`p-3.5 rounded-xl border cursor-pointer transition-all flex items-center justify-between ${
                            depositProvider === 'mock'
                              ? 'bg-[#7A56D6]/20 border-[#7A56D6] text-white shadow-sm shadow-[#7A56D6]/20'
                              : 'bg-white/5 border-white/10 text-gray-400 hover:text-white'
                          }`}
                        >
                          <div className="flex items-center gap-2">
                            <input
                              type="radio"
                              name="depositProvider"
                              value="mock"
                              checked={depositProvider === 'mock'}
                              onChange={() => handleSelectDepositProvider('mock')}
                              className="accent-[#7A56D6]"
                            />
                            <span className="text-xs font-bold">Dev Simulation</span>
                          </div>
                          <span className="text-[10px] bg-purple-900/60 text-purple-300 px-2 py-0.5 rounded-full">
                            Test Only
                          </span>
                        </label>

                        <label
                          className={`p-3.5 rounded-xl border cursor-pointer transition-all flex items-center justify-between ${
                            depositProvider === 'razorpay'
                              ? 'bg-[#7A56D6]/20 border-[#7A56D6] text-white'
                              : 'bg-white/5 border-white/10 text-gray-400 hover:text-white'
                          }`}
                        >
                          <div className="flex items-center gap-2">
                            <input
                              type="radio"
                              name="depositProvider"
                              value="razorpay"
                              checked={depositProvider === 'razorpay'}
                              onChange={() => handleSelectDepositProvider('razorpay')}
                              className="accent-[#7A56D6]"
                            />
                            <span className="text-xs font-bold">Razorpay Gateway</span>
                          </div>
                          <span
                            className={`text-[10px] px-2 py-0.5 rounded-full border ${
                              !gatewayConfig.isConfigured
                                ? 'bg-amber-950/80 text-amber-300 border-amber-800/60'
                                : gatewayConfig.isSandbox
                                  ? 'bg-zinc-800 text-zinc-300 border-zinc-700'
                                  : 'bg-emerald-950/80 text-emerald-300 border-emerald-800/60'
                            }`}
                          >
                            {!gatewayConfig.isConfigured
                              ? 'Offline'
                              : gatewayConfig.isSandbox
                                ? 'Test Gateway'
                                : 'Live Gateway'}
                          </span>
                        </label>
                      </div>
                    </div>
                  ) : (
                    <div className="p-3.5 rounded-xl bg-white/5 border border-white/10 text-xs text-gray-300 flex items-center justify-between gap-2 flex-wrap">
                      <div className="flex items-center gap-2">
                        <span className={`w-2 h-2 rounded-full ${gatewayUi.gatewayAvailable ? 'bg-emerald-400' : 'bg-amber-400 animate-pulse'}`} />
                        <span className="font-semibold text-white">
                          {gatewayUi.statusText}
                        </span>
                      </div>
                      <span
                        className={`text-[10px] px-2 py-0.5 rounded-full font-bold border ${
                          !gatewayUi.gatewayAvailable
                            ? 'bg-amber-950/80 text-amber-300 border-amber-800/60'
                            : 'bg-emerald-950/80 text-emerald-300 border-emerald-800/60'
                        }`}
                      >
                        {gatewayUi.badgeText}
                      </span>
                    </div>
                  )}

                  {/* Submit Action */}
                  <Button
                    type="submit"
                    variant="primary"
                    size="lg"
                    disabled={
                      depositSubmitting ||
                      !gatewayUi.financialOperationsEnabled ||
                      (depositProvider === 'razorpay' && !gatewayUi.canSubmitRazorpay) ||
                      (!isDevSimulationAvailable && !gatewayUi.canSubmitRazorpay)
                    }
                    className="w-full text-base font-bold shadow-lg shadow-[#7A56D6]/30"
                  >
                    {depositSubmitting ? (
                      <span className="flex items-center gap-2">
                        <svg className="w-5 h-5 animate-spin" fill="none" viewBox="0 0 24 24">
                          <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
                          <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8v8H4z" />
                        </svg>
                        Verifying & Crediting...
                      </span>
                    ) : !gatewayUi.financialOperationsEnabled ? (
                      'Financial Operations Paused'
                    ) : (!isDevSimulationAvailable || depositProvider === 'razorpay') &&
                      !gatewayUi.canSubmitRazorpay ? (
                      'Razorpay Gateway Offline'
                    ) : (
                      `Complete Deposit of ₹${Number(depositAmount || 0).toLocaleString('en-IN')}`
                    )}
                  </Button>
                </form>
              </Card>
            )}
          </div>
        )}

        {/* TAB 3: REQUEST WITHDRAWAL */}
        {activeTab === 'withdraw' && (
          <div className="max-w-2xl mx-auto">
            <Card className="p-6 sm:p-8">
              <div className="flex items-center justify-between mb-2">
                <h3 className="text-xl font-bold text-white">Withdrawal Request</h3>
                <span className="text-xs text-emerald-400 font-semibold bg-emerald-950/60 border border-emerald-800/40 px-3 py-1 rounded-full">
                  Available: {formatINR(balance)}
                </span>
              </div>
              <p className="text-xs text-gray-400 mb-6">
                Funds are reserved from your available balance immediately upon request acceptance.
              </p>

              {(gatewayConfig.financialOperationsEnabled === false ||
                bankTransferConfig.financialOperationsEnabled === false ||
                !bankTransferConfig.manualWithdrawalEnabled) && (
                <div className="p-4 rounded-xl bg-amber-950/40 border border-amber-600/50 text-amber-300 text-xs mb-6 flex items-center gap-3">
                  <span className="text-xl">⚠</span>
                  <div>
                    <span className="font-bold text-white">Withdrawals Unavailable: </span>
                    {gatewayConfig.financialOperationsEnabled === false ||
                    bankTransferConfig.financialOperationsEnabled === false
                      ? gatewayConfig.unavailableMessage ||
                        bankTransferConfig.unavailableMessage ||
                        'Financial operations are currently paused pending operational activation.'
                      : 'New withdrawal requests are currently disabled by platform configuration. Any existing pending withdrawals can still be cancelled from your history tab.'}
                  </div>
                </div>
              )}

              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  if (
                    gatewayConfig.financialOperationsEnabled === false ||
                    bankTransferConfig.financialOperationsEnabled === false ||
                    !bankTransferConfig.manualWithdrawalEnabled
                  ) {
                    return;
                  }
                  if (validateWithdrawForm()) {
                    setConfirmWithdrawModal(true);
                  }
                }}
                className="space-y-6"
                noValidate
              >
                {/* Amount Input */}
                <div>
                  <div className="flex items-center justify-between mb-2">
                    <label className="text-xs font-semibold text-gray-300 uppercase tracking-wider">
                      Amount to Withdraw <span className="text-purple-400">*</span>
                    </label>
                    <button
                      type="button"
                      onClick={() => {
                        setWithdrawAmount(String(balance));
                        if (withdrawErrors.amount) {
                          setWithdrawErrors((prev) => ({ ...prev, amount: null }));
                        }
                      }}
                      className="text-xs text-[#7A56D6] hover:text-purple-300 font-bold"
                    >
                      Use Max ({formatINR(balance)})
                    </button>
                  </div>
                  <div className="relative">
                    <span className="absolute left-4 top-1/2 -translate-y-1/2 text-gray-400 font-bold text-lg">
                      ₹
                    </span>
                    <input
                      type="number"
                      min={bankTransferConfig.minWithdrawalAmount || 100}
                      max={balance}
                      value={withdrawAmount}
                      onChange={(e) => {
                        setWithdrawAmount(e.target.value);
                        if (withdrawErrors.amount) {
                          setWithdrawErrors((prev) => ({ ...prev, amount: null }));
                        }
                      }}
                      placeholder="e.g. 500"
                      required
                      className={`w-full pl-9 pr-4 py-3 rounded-xl bg-black/60 border text-white font-bold text-lg focus:outline-none transition-colors ${
                        withdrawErrors.amount ? 'border-rose-500/80 focus:border-rose-500' : 'border-white/10 focus:border-[#7A56D6]'
                      }`}
                    />
                  </div>
                  {withdrawErrors.amount && (
                    <p className="text-xs text-rose-400 mt-1 font-medium">{withdrawErrors.amount}</p>
                  )}
                  <p className="text-[11px] text-gray-400 mt-1.5">
                    Minimum: ₹{bankTransferConfig.minWithdrawalAmount || 100} • Reserved balance is refunded automatically if rejected or cancelled.
                  </p>
                </div>

                {/* Payout Method */}
                <div>
                  <label className="block text-xs font-semibold text-gray-300 mb-2 uppercase tracking-wider">
                    Payout Method
                  </label>
                  <div className="grid grid-cols-2 gap-3">
                    <button
                      type="button"
                      onClick={() => {
                        setPayoutMethod('upi');
                        setWithdrawErrors({});
                      }}
                      className={`p-3.5 rounded-xl border text-xs font-bold transition-all flex items-center justify-center gap-2 ${
                        payoutMethod === 'upi'
                          ? 'bg-[#7A56D6] text-white border-[#7A56D6] shadow-sm shadow-[#7A56D6]/40'
                          : 'bg-white/5 border-white/10 text-gray-300 hover:text-white'
                      }`}
                    >
                      <span>⚡ UPI ID / VPA</span>
                    </button>

                    <button
                      type="button"
                      onClick={() => {
                        setPayoutMethod('bank_transfer');
                        setWithdrawErrors({});
                      }}
                      className={`p-3.5 rounded-xl border text-xs font-bold transition-all flex items-center justify-center gap-2 ${
                        payoutMethod === 'bank_transfer'
                          ? 'bg-[#7A56D6] text-white border-[#7A56D6] shadow-sm shadow-[#7A56D6]/40'
                          : 'bg-white/5 border-white/10 text-gray-300 hover:text-white'
                      }`}
                    >
                      <span>🏦 Bank Account</span>
                    </button>
                  </div>
                </div>

                {/* Payout Destination Fields */}
                {payoutMethod === 'upi' ? (
                  <div className="space-y-4">
                    <div>
                      <label className="block text-xs font-semibold text-gray-300 mb-2 uppercase tracking-wider">
                        Registered UPI ID / VPA <span className="text-purple-400">*</span>
                      </label>
                      <input
                        type="text"
                        value={upiId}
                        onChange={(e) => {
                          setUpiId(e.target.value);
                          if (withdrawErrors.upiId) {
                            setWithdrawErrors((prev) => ({ ...prev, upiId: null }));
                          }
                        }}
                        placeholder="e.g. mobile@upi or name@okhdfcbank"
                        required
                        className={`w-full px-4 py-3 rounded-xl bg-black/60 border text-white text-sm focus:outline-none transition-colors font-mono ${
                          withdrawErrors.upiId ? 'border-rose-500/80 focus:border-rose-500' : 'border-white/10 focus:border-[#7A56D6]'
                        }`}
                      />
                      {withdrawErrors.upiId && (
                        <p className="text-xs text-rose-400 mt-1 font-medium">{withdrawErrors.upiId}</p>
                      )}
                      <p className="text-[11px] text-gray-400 mt-1.5">
                        Funds will be transferred directly to this UPI address.
                      </p>
                    </div>

                    <div>
                      <label className="block text-xs font-semibold text-gray-300 mb-2 uppercase tracking-wider">
                        Account Holder Name (Optional)
                      </label>
                      <input
                        type="text"
                        value={accountHolderName}
                        onChange={(e) => setAccountHolderName(e.target.value)}
                        placeholder={user?.name || 'Full Name'}
                        className="w-full px-4 py-3 rounded-xl bg-black/60 border border-white/10 text-white text-sm focus:outline-none focus:border-[#7A56D6] transition-colors"
                      />
                    </div>
                  </div>
                ) : (
                  <div className="space-y-4">
                    <div>
                      <label className="block text-xs font-semibold text-gray-300 mb-2 uppercase tracking-wider">
                        Account Holder Name <span className="text-purple-400">*</span>
                      </label>
                      <input
                        type="text"
                        value={bankAccountHolder}
                        onChange={(e) => {
                          setBankAccountHolder(e.target.value);
                          if (withdrawErrors.bankAccountHolder) {
                            setWithdrawErrors((prev) => ({ ...prev, bankAccountHolder: null }));
                          }
                        }}
                        placeholder="Full name as printed on bank passbook / statement"
                        required
                        className={`w-full px-4 py-3 rounded-xl bg-black/60 border text-white text-sm focus:outline-none transition-colors ${
                          withdrawErrors.bankAccountHolder ? 'border-rose-500/80 focus:border-rose-500' : 'border-white/10 focus:border-[#7A56D6]'
                        }`}
                      />
                      {withdrawErrors.bankAccountHolder && (
                        <p className="text-xs text-rose-400 mt-1 font-medium">{withdrawErrors.bankAccountHolder}</p>
                      )}
                    </div>

                    <div>
                      <label className="block text-xs font-semibold text-gray-300 mb-2 uppercase tracking-wider">
                        Bank Name <span className="text-purple-400">*</span>
                      </label>
                      <input
                        type="text"
                        value={bankName}
                        onChange={(e) => {
                          setBankName(e.target.value);
                          if (withdrawErrors.bankName) {
                            setWithdrawErrors((prev) => ({ ...prev, bankName: null }));
                          }
                        }}
                        placeholder="e.g. State Bank of India, HDFC Bank, ICICI Bank"
                        required
                        className={`w-full px-4 py-3 rounded-xl bg-black/60 border text-white text-sm focus:outline-none transition-colors ${
                          withdrawErrors.bankName ? 'border-rose-500/80 focus:border-rose-500' : 'border-white/10 focus:border-[#7A56D6]'
                        }`}
                      />
                      {withdrawErrors.bankName && (
                        <p className="text-xs text-rose-400 mt-1 font-medium">{withdrawErrors.bankName}</p>
                      )}
                    </div>

                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                      <div>
                        <label className="block text-xs font-semibold text-gray-300 mb-2 uppercase tracking-wider">
                          Account Number <span className="text-purple-400">*</span>
                        </label>
                        <input
                          type="password"
                          value={accountNumber}
                          onChange={(e) => {
                            setAccountNumber(e.target.value);
                            if (withdrawErrors.accountNumber) {
                              setWithdrawErrors((prev) => ({ ...prev, accountNumber: null }));
                            }
                          }}
                          placeholder="Bank Account Number (9-18 digits)"
                          required
                          className={`w-full px-4 py-3 rounded-xl bg-black/60 border text-white text-sm focus:outline-none transition-colors font-mono ${
                            withdrawErrors.accountNumber ? 'border-rose-500/80 focus:border-rose-500' : 'border-white/10 focus:border-[#7A56D6]'
                          }`}
                        />
                        {withdrawErrors.accountNumber && (
                          <p className="text-xs text-rose-400 mt-1 font-medium">{withdrawErrors.accountNumber}</p>
                        )}
                      </div>
                      <div>
                        <label className="block text-xs font-semibold text-gray-300 mb-2 uppercase tracking-wider">
                          Re-enter Account Number <span className="text-purple-400">*</span>
                        </label>
                        <input
                          type="text"
                          value={confirmAccountNumber}
                          onChange={(e) => {
                            setConfirmAccountNumber(e.target.value);
                            if (withdrawErrors.confirmAccountNumber) {
                              setWithdrawErrors((prev) => ({ ...prev, confirmAccountNumber: null }));
                            }
                          }}
                          placeholder="Confirm Account Number"
                          required
                          className={`w-full px-4 py-3 rounded-xl bg-black/60 border text-white text-sm focus:outline-none transition-colors font-mono ${
                            withdrawErrors.confirmAccountNumber ? 'border-rose-500/80 focus:border-rose-500' : 'border-white/10 focus:border-[#7A56D6]'
                          }`}
                        />
                        {withdrawErrors.confirmAccountNumber && (
                          <p className="text-xs text-rose-400 mt-1 font-medium">{withdrawErrors.confirmAccountNumber}</p>
                        )}
                      </div>
                    </div>

                    <div>
                      <label className="block text-xs font-semibold text-gray-300 mb-2 uppercase tracking-wider">
                        IFSC Code <span className="text-purple-400">*</span>
                      </label>
                      <input
                        type="text"
                        value={ifscCode}
                        onChange={(e) => {
                          setIfscCode(e.target.value.toUpperCase());
                          if (withdrawErrors.ifscCode) {
                            setWithdrawErrors((prev) => ({ ...prev, ifscCode: null }));
                          }
                        }}
                        placeholder="e.g. SBIN0001234, HDFC0000128"
                        required
                        maxLength={11}
                        className={`w-full px-4 py-3 rounded-xl bg-black/60 border text-white text-sm focus:outline-none transition-colors uppercase font-mono tracking-wider ${
                          withdrawErrors.ifscCode ? 'border-rose-500/80 focus:border-rose-500' : 'border-white/10 focus:border-[#7A56D6]'
                        }`}
                      />
                      {withdrawErrors.ifscCode && (
                        <p className="text-xs text-rose-400 mt-1 font-medium">{withdrawErrors.ifscCode}</p>
                      )}
                    </div>
                  </div>
                )}

                <p className="text-[11px] text-gray-400">
                  🔒 Payout credentials are encrypted at rest with AES-256-GCM.
                </p>

                <Button
                  type="submit"
                  variant="primary"
                  size="lg"
                  disabled={
                    withdrawSubmitting ||
                    balance < (bankTransferConfig.minWithdrawalAmount || 100) ||
                    Number(withdrawAmount) > balance ||
                    gatewayConfig.financialOperationsEnabled === false ||
                    bankTransferConfig.financialOperationsEnabled === false ||
                    !bankTransferConfig.manualWithdrawalEnabled
                  }
                  className="w-full text-base font-bold shadow-lg shadow-[#7A56D6]/30"
                >
                  {gatewayConfig.financialOperationsEnabled === false ||
                  bankTransferConfig.financialOperationsEnabled === false
                    ? 'Withdrawals Paused'
                    : !bankTransferConfig.manualWithdrawalEnabled
                      ? 'Withdrawals Disabled'
                      : 'Review & Submit Withdrawal'}
                </Button>
              </form>
            </Card>

            {/* Confirmation Modal */}
            {confirmWithdrawModal && (
              <div className="fixed inset-0 z-50 bg-black/80 backdrop-blur-sm flex items-center justify-center p-4">
                <Card className="max-w-md w-full p-6 border-purple-800/80 bg-[#0d091a]">
                  <h4 className="text-lg font-bold text-white mb-2">Confirm Withdrawal Request</h4>
                  <p className="text-xs text-gray-400 mb-4 leading-relaxed">
                    Please review your withdrawal request details. Upon confirmation, <strong className="text-white">{formatINR(withdrawAmount)}</strong> will be reserved from your available balance immediately.
                  </p>

                  <div className="p-3.5 rounded-xl bg-white/5 border border-white/10 text-xs space-y-2 mb-6">
                    <div className="flex justify-between">
                      <span className="text-gray-400">Withdrawal Amount:</span>
                      <span className="font-bold text-emerald-400">{formatINR(withdrawAmount)}</span>
                    </div>
                    <div className="flex justify-between">
                      <span className="text-gray-400">Remaining Balance:</span>
                      <span className="font-bold text-white">{formatINR(balance - Number(withdrawAmount))}</span>
                    </div>
                    <div className="flex justify-between">
                      <span className="text-gray-400">Payout Method:</span>
                      <span className="font-bold text-purple-300 uppercase">
                        {payoutMethod === 'upi' ? 'UPI (VPA)' : 'Bank Transfer (IMPS/NEFT)'}
                      </span>
                    </div>
                    {payoutMethod === 'upi' ? (
                      <div className="flex justify-between">
                        <span className="text-gray-400">Registered UPI ID:</span>
                        <span className="font-mono text-gray-200">{upiId}</span>
                      </div>
                    ) : (
                      <>
                        <div className="flex justify-between">
                          <span className="text-gray-400">Account Holder:</span>
                          <span className="text-gray-200">{bankAccountHolder}</span>
                        </div>
                        <div className="flex justify-between">
                          <span className="text-gray-400">Bank Name:</span>
                          <span className="text-gray-200">{bankName}</span>
                        </div>
                        <div className="flex justify-between">
                          <span className="text-gray-400">Account Number:</span>
                          <span className="font-mono text-gray-200">
                            {'*'.repeat(Math.max(0, accountNumber.length - 4)) + accountNumber.slice(-4)}
                          </span>
                        </div>
                        <div className="flex justify-between">
                          <span className="text-gray-400">IFSC Code:</span>
                          <span className="font-mono text-purple-300 uppercase">{ifscCode}</span>
                        </div>
                      </>
                    )}
                  </div>

                  <div className="flex items-center gap-3">
                    <Button
                      variant="ghost"
                      size="md"
                      onClick={() => setConfirmWithdrawModal(false)}
                      className="flex-1 text-xs"
                    >
                      Cancel
                    </Button>
                    <Button
                      variant="primary"
                      size="md"
                      onClick={handleWithdrawalSubmit}
                      disabled={withdrawSubmitting}
                      className="flex-1 text-xs font-bold"
                    >
                      {withdrawSubmitting ? 'Reserving...' : 'Confirm & Reserve Funds'}
                    </Button>
                  </div>
                </Card>
              </div>
            )}
          </div>
        )}

        {/* TAB 4: AUDIT HISTORY */}
        {activeTab === 'history' && (
          <div className="space-y-6">
            {/* Sub-tab pills */}
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => setHistorySubTab('withdrawals')}
                className={`px-3.5 py-1.5 rounded-xl text-xs font-bold transition-all ${
                  historySubTab === 'withdrawals'
                    ? 'bg-purple-600 text-white'
                    : 'bg-white/5 text-gray-400 hover:text-white'
                }`}
              >
                Withdrawal Requests ({withdrawals.length})
              </button>

              <button
                type="button"
                onClick={() => setHistorySubTab('deposits')}
                className={`px-3.5 py-1.5 rounded-xl text-xs font-bold transition-all ${
                  historySubTab === 'deposits'
                    ? 'bg-purple-600 text-white'
                    : 'bg-white/5 text-gray-400 hover:text-white'
                }`}
              >
                Deposit History ({deposits.length})
              </button>

              <button
                type="button"
                onClick={() => setHistorySubTab('transactions')}
                className={`px-3.5 py-1.5 rounded-xl text-xs font-bold transition-all ${
                  historySubTab === 'transactions'
                    ? 'bg-purple-600 text-white'
                    : 'bg-white/5 text-gray-400 hover:text-white'
                }`}
              >
                Full Transaction Ledger ({transactions.length})
              </button>
            </div>

            {/* WITHDRAWALS TABLE */}
            {historySubTab === 'withdrawals' && (
              <Card className="p-0 overflow-hidden">
                <div className="overflow-x-auto">
                  <table className="w-full text-left text-xs">
                    <thead className="bg-white/[0.04] text-gray-400 uppercase font-semibold border-b border-white/5">
                      <tr>
                        <th className="px-6 py-3.5">Reference</th>
                        <th className="px-6 py-3.5">Date</th>
                        <th className="px-6 py-3.5">Amount</th>
                        <th className="px-6 py-3.5">Method</th>
                        <th className="px-6 py-3.5">Status</th>
                        <th className="px-6 py-3.5 text-right">Actions</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-white/5">
                      {withdrawals.length === 0 ? (
                        <tr>
                          <td colSpan={6} className="px-6 py-8 text-center text-gray-500">
                            No withdrawal requests recorded yet.
                          </td>
                        </tr>
                      ) : (
                        withdrawals.map((w) => (
                          <tr key={w._id} className="hover:bg-white/[0.02] transition-colors">
                            <td className="px-6 py-4 font-mono font-bold text-purple-300">
                              {w.withdrawalReference}
                            </td>
                            <td className="px-6 py-4 text-gray-400">
                              {formatDate(w.createdAt)}
                            </td>
                            <td className="px-6 py-4 font-bold text-white">
                              {formatINR(w.amount)}
                            </td>
                            <td className="px-6 py-4 text-gray-300 capitalize">
                              {w.payoutMethod || 'UPI'}{' '}
                              {w.payoutDetails?.maskedIdentifier && (
                                <span className="text-gray-500 font-mono text-[11px]">
                                  ({w.payoutDetails.maskedIdentifier})
                                </span>
                              )}
                            </td>
                            <td className="px-6 py-4">
                              <StatusBadge status={w.status} />
                              {w.rejectionReason && (
                                <div className="text-[10px] text-rose-400 mt-1">
                                  Reason: {w.rejectionReason}
                                </div>
                              )}
                            </td>
                            <td className="px-6 py-4 text-right">
                              {w.status === 'PENDING' && (
                                <Button
                                  variant="outline"
                                  size="sm"
                                  disabled={cancellingId === w._id}
                                  onClick={() => handleCancelWithdrawal(w._id)}
                                  className="text-xs text-rose-300 hover:text-white border-rose-800/60 hover:bg-rose-950/60"
                                >
                                  {cancellingId === w._id ? 'Cancelling...' : 'Cancel Request'}
                                </Button>
                              )}
                            </td>
                          </tr>
                        ))
                      )}
                    </tbody>
                  </table>
                </div>
              </Card>
            )}

            {/* DEPOSITS TABLE */}
            {historySubTab === 'deposits' && (
              <Card className="p-0 overflow-hidden">
                <div className="overflow-x-auto">
                  <table className="w-full text-left text-xs">
                    <thead className="bg-white/[0.04] text-gray-400 uppercase font-semibold border-b border-white/5">
                      <tr>
                        <th className="px-6 py-3.5">Reference / UTR</th>
                        <th className="px-6 py-3.5">Date</th>
                        <th className="px-6 py-3.5">Amount</th>
                        <th className="px-6 py-3.5">Method & Payer</th>
                        <th className="px-6 py-3.5">Status</th>
                        <th className="px-6 py-3.5">Review Notes</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-white/5">
                      {deposits.length === 0 ? (
                        <tr>
                          <td colSpan={6} className="px-6 py-8 text-center text-gray-500">
                            No deposits recorded yet.
                          </td>
                        </tr>
                      ) : (
                        deposits.map((d) => (
                          <tr key={d._id} className="hover:bg-white/[0.02] transition-colors">
                            <td className="px-6 py-4 font-mono font-bold text-purple-300">
                              <div>{d.depositReference}</div>
                              {d.utr && (
                                <div className="text-[10px] text-amber-300 font-mono mt-0.5">
                                  UTR: {d.utr}
                                </div>
                              )}
                            </td>
                            <td className="px-6 py-4 text-gray-400">
                              {formatDate(d.createdAt)}
                            </td>
                            <td className="px-6 py-4 font-bold text-emerald-400">
                              +{formatINR(d.amount)}
                            </td>
                            <td className="px-6 py-4 text-gray-300 font-semibold text-[11px]">
                              <div className="uppercase">
                                {d.provider === 'bank_transfer' ? 'Bank Transfer' : d.provider}
                                {isDevSimulationAvailable && d.isTest && (
                                  <span className="ml-1 text-[10px] text-purple-400 font-normal">
                                    (Dev Test)
                                  </span>
                                )}
                              </div>
                              {d.payerName && (
                                <div className="text-[10px] text-gray-400 font-normal mt-0.5">
                                  Payer: {d.payerName}
                                </div>
                              )}
                            </td>
                            <td className="px-6 py-4">
                              <StatusBadge status={d.status} />
                            </td>
                            <td className="px-6 py-4 text-gray-400 text-[11px] max-w-xs">
                              {d.rejectionReason && (
                                <div className="text-rose-400">
                                  <span className="font-semibold">Reason:</span> {d.rejectionReason}
                                </div>
                              )}
                              {d.adminNotes && (
                                <div className="text-gray-300">
                                  <span className="font-semibold">Notes:</span> {d.adminNotes}
                                </div>
                              )}
                              {!d.rejectionReason && !d.adminNotes && (
                                <span className="text-gray-600">—</span>
                              )}
                            </td>
                          </tr>
                        ))
                      )}
                    </tbody>
                  </table>
                </div>
              </Card>
            )}

            {/* TRANSACTION LEDGER TABLE */}
            {historySubTab === 'transactions' && (
              <Card className="p-0 overflow-hidden">
                <div className="overflow-x-auto">
                  <table className="w-full text-left text-xs">
                    <thead className="bg-white/[0.04] text-gray-400 uppercase font-semibold border-b border-white/5">
                      <tr>
                        <th className="px-6 py-3.5">Reference</th>
                        <th className="px-6 py-3.5">Description</th>
                        <th className="px-6 py-3.5">Date</th>
                        <th className="px-6 py-3.5">Amount</th>
                        <th className="px-6 py-3.5">Balance After</th>
                        <th className="px-6 py-3.5">Status</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-white/5">
                      {transactions.length === 0 ? (
                        <tr>
                          <td colSpan={6} className="px-6 py-8 text-center text-gray-500">
                            No transactions recorded yet.
                          </td>
                        </tr>
                      ) : (
                        transactions.map((tx) => (
                          <tr key={tx._id} className="hover:bg-white/[0.02] transition-colors">
                            <td className="px-6 py-4 font-mono font-bold text-purple-300">
                              {tx.reference || 'N/A'}
                            </td>
                            <td className="px-6 py-4 text-white font-medium">
                              {tx.description}
                            </td>
                            <td className="px-6 py-4 text-gray-400">
                              {formatDate(tx.createdAt)}
                            </td>
                            <td className={`px-6 py-4 font-bold ${tx.type === 'credit' ? 'text-emerald-400' : 'text-gray-300'}`}>
                              {tx.type === 'credit' ? '+' : '-'} {formatINR(tx.amount)}
                            </td>
                            <td className="px-6 py-4 font-mono text-gray-300">
                              {formatINR(tx.balanceAfter)}
                            </td>
                            <td className="px-6 py-4">
                              <StatusBadge status={tx.status} />
                            </td>
                          </tr>
                        ))
                      )}
                    </tbody>
                  </table>
                </div>
              </Card>
            )}
          </div>
        )}
      </Container>
    </div>
  );
}

export default WalletPage;
