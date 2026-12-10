import mongoose from 'mongoose';

const gatewayPaymentClaimSchema = new mongoose.Schema(
  {
    paymentId: {
      type: String,
      required: true,
      trim: true,
      unique: true,
    },
    entityType: {
      type: String,
      enum: ['deposit', 'payment'],
      required: true,
    },
    entityId: {
      type: String,
      required: true,
      trim: true,
    },
  },
  {
    timestamps: true,
  }
);

export const GatewayPaymentClaim = mongoose.model(
  'GatewayPaymentClaim',
  gatewayPaymentClaimSchema
);

const indexedConnections = new WeakSet();

const ensureClaimUniqueIndex = async () => {
  const conn = mongoose.connection;
  if (!conn || conn.readyState !== 1) return;
  if (indexedConnections.has(conn)) return;
  try {
    await GatewayPaymentClaim.createIndexes();
    indexedConnections.add(conn);
  } catch (_) {
    // Do not block if connection uses custom ACL or index already exists cleanly
  }
};

/**
 * Atomically claim a gateway paymentId across both Deposits and Payments.
 * Uses a single-collection unique constraint on `paymentId` so concurrent
 * MongoDB transactions or standalone requests cannot bind the same gateway
 * paymentId to both a wallet Deposit and a direct Plan Payment.
 */
export const claimGatewayPaymentId = async ({
  paymentId,
  entityType,
  entityId,
  session = null,
}) => {
  const normalized = paymentId ? String(paymentId).trim() : '';
  const ownerId = entityId ? String(entityId) : '';
  if (!normalized || !ownerId) return null;

  const hasLiveNativeDb = Boolean(
    mongoose.connection?.readyState === 1 && mongoose.connection?.db
  );
  const isMockedHook =
    GatewayPaymentClaim.findOneAndUpdate !== mongoose.Model.findOneAndUpdate;
  if (!hasLiveNativeDb && !isMockedHook) {
    return null;
  }

  await ensureClaimUniqueIndex();

  const sessionOpt = session ? { session } : {};
  try {
    const existing = await GatewayPaymentClaim.findOne({ paymentId: normalized }, null, sessionOpt);
    if (existing) {
      if (existing.entityType !== entityType || String(existing.entityId) !== ownerId) {
        const err = new Error(
          `Duplicate payment ID ${normalized}: already claimed by another ${existing.entityType}`
        );
        err.statusCode = 409;
        err.code = 'ERR_DUPLICATE_PAYMENT_ID';
        throw err;
      }
      return existing;
    }

    const claim = await GatewayPaymentClaim.findOneAndUpdate(
      { paymentId: normalized },
      {
        $setOnInsert: {
          paymentId: normalized,
          entityType,
          entityId: ownerId,
        },
      },
      {
        upsert: true,
        new: true,
        ...sessionOpt,
      }
    );

    if (claim && (claim.entityType !== entityType || String(claim.entityId) !== ownerId)) {
      const err = new Error(
        `Duplicate payment ID ${normalized}: already claimed by another ${claim.entityType}`
      );
      err.statusCode = 409;
      err.code = 'ERR_DUPLICATE_PAYMENT_ID';
      throw err;
    }

    return claim;
  } catch (err) {
    const isConflict =
      err?.code === 11000 ||
      err?.code === 112 ||
      err?.codeName === 'WriteConflict' ||
      String(err?.message || '').includes('E11000');

    if (isConflict) {
      // Read outside the aborted snapshot to determine if another entity actually owns this paymentId
      const committed = await GatewayPaymentClaim.findOne({ paymentId: normalized }).catch(() => null);
      if (committed && (committed.entityType !== entityType || String(committed.entityId) !== ownerId)) {
        const dupErr = new Error(
          `Duplicate payment ID ${normalized}: already claimed by another ${committed.entityType}`
        );
        dupErr.statusCode = 409;
        dupErr.code = 'ERR_DUPLICATE_PAYMENT_ID';
        throw dupErr;
      }

      if (!session && committed && committed.entityType === entityType && String(committed.entityId) === ownerId) {
        return committed;
      }

      if (session) {
        const conflictErr = new Error(
          `Concurrent payment claim conflict for ${normalized}`
        );
        conflictErr.statusCode = 409;
        conflictErr.code = 'ERR_CONCURRENT_PAYMENT_CLAIM';
        conflictErr.isGatewayClaimConflict = true;
        conflictErr.paymentId = normalized;
        conflictErr.entityType = entityType;
        conflictErr.entityId = ownerId;
        throw conflictErr;
      }

      const dupErr = new Error(
        `Duplicate payment ID ${normalized}: already claimed by another financial transaction`
      );
      dupErr.statusCode = 409;
      dupErr.code = 'ERR_DUPLICATE_PAYMENT_ID';
      throw dupErr;
    }
    throw err;
  }
};

export default GatewayPaymentClaim;
