import mongoose from 'mongoose';

const depositSchema = new mongoose.Schema(
  {
    user: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: [true, 'User reference is required for deposit'],
      index: true,
    },
    wallet: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Wallet',
      required: [true, 'Wallet reference is required for deposit'],
      index: true,
    },
    amount: {
      type: Number,
      required: [true, 'Deposit amount is required'],
      min: [1, 'Deposit amount must be at least 1 INR'],
    },
    currency: {
      type: String,
      default: 'INR',
      trim: true,
      uppercase: true,
    },
    depositReference: {
      type: String,
      required: [true, 'Unique deposit reference is required'],
      unique: true,
      trim: true,
      index: true,
    },
    provider: {
      type: String,
      enum: {
        values: ['razorpay', 'mock', 'bank_transfer'],
        message: 'Deposit provider must be razorpay, mock, or bank_transfer',
      },
      default: 'mock',
    },
    orderId: {
      type: String,
      trim: true,
      index: true,
    },
    paymentId: {
      type: String,
      trim: true,
    },
    utr: {
      type: String,
      trim: true,
    },
    payerName: {
      type: String,
      trim: true,
    },
    paymentDate: {
      type: Date,
    },
    receiptNotes: {
      type: String,
      trim: true,
    },
    receiptUrl: {
      type: String,
      trim: true,
    },
    reviewedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      default: null,
    },
    reviewedAt: {
      type: Date,
      default: null,
    },
    adminNotes: {
      type: String,
      trim: true,
      default: '',
    },
    rejectionReason: {
      type: String,
      trim: true,
      default: '',
    },
    statusHistory: [
      {
        status: {
          type: String,
          required: true,
        },
        changedBy: {
          type: mongoose.Schema.Types.ObjectId,
          ref: 'User',
          default: null,
        },
        changedAt: {
          type: Date,
          default: Date.now,
        },
        notes: {
          type: String,
          trim: true,
          default: '',
        },
      },
    ],
    status: {
      type: String,
      enum: {
        values: [
          'created',
          'pending',
          'completed',
          'failed',
          'cancelled',
          'PENDING_VERIFICATION',
          'APPROVED',
          'REJECTED',
          'COMPLETED',
          'ON_HOLD',
        ],
        message: 'Invalid deposit status: {VALUE}',
      },
      default: 'created',
      index: true,
    },
    idempotencyKey: {
      type: String,
      trim: true,
      sparse: true,
      index: true,
    },
    reservationToken: {
      type: String,
      trim: true,
      default: null,
    },
    leaseExpiresAt: {
      type: Date,
      default: null,
      index: true,
    },
    creditedAt: {
      type: Date,
    },
    failureReason: {
      type: String,
      trim: true,
    },
    metadata: {
      type: mongoose.Schema.Types.Mixed,
      default: {},
    },
    isTest: {
      type: Boolean,
      default: true,
    },
    gatewayMode: {
      type: String,
      enum: {
        values: ['live', 'test', 'mock', 'manual'],
        message: 'gatewayMode must be live, test, mock, or manual',
      },
      trim: true,
    },
    environment: {
      type: String,
      trim: true,
    },
  },
  {
    timestamps: true,
  }
);

// Compound index for querying user deposits ordered by recency
depositSchema.index({ user: 1, createdAt: -1 });
// Unique sparse index for UTR to prevent duplicate bank deposits
depositSchema.index({ utr: 1 }, { unique: true, sparse: true });
// Enforce uniqueness for non-empty gateway payment IDs without colliding on null fields
depositSchema.index(
  { paymentId: 1 },
  {
    name: 'unique_deposit_paymentId',
    unique: true,
    partialFilterExpression: { paymentId: { $gt: '' } },
  }
);
// Enforce per-user idempotency key uniqueness for non-empty keys
depositSchema.index(
  { user: 1, idempotencyKey: 1 },
  {
    name: 'unique_deposit_user_idempotencyKey',
    unique: true,
    partialFilterExpression: { idempotencyKey: { $gt: '' } },
  }
);

depositSchema.set('toJSON', {
  transform: (doc, ret) => {
    delete ret.__v;
    return ret;
  },
});

export const Deposit = mongoose.model('Deposit', depositSchema);
export default Deposit;
