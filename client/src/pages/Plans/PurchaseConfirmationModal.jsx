import { useState, useEffect, useRef } from 'react';
import { useNavigate, useLocation } from 'react-router-dom';
import { planService, paymentService } from '../../services';
import { Button } from '../../components/common';
import { useAuth } from '../../context';
import { ROUTES } from '../../constants';
import {
  calculatePlanMetrics,
  deriveCheckoutAvailability,
  PENDING_PLAN_CHECKOUT_STORAGE_KEY,
} from '../../utils/planCalculations';

export function PurchaseConfirmationModal({
  plan,
  wallet,
  onClose,
  onSuccess,
}) {
  const { user } = useAuth();
  const navigate = useNavigate();
  const location = useLocation();

  // Payment gateway & financial availability state (separated from wallet balance sufficiency)
  const [gatewayConfig, setGatewayConfig] = useState({
    isConfigured: false,
    gatewayAvailable: false,
    walletAvailable: true,
    financialOperationsEnabled: true,
    unavailableReason: null,
    unavailableMessage: '',
    keyId: '',
    currency: 'INR',
    isSandbox: false,
  });
  const [isConfigLoading, setIsConfigLoading] = useState(true);

  // Payment method selection: 'upi' | 'wallet'
  const [paymentMethod, setPaymentMethod] = useState('upi');

  // Checkout process states: 'idle' | 'creating_order' | 'gateway_open' | 'verifying' | 'success' | 'error'
  const [checkoutState, setCheckoutState] = useState('idle');
  const checkoutStateRef = useRef('idle');
  const setCheckoutStateSynced = (nextState) => {
    checkoutStateRef.current = nextState;
    setCheckoutState(nextState);
  };
  const [statusMessage, setStatusMessage] = useState('');
  const [error, setError] = useState(null);
  const [activatedData, setActivatedData] = useState(null);
  const planOrderAttemptRef = useRef({ key: null, planId: null });
  const walletPurchaseAttemptRef = useRef({ key: null, planId: null });
  const inFlightSubmitRef = useRef(false);

  const getOrCreateAttemptKey = (attemptRef, targetPlanId, prefix) => {
    if (attemptRef.current.key && attemptRef.current.planId === targetPlanId) {
      return attemptRef.current.key;
    }
    const nextKey =
      typeof crypto !== 'undefined' && crypto.randomUUID
        ? crypto.randomUUID()
        : `${prefix}-${Date.now()}-${Math.random().toString(36).substring(2, 9)}`;
    attemptRef.current = { key: nextKey, planId: targetPlanId };
    return nextKey;
  };

  // Fetch gateway configuration on mount before user interacts with checkout options
  useEffect(() => {
    let isMounted = true;
    const fetchConfig = async () => {
      try {
        const response = await paymentService.getPaymentConfig();
        if (!isMounted) return;

        const config = response?.data || response || {};
        const financialOpsEnabled = config.financialOperationsEnabled !== false;
        const gatewayAvail =
          financialOpsEnabled && Boolean(config.gatewayAvailable ?? config.isConfigured);
        const walletAvail = financialOpsEnabled && config.walletAvailable !== false;

        setGatewayConfig({
          isConfigured: gatewayAvail,
          gatewayAvailable: gatewayAvail,
          walletAvailable: walletAvail,
          financialOperationsEnabled: financialOpsEnabled,
          unavailableReason: config.unavailableReason || null,
          unavailableMessage: config.unavailableMessage || '',
          keyId: config.keyId || '',
          currency: config.currency || 'INR',
          isSandbox: Boolean(config.isSandbox),
        });

        // Prefer direct UPI gateway whenever available regardless of wallet balance;
        // fall back to wallet only if gateway is unavailable while wallet is funded and available.
        const currentBal = wallet?.balance != null ? Number(wallet.balance) : 0;
        const planCost = plan?.price != null ? Number(plan.price) : 0;
        if (gatewayAvail) {
          setPaymentMethod('upi');
        } else if (walletAvail && currentBal >= planCost) {
          setPaymentMethod('wallet');
        } else {
          setPaymentMethod('upi');
        }
      } catch (err) {
        console.warn('[PurchaseConfirmationModal] Failed to load payment configuration:', err);
        if (isMounted) {
          const is503 = err?.response?.status === 503;
          setGatewayConfig({
            isConfigured: false,
            gatewayAvailable: false,
            walletAvailable: !is503,
            financialOperationsEnabled: !is503,
            unavailableReason: is503 ? 'SERVICE_UNAVAILABLE' : 'CONFIG_LOAD_FAILED',
            unavailableMessage: is503
              ? 'Payments are temporarily unavailable. Please try again later or contact support.'
              : '',
            keyId: '',
            currency: 'INR',
            isSandbox: false,
          });
          setPaymentMethod('upi');
        }
      } finally {
        if (isMounted) {
          setIsConfigLoading(false);
        }
      }
    };

    fetchConfig();
    return () => {
      isMounted = false;
    };
  }, [plan?.price, wallet?.balance]);

  if (!plan) return null;

  const currentWalletBalance = wallet?.balance != null ? Number(wallet.balance) : 0;
  const {
    topUp,
    financialOpsAllowed,
    gatewayEligible,
    walletEligible,
    addMoneyAllowed,
    availabilityNotice,
    upiButtonLabel,
    walletButtonLabel,
    addMoneyButtonLabel,
  } = deriveCheckoutAvailability({
    gatewayConfig,
    planPrice: plan.price,
    walletBalance: currentWalletBalance,
  });

  const planPrice = topUp.planPrice;
  const formattedInrPrice = `₹${planPrice.toLocaleString('en-IN')}`;
  const isSufficientWalletBalance = topUp.isSufficientWalletBalance;

  const isProcessing =
    checkoutState === 'creating_order' ||
    checkoutState === 'gateway_open' ||
    checkoutState === 'verifying';

  const handleAddMoneyToWallet = () => {
    if (!addMoneyAllowed || isProcessing) return;
    const pendingContext = {
      planId: plan._id,
      planName: plan.name,
      planPrice: topUp.planPrice,
      requiredAmount: topUp.requiredAmount,
      suggestedDepositAmount: topUp.suggestedDepositAmount,
      returnPath: location.pathname || ROUTES.PLANS,
    };
    try {
      sessionStorage.setItem(
        PENDING_PLAN_CHECKOUT_STORAGE_KEY,
        JSON.stringify(pendingContext)
      );
    } catch {
      // Ignore storage access restrictions
    }
    onClose?.();
    navigate(
      `${ROUTES.WALLET}?tab=deposit&amount=${encodeURIComponent(
        topUp.suggestedDepositAmount
      )}&planId=${encodeURIComponent(plan._id)}`,
      {
        state: {
          ...pendingContext,
          openTab: 'deposit',
          depositMethod: 'gateway',
        },
      }
    );
  };

  // --- UPI Gateway Checkout Flow (Razorpay) ---
  const handleUpiCheckout = async () => {
    if (inFlightSubmitRef.current || isProcessing) return;
    if (!financialOpsAllowed) {
      setError(
        gatewayConfig.unavailableMessage ||
          'Payments are temporarily unavailable. Please try again later or contact support.'
      );
      return;
    }
    if (!gatewayEligible) {
      setError(gatewayConfig.unavailableMessage || 'UPI Gateway Temporarily Unavailable.');
      return;
    }

    inFlightSubmitRef.current = true;
    setCheckoutStateSynced('creating_order');
    setError(null);
    setStatusMessage('Initiating secure gateway order...');

    const idempotencyKey = getOrCreateAttemptKey(planOrderAttemptRef, plan._id, 'plan-ord');

    try {
      // 1. Call backend order creation endpoint (server enforces MongoDB authoritative price)
      const orderResponse = await paymentService.createPaymentOrder(plan._id, { idempotencyKey });
      if (!orderResponse.success || !orderResponse.data) {
        throw new Error(orderResponse.message || 'Failed to initialize payment order');
      }

      const { orderId, amountInPaise, currency, keyId } = orderResponse.data;

      // 2. Dynamically ensure Razorpay checkout script is loaded
      setStatusMessage('Loading gateway checkout...');
      const isScriptLoaded = await paymentService.loadRazorpayScript();
      if (!isScriptLoaded || typeof window.Razorpay === 'undefined') {
        throw new Error('Unable to load payment gateway checkout script. Please check your network connection.');
      }

      // Check if test key placeholder is present
      const effectiveKey = keyId || gatewayConfig.keyId;
      if (!effectiveKey || effectiveKey.includes('placeholder')) {
        throw new Error('UPI Gateway Temporarily Unavailable.');
      }

      // 3. Open official Razorpay Checkout modal
      setCheckoutStateSynced('gateway_open');
      setStatusMessage('Complete payment in UPI window / QR code...');

      const options = {
        key: keyId,
        amount: amountInPaise,
        currency: currency || 'INR',
        name: 'Minetrades',
        description: `Activation for ${plan.name} Node (${plan.durationDays} Days)`,
        order_id: orderId,
        prefill: {
          name: user?.name || '',
          email: user?.email || '',
        },
        theme: {
          color: '#7A56D6',
        },
        handler: async (response) => {
          // 4. Gateway confirmed payment client-side; strictly verify cryptographic signature on server
          setCheckoutStateSynced('verifying');
          setStatusMessage('Verifying cryptographic signature with server...');

          try {
            const verifyResponse = await paymentService.verifyPayment({
              orderId: response.razorpay_order_id,
              paymentId: response.razorpay_payment_id,
              signature: response.razorpay_signature,
            });

            if (verifyResponse.success) {
              planOrderAttemptRef.current = { key: null, planId: null };
              setCheckoutStateSynced('success');
              setActivatedData(verifyResponse.data);
              // Refresh active subscriptions in parent component
              if (onSuccess) {
                await onSuccess(verifyResponse);
              }
            } else {
              setCheckoutStateSynced('error');
              setError(verifyResponse.message || 'Payment signature verification failed');
            }
          } catch (verifyErr) {
            setCheckoutStateSynced('error');
            const errDetail =
              verifyErr.response?.data?.message ||
              verifyErr.message ||
              'Payment verification error occurred. Please contact support with Order ID: ' + orderId;
            setError(errDetail);
          } finally {
            inFlightSubmitRef.current = false;
          }
        },
        modal: {
          ondismiss: () => {
            inFlightSubmitRef.current = false;
            if (
              checkoutStateRef.current !== 'success' &&
              checkoutStateRef.current !== 'verifying'
            ) {
              planOrderAttemptRef.current = { key: null, planId: null };
              setCheckoutStateSynced('idle');
              setStatusMessage('');
              setError('Payment was cancelled. You can retry checkout whenever ready.');
            }
          },
        },
      };

      const rzpInstance = new window.Razorpay(options);

      rzpInstance.on('payment.failed', (resp) => {
        inFlightSubmitRef.current = false;
        planOrderAttemptRef.current = { key: null, planId: null };
        setCheckoutStateSynced('error');
        const reason =
          resp.error?.description ||
          resp.error?.reason ||
          'Payment was declined by your UPI provider / bank.';
        setError(`Payment failed: ${reason}`);
      });

      rzpInstance.open();
    } catch (err) {
      inFlightSubmitRef.current = false;
      const status = err.response?.status;
      if (status && status >= 400 && status < 500 && status !== 408 && status !== 429) {
        planOrderAttemptRef.current = { key: null, planId: null };
      }
      setCheckoutStateSynced('error');
      if (status === 503) {
        planOrderAttemptRef.current = { key: null, planId: null };
        const friendly503 =
          'Payments are temporarily unavailable. Please try again later or contact support.';
        setGatewayConfig((prev) => ({
          ...prev,
          isConfigured: false,
          gatewayAvailable: false,
          walletAvailable: false,
          financialOperationsEnabled: false,
          unavailableMessage: friendly503,
        }));
        setError(friendly503);
      } else {
        const apiMsg =
          err.response?.data?.message ||
          (err.request
            ? 'Network error: Unable to contact server. Please check your connection and retry.'
            : err.message || 'An error occurred while initiating checkout.');
        setError(apiMsg);
      }
    }
  };

  // --- Existing Internal Wallet Balance Purchase Flow ---
  const handleWalletPurchase = async () => {
    if (inFlightSubmitRef.current || isProcessing) return;
    if (!financialOpsAllowed) {
      setError(
        gatewayConfig.unavailableMessage ||
          'Financial operations are currently paused pending operational activation.'
      );
      return;
    }
    if (!isSufficientWalletBalance) {
      setError('Insufficient Wallet Funds.');
      return;
    }

    inFlightSubmitRef.current = true;
    setCheckoutStateSynced('verifying');
    setError(null);
    setStatusMessage('Deducting wallet balance & deploying node...');

    const idempotencyKey = getOrCreateAttemptKey(
      walletPurchaseAttemptRef,
      plan._id,
      'plan-wallet'
    );

    try {
      const response = await planService.purchasePlan(plan._id, { idempotencyKey });
      if (response.success) {
        walletPurchaseAttemptRef.current = { key: null, planId: null };
        setCheckoutStateSynced('success');
        setActivatedData(response.data);
        if (onSuccess) {
          await onSuccess(response);
        }
      } else {
        setCheckoutStateSynced('error');
        setError(response.message || 'Purchase could not be processed');
      }
    } catch (err) {
      const status = err.response?.status;
      if (status && status >= 400 && status < 500 && status !== 408 && status !== 429) {
        walletPurchaseAttemptRef.current = { key: null, planId: null };
      }
      setCheckoutStateSynced('error');
      if (status === 503) {
        planOrderAttemptRef.current = { key: null, planId: null };
        const friendly503 =
          'Payments are temporarily unavailable. Please try again later or contact support.';
        setGatewayConfig((prev) => ({
          ...prev,
          isConfigured: false,
          gatewayAvailable: false,
          walletAvailable: false,
          financialOperationsEnabled: false,
          unavailableMessage: friendly503,
        }));
        setError(friendly503);
      } else {
        const apiMsg =
          err.response?.data?.message ||
          (err.request
            ? 'Network error: Unable to reach server. Please check your connection.'
            : err.message || 'An error occurred during wallet purchase.');
        setError(apiMsg);
      }
    } finally {
      inFlightSubmitRef.current = false;
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/80 backdrop-blur-md animate-fadeIn">
      {/* Backdrop */}
      <div className="fixed inset-0" onClick={!isProcessing ? onClose : undefined} aria-hidden="true" />

      {/* Modal Dialog Card */}
      <div className="relative w-full max-w-lg rounded-2xl bg-[#0e081e] border border-purple-900/60 p-6 sm:p-8 shadow-2xl shadow-purple-950/80 z-10 max-h-[95vh] overflow-y-auto">
        {/* Close Button */}
        {!isProcessing && checkoutState !== 'success' && (
          <button
            onClick={onClose}
            className="absolute top-4 right-4 text-gray-400 hover:text-white p-2 rounded-lg hover:bg-white/5 transition-colors focus:outline-none"
            aria-label="Close purchase modal"
          >
            <svg className="w-5 h-5" fill="none" viewBox="0 0 24 24" stroke="currentColor">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
            </svg>
          </button>
        )}

        {checkoutState === 'success' ? (
          /* --- Success Screen --- */
          <div className="text-center py-4 animate-fadeIn">
            <div className="w-16 h-16 mx-auto mb-4 rounded-2xl bg-emerald-950/60 border border-emerald-500/40 flex items-center justify-center text-emerald-400 shadow-lg shadow-emerald-950/60">
              <svg className="w-8 h-8" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2.5} d="M5 13l4 4L19 7" />
              </svg>
            </div>

            <h3 className="text-2xl font-bold text-white tracking-tight mb-2">
              Plan Activated!
            </h3>
            <p className="text-sm text-gray-300 max-w-sm mx-auto mb-6 leading-relaxed">
              Your computational cluster for <span className="text-white font-semibold">{plan.name}</span> has been verified and provisioned to your account.
            </p>

            <div className="p-4 rounded-xl bg-white/[0.03] border border-white/10 mb-6 text-left text-xs space-y-2.5">
              <div className="flex justify-between text-gray-400">
                <span>Plan Subscribed:</span>
                <span className="text-white font-semibold">{plan.name}</span>
              </div>
              <div className="flex justify-between text-gray-400">
                <span>Total Amount Paid:</span>
                <span className="text-emerald-400 font-bold">{formattedInrPrice}</span>
              </div>
              <div className="flex justify-between text-gray-400">
                <span>Contract Duration:</span>
                <span className="text-white font-medium">{plan.durationDays} Days</span>
              </div>
              <div className="flex justify-between text-gray-400">
                <span>Hash Allocation:</span>
                <span className="text-purple-300 font-semibold">{plan.hashRate || 'Standard'}</span>
              </div>
              {activatedData?.payment?.paymentId && (
                <>
                  <div className="flex justify-between text-gray-400">
                    <span>Wallet Deduction:</span>
                    <span className="text-emerald-400 font-semibold">₹0.00</span>
                  </div>
                  <div className="flex justify-between text-gray-400 pt-2 border-t border-white/10 text-[11px]">
                    <span>Payment Reference:</span>
                    <span className="text-gray-300 font-mono">{activatedData.payment.paymentId}</span>
                  </div>
                </>
              )}
              {activatedData?.referralReward && activatedData.referralReward.amount && (
                <div className="flex justify-between text-emerald-400 pt-2 border-t border-emerald-800/40 text-[11px] font-semibold">
                  <span>Referral Reward:</span>
                  <span>₹{activatedData.referralReward.amount} Credited to Referrer</span>
                </div>
              )}
            </div>

            <Button onClick={onClose} variant="primary" size="md" className="w-full">
              View Active Plans
            </Button>
          </div>
        ) : (
          /* --- Confirmation & Checkout Selection Screen --- */
          <div>
            <div className="flex items-center gap-3 mb-5">
              <div className="w-10 h-10 rounded-xl bg-gradient-to-tr from-[#7A56D6] to-purple-400 p-0.5 shadow-md shadow-[#7A56D6]/40 flex-shrink-0">
                <div className="w-full h-full bg-black/90 rounded-[10px] flex items-center justify-center">
                  <svg className="w-5 h-5 text-purple-200" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M13 10V3L4 14h7v7l9-11h-7z" />
                  </svg>
                </div>
              </div>
              <div>
                <h3 className="text-xl font-bold text-white tracking-tight">
                  Checkout & Plan Activation
                </h3>
                <p className="text-xs text-gray-400">
                  Select payment method and confirm node allocation
                </p>
              </div>
            </div>

            {/* Error Message */}
            {error && (
              <div className="mb-4 p-3.5 rounded-xl bg-rose-950/60 border border-rose-800/60 text-rose-200 text-xs flex items-start gap-2.5">
                <svg className="w-4 h-4 flex-shrink-0 text-rose-400 mt-0.5" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 8v4m0 4h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z" />
                </svg>
                <div className="flex-1">
                  <span className="font-semibold block mb-0.5">Payment Notice</span>
                  <span>{error}</span>
                </div>
              </div>
            )}

            {/* Plan Overview Card */}
            {(() => {
              const planMetrics = calculatePlanMetrics(
                plan.price,
                plan.durationDays || 30,
                plan.dailyRoiRate ?? 0,
                plan.dailyAmountPaise
              );
              const dailyPctDisplay =
                plan.dailyPercentageDisplay ?? planMetrics.dailyPercentageDisplay;
              const dailyAmt = Number(plan.dailyAmount ?? planMetrics.dailyAmount);
              const totalIndicative = Number(
                plan.illustrativeTotal ?? planMetrics.illustrativeTotal
              );
              const hasYield = Number(planMetrics.dailyAmountPaise) > 0 || Number(planMetrics.dailyRoiRate) > 0;
              return (
                <div className="p-4 rounded-xl bg-white/[0.03] border border-purple-900/30 mb-4">
                  <div className="flex items-center justify-between mb-2">
                    <span className="text-sm font-semibold text-white">{plan.name}</span>
                    {plan.hashRate && (
                      <span className="text-xs px-2.5 py-0.5 rounded bg-purple-950/60 border border-purple-800/40 text-purple-300 font-semibold">
                        {plan.hashRate}
                      </span>
                    )}
                  </div>
                  <p className="text-xs text-gray-400 line-clamp-2 mb-3">
                    {plan.description || 'Dedicated cloud computing node allocated to your account.'}
                  </p>
                  {hasYield && (
                    <div className="grid grid-cols-3 gap-2 py-2.5 px-3 rounded-lg bg-purple-950/25 border border-purple-800/30 text-[11px] mb-3">
                      <div>
                        <span className="text-gray-400 block text-[10px]">Daily Rate</span>
                        <span className="font-bold text-emerald-400">+{dailyPctDisplay}% / day</span>
                      </div>
                      <div>
                        <span className="text-gray-400 block text-[10px]">Daily Amount</span>
                        <span className="font-bold text-purple-300">
                          ₹{dailyAmt.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} / day
                        </span>
                      </div>
                      <div className="text-right">
                        <span className="text-gray-400 block text-[10px]">{planMetrics.durationDays}-Day Total</span>
                        <span className="font-bold text-white">
                          ₹{totalIndicative.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                        </span>
                      </div>
                    </div>
                  )}
                  <div className="flex items-baseline justify-between pt-2 border-t border-white/10 text-xs">
                    <span className="text-gray-400">Final Amount to Pay ({planMetrics.durationDays} Days):</span>
                    <span className="text-xl font-extrabold text-white tracking-tight">
                      {formattedInrPrice}
                      <span className="text-xs text-gray-400 ml-1.5 font-normal">INR</span>
                    </span>
                  </div>
                </div>
              );
            })()}

            {/* Financial Operations Paused or UPI Gateway Temporarily Unavailable Alert Banner */}
            {(!financialOpsAllowed || !gatewayEligible) && !isConfigLoading && (
              <div
                id="gateway-pending-alert"
                className="mb-4 p-3.5 rounded-xl bg-amber-950/40 border border-amber-800/50 text-amber-200 text-xs flex items-start gap-2.5"
              >
                <svg className="w-4 h-4 flex-shrink-0 text-amber-400 mt-0.5" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 9v2m0 4h.01m-6.938 4h13.856c1.54 0 2.502-1.667 1.732-3L13.732 4c-.77-1.333-2.694-1.333-3.464 0L3.34 16c-.77 1.333.192 3 1.732 3z" />
                </svg>
                <div className="flex-1">
                  <span className="font-semibold block mb-0.5">
                    {availabilityNotice?.title ||
                      (!financialOpsAllowed
                        ? 'Financial Operations Paused'
                        : 'UPI Gateway Temporarily Unavailable')}
                  </span>
                  <span className="text-amber-300/80 leading-relaxed">
                    {availabilityNotice?.description ||
                      (!financialOpsAllowed
                        ? gatewayConfig.unavailableMessage ||
                          'Plan purchases and online payments are currently paused pending operational activation.'
                        : gatewayConfig.unavailableMessage ||
                          'Online UPI checkout is temporarily unavailable. Please try again later or use your internal wallet if sufficient funds are available.')}
                  </span>
                </div>
              </div>
            )}

            {/* Payment Method Selector */}
            <div className="mb-5">
              <label className="text-xs font-semibold uppercase tracking-wider text-gray-400 block mb-2">
                Select Payment Method
              </label>

              <div className="grid grid-cols-2 gap-3">
                {/* Option 1: Direct UPI (Razorpay) — eligible strictly by financialOps & gateway availability, independent of wallet balance */}
                <button
                  type="button"
                  id="checkout-method-upi"
                  onClick={() => gatewayEligible && setPaymentMethod('upi')}
                  disabled={isProcessing || !gatewayEligible}
                  className={`p-3 rounded-xl border text-left transition-all relative ${
                    !gatewayEligible
                      ? 'opacity-40 cursor-not-allowed bg-white/[0.01] border-white/5'
                      : paymentMethod === 'upi'
                      ? 'bg-purple-950/40 border-[#7A56D6] shadow-sm shadow-[#7A56D6]/30'
                      : 'bg-white/[0.02] border-white/10 hover:border-white/20'
                  }`}
                  aria-disabled={!gatewayEligible}
                  title={
                    !financialOpsAllowed
                      ? 'Financial Operations Paused'
                      : !gatewayEligible
                      ? 'UPI Gateway Temporarily Unavailable'
                      : undefined
                  }
                >
                  {gatewayEligible ? (
                    <span className="text-[10px] font-bold uppercase tracking-wider text-emerald-400 bg-emerald-950/60 px-1.5 py-0.5 rounded border border-emerald-800/40 block w-fit mb-1.5">
                      Recommended
                    </span>
                  ) : (
                    <span className="text-[10px] font-semibold uppercase tracking-wider text-amber-400/80 bg-amber-950/40 px-1.5 py-0.5 rounded border border-amber-800/30 block w-fit mb-1.5">
                      {!financialOpsAllowed ? 'Paused' : 'Unavailable'}
                    </span>
                  )}
                  <span className="text-xs font-bold text-white block">UPI Gateway</span>
                  <span className="text-[11px] text-gray-400 block mt-0.5">
                    {gatewayEligible
                      ? 'GPay, PhonePe, Paytm, QR'
                      : !financialOpsAllowed
                      ? 'Financial Operations Paused'
                      : 'UPI Gateway Temporarily Unavailable'}
                  </span>
                </button>

                {/* Option 2: Internal Wallet — disabled independently when wallet balance is insufficient */}
                <button
                  type="button"
                  id="checkout-method-wallet"
                  onClick={() => walletEligible && setPaymentMethod('wallet')}
                  disabled={isProcessing || !walletEligible}
                  className={`p-3 rounded-xl border text-left transition-all ${
                    !walletEligible
                      ? 'opacity-40 cursor-not-allowed bg-white/[0.01] border-white/5'
                      : paymentMethod === 'wallet'
                      ? 'bg-purple-950/40 border-[#7A56D6] shadow-sm shadow-[#7A56D6]/30'
                      : 'bg-white/[0.02] border-white/10 hover:border-white/20'
                  }`}
                  aria-disabled={!walletEligible}
                  title={
                    !financialOpsAllowed
                      ? 'Financial Operations Paused'
                      : !isSufficientWalletBalance
                      ? 'Insufficient Wallet Funds'
                      : undefined
                  }
                >
                  {!financialOpsAllowed || gatewayConfig.walletAvailable === false ? (
                    <span className="text-[10px] font-semibold uppercase tracking-wider text-amber-400/80 bg-amber-950/40 px-1.5 py-0.5 rounded border border-amber-800/30 block w-fit mb-1.5">
                      Paused
                    </span>
                  ) : !isSufficientWalletBalance ? (
                    <span className="text-[10px] font-semibold uppercase tracking-wider text-rose-300 bg-rose-950/50 px-1.5 py-0.5 rounded border border-rose-800/40 block w-fit mb-1.5">
                      Insufficient Funds
                    </span>
                  ) : (
                    <span className="text-[10px] font-semibold uppercase tracking-wider text-gray-400 block mb-1.5">
                      Internal Wallet
                    </span>
                  )}
                  <span className="text-xs font-bold text-white block">Balance</span>
                  <span className="text-[11px] text-gray-400 block mt-0.5">
                    ₹{topUp.availableWalletBalance.toFixed(2)}
                    {!isSufficientWalletBalance && financialOpsAllowed
                      ? ` (Need ₹${topUp.requiredAmount.toFixed(2)} more)`
                      : ''}
                  </span>
                </button>
              </div>
            </div>

            {/* Insufficient Wallet Balance & Add Money Workflow */}
            {!isSufficientWalletBalance && (
              <div
                id="wallet-shortfall-panel"
                className="p-3.5 rounded-xl bg-black/40 border border-amber-800/40 mb-5 text-xs space-y-2.5"
              >
                <div className="flex items-center justify-between">
                  <span className="font-semibold text-amber-300">Insufficient Wallet Funds</span>
                  <span className="text-[11px] text-gray-400">
                    {gatewayEligible
                      ? 'Pay directly with UPI or top up wallet'
                      : 'Wallet top-up currently unavailable'}
                  </span>
                </div>

                <div className="p-2.5 rounded-lg bg-white/[0.02] border border-white/5 space-y-1 text-[11px]">
                  <div className="flex items-center justify-between text-gray-400">
                    <span>Available Wallet Balance</span>
                    <span className="font-semibold text-white">
                      ₹{topUp.availableWalletBalance.toFixed(2)}
                    </span>
                  </div>
                  <div className="flex items-center justify-between text-gray-400">
                    <span>Plan Cost</span>
                    <span className="font-semibold text-white">₹{topUp.planPrice.toFixed(2)}</span>
                  </div>
                  <div className="flex items-center justify-between text-amber-300 pt-1 border-t border-white/5 font-semibold">
                    <span>Additional Amount Required</span>
                    <span>₹{topUp.requiredAmount.toFixed(2)}</span>
                  </div>
                </div>

                {topUp.isBelowMinimumDeposit && (
                  <p className="text-[11px] text-amber-200/90 leading-relaxed">
                    Additional shortfall (₹{topUp.requiredAmount.toFixed(2)}) is below the minimum gateway deposit of ₹{topUp.minDepositAmount.toFixed(2)}. Deposit amount will pre-fill to the ₹{topUp.minDepositAmount.toFixed(2)} minimum.
                  </p>
                )}

                <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 pt-0.5">
                  <Button
                    id="add-money-to-wallet-btn"
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={handleAddMoneyToWallet}
                    disabled={!addMoneyAllowed || isProcessing}
                    className="w-full sm:w-auto text-xs border-purple-700/60 text-purple-200 hover:bg-purple-900/40"
                  >
                    {addMoneyButtonLabel}
                  </Button>
                  {!addMoneyAllowed && !isConfigLoading && (
                    <span className="text-[11px] text-amber-300/80">
                      {availabilityNotice?.title ||
                        (!financialOpsAllowed
                          ? 'Financial Operations Paused'
                          : 'UPI Gateway Temporarily Unavailable')}
                    </span>
                  )}
                </div>
              </div>
            )}

            {/* UPI Details Box */}
            {paymentMethod === 'upi' && gatewayEligible && (
              <div className="p-3.5 rounded-xl bg-purple-950/20 border border-purple-900/30 mb-5 text-xs text-gray-300 space-y-2.5">
                <div className="flex items-center gap-2 text-purple-300 font-semibold">
                  <svg className="w-4 h-4 text-[#7A56D6]" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 12l2 2 4-4m5.618-4.016A11.955 11.955 0 0112 2.944a11.955 11.955 0 01-8.618 3.04A12.02 12.02 0 003 9c0 5.591 3.824 10.29 9 11.622 5.176-1.332 9-6.03 9-11.622 0-1.042-.133-2.052-.382-3.016z" />
                  </svg>
                  <span>Direct UPI Gateway Payment (Zero Wallet Deduction)</span>
                </div>
                <div className="p-2.5 rounded-lg bg-black/30 border border-white/5 space-y-1.5 text-[11px]">
                  <div className="flex items-center justify-between text-gray-300">
                    <span>Direct Gateway Payment</span>
                    <span className="font-bold text-white">₹{planPrice.toFixed(2)}</span>
                  </div>
                  <div className="flex items-center justify-between text-gray-400">
                    <span>Wallet Deduction</span>
                    <span className="font-semibold text-emerald-400">₹0.00</span>
                  </div>
                  <div className="flex items-center justify-between text-gray-400 pt-1 border-t border-white/5">
                    <span>Wallet Balance After Purchase</span>
                    <span className="font-semibold text-gray-200">₹{currentWalletBalance.toFixed(2)}</span>
                  </div>
                </div>
                <p className="text-[11px] text-gray-400 leading-relaxed">
                  Pay directly via PhonePe, Google Pay, Paytm, or UPI QR. No wallet deposit or deduction required.
                </p>
                <div className="flex flex-wrap gap-1.5 pt-0.5">
                  <span className="px-2 py-0.5 rounded bg-black/40 border border-white/10 text-[10px] text-gray-300">
                    PhonePe
                  </span>
                  <span className="px-2 py-0.5 rounded bg-black/40 border border-white/10 text-[10px] text-gray-300">
                    Google Pay
                  </span>
                  <span className="px-2 py-0.5 rounded bg-black/40 border border-white/10 text-[10px] text-gray-300">
                    Paytm
                  </span>
                  <span className="px-2 py-0.5 rounded bg-black/40 border border-white/10 text-[10px] text-gray-300">
                    UPI QR
                  </span>
                </div>
              </div>
            )}

            {/* Wallet Details Box */}
            {paymentMethod === 'wallet' && (
              <div className="p-4 rounded-xl bg-black/40 border border-white/10 space-y-3 mb-5 text-xs">
                <div className="flex items-center justify-between text-gray-400">
                  <span>Available Wallet Balance</span>
                  <span className="font-semibold text-white">₹{currentWalletBalance.toFixed(2)}</span>
                </div>
                <div className="flex items-center justify-between text-gray-400">
                  <span>Plan Cost</span>
                  <span className="font-semibold text-rose-400">-{formattedInrPrice}</span>
                </div>
                <div className="pt-2 border-t border-white/10 flex items-center justify-between">
                  <span className="text-gray-300">Projected Balance</span>
                  <span
                    className={`font-bold ${
                      isSufficientWalletBalance ? 'text-emerald-400' : 'text-rose-400'
                    }`}
                  >
                    {isSufficientWalletBalance
                      ? `₹${(currentWalletBalance - planPrice).toFixed(2)}`
                      : 'Insufficient Wallet Funds'}
                  </span>
                </div>
                {!isSufficientWalletBalance && (
                  <p className="text-[11px] text-amber-300 pt-1">
                    {gatewayEligible ? (
                      <>
                        Insufficient wallet funds. Select <strong>UPI Gateway</strong> above to pay directly without depositing into your wallet.
                      </>
                    ) : (
                      <>
                        Insufficient wallet balance ({`₹${currentWalletBalance.toFixed(2)}`}) for this plan ({formattedInrPrice}).
                      </>
                    )}
                  </p>
                )}
              </div>
            )}

            {/* Modal Actions */}
            <div className="flex flex-col sm:flex-row items-center justify-end gap-3">
              <Button
                onClick={onClose}
                variant="ghost"
                size="md"
                disabled={isProcessing}
                className="w-full sm:w-auto"
              >
                Cancel
              </Button>

              {paymentMethod === 'upi' ? (
                <Button
                  id="pay-via-upi-btn"
                  onClick={handleUpiCheckout}
                  variant="primary"
                  size="md"
                  disabled={isProcessing || !gatewayEligible}
                  className="w-full sm:w-auto"
                >
                  {isProcessing ? (
                    <span className="flex items-center gap-2">
                      <svg className="animate-spin w-4 h-4" fill="none" viewBox="0 0 24 24">
                        <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
                        <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8v8H4z" />
                      </svg>
                      {statusMessage || 'Processing...'}
                    </span>
                  ) : (
                    upiButtonLabel
                  )}
                </Button>
              ) : (
                <Button
                  id="pay-via-wallet-btn"
                  onClick={handleWalletPurchase}
                  variant="primary"
                  size="md"
                  disabled={isProcessing || !walletEligible}
                  className="w-full sm:w-auto"
                >
                  {isProcessing ? (
                    <span className="flex items-center gap-2">
                      <svg className="animate-spin w-4 h-4" fill="none" viewBox="0 0 24 24">
                        <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
                        <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8v8H4z" />
                      </svg>
                      Deploying...
                    </span>
                  ) : (
                    walletButtonLabel
                  )}
                </Button>
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

export default PurchaseConfirmationModal;
