export const FINANCIAL_PROVENANCE = Object.freeze({
  VERIFIED_LIVE: 'verified_live',
  VERIFIED_SANDBOX: 'verified_sandbox',
  STAGING: 'staging',
  MOCK: 'mock',
  AMBIGUOUS: 'ambiguous',
  CONTRADICTORY: 'contradictory',
});

/**
 * Classify a financial record's environment provenance using authoritative metadata
 * and gateway fields so historical sandbox or ambiguous records never pass as live.
 *
 * @param {Object|null} record
 * @param {Object} [options]
 * @param {'deposit'|'payment'|'withdrawal'|'transaction'} [options.kind='deposit']
 * @returns {'verified_live'|'verified_sandbox'|'staging'|'mock'|'ambiguous'|'contradictory'}
 */
export const classifyFinancialRecordProvenance = (record, { kind = 'deposit' } = {}) => {
  if (!record || typeof record !== 'object') {
    return FINANCIAL_PROVENANCE.AMBIGUOUS;
  }

  const provider = String(record.provider || record.gateway || '').trim().toLowerCase();
  const gatewayMode = String(record.gatewayMode || '').trim().toLowerCase();
  const metaGatewayMode = String(record.metadata?.gatewayMode || '').trim().toLowerCase();
  const environment = String(record.environment || '').trim().toLowerCase();
  const appEnv = String(record.metadata?.appEnv || '').trim().toLowerCase();
  const notesEnv = String(record.metadata?.notes?.environment || '').trim().toLowerCase();
  const orderId = String(record.orderId || '').trim();
  const paymentId = String(record.paymentId || '').trim();

  const hasMockSignal =
    provider === 'mock' ||
    provider === 'dev_simulation' ||
    gatewayMode === 'mock' ||
    gatewayMode === 'dev_simulation' ||
    metaGatewayMode === 'mock' ||
    metaGatewayMode === 'dev_simulation' ||
    record.metadata?.isDevSimulation === true ||
    Boolean(record.metadata?.mockSignature) ||
    orderId.startsWith('mock_ord_') ||
    paymentId.startsWith('mock_pay_') ||
    orderId.startsWith('sim_ord_') ||
    paymentId.startsWith('sim_pay_');

  const hasSandboxSignal =
    record.isTest === true ||
    gatewayMode === 'test' ||
    metaGatewayMode === 'test' ||
    record.metadata?.isRazorpayTestMode === true ||
    notesEnv === 'development' ||
    notesEnv === 'test';

  const hasStagingSignal = environment === 'staging' || appEnv === 'staging';

  const hasLiveSignal =
    gatewayMode === 'live' ||
    metaGatewayMode === 'live' ||
    environment === 'production' ||
    appEnv === 'production' ||
    notesEnv === 'production';

  const isRazorpay = provider === 'razorpay';
  const isBankTransfer = provider === 'bank_transfer';

  const hasModeConflict = Boolean(gatewayMode && metaGatewayMode && gatewayMode !== metaGatewayMode);
  const hasEnvConflict = Boolean(environment && appEnv && environment !== appEnv);
  const hasNotesLiveTestConflict =
    notesEnv === 'production' && (hasSandboxSignal || hasMockSignal || hasStagingSignal);
  const hasNotesTestLiveConflict =
    (notesEnv === 'development' || notesEnv === 'test') && hasLiveSignal;

  if (
    hasModeConflict ||
    hasEnvConflict ||
    hasNotesLiveTestConflict ||
    hasNotesTestLiveConflict ||
    (hasMockSignal && (hasLiveSignal || isRazorpay || isBankTransfer)) ||
    (hasStagingSignal && hasLiveSignal) ||
    (hasLiveSignal && (hasSandboxSignal || record.isTest === true))
  ) {
    return FINANCIAL_PROVENANCE.CONTRADICTORY;
  }

  if (hasMockSignal) {
    return FINANCIAL_PROVENANCE.MOCK;
  }

  if (hasStagingSignal) {
    return FINANCIAL_PROVENANCE.STAGING;
  }

  if (hasSandboxSignal) {
    return FINANCIAL_PROVENANCE.VERIFIED_SANDBOX;
  }

  const hasAuthoritativeProdEnv =
    environment === 'production' || appEnv === 'production' || notesEnv === 'production';

  if (kind === 'withdrawal') {
    if (environment === 'production' && record.isTest === false) {
      return FINANCIAL_PROVENANCE.VERIFIED_LIVE;
    }
    return FINANCIAL_PROVENANCE.AMBIGUOUS;
  }

  const hasAuthoritativeLiveGateway =
    gatewayMode === 'live' ||
    metaGatewayMode === 'live' ||
    (isBankTransfer && (gatewayMode === 'manual' || metaGatewayMode === 'manual'));

  if (hasAuthoritativeLiveGateway && hasAuthoritativeProdEnv && record.isTest === false) {
    return FINANCIAL_PROVENANCE.VERIFIED_LIVE;
  }

  return FINANCIAL_PROVENANCE.AMBIGUOUS;
};

export default {
  FINANCIAL_PROVENANCE,
  classifyFinancialRecordProvenance,
};
