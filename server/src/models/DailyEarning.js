import mongoose from 'mongoose';

const dailyEarningSchema = new mongoose.Schema(
  {
    user: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: [true, 'User reference is required for daily earning'],
      index: true,
    },
    userPlan: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'UserPlan',
      required: [true, 'Subscription (UserPlan) reference is required for daily earning'],
      index: true,
    },
    plan: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Plan',
      index: true,
    },
    planName: {
      type: String,
      required: [true, 'Plan name snapshot is required'],
      trim: true,
    },
    earningDate: {
      type: String,
      required: [true, 'Business earning date (YYYY-MM-DD) is required'],
      trim: true,
      match: [/^\d{4}-\d{2}-\d{2}$/, 'earningDate must be formatted as YYYY-MM-DD'],
      index: true,
    },
    earningDayDate: {
      type: Date,
      required: [true, 'Earning timestamp date is required'],
    },
    timezone: {
      type: String,
      trim: true,
      default: 'Asia/Kolkata',
    },
    dayNumber: {
      type: Number,
      min: [1, 'Day number must be at least 1'],
    },
    eligiblePrincipal: {
      type: Number,
      required: [true, 'Eligible principal snapshot is required'],
      min: [0, 'Eligible principal cannot be negative'],
    },
    dailyRoiRate: {
      type: Number,
      required: [true, 'Approved daily rate snapshot is required'],
      min: [0, 'Approved daily rate cannot be negative'],
    },
    amount: {
      type: Number,
      required: [true, 'Daily earning amount is required'],
      min: [0, 'Daily earning amount cannot be negative'],
    },
    amountPaise: {
      type: Number,
      required: [true, 'Daily earning amount in paise is required'],
      min: [0, 'Daily earning amount in paise cannot be negative'],
      validate: {
        validator: Number.isInteger,
        message: 'amountPaise must be an integer',
      },
    },
    transaction: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Transaction',
      default: null,
    },
    transactionReference: {
      type: String,
      required: [true, 'Transaction reference is required'],
      trim: true,
      index: true,
    },
    status: {
      type: String,
      enum: {
        values: ['PENDING', 'POSTED', 'REVERSED', 'FAILED'],
        message: 'Status must be PENDING, POSTED, REVERSED, or FAILED',
      },
      default: 'PENDING',
      index: true,
    },
    postedAt: {
      type: Date,
      default: null,
    },
    reversedAt: {
      type: Date,
      default: null,
    },
    reversalReason: {
      type: String,
      trim: true,
      default: '',
    },
    failureReason: {
      type: String,
      trim: true,
      default: '',
    },
    attempts: {
      type: Number,
      default: 1,
      min: [1, 'Attempts must be at least 1'],
    },
    description: {
      type: String,
      trim: true,
      default: '',
    },
    metadata: {
      type: mongoose.Schema.Types.Mixed,
      default: {},
    },
    isTest: {
      type: Boolean,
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

// Strictly enforce at most ONE daily earning record per subscription per business date
dailyEarningSchema.index({ userPlan: 1, earningDate: 1 }, { unique: true });

// Query optimization indexes for user history & batch status scans
dailyEarningSchema.index({ user: 1, status: 1, earningDate: -1 });
dailyEarningSchema.index({ userPlan: 1, status: 1 });

dailyEarningSchema.set('toJSON', {
  transform: (doc, ret) => {
    delete ret.__v;
    return ret;
  },
});

export const DailyEarning = mongoose.model('DailyEarning', dailyEarningSchema);
export default DailyEarning;
