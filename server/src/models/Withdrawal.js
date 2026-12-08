import mongoose from 'mongoose';

const withdrawalSchema = new mongoose.Schema(
  {
    user: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: [true, 'User reference is required for withdrawal'],
      index: true,
    },
    wallet: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Wallet',
      required: [true, 'Wallet reference is required for withdrawal'],
      index: true,
    },
    amount: {
      type: Number,
      required: [true, 'Withdrawal amount is required'],
      min: [1, 'Withdrawal amount must be at least 1 INR'],
    },
    currency: {
      type: String,
      default: 'INR',
      trim: true,
      uppercase: true,
    },
    withdrawalReference: {
      type: String,
      required: [true, 'Unique withdrawal reference is required'],
      unique: true,
      trim: true,
      index: true,
    },
    status: {
      type: String,
      enum: {
        values: [
          'PENDING',
          'PENDING_ADMIN_APPROVAL',
          'APPROVED',
          'REJECTED',
          'PROCESSING',
          'COMPLETED',
          'FAILED',
          'CANCELLED',
          'ON_HOLD',
          'QUARANTINED',
        ],
        message: 'Invalid withdrawal status: {VALUE}',
      },
      default: 'PENDING',
      index: true,
    },
    utr: {
      type: String,
      trim: true,
      sparse: true,
      index: true,
    },
    payoutVerificationSource: {
      type: String,
      trim: true,
      default: '',
    },
    payoutVerifiedAt: {
      type: Date,
      default: null,
    },
    payoutVerifiedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      default: null,
    },
    idempotencyKey: {
      type: String,
      trim: true,
      index: true,
    },
    payoutMethod: {
      type: String,
      enum: ['upi', 'bank_transfer'],
      default: 'upi',
    },
    payoutDetails: {
      accountHolderName: {
        type: String,
        trim: true,
        default: '',
      },
      bankName: {
        type: String,
        trim: true,
        default: '',
      },
      maskedIdentifier: {
        type: String,
        trim: true,
        default: '',
      },
      encryptedData: {
        type: String,
        default: '',
      },
      encryptionIv: {
        type: String,
        default: '',
      },
      encryptionTag: {
        type: String,
        default: '',
      },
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
    rejectionReason: {
      type: String,
      trim: true,
      default: '',
    },
    adminNotes: {
      type: String,
      trim: true,
      default: '',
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
    refundIssued: {
      type: Boolean,
      default: false,
    },
    metadata: {
      type: mongoose.Schema.Types.Mixed,
      default: {},
    },
    isTest: {
      type: Boolean,
      default: true,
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

// Indexes for query performance and idempotency protection
withdrawalSchema.index({ user: 1, createdAt: -1 });
withdrawalSchema.index({ status: 1, createdAt: -1 });
withdrawalSchema.index({ user: 1, idempotencyKey: 1 }, { unique: true, sparse: true });

withdrawalSchema.set('toJSON', {
  transform: (doc, ret) => {
    delete ret.__v;
    return ret;
  },
});

export const Withdrawal = mongoose.model('Withdrawal', withdrawalSchema);
export default Withdrawal;
