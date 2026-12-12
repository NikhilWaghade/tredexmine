import mongoose from 'mongoose';

/**
 * ============================================================================
 * APPEND-ONLY FINANCIAL AUDIT LOG MODEL
 * ============================================================================
 *
 * Implements an immutable, append-only ledger for all manual administrative
 * resolutions and sensitive financial operations. Records reviewer identities,
 * decisions, dual-review authorizations, and exact before-and-after state snapshots.
 *
 * Immutability Guarantee:
 * Pre-hooks reject any update or delete operations on audit records.
 * ============================================================================
 */
const auditLogSchema = new mongoose.Schema(
  {
    entityType: {
      type: String,
      required: [true, 'Entity type is required for audit record'],
      enum: ['Withdrawal', 'Wallet', 'Transaction', 'System', 'WebhookEvent', 'Deposit', 'Payment', 'DailyEarning', 'UserPlan', 'ReconciliationRequest'],
      index: true,
    },
    entityId: {
      type: mongoose.Schema.Types.ObjectId,
      required: [true, 'Entity ID is required for audit record'],
      index: true,
    },
    operationReference: {
      type: String,
      trim: true,
      index: true,
    },
    action: {
      type: String,
      required: [true, 'Action name is required for audit record'],
      enum: [
        'QUARANTINE_RESOLVE_CONFIRM',
        'QUARANTINE_RESOLVE_CREDIT',
        'QUARANTINE_RESOLVE_REJECT',
        'AUDIT_INSPECT',
        'WEBHOOK_QUARANTINE_RECONCILE',
        'WITHDRAWAL_PAYOUT_REVEAL',
        'DEPOSIT_APPROVE_CREDIT',
        'DEPOSIT_REJECT',
        'DEPOSIT_HOLD',
        'DEPOSIT_RECONCILE_RECOVERY',
        'DEPOSIT_MISSING_PAYMENT_ID_QUARANTINE',
        'WALLET_HISTORICAL_QUARANTINE',
        'USER_PLAN_HISTORICAL_QUARANTINE',
        'WEBHOOK_REFUND_QUARANTINE',
        'PAYMENT_REFUND_QUARANTINE',
        'RECONCILIATION_REQUEST_INITIATED',
        'WITHDRAWAL_APPROVE',
        'WITHDRAWAL_PROCESS_UTR',
        'WITHDRAWAL_COMPLETE',
        'WITHDRAWAL_REJECT_REFUND',
        'WITHDRAWAL_HOLD',
        'WITHDRAWAL_STATUS_UPDATE',
        'DAILY_EARNING_POST',
        'DAILY_EARNING_FAIL',
        'DAILY_EARNING_REVERSE',
      ],
      index: true,
    },
    performedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: [true, 'Reviewer identity is required for audit record'],
      index: true,
    },
    secondReviewerBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      default: null,
    },
    decision: {
      type: String,
      required: [true, 'Resolution decision is required'],
      enum: [
        'CONFIRM_CREDIT_AND_SEAL',
        'APPLY_MISSING_CREDIT',
        'REJECT_REFUND',
        'RECONCILE_WEBHOOK',
        'REVEAL_PAYOUT',
        'APPROVE_DEPOSIT',
        'REJECT_DEPOSIT',
        'HOLD_DEPOSIT',
        'RECOVER_DEPOSIT',
        'QUARANTINE_DEPOSIT',
        'QUARANTINE_WALLET',
        'QUARANTINE_USER_PLAN',
        'QUARANTINE_REFUND',
        'INITIATE_MAKER_CHECKER',
        'APPROVE_WITHDRAWAL',
        'PROCESS_WITHDRAWAL',
        'COMPLETE_WITHDRAWAL',
        'REJECT_WITHDRAWAL',
        'HOLD_WITHDRAWAL',
        'UPDATE_WITHDRAWAL_STATUS',
        'POST_DAILY_EARNING',
        'FAIL_DAILY_EARNING',
        'REVERSE_DAILY_EARNING',
      ],
    },
    reason: {
      type: String,
      required: [true, 'Justification reason is required for manual resolution'],
      trim: true,
      minlength: [10, 'Justification reason must be at least 10 characters'],
    },
    stateBefore: {
      type: mongoose.Schema.Types.Mixed,
      required: [true, 'State snapshot before operation is required'],
    },
    stateAfter: {
      type: mongoose.Schema.Types.Mixed,
      required: [true, 'State snapshot after operation is required'],
    },
    ipAddress: {
      type: String,
      trim: true,
      default: '',
    },
  },
  {
    timestamps: { createdAt: true, updatedAt: false }, // Append-only: no updatedAt
  }
);

// Immutability Enforcement: Block updates, replacements, and deletes in Mongoose v9
const preventMutation = function () {
  const error = new Error('AuditLog records are strictly append-only and cannot be updated or deleted');
  error.statusCode = 403;
  throw error;
};

auditLogSchema.pre('updateOne', preventMutation);
auditLogSchema.pre('updateMany', preventMutation);
auditLogSchema.pre('findOneAndUpdate', preventMutation);
auditLogSchema.pre('deleteOne', preventMutation);
auditLogSchema.pre('deleteMany', preventMutation);
auditLogSchema.pre('findOneAndDelete', preventMutation);
auditLogSchema.pre('replaceOne', preventMutation);
auditLogSchema.pre('findOneAndReplace', preventMutation);
auditLogSchema.pre('deleteOne', { document: true, query: false }, preventMutation);
auditLogSchema.pre('save', function () {
  if (!this.isNew) {
    const error = new Error('AuditLog records are strictly append-only and cannot be updated or deleted');
    error.statusCode = 403;
    throw error;
  }
});

auditLogSchema.set('toJSON', {
  transform: (doc, ret) => {
    delete ret.__v;
    return ret;
  },
});

export const AuditLog = mongoose.model('AuditLog', auditLogSchema);
export default AuditLog;
