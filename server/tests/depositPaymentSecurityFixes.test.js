import { describe, it, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import mongoose from 'mongoose';
import app from '../src/app.js';
import { User } from '../src/models/User.js';
import { Wallet } from '../src/models/Wallet.js';
import { Deposit } from '../src/models/Deposit.js';
import { Payment } from '../src/models/Payment.js';
import { Transaction } from '../src/models/Transaction.js';
import { WebhookEvent } from '../src/models/WebhookEvent.js';
import { generateAccessToken } from '../src/utils/tokenService.js';
import { getRazorpayInstance } from '../src/config/razorpay.js';
import {
  createDepositIntent,
  verifyDeposit,
  cancelDepositIntent,
  renewDepositReservationLease,
  transitionDepositReservationFenced,
} from '../src/services/walletService.js';
import { handleWebhookEvent } from '../src/services/paymentService.js';

describe('Deposit Payment Security, Idempotency, Uniqueness & Cancellation Tests', () => {
  let server;
  let baseUrl;
  let savedEnv;

  const userId = new mongoose.Types.ObjectId();
  const otherUserId = new mongoose.Types.ObjectId();

  let userToken;
  let otherUserToken;

  let rzpOrderCounter = 0;

  // In-memory data stores
  let users = new Map();
  let wallets = new Map();
  let deposits = new Map();
  let transactions = [];
  let webhookEvents = new Map();

  // Original model/gateway hooks
  let origUserFindById;
  let origWalletFindOne;
  let origWalletFindOneAndUpdate;
  let origDepositCreate;
  let origDepositFindOne;
  let origDepositFindById;
  let origDepositFindOneAndUpdate;
  let origDepositUpdateOne;
  let origPaymentFindOne;
  let origTransactionCreate;
  let origTransactionFindOne;
  let origTransactionFindOneAndUpdate;
  let origWebhookEventCreate;
  let origWebhookEventFindOne;
  let origWebhookEventFindOneAndUpdate;
  let origWebhookEventUpdateOne;
  let origRzpOrdersCreate;
  let origRzpOrdersAll;

  const signRazorpayPayment = (orderId, paymentId) =>
    crypto
      .createHmac('sha256', process.env.RAZORPAY_KEY_SECRET)
      .update(`${orderId}|${paymentId}`)
      .digest('hex');

  const signWebhookBody = (rawBody) =>
    crypto
      .createHmac('sha256', process.env.RAZORPAY_WEBHOOK_SECRET)
      .update(rawBody)
      .digest('hex');

  before(async () => {
    savedEnv = {
      NODE_ENV: process.env.NODE_ENV,
      JWT_SECRET: process.env.JWT_SECRET,
      JWT_REFRESH_SECRET: process.env.JWT_REFRESH_SECRET,
      RAZORPAY_KEY_ID: process.env.RAZORPAY_KEY_ID,
      RAZORPAY_KEY_SECRET: process.env.RAZORPAY_KEY_SECRET,
      RAZORPAY_WEBHOOK_SECRET: process.env.RAZORPAY_WEBHOOK_SECRET,
    };

    process.env.NODE_ENV = 'test';
    process.env.JWT_SECRET = 'test_deposit_security_access_secret_0123456789';
    process.env.JWT_REFRESH_SECRET = 'test_deposit_security_refresh_secret_9876543210';
    process.env.RAZORPAY_KEY_ID = 'rzp_test_deposit_security_key_123';
    process.env.RAZORPAY_KEY_SECRET = 'rzp_test_deposit_security_secret_456';
    process.env.RAZORPAY_WEBHOOK_SECRET = 'rzp_test_webhook_secret_min_32_characters_long_789';

    userToken = generateAccessToken({ id: userId, role: 'user' });
    otherUserToken = generateAccessToken({ id: otherUserId, role: 'user' });

    origUserFindById = User.findById;
    origWalletFindOne = Wallet.findOne;
    origWalletFindOneAndUpdate = Wallet.findOneAndUpdate;
    origDepositCreate = Deposit.create;
    origDepositFindOne = Deposit.findOne;
    origDepositFindById = Deposit.findById;
    origDepositFindOneAndUpdate = Deposit.findOneAndUpdate;
    origDepositUpdateOne = Deposit.updateOne;
    origPaymentFindOne = Payment.findOne;
    origTransactionCreate = Transaction.create;
    origTransactionFindOne = Transaction.findOne;
    origTransactionFindOneAndUpdate = Transaction.findOneAndUpdate;
    origWebhookEventCreate = WebhookEvent.create;
    origWebhookEventFindOne = WebhookEvent.findOne;
    origWebhookEventFindOneAndUpdate = WebhookEvent.findOneAndUpdate;
    origWebhookEventUpdateOne = WebhookEvent.updateOne;

    const rzpOrders = new Map();
    const rzpInstance = getRazorpayInstance();
    if (rzpInstance?.orders) {
      origRzpOrdersCreate = rzpInstance.orders.create;
      origRzpOrdersAll = rzpInstance.orders.all;
      rzpInstance.orders.create = async ({ amount, currency = 'INR', notes = {} }) => {
        rzpOrderCounter += 1;
        const order = {
          id: `order_sec_${rzpOrderCounter}_${Date.now()}`,
          amount,
          currency,
          notes,
          status: 'created',
        };
        rzpOrders.set(order.id, order);
        return order;
      };
      rzpInstance.orders.all = async () => ({
        entity: 'collection',
        count: 0,
        items: [],
      });
      rzpInstance.orders.fetch = async (orderId) =>
        rzpOrders.get(orderId) || { id: orderId, status: 'paid', currency: 'INR' };
      rzpInstance.orders.fetchPayments = async (orderId) => {
        const matchingDeposit = Array.from(deposits.values()).find((d) => d.orderId === orderId);
        const ord = rzpOrders.get(orderId);
        if (!matchingDeposit && !ord) {
          return { entity: 'collection', count: 0, items: [] };
        }
        return {
          entity: 'collection',
          count: 1,
          items: [
            {
              id: `pay_sec_${orderId}`,
              order_id: orderId,
              amount: ord?.amount ?? Math.round((matchingDeposit?.amount || 0) * 100),
              currency: matchingDeposit?.currency || ord?.currency || 'INR',
              notes: { userId: String(matchingDeposit?.user || userId) },
              status: 'captured',
              captured: true,
              amount_refunded: 0,
            },
          ],
        };
      };
    }
    if (rzpInstance?.payments) {
      rzpInstance.payments.fetch = async (paymentId) => {
        const allDeps = Array.from(deposits.values());
        const linkedDep =
          allDeps.find((d) => d.paymentId === paymentId) ||
          allDeps.find((d) => ['created', 'pending'].includes(d.status)) ||
          allDeps[allDeps.length - 1];
        const ord = linkedDep ? rzpOrders.get(linkedDep.orderId) : null;
        return {
          id: paymentId,
          order_id: linkedDep?.orderId || Array.from(rzpOrders.keys()).pop() || '',
          amount: ord?.amount ?? Math.round((linkedDep?.amount || 500) * 100),
          currency: linkedDep?.currency || ord?.currency || 'INR',
          notes: { userId: String(linkedDep?.user || userId) },
          status: 'captured',
          captured: true,
          amount_refunded: 0,
        };
      };
    }

    await new Promise((resolve) => {
      server = app.listen(0, '127.0.0.1', () => {
        baseUrl = `http://127.0.0.1:${server.address().port}`;
        resolve();
      });
    });
  });

  after(async () => {
    User.findById = origUserFindById;
    Wallet.findOne = origWalletFindOne;
    Wallet.findOneAndUpdate = origWalletFindOneAndUpdate;
    Deposit.create = origDepositCreate;
    Deposit.findOne = origDepositFindOne;
    Deposit.findById = origDepositFindById;
    Deposit.findOneAndUpdate = origDepositFindOneAndUpdate;
    Deposit.updateOne = origDepositUpdateOne;
    Payment.findOne = origPaymentFindOne;
    Transaction.create = origTransactionCreate;
    Transaction.findOne = origTransactionFindOne;
    Transaction.findOneAndUpdate = origTransactionFindOneAndUpdate;
    WebhookEvent.create = origWebhookEventCreate;
    WebhookEvent.findOne = origWebhookEventFindOne;
    WebhookEvent.findOneAndUpdate = origWebhookEventFindOneAndUpdate;
    WebhookEvent.updateOne = origWebhookEventUpdateOne;

    const rzpInstance = getRazorpayInstance();
    if (rzpInstance?.orders && origRzpOrdersCreate) {
      rzpInstance.orders.create = origRzpOrdersCreate;
    }
    if (rzpInstance?.orders && origRzpOrdersAll) {
      rzpInstance.orders.all = origRzpOrdersAll;
    }

    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }

    if (server) {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  beforeEach(() => {
    rzpOrderCounter = 0;
    users.clear();
    wallets.clear();
    deposits.clear();
    transactions = [];
    webhookEvents.clear();

    users.set(String(userId), { _id: userId, name: 'Test User', email: 'u1@test.in', role: 'user', isActive: true });
    users.set(String(otherUserId), { _id: otherUserId, name: 'Other User', email: 'u2@test.in', role: 'user', isActive: true });

    wallets.set(String(userId), {
      _id: new mongoose.Types.ObjectId(),
      user: userId,
      balance: 1000,
      lockedBalance: 0,
      totalWithdrawn: 0,
      processedOperations: [],
      save: async function () {
        return this;
      },
      toJSON: function () {
        return { ...this };
      },
    });
    wallets.set(String(otherUserId), {
      _id: new mongoose.Types.ObjectId(),
      user: otherUserId,
      balance: 500,
      lockedBalance: 0,
      totalWithdrawn: 0,
      processedOperations: [],
      save: async function () {
        return this;
      },
      toJSON: function () {
        return { ...this };
      },
    });

    User.findById = (id) => ({
      select: () => Promise.resolve(users.get(String(id)) || null),
    });

    Payment.findOne = () => null;

    Wallet.findOne = (query) => {
      const w = wallets.get(String(query.user));
      return Promise.resolve(w ? { ...w } : null);
    };

    Wallet.findOneAndUpdate = async (query, update) => {
      const uId = String(query.user);
      const w = wallets.get(uId);
      if (!w) return null;

      if (query.processedOperations?.$ne && w.processedOperations.includes(query.processedOperations.$ne)) {
        return null;
      }

      if (update.$inc?.balance !== undefined) {
        w.balance += update.$inc.balance;
      }
      if (update.$addToSet?.processedOperations) {
        if (!w.processedOperations.includes(update.$addToSet.processedOperations)) {
          w.processedOperations.push(update.$addToSet.processedOperations);
        }
      }

      wallets.set(uId, w);
      return { ...w };
    };

    Deposit.create = async (doc) => {
      const item = Array.isArray(doc) ? doc[0] : doc;
      // Enforce partial unique idempotencyKey and paymentId constraints
      if (item.idempotencyKey) {
        for (const d of deposits.values()) {
          if (String(d.user) === String(item.user) && d.idempotencyKey === item.idempotencyKey) {
            const err = new Error('E11000 duplicate key error collection: deposits index: unique_deposit_user_idempotencyKey');
            err.code = 11000;
            throw err;
          }
        }
      }
      if (item.paymentId) {
        for (const d of deposits.values()) {
          if (d.paymentId === item.paymentId) {
            const err = new Error('E11000 duplicate key error collection: deposits index: unique_deposit_paymentId');
            err.code = 11000;
            throw err;
          }
        }
      }

      const id = new mongoose.Types.ObjectId();
      const created = {
        _id: id,
        status: 'created',
        reservationToken: null,
        leaseExpiresAt: null,
        statusHistory: [],
        ...item,
        createdAt: new Date(),
        updatedAt: new Date(),
        save: async function () {
          deposits.set(String(this._id), this);
          return this;
        },
        toObject: function () {
          return { ...this };
        },
      };
      deposits.set(String(id), created);
      return Array.isArray(doc) ? [created] : created;
    };

    Deposit.findOne = (query) => {
      for (const d of deposits.values()) {
        if (query._id?.$ne && String(d._id) === String(query._id.$ne)) continue;
        if (query.user && String(d.user) !== String(query.user)) continue;
        if (query.idempotencyKey && d.idempotencyKey !== query.idempotencyKey) continue;
        if (query.depositReference && d.depositReference !== query.depositReference) continue;
        if (query.orderId && d.orderId !== query.orderId) continue;
        if (query.paymentId && d.paymentId !== query.paymentId) continue;
        return Promise.resolve(d);
      }
      return Promise.resolve(null);
    };

    Deposit.findById = (id) => Promise.resolve(deposits.get(String(id)) || null);

    Deposit.findOneAndUpdate = async (query, update) => {
      const d = deposits.get(String(query._id));
      if (!d) return null;
      if (query.user && String(d.user) !== String(query.user)) return null;
      if (query.status?.$in && !query.status.$in.includes(d.status)) return null;
      if (query.provider?.$ne && d.provider === query.provider.$ne) return null;
      if ('reservationToken' in query) {
        const expectedTok = query.reservationToken === undefined ? null : query.reservationToken;
        if ((d.reservationToken ?? null) !== expectedTok) return null;
      }
      if (query.leaseExpiresAt?.$lte) {
        if (!d.leaseExpiresAt || new Date(d.leaseExpiresAt).getTime() > new Date(query.leaseExpiresAt.$lte).getTime()) {
          return null;
        }
      }

      const nextPaymentId = update.$set?.paymentId;
      if (nextPaymentId) {
        for (const other of deposits.values()) {
          if (String(other._id) !== String(d._id) && other.paymentId === nextPaymentId) {
            const err = new Error('E11000 duplicate key error collection: deposits index: unique_deposit_paymentId');
            err.code = 11000;
            throw err;
          }
        }
      }

      if (update.$set) {
        for (const [k, v] of Object.entries(update.$set)) {
          if (k.startsWith('metadata.')) {
            d.metadata = { ...d.metadata, [k.slice(9)]: v };
          } else {
            d[k] = v;
          }
        }
      }
      if (update.$push?.statusHistory) {
        if (!Array.isArray(d.statusHistory)) d.statusHistory = [];
        d.statusHistory.push(update.$push.statusHistory);
      }
      deposits.set(String(d._id), d);
      return { ...d };
    };

    Deposit.updateOne = async (query, update) => {
      const d = deposits.get(String(query._id));
      if (d && update.$set) {
        for (const [k, v] of Object.entries(update.$set)) {
          if (k.startsWith('metadata.')) {
            d.metadata = { ...d.metadata, [k.slice(9)]: v };
          } else {
            d[k] = v;
          }
        }
        deposits.set(String(d._id), d);
      }
      return { acknowledged: true, modifiedCount: d ? 1 : 0 };
    };

    Transaction.create = async (doc) => {
      const items = Array.isArray(doc) ? doc : [doc];
      for (const item of items) {
        if (transactions.some((t) => t.reference && t.reference === item.reference)) {
          const err = new Error('E11000 duplicate key error collection: transactions index: reference_1');
          err.code = 11000;
          throw err;
        }
      }
      const created = items.map((t) => ({ _id: new mongoose.Types.ObjectId(), ...t }));
      transactions.push(...created);
      return Array.isArray(doc) ? created : created[0];
    };

    Transaction.findOne = async (query) => {
      return (
        transactions.find(
          (t) =>
            (!query.reference || t.reference === query.reference) &&
            (!query.referenceId || t.referenceId === query.referenceId) &&
            (!query.type || t.type === query.type)
        ) || null
      );
    };

    Transaction.findOneAndUpdate = async (query, update) => {
      let found = transactions.find(
        (t) => t.referenceId === query.referenceId && t.type === query.type
      );
      if (!found && update.$setOnInsert) {
        found = { _id: new mongoose.Types.ObjectId(), ...update.$setOnInsert };
        transactions.push(found);
      }
      return found ? { ...found } : null;
    };

    WebhookEvent.create = async (doc) => {
      const item = Array.isArray(doc) ? doc[0] : doc;
      const key = `${item.provider || 'razorpay'}:${item.eventId}`;
      if (webhookEvents.has(key)) {
        const err = new Error('E11000 duplicate key error collection: webhookevents index: provider_1_eventId_1');
        err.code = 11000;
        throw err;
      }
      const created = { _id: new mongoose.Types.ObjectId(), createdAt: new Date(), ...item };
      webhookEvents.set(key, created);
      return created;
    };

    WebhookEvent.findOne = async (query) => {
      const key = `${query.provider || 'razorpay'}:${query.eventId}`;
      return webhookEvents.get(key) || null;
    };

    WebhookEvent.findOneAndUpdate = async (query, update) => {
      const key = `${query.provider || 'razorpay'}:${query.eventId}`;
      const doc = webhookEvents.get(key);
      if (!doc || (query.status && doc.status !== query.status)) return null;
      if (update.$set) Object.assign(doc, update.$set);
      if (update.$inc?.attempts) doc.attempts = (doc.attempts || 0) + update.$inc.attempts;
      webhookEvents.set(key, doc);
      return doc;
    };

    WebhookEvent.updateOne = async (query, update) => {
      const key = `${query.provider || 'razorpay'}:${query.eventId}`;
      const doc = webhookEvents.get(key);
      if (doc && update.$set) {
        for (const [k, v] of Object.entries(update.$set)) {
          if (k.startsWith('metadata.')) {
            doc.metadata = { ...doc.metadata, [k.slice(9)]: v };
          } else {
            doc[k] = v;
          }
        }
        webhookEvents.set(key, doc);
      }
      return { acknowledged: true };
    };
  });

  it('1 & 2. Creates deposit intent and replays exact shape cleanly on duplicate idempotency key', async () => {
    const res1 = await fetch(`${baseUrl}/api/v1/wallet/deposit/intent`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${userToken}`,
      },
      body: JSON.stringify({
        amount: 500,
        provider: 'razorpay',
        idempotencyKey: 'idem_replay_001',
      }),
    });

    assert.strictEqual(res1.status, 201);
    const body1 = await res1.json();
    assert.strictEqual(body1.success, true);
    assert.strictEqual(body1.data.amount, 500);
    assert.strictEqual(body1.data.provider, 'razorpay');
    assert.strictEqual(body1.data.status, 'created');
    assert.strictEqual(body1.data.isTest, false);
    assert.strictEqual(body1.data.isIdempotent, false);
    assert.strictEqual(body1.data.keyId, process.env.RAZORPAY_KEY_ID);
    assert.strictEqual(rzpOrderCounter, 1);

    // Replay same idempotencyKey -> returns flat client shape without new Razorpay order
    const res2 = await fetch(`${baseUrl}/api/v1/wallet/deposit/intent`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${userToken}`,
      },
      body: JSON.stringify({
        amount: 500,
        provider: 'razorpay',
        idempotencyKey: 'idem_replay_001',
      }),
    });

    assert.strictEqual(res2.status, 201);
    const body2 = await res2.json();
    assert.strictEqual(body2.data.depositReference, body1.data.depositReference);
    assert.strictEqual(body2.data.orderId, body1.data.orderId);
    assert.strictEqual(body2.data.keyId, body1.data.keyId);
    assert.strictEqual(body2.data.isIdempotent, true);
    assert.strictEqual(rzpOrderCounter, 1, 'Must NOT call razorpay.orders.create twice for same idempotencyKey');

    // Reusing same idempotencyKey with different amount fails cleanly with 409
    const mismatchRes = await fetch(`${baseUrl}/api/v1/wallet/deposit/intent`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${userToken}`,
      },
      body: JSON.stringify({
        amount: 900,
        provider: 'razorpay',
        idempotencyKey: 'idem_replay_001',
      }),
    });
    assert.strictEqual(mismatchRes.status, 409);

    // Reusing same idempotencyKey with different provider fails cleanly with 409
    const mismatchProviderRes = await fetch(`${baseUrl}/api/v1/wallet/deposit/intent`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${userToken}`,
      },
      body: JSON.stringify({
        amount: 500,
        provider: 'mock',
        idempotencyKey: 'idem_replay_001',
      }),
    });
    assert.strictEqual(mismatchProviderRes.status, 409);

    // Different user using the same idempotencyKey cannot access user 1's deposit
    const otherRes = await fetch(`${baseUrl}/api/v1/wallet/deposit/intent`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${otherUserToken}`,
      },
      body: JSON.stringify({
        amount: 500,
        provider: 'razorpay',
        idempotencyKey: 'idem_replay_001',
      }),
    });
    assert.strictEqual(otherRes.status, 201);
    const otherBody = await otherRes.json();
    assert.notStrictEqual(otherBody.data.depositReference, body1.data.depositReference);

    // Wallet untouched before verification
    assert.strictEqual(wallets.get(String(userId)).balance, 1000);
  });

  it('3. Protects against duplicate clicks, modal loading race, and preserves key & sandbox mode checks on frontend', () => {
    const walletPagePath = path.resolve(process.cwd(), '../client/src/pages/Wallet/index.jsx');
    const src = fs.readFileSync(walletPagePath, 'utf8');

    assert.match(src, /const depositLockRef = useRef\(false\);/);
    assert.match(src, /const depositAttemptRef = useRef\(\{ key: null, signature: null \}\);/);
    assert.match(src, /let keepSubmittingWhileModalOpen = false;/);
    assert.match(src, /keepSubmittingWhileModalOpen = true;/);
    assert.match(src, /gatewayConfig\.isSandbox\s*\?\s*'Test Gateway'\s*:\s*'Live Gateway'/);
    assert.match(src, /cancelDepositIntent\(/);
  });

  it('4, 5 & 6. Enforces amount bounds [100, 500000] and 2-decimal precision at both HTTP and service layers', async () => {
    // Minimum valid (100) and Maximum valid (500000) succeed
    const minOk = await createDepositIntent(userId, { amount: 100, provider: 'razorpay', idempotencyKey: 'min_100' });
    assert.strictEqual(minOk.amount, 100);
    const maxOk = await createDepositIntent(userId, { amount: 500000, provider: 'razorpay', idempotencyKey: 'max_500k' });
    assert.strictEqual(maxOk.amount, 500000);

    const badAmounts = [0, -100, 50, 99.99, 500000.01, 500001, 100.123, Number.NaN, Number.POSITIVE_INFINITY, 'invalid', null, true];
    for (const bad of badAmounts) {
      await assert.rejects(
        () => createDepositIntent(userId, { amount: bad, provider: 'razorpay' }),
        (err) => err.statusCode === 400
      );

      const httpRes = await fetch(`${baseUrl}/api/v1/wallet/deposit/intent`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${userToken}`,
        },
        body: JSON.stringify({ amount: bad, provider: 'razorpay' }),
      });
      assert.strictEqual(httpRes.status, 400);
    }
  });

  it('7. Declares partial unique paymentId index in Deposit model and rejects duplicate paymentId across deposits', async () => {
    const indexes = Deposit.schema.indexes();
    const paymentIdx = indexes.find(([fields]) => fields.paymentId === 1);
    assert.ok(paymentIdx, 'Deposit schema must define paymentId index');
    assert.strictEqual(paymentIdx[1].unique, true);
    assert.deepStrictEqual(paymentIdx[1].partialFilterExpression, { paymentId: { $gt: '' } });

    const dep1 = await createDepositIntent(userId, { amount: 250, provider: 'razorpay', idempotencyKey: 'dup_pid_1' });
    const dep2 = await createDepositIntent(userId, { amount: 250, provider: 'razorpay', idempotencyKey: 'dup_pid_2' });

    const sharedPayId = 'pay_unique_guard_001';
    await verifyDeposit(userId, {
      depositReference: dep1.depositReference,
      orderId: dep1.orderId,
      paymentId: sharedPayId,
      signature: signRazorpayPayment(dep1.orderId, sharedPayId),
    });

    await assert.rejects(
      () =>
        verifyDeposit(userId, {
          depositReference: dep2.depositReference,
          orderId: dep2.orderId,
          paymentId: sharedPayId,
          signature: signRazorpayPayment(dep2.orderId, sharedPayId),
        }),
      (err) => err.statusCode === 409 && /Duplicate payment ID/i.test(err.message)
    );
    assert.strictEqual(wallets.get(String(userId)).balance, 1250);
  });

  it('8, 9, 10, 11 & 15. Verifies Razorpay HMAC, rejects invalid sig, deduplicates webhooks, handles concurrent verify+webhook strictly once', async () => {
    // Invalid signature -> 400 + failed status + zero wallet change
    const badDep = await createDepositIntent(userId, { amount: 400, provider: 'razorpay', idempotencyKey: 'bad_sig_01' });
    const badRes = await fetch(`${baseUrl}/api/v1/wallet/deposit/verify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${userToken}` },
      body: JSON.stringify({
        depositReference: badDep.depositReference,
        orderId: badDep.orderId,
        paymentId: 'pay_bad_001',
        signature: '0'.repeat(64),
      }),
    });
    assert.strictEqual(badRes.status, 400);
    assert.strictEqual(wallets.get(String(userId)).balance, 1000);

    // Concurrent client verify + webhook delivery for same order
    const goodDep = await createDepositIntent(userId, { amount: 600, provider: 'razorpay', idempotencyKey: 'conc_01' });
    const payId = 'pay_concurrent_001';
    const sig = signRazorpayPayment(goodDep.orderId, payId);

    const payload = {
      event: 'payment.captured',
      payload: {
        payment: {
          entity: {
            id: payId,
            order_id: goodDep.orderId,
            amount: 60000,
            currency: 'INR',
            status: 'captured',
            captured: true,
            notes: { userId: String(userId) },
          },
        },
      },
    };
    const rawBody = Buffer.from(JSON.stringify(payload), 'utf8');
    const webhookSig = signWebhookBody(rawBody);

    const [clientVerifyRes, webhookRes] = await Promise.all([
      verifyDeposit(userId, {
        depositReference: goodDep.depositReference,
        orderId: goodDep.orderId,
        paymentId: payId,
        signature: sig,
      }),
      handleWebhookEvent(rawBody, webhookSig, payload, { eventId: 'evt_conc_001' }),
    ]);

    assert.strictEqual(clientVerifyRes.success, true);
    assert.ok(['processed', 'already_processed'].includes(webhookRes.status));
    assert.strictEqual(wallets.get(String(userId)).balance, 1600, 'Wallet must be credited strictly once');
    assert.strictEqual(
      transactions.filter((t) => t.reference === goodDep.depositReference).length,
      1
    );

    // Duplicate webhook delivery with same eventId -> already_processed without double credit
    const dupWebhookRes = await handleWebhookEvent(rawBody, webhookSig, payload, { eventId: 'evt_conc_001' });
    assert.strictEqual(dupWebhookRes.status, 'already_processed');
    assert.strictEqual(wallets.get(String(userId)).balance, 1600);
  });

  it('12, 13, 14 & 16. Safely handles cancellation, failure, late webhooks without wallet credit, and forbids cancelling completed deposits', async () => {
    const depCancel = await createDepositIntent(userId, { amount: 300, provider: 'razorpay', idempotencyKey: 'cancel_01' });

    // Other user cannot cancel someone else's deposit
    const forbiddenCancel = await fetch(
      `${baseUrl}/api/v1/wallet/deposit/${depCancel.depositReference}/cancel`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${otherUserToken}` },
        body: JSON.stringify({ outcome: 'cancelled' }),
      }
    );
    assert.strictEqual(forbiddenCancel.status, 403);

    // Owner cancels deposit cleanly
    const okCancel = await fetch(
      `${baseUrl}/api/v1/wallet/deposit/${depCancel.depositReference}/cancel`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${userToken}` },
        body: JSON.stringify({ outcome: 'cancelled', reason: 'User closed checkout' }),
      }
    );
    assert.strictEqual(okCancel.status, 200);
    const cancelData = await okCancel.json();
    assert.strictEqual(cancelData.deposit.status, 'cancelled');
    assert.strictEqual(wallets.get(String(userId)).balance, 1000);

    // Client /verify on cancelled deposit must reject without crediting wallet
    const verifyCancelled = await fetch(`${baseUrl}/api/v1/wallet/deposit/verify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${userToken}` },
      body: JSON.stringify({
        depositReference: depCancel.depositReference,
        orderId: depCancel.orderId,
        paymentId: 'pay_after_cancel_01',
        signature: signRazorpayPayment(depCancel.orderId, 'pay_after_cancel_01'),
      }),
    });
    assert.strictEqual(verifyCancelled.status, 400);
    assert.strictEqual(wallets.get(String(userId)).balance, 1000);

    // Late payment.captured webhook after cancellation -> quarantined safely WITHOUT wallet credit!
    const latePayload = {
      event: 'payment.captured',
      payload: {
        payment: {
          entity: {
            id: 'pay_late_after_cancel_01',
            order_id: depCancel.orderId,
            amount: 30000,
            currency: 'INR',
            status: 'captured',
            captured: true,
            notes: { userId: String(userId) },
          },
        },
      },
    };
    const lateRaw = Buffer.from(JSON.stringify(latePayload), 'utf8');
    const lateRes = await handleWebhookEvent(lateRaw, signWebhookBody(lateRaw), latePayload, {
      eventId: 'evt_late_cancel_001',
    });
    assert.strictEqual(lateRes.status, 'quarantined');
    assert.strictEqual(wallets.get(String(userId)).balance, 1000, 'Cancelled deposit must NEVER be auto-credited on late webhook');
    const storedWebhook = webhookEvents.get('razorpay:evt_late_cancel_001');
    assert.strictEqual(storedWebhook.status, 'quarantined');
    assert.strictEqual(storedWebhook.lastErrorCategory, 'LATE_CAPTURE_ON_TERMINATED_DEPOSIT');

    // Payment failure webhook marks created deposit failed without credit
    const depFail = await createDepositIntent(userId, { amount: 450, provider: 'razorpay', idempotencyKey: 'fail_01' });
    const failPayload = {
      event: 'payment.failed',
      payload: {
        payment: {
          entity: {
            id: 'pay_failed_01',
            order_id: depFail.orderId,
            error_code: 'BAD_REQUEST_ERROR',
            error_description: 'Payment declined by bank',
          },
        },
      },
    };
    const failRaw = Buffer.from(JSON.stringify(failPayload), 'utf8');
    const failWebhookRes = await handleWebhookEvent(failRaw, signWebhookBody(failRaw), failPayload, {
      eventId: 'evt_fail_001',
    });
    assert.strictEqual(failWebhookRes.status, 'processed');
    assert.strictEqual(wallets.get(String(userId)).balance, 1000);

    // Completed deposits cannot be cancelled
    const depCompleted = await createDepositIntent(userId, { amount: 200, provider: 'razorpay', idempotencyKey: 'comp_nocancel_01' });
    const compPayId = 'pay_completed_01';
    await verifyDeposit(userId, {
      depositReference: depCompleted.depositReference,
      orderId: depCompleted.orderId,
      paymentId: compPayId,
      signature: signRazorpayPayment(depCompleted.orderId, compPayId),
    });
    assert.strictEqual(wallets.get(String(userId)).balance, 1200);

    await assert.rejects(
      () => cancelDepositIntent(userId, depCompleted.depositReference, { outcome: 'cancelled' }),
      (err) => err.statusCode === 409 && /Completed deposits cannot be cancelled/i.test(err.message)
    );
    assert.strictEqual(wallets.get(String(userId)).balance, 1200);
  });

  it('17 (Scope A). Invalid signature updates created deposit to failed, never overwrites concurrently completed or cancelled deposit, and leaves wallet untouched', async () => {
    // A. Created deposit transitions to failed on invalid signature
    const createdDep = await createDepositIntent(userId, {
      amount: 350,
      provider: 'razorpay',
      idempotencyKey: 'scope_a_created_01',
    });

    await assert.rejects(
      () =>
        verifyDeposit(userId, {
          depositReference: createdDep.depositReference,
          orderId: createdDep.orderId,
          paymentId: 'pay_bad_scope_a_01',
          signature: 'f'.repeat(64),
        }),
      (err) => err.statusCode === 400
    );

    const afterFail = await Deposit.findOne({ depositReference: createdDep.depositReference });
    assert.strictEqual(afterFail.status, 'failed');
    assert.strictEqual(wallets.get(String(userId)).balance, 1000);
    assert.strictEqual(transactions.length, 0);

    // B. Race: valid webhook completes deposit AFTER verifyDeposit loaded initial 'created' doc,
    // BEFORE invalid-signature verify executes conditional failure update
    const raceDep = await createDepositIntent(userId, {
      amount: 700,
      provider: 'razorpay',
      idempotencyKey: 'scope_a_race_completed_01',
    });
    const staleSnapshot = {
      ...(await Deposit.findOne({ depositReference: raceDep.depositReference })),
    };

    const realFindOne = Deposit.findOne;
    const realFindOneAndUpdate = Deposit.findOneAndUpdate;
    let firstVerifyReadInjected = false;

    Deposit.findOne = async (query) => {
      if (query.depositReference === raceDep.depositReference && !firstVerifyReadInjected) {
        firstVerifyReadInjected = true;
        return staleSnapshot;
      }
      return realFindOne(query);
    };

    // Simulate concurrent webhook completion firing right as stale invalid-sig tries to mark failed
    let webhookTriggered = false;
    Deposit.findOneAndUpdate = async (query, update) => {
      if (
        !webhookTriggered &&
        String(query._id) === String(staleSnapshot._id) &&
        update.$set?.status === 'failed'
      ) {
        webhookTriggered = true;
        const capturePayload = {
          event: 'payment.captured',
          payload: {
            payment: {
              entity: {
                id: 'pay_valid_webhook_race_01',
                order_id: raceDep.orderId,
                amount: 70000,
                currency: 'INR',
                status: 'captured',
                captured: true,
                notes: { userId: String(userId) },
              },
            },
          },
        };
        const rawCap = Buffer.from(JSON.stringify(capturePayload), 'utf8');
        await handleWebhookEvent(rawCap, signWebhookBody(rawCap), capturePayload, {
          eventId: 'evt_scope_a_race_01',
        });
      }
      return realFindOneAndUpdate(query, update);
    };

    try {
      await assert.rejects(
        () =>
          verifyDeposit(userId, {
            depositReference: raceDep.depositReference,
            orderId: raceDep.orderId,
            paymentId: 'pay_forged_race_01',
            signature: 'e'.repeat(64),
          }),
        (err) => err.statusCode === 400
      );
    } finally {
      Deposit.findOne = realFindOne;
      Deposit.findOneAndUpdate = realFindOneAndUpdate;
    }

    const dbRaceDep = await Deposit.findOne({ depositReference: raceDep.depositReference });
    assert.strictEqual(
      dbRaceDep.status,
      'completed',
      'Invalid signature MUST NEVER overwrite concurrently completed deposit'
    );
    assert.strictEqual(wallets.get(String(userId)).balance, 1700);
    assert.strictEqual(
      transactions.filter((t) => t.reference === raceDep.depositReference).length,
      1
    );

    // C. Race: cancellation completes BEFORE invalid-signature conditional update
    const cancelRaceDep = await createDepositIntent(userId, {
      amount: 250,
      provider: 'razorpay',
      idempotencyKey: 'scope_a_race_cancel_01',
    });
    const staleCancelSnapshot = {
      ...(await Deposit.findOne({ depositReference: cancelRaceDep.depositReference })),
    };

    let cancelTriggered = false;
    let firstCancelReadInjected = false;
    Deposit.findOne = async (query) => {
      if (query.depositReference === cancelRaceDep.depositReference && !firstCancelReadInjected) {
        firstCancelReadInjected = true;
        return staleCancelSnapshot;
      }
      return realFindOne(query);
    };
    Deposit.findOneAndUpdate = async (query, update) => {
      if (
        !cancelTriggered &&
        String(query._id) === String(staleCancelSnapshot._id) &&
        update.$set?.status === 'failed'
      ) {
        cancelTriggered = true;
        await cancelDepositIntent(userId, cancelRaceDep.depositReference, {
          outcome: 'cancelled',
          reason: 'Concurrent user cancellation',
        });
      }
      return realFindOneAndUpdate(query, update);
    };

    try {
      await assert.rejects(
        () =>
          verifyDeposit(userId, {
            depositReference: cancelRaceDep.depositReference,
            orderId: cancelRaceDep.orderId,
            paymentId: 'pay_forged_cancel_race',
            signature: 'd'.repeat(64),
          }),
        (err) => err.statusCode === 400
      );
    } finally {
      Deposit.findOne = realFindOne;
      Deposit.findOneAndUpdate = realFindOneAndUpdate;
    }

    const dbCancelledDep = await Deposit.findOne({ depositReference: cancelRaceDep.depositReference });
    assert.strictEqual(
      dbCancelledDep.status,
      'cancelled',
      'Invalid signature MUST NEVER overwrite cancelled deposit'
    );
    assert.strictEqual(wallets.get(String(userId)).balance, 1700);
  });

  it('18 (Scope B). Prevents duplicate Razorpay order creation under concurrent same-key requests, validates E11000 replay mismatches, and recovers cleanly from gateway failure', async () => {
    const rzpInstance = getRazorpayInstance();
    const fastOrdersCreate = rzpInstance.orders.create;

    // A. Concurrent same-key requests create at most ONE external Razorpay order
    rzpOrderCounter = 0;
    rzpInstance.orders.create = async ({ amount }) => {
      await new Promise((resolve) => setTimeout(resolve, 45));
      rzpOrderCounter += 1;
      return {
        id: `order_concurrent_${rzpOrderCounter}_${Date.now()}`,
        amount,
        currency: 'INR',
        status: 'created',
      };
    };

    try {
      const [c1, c2, c3] = await Promise.all([
        createDepositIntent(userId, {
          amount: 800,
          provider: 'razorpay',
          idempotencyKey: 'conc_rzp_idem_01',
        }),
        createDepositIntent(userId, {
          amount: 800,
          provider: 'razorpay',
          idempotencyKey: 'conc_rzp_idem_01',
        }),
        createDepositIntent(userId, {
          amount: 800,
          provider: 'razorpay',
          idempotencyKey: 'conc_rzp_idem_01',
        }),
      ]);

      assert.strictEqual(rzpOrderCounter, 1, 'Concurrent same-key requests must create at most 1 Razorpay order');
      assert.strictEqual(c2.depositReference, c1.depositReference);
      assert.strictEqual(c3.depositReference, c1.depositReference);
      assert.strictEqual(c2.orderId, c1.orderId);
      assert.strictEqual(c3.orderId, c1.orderId);
      assert.strictEqual([c1.isIdempotent, c2.isIdempotent, c3.isIdempotent].filter(Boolean).length, 2);

      // B. Concurrent same-key request with differing amount triggers 409 without creating extra order
      const [validSameKey, mismatchConcurrent] = await Promise.allSettled([
        createDepositIntent(userId, {
          amount: 600,
          provider: 'razorpay',
          idempotencyKey: 'conc_rzp_mismatch_01',
        }),
        createDepositIntent(userId, {
          amount: 950,
          provider: 'razorpay',
          idempotencyKey: 'conc_rzp_mismatch_01',
        }),
      ]);
      assert.strictEqual(rzpOrderCounter, 2, 'Only the reservation owner may create 1 order for conc_rzp_mismatch_01');
      assert.strictEqual(validSameKey.status, 'fulfilled');
      assert.strictEqual(mismatchConcurrent.status, 'rejected');
      assert.strictEqual(mismatchConcurrent.reason.statusCode, 409);

      // C. Simulated E11000 recovery validates amount and provider explicitly
      const origFindOne = Deposit.findOne;
      let missInjected = false;
      Deposit.findOne = async (query) => {
        if (query.idempotencyKey === 'conc_rzp_idem_01' && !missInjected) {
          missInjected = true;
          return null; // Force Deposit.create -> E11000 race recovery path
        }
        return origFindOne(query);
      };

      try {
        await assert.rejects(
          () =>
            createDepositIntent(userId, {
              amount: 999,
              provider: 'razorpay',
              idempotencyKey: 'conc_rzp_idem_01',
            }),
          (err) => err.statusCode === 409
        );

        missInjected = false;
        await assert.rejects(
          () =>
            createDepositIntent(userId, {
              amount: 800,
              provider: 'mock',
              idempotencyKey: 'conc_rzp_idem_01',
            }),
          (err) => err.statusCode === 409
        );
      } finally {
        Deposit.findOne = origFindOne;
      }

      // D. Definitive non-ambiguous gateway rejection releases reservation for safe retry
      rzpOrderCounter = 0;
      rzpInstance.orders.create = async () => {
        const err = new Error('Gateway 400 Invalid Account Currency');
        err.statusCode = 400;
        throw err;
      };

      await assert.rejects(
        () =>
          createDepositIntent(userId, {
            amount: 550,
            provider: 'razorpay',
            idempotencyKey: 'rzp_fail_retry_01',
          }),
        (err) => err.statusCode === 502 && /Invalid Account Currency/.test(err.message)
      );

      // Mismatched amount on failed reservation retry still returns 409
      await assert.rejects(
        () =>
          createDepositIntent(userId, {
            amount: 777,
            provider: 'razorpay',
            idempotencyKey: 'rzp_fail_retry_01',
          }),
        (err) => err.statusCode === 409
      );

      // Gateway recovers -> retrying same key & params reclaims reservation and creates order
      rzpInstance.orders.create = fastOrdersCreate;
      const retried = await createDepositIntent(userId, {
        amount: 550,
        provider: 'razorpay',
        idempotencyKey: 'rzp_fail_retry_01',
      });
      assert.strictEqual(retried.amount, 550);
      assert.strictEqual(retried.status, 'created');
      assert.ok(retried.orderId);
      assert.strictEqual(rzpOrderCounter, 1);

      // E. Another user can independently use the exact same idempotencyKey
      const otherUserIntent = await createDepositIntent(otherUserId, {
        amount: 550,
        provider: 'razorpay',
        idempotencyKey: 'rzp_fail_retry_01',
      });
      assert.notStrictEqual(otherUserIntent.depositReference, retried.depositReference);
      assert.notStrictEqual(otherUserIntent.orderId, retried.orderId);
    } finally {
      rzpInstance.orders.create = fastOrdersCreate;
    }
  });

  it('19. Exercises HTTP webhook endpoint quarantine, forbidden cancel payloads, bank-transfer cancel blocking, and late payment.failed preservation', async () => {
    const dep = await createDepositIntent(userId, {
      amount: 500,
      provider: 'razorpay',
      idempotencyKey: 'http_cancel_wh_01',
    });

    // Reject client-supplied protected fields in cancel validator
    const badCancelBody = await fetch(
      `${baseUrl}/api/v1/wallet/deposit/${dep.depositReference}/cancel`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${userToken}` },
        body: JSON.stringify({ status: 'completed', balance: 99999 }),
      }
    );
    assert.strictEqual(badCancelBody.status, 400);

    // Reject cancelling manual bank_transfer deposits via checkout cancel endpoint
    const manualDep = await Deposit.create({
      user: userId,
      wallet: wallets.get(String(userId))._id,
      amount: 1000,
      currency: 'INR',
      depositReference: 'DEP-MANUAL-NO-CANCEL-01',
      provider: 'bank_transfer',
      status: 'PENDING_VERIFICATION',
      utr: 'UTR1234567890',
    });
    const manualCancelRes = await fetch(
      `${baseUrl}/api/v1/wallet/deposit/${manualDep.depositReference}/cancel`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${userToken}` },
        body: JSON.stringify({ outcome: 'cancelled' }),
      }
    );
    assert.strictEqual(manualCancelRes.status, 400);

    // Cancel gateway deposit cleanly
    const okCancel = await fetch(
      `${baseUrl}/api/v1/wallet/deposit/${dep.depositReference}/cancel`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${userToken}` },
        body: JSON.stringify({ outcome: 'cancelled', reason: 'Modal closed' }),
      }
    );
    assert.strictEqual(okCancel.status, 200);

    // Late payment.failed webhook must preserve cancelled status without overwriting to failed
    const lateFailPayload = {
      event: 'payment.failed',
      payload: {
        payment: {
          entity: {
            id: 'pay_late_fail_after_cancel_01',
            order_id: dep.orderId,
            error_code: 'GATEWAY_ERROR',
            error_description: 'Cancelled before payment',
          },
        },
      },
    };
    const lateFailRaw = Buffer.from(JSON.stringify(lateFailPayload), 'utf8');
    const lateFailHttp = await fetch(`${baseUrl}/api/v1/payments/webhook`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-razorpay-event-id': 'evt_http_late_fail_01',
        'x-razorpay-signature': signWebhookBody(lateFailRaw),
      },
      body: lateFailRaw,
    });
    assert.strictEqual(lateFailHttp.status, 200);
    const dbDepAfterLateFail = await Deposit.findOne({ depositReference: dep.depositReference });
    assert.strictEqual(dbDepAfterLateFail.status, 'cancelled');

    // Late payment.captured webhook over HTTP quarantines (422) without crediting wallet
    const lateCapPayload = {
      event: 'payment.captured',
      payload: {
        payment: {
          entity: {
            id: 'pay_http_late_cap_01',
            order_id: dep.orderId,
            amount: 50000,
            currency: 'INR',
            status: 'captured',
            captured: true,
            notes: { userId: String(userId) },
          },
        },
      },
    };
    const lateCapRaw = Buffer.from(JSON.stringify(lateCapPayload), 'utf8');
    const lateCapHttp = await fetch(`${baseUrl}/api/v1/wallet/webhook`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-razorpay-event-id': 'evt_http_late_cap_01',
        'x-razorpay-signature': signWebhookBody(lateCapRaw),
      },
      body: lateCapRaw,
    });
    assert.strictEqual(lateCapHttp.status, 422);
    assert.strictEqual(wallets.get(String(userId)).balance, 1000);
  });

  it('20 (F.1 & F.9). Request A loses expired lease to B; A cannot finalize its orphan order and returns B authoritative orderId with cleared token', async () => {
    const rzpInstance = getRazorpayInstance();
    const fastCreate = rzpInstance.orders.create;
    const fastAll = rzpInstance.orders.all;

    let callIndex = 0;
    let resolveA;
    const aPromise = new Promise((r) => {
      resolveA = r;
    });

    rzpInstance.orders.create = async ({ amount, receipt }) => {
      callIndex += 1;
      rzpOrderCounter += 1;
      if (callIndex === 1) {
        // Request A hangs long enough for lease to expire and B to reclaim/recover
        await aPromise;
        return {
          id: 'order_orphan_late_A',
          amount,
          currency: 'INR',
          receipt,
          status: 'created',
        };
      }
      return {
        id: 'order_authoritative_B',
        amount,
        currency: 'INR',
        receipt,
        status: 'created',
      };
    };

    try {
      // Request A starts intent (gets tokenA and starts hanging orders.create)
      const reqAPromise = createDepositIntent(userId, {
        amount: 500,
        provider: 'razorpay',
        idempotencyKey: 'fenced_lose_lease_01',
      });

      // Wait briefly until A's reservation is persisted in DB
      await new Promise((r) => setTimeout(r, 20));
      const resvA = await Deposit.findOne({ user: userId, idempotencyKey: 'fenced_lose_lease_01' });
      assert.ok(resvA && resvA.reservationToken);
      const tokenA = resvA.reservationToken;

      // Simulate lease expiry (e.g. > 30s passed)
      resvA.leaseExpiresAt = new Date(Date.now() - 5000);
      deposits.set(String(resvA._id), resvA);

      // Suppose provider already accepted order_B (or B recovers it via receipt lookup)
      rzpInstance.orders.all = async ({ receipt }) => ({
        entity: 'collection',
        count: 1,
        items: [
          {
            id: 'order_authoritative_B',
            amount: 50000,
            currency: 'INR',
            receipt,
            status: 'created',
          },
        ],
      });

      // Request B reclaims stale lease atomically and finalizes authoritative order_B
      const resB = await createDepositIntent(userId, {
        amount: 500,
        provider: 'razorpay',
        idempotencyKey: 'fenced_lose_lease_01',
      });
      assert.strictEqual(resB.orderId, 'order_authoritative_B');
      assert.strictEqual(resB.status, 'created');

      const dbAfterB = await Deposit.findById(resvA._id);
      assert.strictEqual(dbAfterB.orderId, 'order_authoritative_B');
      assert.strictEqual(dbAfterB.reservationToken, null, 'Finalization must clear reservationToken');
      assert.strictEqual(dbAfterB.leaseExpiresAt, null, 'Finalization must clear leaseExpiresAt');

      // Now late Request A finishes its slow orders.create with orphan order_A
      resolveA();
      const resA = await reqAPromise;

      // A MUST NOT overwrite order_B and MUST NOT return orphan order_A
      assert.strictEqual(resA.orderId, 'order_authoritative_B');
      assert.strictEqual(resA.isIdempotent, true);
      const finalDb = await Deposit.findById(resvA._id);
      assert.strictEqual(finalDb.orderId, 'order_authoritative_B');
      assert.notStrictEqual(tokenA, finalDb.reservationToken);
    } finally {
      rzpInstance.orders.create = fastCreate;
      rzpInstance.orders.all = fastAll;
    }
  });

  it('21 (F.2). Request A loses lease to B then fails definitively; B reservation remains pending and intact', async () => {
    const rzpInstance = getRazorpayInstance();
    const fastCreate = rzpInstance.orders.create;
    const fastAll = rzpInstance.orders.all;

    let rejectA;
    const aHang = new Promise((_, rej) => {
      rejectA = rej;
    });

    let calls = 0;
    rzpInstance.orders.create = async ({ receipt, amount }) => {
      calls += 1;
      if (calls === 1) {
        return aHang;
      }
      return { id: 'order_b_intact', receipt, amount, currency: 'INR', status: 'created' };
    };
    rzpInstance.orders.all = async () => ({ entity: 'collection', count: 0, items: [] });

    try {
      const reqAPromise = createDepositIntent(userId, {
        amount: 600,
        provider: 'razorpay',
        idempotencyKey: 'fenced_fail_after_loss_01',
      });

      await new Promise((r) => setTimeout(r, 20));
      const resv = await Deposit.findOne({ user: userId, idempotencyKey: 'fenced_fail_after_loss_01' });
      const tokenA = resv.reservationToken;
      resv.leaseExpiresAt = new Date(Date.now() - 1000);
      deposits.set(String(resv._id), resv);

      // Reclaimer B atomically swaps tokenA -> tokenB and runs receipt lookup (returns 504 on 0 matches cleanly, releasing to ambiguous_timeout;
      // OR simulate another active owner holding tokenB directly via reclaim CAS)
      const tokenB = 'token_b_active_owner';
      const futureLease = new Date(Date.now() + 25000);
      await Deposit.findOneAndUpdate(
        {
          _id: resv._id,
          user: userId,
          status: { $in: ['pending'] },
          reservationToken: tokenA,
          leaseExpiresAt: { $lte: new Date() },
        },
        {
          $set: {
            status: 'pending',
            reservationToken: tokenB,
            leaseExpiresAt: futureLease,
          },
        }
      );

      // Evicted Request A now rejects with definitive 400 API error -> must NOT mark B's reservation failed!
      const err400 = new Error('Definitive 400 Rejection For Evicted A');
      err400.statusCode = 400;
      rejectA(err400);

      await assert.rejects(() => reqAPromise, (err) => err.statusCode === 502);

      const dbAfterAFails = await Deposit.findById(resv._id);
      assert.strictEqual(dbAfterAFails.status, 'pending', 'B reservation must remain pending');
      assert.strictEqual(dbAfterAFails.reservationToken, tokenB, 'tokenB must remain intact');
    } finally {
      rzpInstance.orders.create = fastCreate;
      rzpInstance.orders.all = fastAll;
    }
  });

  it('22 (F.3). Two simultaneous stale reclaimers race; only one wins stale CAS and recovers without duplicate create', async () => {
    const rzpInstance = getRazorpayInstance();
    const fastCreate = rzpInstance.orders.create;
    const fastAll = rzpInstance.orders.all;

    let lookupCalls = 0;
    let createCalls = 0;
    rzpInstance.orders.create = async () => {
      createCalls += 1;
      return { id: 'should_not_be_created', status: 'created' };
    };
    rzpInstance.orders.all = async ({ receipt }) => {
      lookupCalls += 1;
      await new Promise((r) => setTimeout(r, 40));
      return {
        entity: 'collection',
        count: 1,
        items: [
          {
            id: 'order_stale_single_winner',
            amount: 40000,
            currency: 'INR',
            receipt,
            status: 'created',
          },
        ],
      };
    };

    try {
      await Deposit.create({
        user: userId,
        wallet: wallets.get(String(userId))._id,
        amount: 400,
        currency: 'INR',
        depositReference: 'DEP-STALE-RACE-01',
        provider: 'razorpay',
        status: 'pending',
        idempotencyKey: 'stale_reclaim_race_01',
        reservationToken: 'expired_token_01',
        leaseExpiresAt: new Date(Date.now() - 10000),
        metadata: {
          intentReservationState: 'reserving',
          reservationToken: 'expired_token_01',
        },
        isTest: false,
      });

      const [r1, r2, r3] = await Promise.all([
        createDepositIntent(userId, {
          amount: 400,
          provider: 'razorpay',
          idempotencyKey: 'stale_reclaim_race_01',
        }),
        createDepositIntent(userId, {
          amount: 400,
          provider: 'razorpay',
          idempotencyKey: 'stale_reclaim_race_01',
        }),
        createDepositIntent(userId, {
          amount: 400,
          provider: 'razorpay',
          idempotencyKey: 'stale_reclaim_race_01',
        }),
      ]);

      assert.strictEqual(lookupCalls, 1, 'Only ONE stale reclaimer may win CAS and execute lookup');
      assert.strictEqual(createCalls, 0, 'Must NOT call orders.create blindly on stale reclaim');
      assert.strictEqual(r1.orderId, 'order_stale_single_winner');
      assert.strictEqual(r2.orderId, 'order_stale_single_winner');
      assert.strictEqual(r3.orderId, 'order_stale_single_winner');
      assert.strictEqual([r1.isIdempotent, r2.isIdempotent, r3.isIdempotent].filter(Boolean).length, 2);
    } finally {
      rzpInstance.orders.create = fastCreate;
      rzpInstance.orders.all = fastAll;
    }
  });

  it('23 & 24 (F.4 & F.5). Gateway timeout recovers via receipt lookup when order exists, and blocks unsafe duplicate create when 0 orders exist', async () => {
    const rzpInstance = getRazorpayInstance();
    const fastCreate = rzpInstance.orders.create;
    const fastAll = rzpInstance.orders.all;

    // F.4: Gateway timeout AFTER provider actually persisted the order
    let createCalls = 0;
    rzpInstance.orders.create = async () => {
      createCalls += 1;
      const err = new Error('Axios timeout of 10000ms exceeded');
      err.code = 'ECONNABORTED';
      throw err;
    };
    rzpInstance.orders.all = async ({ receipt }) => ({
      entity: 'collection',
      count: 1,
      items: [
        {
          id: 'order_recovered_on_timeout_01',
          amount: 50000,
          currency: 'INR',
          receipt,
          status: 'created',
        },
      ],
    });

    try {
      const recovered = await createDepositIntent(userId, {
        amount: 500,
        provider: 'razorpay',
        idempotencyKey: 'timeout_recover_01',
      });
      assert.strictEqual(createCalls, 1);
      assert.strictEqual(recovered.orderId, 'order_recovered_on_timeout_01');
      assert.strictEqual(recovered.status, 'created');
      const dbRec = await Deposit.findOne({ depositReference: recovered.depositReference });
      assert.strictEqual(dbRec.reservationToken, null);
      assert.strictEqual(dbRec.leaseExpiresAt, null);

      // F.5: Gateway timeout + receipt lookup returns 0 orders -> NO second orders.create()
      createCalls = 0;
      rzpInstance.orders.all = async () => ({
        entity: 'collection',
        count: 0,
        items: [],
      });

      await assert.rejects(
        () =>
          createDepositIntent(userId, {
            amount: 500,
            provider: 'razorpay',
            idempotencyKey: 'timeout_zero_orders_01',
          }),
        (err) => err.statusCode === 504
      );
      assert.strictEqual(createCalls, 1, 'Must NOT call orders.create again on timeout 0-order lookup');

      const pendingAmbig = await Deposit.findOne({
        user: userId,
        idempotencyKey: 'timeout_zero_orders_01',
      });
      assert.strictEqual(pendingAmbig.status, 'pending');
      assert.strictEqual(pendingAmbig.metadata.intentReservationState, 'ambiguous_timeout');
      assert.strictEqual(pendingAmbig.reservationToken, null);

      // Retrying ambiguous_timeout runs receipt lookup without calling orders.create blindly
      rzpInstance.orders.all = async ({ receipt }) => ({
        entity: 'collection',
        count: 1,
        items: [
          {
            id: 'order_eventually_indexed_01',
            amount: 50000,
            currency: 'INR',
            receipt,
            status: 'created',
          },
        ],
      });
      const eventualRecovery = await createDepositIntent(userId, {
        amount: 500,
        provider: 'razorpay',
        idempotencyKey: 'timeout_zero_orders_01',
      });
      assert.strictEqual(createCalls, 1, 'Retry of ambiguous_timeout must still not duplicate orders.create');
      assert.strictEqual(eventualRecovery.orderId, 'order_eventually_indexed_01');
    } finally {
      rzpInstance.orders.create = fastCreate;
      rzpInstance.orders.all = fastAll;
    }
  });

  it('25 & 26 (F.6 & F.7). Receipt lookup flags ON_HOLD on multiple orders or amount/currency mismatch and blocks recovery', async () => {
    const rzpInstance = getRazorpayInstance();
    const fastCreate = rzpInstance.orders.create;
    const fastAll = rzpInstance.orders.all;

    rzpInstance.orders.create = async () => {
      const err = new Error('Gateway socket timeout');
      err.code = 'ETIMEDOUT';
      throw err;
    };

    try {
      // F.6: Multiple orders returned for same receipt -> ON_HOLD manual review
      rzpInstance.orders.all = async ({ receipt }) => ({
        entity: 'collection',
        count: 2,
        items: [
          { id: 'order_multi_1', amount: 50000, currency: 'INR', receipt, status: 'created' },
          { id: 'order_multi_2', amount: 50000, currency: 'INR', receipt, status: 'created' },
        ],
      });

      await assert.rejects(
        () =>
          createDepositIntent(userId, {
            amount: 500,
            provider: 'razorpay',
            idempotencyKey: 'multi_receipt_hold_01',
          }),
        (err) => err.statusCode === 409 && /Multiple gateway orders/i.test(err.message)
      );

      const multiDoc = await Deposit.findOne({ user: userId, idempotencyKey: 'multi_receipt_hold_01' });
      assert.strictEqual(multiDoc.status, 'ON_HOLD');
      assert.strictEqual(multiDoc.metadata.reconciliationRequiresManualReview, true);
      assert.deepStrictEqual(multiDoc.metadata.candidateOrderIds, ['order_multi_1', 'order_multi_2']);

      // Verify / retry blocked while ON_HOLD
      await assert.rejects(
        () =>
          createDepositIntent(userId, {
            amount: 500,
            provider: 'razorpay',
            idempotencyKey: 'multi_receipt_hold_01',
          }),
        (err) => err.statusCode === 409
      );

      // F.7a: Wrong amount returned by receipt lookup -> rejected & quarantined
      rzpInstance.orders.all = async ({ receipt }) => ({
        entity: 'collection',
        count: 1,
        items: [
          { id: 'order_wrong_amt', amount: 99900, currency: 'INR', receipt, status: 'created' },
        ],
      });

      await assert.rejects(
        () =>
          createDepositIntent(userId, {
            amount: 500,
            provider: 'razorpay',
            idempotencyKey: 'mismatch_amt_01',
          }),
        (err) => err.statusCode === 409 && /mismatch/i.test(err.message)
      );
      const badAmtDoc = await Deposit.findOne({ user: userId, idempotencyKey: 'mismatch_amt_01' });
      assert.strictEqual(badAmtDoc.status, 'ON_HOLD');
      assert.strictEqual(badAmtDoc.orderId, undefined);

      // F.7b: Wrong currency returned by receipt lookup -> rejected & quarantined
      rzpInstance.orders.all = async ({ receipt }) => ({
        entity: 'collection',
        count: 1,
        items: [
          { id: 'order_wrong_curr', amount: 50000, currency: 'USD', receipt, status: 'created' },
        ],
      });

      await assert.rejects(
        () =>
          createDepositIntent(userId, {
            amount: 500,
            provider: 'razorpay',
            idempotencyKey: 'mismatch_curr_01',
          }),
        (err) => err.statusCode === 409 && /mismatch/i.test(err.message)
      );
      const badCurrDoc = await Deposit.findOne({ user: userId, idempotencyKey: 'mismatch_curr_01' });
      assert.strictEqual(badCurrDoc.status, 'ON_HOLD');
      assert.strictEqual(wallets.get(String(userId)).balance, 1000);
    } finally {
      rzpInstance.orders.create = fastCreate;
      rzpInstance.orders.all = fastAll;
    }
  });

  it('27 (F.8 & F.9). Old reservationToken cannot renew lease or transition status, and finalization clears token and lease cleanly', async () => {
    const depDoc = await Deposit.create({
      user: userId,
      wallet: wallets.get(String(userId))._id,
      amount: 300,
      currency: 'INR',
      depositReference: 'DEP-TOKEN-FENCE-01',
      provider: 'razorpay',
      status: 'pending',
      idempotencyKey: 'token_fence_direct_01',
      reservationToken: 'current_valid_token_B',
      leaseExpiresAt: new Date(Date.now() + 20000),
      metadata: { intentReservationState: 'reserving' },
    });

    // Stale token A cannot renew lease
    const renewedWithOld = await renewDepositReservationLease(
      depDoc._id,
      userId,
      'old_evicted_token_A'
    );
    assert.strictEqual(renewedWithOld, false);

    // Valid token B can renew lease
    const renewedWithCurrent = await renewDepositReservationLease(
      depDoc._id,
      userId,
      'current_valid_token_B'
    );
    assert.strictEqual(renewedWithCurrent, true);

    // Stale token A cannot mark reservation failed or on_hold
    const transitionedByOld = await transitionDepositReservationFenced(
      depDoc,
      userId,
      'old_evicted_token_A',
      {
        status: 'failed',
        intentReservationState: 'gateway_failed',
        failureReason: 'Old attempt failed',
      }
    );
    assert.strictEqual(transitionedByOld, null);
    const unchanged = await Deposit.findById(depDoc._id);
    assert.strictEqual(unchanged.status, 'pending');
    assert.strictEqual(unchanged.reservationToken, 'current_valid_token_B');

    // Successful finalization via normal flow clears reservationToken & leaseExpiresAt
    const finalized = await createDepositIntent(userId, {
      amount: 300,
      provider: 'razorpay',
      idempotencyKey: 'token_clear_check_01',
    });
    const finalizedDb = await Deposit.findOne({ depositReference: finalized.depositReference });
    assert.strictEqual(finalizedDb.status, 'created');
    assert.strictEqual(finalizedDb.reservationToken, null);
    assert.strictEqual(finalizedDb.leaseExpiresAt, null);
    assert.strictEqual(finalizedDb.metadata.reservationToken, null);
  });

  it('28. Heartbeat DB error sets ownership uncertain; old token cannot finalize directly and recovers via receipt lookup without duplicate orders.create', async () => {
    const rzpInstance = getRazorpayInstance();
    const fastCreate = rzpInstance.orders.create;
    const fastAll = rzpInstance.orders.all;
    const realFindOneAndUpdate = Deposit.findOneAndUpdate;

    let createCalls = 0;
    let lookupCalls = 0;
    let heartbeatThrew = false;
    let initialTokenA = null;
    let finalizedWithOldToken = false;
    let rotatedFromOldToRecovery = false;

    rzpInstance.orders.create = async ({ amount, receipt }) => {
      createCalls += 1;
      await new Promise((r) => setTimeout(r, 85));
      return {
        id: 'order_late_after_hb_err',
        amount,
        currency: 'INR',
        receipt,
        status: 'created',
      };
    };

    rzpInstance.orders.all = async ({ receipt }) => {
      lookupCalls += 1;
      return {
        entity: 'collection',
        count: 1,
        items: [
          {
            id: 'order_recovered_after_hb_err',
            amount: 50000,
            currency: 'INR',
            receipt,
            status: 'created',
          },
        ],
      };
    };

    Deposit.findOneAndUpdate = async (query, update) => {
      // Detect heartbeat renewal CAS (leaseExpiresAt update without status change or orderId)
      if (
        !heartbeatThrew &&
        query.reservationToken &&
        update.$set?.leaseExpiresAt &&
        !update.$set?.orderId &&
        !update.$set?.status
      ) {
        heartbeatThrew = true;
        initialTokenA = query.reservationToken;
        throw new Error('MongoNetworkTimeoutError: Heartbeat renewal DB timeout');
      }

      if (
        update.$set?.orderId &&
        initialTokenA &&
        query.reservationToken === initialTokenA
      ) {
        finalizedWithOldToken = true;
      }

      if (
        update.$set?.reservationToken &&
        initialTokenA &&
        query.reservationToken === initialTokenA &&
        update.$set.reservationToken !== initialTokenA
      ) {
        rotatedFromOldToRecovery = true;
      }

      return realFindOneAndUpdate(query, update);
    };

    try {
      const result = await createDepositIntent(
        userId,
        {
          amount: 500,
          provider: 'razorpay',
          idempotencyKey: 'hb_uncertain_recover_01',
        },
        { heartbeatIntervalMs: 15 }
      );

      assert.strictEqual(heartbeatThrew, true, 'Heartbeat must fire and throw DB error');
      assert.strictEqual(createCalls, 1, 'Must NOT call orders.create a second time during recovery');
      assert.strictEqual(lookupCalls, 1, 'Must perform deterministic receipt lookup');
      assert.strictEqual(
        finalizedWithOldToken,
        false,
        'Old uncertain token must NEVER be used directly to finalize order'
      );
      assert.strictEqual(
        rotatedFromOldToRecovery,
        true,
        'Recovery must rotate away from uncertain token via CAS before finalizing'
      );
      assert.strictEqual(result.orderId, 'order_recovered_after_hb_err');

      const dbDoc = await Deposit.findOne({ depositReference: result.depositReference });
      assert.strictEqual(dbDoc.status, 'created');
      assert.strictEqual(dbDoc.orderId, 'order_recovered_after_hb_err');
      assert.strictEqual(dbDoc.reservationToken, null);
    } finally {
      Deposit.findOneAndUpdate = realFindOneAndUpdate;
      rzpInstance.orders.create = fastCreate;
      rzpInstance.orders.all = fastAll;
    }
  });

  it('29. Ownership reclaimed while waiting for Razorpay returns persisted orderId instead of orphan, or rejects with 409 preserving newer active owner', async () => {
    const rzpInstance = getRazorpayInstance();
    const fastCreate = rzpInstance.orders.create;
    const fastAll = rzpInstance.orders.all;
    const realFindOneAndUpdate = Deposit.findOneAndUpdate;

    try {
      // Sub-case A: B reclaims & persists order_persisted_B while A's heartbeat hits DB error and orders.create finishes late with orphan
      let hbFailedA = false;
      rzpInstance.orders.create = async ({ amount, receipt }) => {
        await new Promise((r) => setTimeout(r, 95));
        return {
          id: 'order_orphan_A_discarded',
          amount,
          currency: 'INR',
          receipt,
          status: 'created',
        };
      };

      Deposit.findOneAndUpdate = async (query, update) => {
        if (!hbFailedA && query.reservationToken && update.$set?.leaseExpiresAt && !update.$set?.orderId && !update.$set?.status) {
          hbFailedA = true;
          // Meanwhile B reclaimed and finalized persisted order in DB
          const doc = deposits.get(String(query._id));
          doc.status = 'created';
          doc.orderId = 'order_persisted_B';
          doc.reservationToken = null;
          doc.leaseExpiresAt = null;
          deposits.set(String(doc._id), doc);
          throw new Error('Transient heartbeat DB failure');
        }
        return realFindOneAndUpdate(query, update);
      };

      const resSubA = await createDepositIntent(
        userId,
        {
          amount: 450,
          provider: 'razorpay',
          idempotencyKey: 'hb_reclaimed_finalized_01',
        },
        { heartbeatIntervalMs: 15 }
      );
      assert.strictEqual(hbFailedA, true);
      assert.strictEqual(resSubA.orderId, 'order_persisted_B');
      assert.strictEqual(resSubA.isIdempotent, true);

      // Sub-case B: B reclaims tokenB (still pending, no orderId yet) -> heartbeat returns false (leaseLost) -> A rejects 409 without exposing orphan or touching B
      let hbLostSawB = false;
      const tokenB = 'active_owner_token_B';
      Deposit.findOneAndUpdate = async (query, update) => {
        if (!hbLostSawB && query.reservationToken && update.$set?.leaseExpiresAt && !update.$set?.orderId && !update.$set?.status) {
          hbLostSawB = true;
          const doc = deposits.get(String(query._id));
          doc.status = 'pending';
          doc.reservationToken = tokenB;
          doc.leaseExpiresAt = new Date(Date.now() + 30000);
          deposits.set(String(doc._id), doc);
          return null; // Simulate ownership lost -> renewDepositReservationLease returns false
        }
        return realFindOneAndUpdate(query, update);
      };

      await assert.rejects(
        () =>
          createDepositIntent(
            userId,
            {
              amount: 450,
              provider: 'razorpay',
              idempotencyKey: 'hb_reclaimed_pending_02',
            },
            { heartbeatIntervalMs: 15 }
          ),
        (err) => err.statusCode === 409 && /ownership changed concurrently/i.test(err.message)
      );

      assert.strictEqual(hbLostSawB, true);
      const docB = await Deposit.findOne({ user: userId, idempotencyKey: 'hb_reclaimed_pending_02' });
      assert.strictEqual(docB.status, 'pending');
      assert.strictEqual(docB.reservationToken, tokenB);
      assert.strictEqual(docB.orderId, undefined);
    } finally {
      Deposit.findOneAndUpdate = realFindOneAndUpdate;
      rzpInstance.orders.create = fastCreate;
      rzpInstance.orders.all = fastAll;
    }
  });

  it('30. Returns no orderId when ownership is uncertain and receipt recovery fails or is inconclusive', async () => {
    const rzpInstance = getRazorpayInstance();
    const fastCreate = rzpInstance.orders.create;
    const fastAll = rzpInstance.orders.all;
    const realFindOneAndUpdate = Deposit.findOneAndUpdate;

    try {
      let createCalls = 0;
      rzpInstance.orders.create = async ({ amount, receipt }) => {
        createCalls += 1;
        await new Promise((r) => setTimeout(r, 75));
        return {
          id: 'order_unconfirmed_orphan_99',
          amount,
          currency: 'INR',
          receipt,
          status: 'created',
        };
      };

      // Case 1: Heartbeat throws DB error + receipt lookup fails (503) -> error thrown, no orderId returned or persisted
      let hbErr1 = false;
      Deposit.findOneAndUpdate = async (query, update) => {
        if (!hbErr1 && query.reservationToken && update.$set?.leaseExpiresAt && !update.$set?.orderId && !update.$set?.status) {
          hbErr1 = true;
          throw new Error('DB heartbeat timeout');
        }
        return realFindOneAndUpdate(query, update);
      };
      rzpInstance.orders.all = async () => {
        throw new Error('Razorpay receipt lookup HTTP 503');
      };

      await assert.rejects(
        () =>
          createDepositIntent(
            userId,
            {
              amount: 600,
              provider: 'razorpay',
              idempotencyKey: 'hb_uncertain_fail_lookup_01',
            },
            { heartbeatIntervalMs: 15 }
          ),
        (err) => err.statusCode === 503 && !err.orderId
      );
      assert.strictEqual(hbErr1, true);
      assert.strictEqual(createCalls, 1);

      const dbFailDoc = await Deposit.findOne({
        user: userId,
        idempotencyKey: 'hb_uncertain_fail_lookup_01',
      });
      assert.strictEqual(dbFailDoc.orderId, undefined);
      assert.strictEqual(dbFailDoc.status, 'pending');
      assert.strictEqual(dbFailDoc.metadata.intentReservationState, 'ambiguous_timeout');

      // Case 2: Heartbeat throws DB error + receipt lookup returns 0 orders -> 409 conflict without exposing orphan order
      let hbErr2 = false;
      Deposit.findOneAndUpdate = async (query, update) => {
        if (!hbErr2 && query.reservationToken && update.$set?.leaseExpiresAt && !update.$set?.orderId && !update.$set?.status) {
          hbErr2 = true;
          throw new Error('DB heartbeat socket reset');
        }
        return realFindOneAndUpdate(query, update);
      };
      rzpInstance.orders.all = async () => ({
        entity: 'collection',
        count: 0,
        items: [],
      });

      await assert.rejects(
        () =>
          createDepositIntent(
            userId,
            {
              amount: 600,
              provider: 'razorpay',
              idempotencyKey: 'hb_uncertain_not_found_02',
            },
            { heartbeatIntervalMs: 15 }
          ),
        (err) => err.statusCode === 409 && !err.orderId
      );
      assert.strictEqual(hbErr2, true);
      assert.strictEqual(createCalls, 2, 'No extra orders.create during either recovery attempt');

      const dbNotFoundDoc = await Deposit.findOne({
        user: userId,
        idempotencyKey: 'hb_uncertain_not_found_02',
      });
      assert.strictEqual(dbNotFoundDoc.orderId, undefined);
      assert.strictEqual(dbNotFoundDoc.status, 'pending');
    } finally {
      Deposit.findOneAndUpdate = realFindOneAndUpdate;
      rzpInstance.orders.create = fastCreate;
      rzpInstance.orders.all = fastAll;
    }
  });

  it('31. Handles failed ON_HOLD CAS cleanly on multiple orders or mismatch without overwriting newer owner', async () => {
    const rzpInstance = getRazorpayInstance();
    const fastCreate = rzpInstance.orders.create;
    const fastAll = rzpInstance.orders.all;
    const realFindOneAndUpdate = Deposit.findOneAndUpdate;
    const realUpdateOne = Deposit.updateOne;

    try {
      let unfencedUpdateCount = 0;
      Deposit.updateOne = async (...args) => {
        unfencedUpdateCount += 1;
        return realUpdateOne(...args);
      };

      let createCalls = 0;
      rzpInstance.orders.create = async ({ amount, receipt }) => {
        createCalls += 1;
        await new Promise((r) => setTimeout(r, 75));
        return {
          id: `order_late_cas_${createCalls}`,
          amount,
          currency: 'INR',
          receipt,
          status: 'created',
        };
      };

      // Case 1: Multiple Razorpay orders found, ON_HOLD CAS returns null because another owner changed token
      const tokenNewer1 = 'newer_owner_token_multi_01';
      const newerExpiry1 = new Date(Date.now() + 30000);
      let hbFailed1 = false;
      let oldTokenCasAttempts1 = [];
      let capturedTokenA1 = null;

      Deposit.findOneAndUpdate = async (query, update) => {
        if (!hbFailed1 && query.reservationToken && update.$set?.leaseExpiresAt && !update.$set?.orderId && !update.$set?.status) {
          hbFailed1 = true;
          capturedTokenA1 = query.reservationToken;
          throw new Error('Transient heartbeat DB timeout');
        }
        if (query.reservationToken && update.$set?.status === 'ON_HOLD') {
          oldTokenCasAttempts1.push(query.reservationToken);
        }
        return realFindOneAndUpdate(query, update);
      };

      rzpInstance.orders.all = async () => {
        // Concurrent owner takes over reservation while receipt lookup is in flight
        const doc = [...deposits.values()].find((d) => d.idempotencyKey === 'cas_fail_multi_01');
        doc.status = 'pending';
        doc.reservationToken = tokenNewer1;
        doc.leaseExpiresAt = newerExpiry1;
        doc.metadata = {
          ...doc.metadata,
          reservationToken: tokenNewer1,
          leaseExpiresAt: newerExpiry1,
          intentReservationState: 'active',
        };
        deposits.set(String(doc._id), doc);

        return {
          entity: 'collection',
          count: 2,
          items: [
            { id: 'order_dup_a', amount: 50000, currency: 'INR', receipt: doc.depositReference },
            { id: 'order_dup_b', amount: 50000, currency: 'INR', receipt: doc.depositReference },
          ],
        };
      };

      await assert.rejects(
        () =>
          createDepositIntent(
            userId,
            {
              amount: 500,
              provider: 'razorpay',
              idempotencyKey: 'cas_fail_multi_01',
            },
            { heartbeatIntervalMs: 15 }
          ),
        (err) =>
          err.statusCode === 409 &&
          /ownership changed concurrently/i.test(err.message) &&
          !err.orderId
      );

      assert.strictEqual(hbFailed1, true);
      assert.deepStrictEqual(oldTokenCasAttempts1, [capturedTokenA1], 'Must attempt ON_HOLD CAS at most once with old token');
      const afterDoc1 = await Deposit.findOne({ user: userId, idempotencyKey: 'cas_fail_multi_01' });
      assert.strictEqual(afterDoc1.status, 'pending', 'Newer pending reservation must not be moved to ON_HOLD');
      assert.strictEqual(afterDoc1.reservationToken, tokenNewer1);
      assert.strictEqual(afterDoc1.metadata.reconciliationRequiresManualReview, undefined);

      // Case 2: Amount/currency mismatch, ON_HOLD CAS returns null because peer moved reservation to ON_HOLD / changed token
      let hbFailed2 = false;
      let oldTokenCasAttempts2 = [];
      let capturedTokenA2 = null;

      Deposit.findOneAndUpdate = async (query, update) => {
        if (!hbFailed2 && query.reservationToken && update.$set?.leaseExpiresAt && !update.$set?.orderId && !update.$set?.status) {
          hbFailed2 = true;
          capturedTokenA2 = query.reservationToken;
          throw new Error('Transient heartbeat DB timeout');
        }
        if (query.reservationToken && update.$set?.status === 'ON_HOLD') {
          oldTokenCasAttempts2.push(query.reservationToken);
        }
        return realFindOneAndUpdate(query, update);
      };

      rzpInstance.orders.all = async () => {
        const doc = [...deposits.values()].find((d) => d.idempotencyKey === 'cas_fail_mismatch_02');
        doc.status = 'pending';
        doc.reservationToken = 'newer_owner_token_mismatch_02';
        doc.leaseExpiresAt = new Date(Date.now() + 30000);
        deposits.set(String(doc._id), doc);

        return {
          entity: 'collection',
          count: 1,
          items: [
            { id: 'order_mismatch_x', amount: 99900, currency: 'INR', receipt: doc.depositReference },
          ],
        };
      };

      await assert.rejects(
        () =>
          createDepositIntent(
            userId,
            {
              amount: 500,
              provider: 'razorpay',
              idempotencyKey: 'cas_fail_mismatch_02',
            },
            { heartbeatIntervalMs: 15 }
          ),
        (err) => err.statusCode === 409 && /ownership changed concurrently/i.test(err.message) && !err.orderId
      );

      assert.strictEqual(hbFailed2, true);
      assert.deepStrictEqual(oldTokenCasAttempts2, [capturedTokenA2], 'Must not retry old token after failed ON_HOLD CAS');
      const afterDoc2 = await Deposit.findOne({ user: userId, idempotencyKey: 'cas_fail_mismatch_02' });
      assert.strictEqual(afterDoc2.status, 'pending');
      assert.strictEqual(afterDoc2.reservationToken, 'newer_owner_token_mismatch_02');
      assert.strictEqual(afterDoc2.orderId, undefined);
      assert.strictEqual(createCalls, 2);
      assert.strictEqual(unfencedUpdateCount, 0, 'Must never perform unfenced Deposit.updateOne calls');
    } finally {
      Deposit.findOneAndUpdate = realFindOneAndUpdate;
      Deposit.updateOne = realUpdateOne;
      rzpInstance.orders.create = fastCreate;
      rzpInstance.orders.all = fastAll;
    }
  });

  it('32. Handles failed ambiguous_timeout CAS cleanly, returns persisted orderId on peer win, and preserves newer reservationToken', async () => {
    const rzpInstance = getRazorpayInstance();
    const fastCreate = rzpInstance.orders.create;
    const fastAll = rzpInstance.orders.all;
    const realFindOneAndUpdate = Deposit.findOneAndUpdate;
    const realUpdateOne = Deposit.updateOne;

    try {
      let unfencedUpdateCount = 0;
      Deposit.updateOne = async (...args) => {
        unfencedUpdateCount += 1;
        return realUpdateOne(...args);
      };

      let createCalls = 0;
      rzpInstance.orders.create = async ({ amount, receipt }) => {
        createCalls += 1;
        await new Promise((r) => setTimeout(r, 75));
        return {
          id: `order_orphan_ambig_${createCalls}`,
          amount,
          currency: 'INR',
          receipt,
          status: 'created',
        };
      };

      // Case 3 & 5: Ambiguous receipt lookup (lookup_failed), ambiguous_timeout CAS returns null because newer token is active
      const newerToken = 'newer_token_ambiguous_race_03';
      const newerExpiry = new Date(Date.now() + 30000);
      let hbFailed3 = false;
      let capturedOldToken3 = null;
      const oldTokenAmbigCasAttempts = [];

      Deposit.findOneAndUpdate = async (query, update) => {
        if (!hbFailed3 && query.reservationToken && update.$set?.leaseExpiresAt && !update.$set?.orderId && !update.$set?.status) {
          hbFailed3 = true;
          capturedOldToken3 = query.reservationToken;
          throw new Error('Heartbeat socket timeout');
        }
        if (query.reservationToken && update.$set?.metadata?.intentReservationState === 'ambiguous_timeout') {
          oldTokenAmbigCasAttempts.push(query.reservationToken);
        }
        return realFindOneAndUpdate(query, update);
      };

      rzpInstance.orders.all = async () => {
        const doc = [...deposits.values()].find((d) => d.idempotencyKey === 'cas_fail_ambig_newer_tok_03');
        doc.status = 'pending';
        doc.reservationToken = newerToken;
        doc.leaseExpiresAt = newerExpiry;
        doc.metadata = {
          ...doc.metadata,
          reservationToken: newerToken,
          leaseExpiresAt: newerExpiry,
          intentReservationState: 'active',
        };
        deposits.set(String(doc._id), doc);
        throw new Error('Razorpay HTTP 503 during lookup');
      };

      await assert.rejects(
        () =>
          createDepositIntent(
            userId,
            {
              amount: 550,
              provider: 'razorpay',
              idempotencyKey: 'cas_fail_ambig_newer_tok_03',
            },
            { heartbeatIntervalMs: 15 }
          ),
        (err) => err.statusCode === 409 && /ownership changed concurrently/i.test(err.message) && !err.orderId
      );

      assert.strictEqual(hbFailed3, true);
      assert.deepStrictEqual(oldTokenAmbigCasAttempts, [capturedOldToken3], 'Must not retry ambiguous_timeout CAS with stale token');
      const docNewer = await Deposit.findOne({ user: userId, idempotencyKey: 'cas_fail_ambig_newer_tok_03' });
      assert.strictEqual(docNewer.status, 'pending');
      assert.strictEqual(docNewer.reservationToken, newerToken);
      assert.strictEqual(docNewer.metadata.intentReservationState, 'active', 'Newer reservation state must remain untouched');
      assert.strictEqual(docNewer.orderId, undefined);

      // Case 4: CAS conflict where authoritative document already has a persisted orderId while receipt lookup ran
      let hbFailed4 = false;
      Deposit.findOneAndUpdate = async (query, update) => {
        if (!hbFailed4 && query.reservationToken && update.$set?.leaseExpiresAt && !update.$set?.orderId && !update.$set?.status) {
          hbFailed4 = true;
          throw new Error('Heartbeat network error');
        }
        return realFindOneAndUpdate(query, update);
      };

      rzpInstance.orders.all = async () => {
        const doc = [...deposits.values()].find((d) => d.idempotencyKey === 'cas_fail_persisted_order_04');
        doc.status = 'created';
        doc.orderId = 'order_peer_persisted_04';
        doc.reservationToken = null;
        doc.leaseExpiresAt = null;
        doc.metadata = {
          ...doc.metadata,
          intentReservationState: 'ready',
          reservationToken: null,
          leaseExpiresAt: null,
        };
        deposits.set(String(doc._id), doc);

        return {
          entity: 'collection',
          count: 0,
          items: [],
        };
      };

      const res4 = await createDepositIntent(
        userId,
        {
          amount: 550,
          provider: 'razorpay',
          idempotencyKey: 'cas_fail_persisted_order_04',
        },
        { heartbeatIntervalMs: 15 }
      );

      assert.strictEqual(hbFailed4, true);
      assert.strictEqual(res4.orderId, 'order_peer_persisted_04', 'Must return persisted authoritative orderId idempotently on CAS conflict');
      assert.strictEqual(res4.isIdempotent, true);
      assert.strictEqual(createCalls, 2);
      assert.strictEqual(unfencedUpdateCount, 0);
    } finally {
      Deposit.findOneAndUpdate = realFindOneAndUpdate;
      Deposit.updateOne = realUpdateOne;
      rzpInstance.orders.create = fastCreate;
      rzpInstance.orders.all = fastAll;
    }
  });

  it('33. Prevents extraMetadata from overriding protected reservationToken and leaseExpiresAt metadata mirrors', async () => {
    const token = 'protect_meta_token_33';
    const doc = await Deposit.create({
      user: userId,
      wallet: wallets.get(String(userId))._id,
      amount: 700,
      currency: 'INR',
      depositReference: `DEP-META-GUARD-${Date.now()}`,
      provider: 'razorpay',
      idempotencyKey: 'meta_hardening_33',
      status: 'pending',
      reservationToken: token,
      leaseExpiresAt: new Date(Date.now() + 25000),
      metadata: {
        reservationToken: token,
        leaseExpiresAt: new Date(Date.now() + 25000),
        intentReservationState: 'active',
      },
    });

    const injectedExpiry = new Date(Date.now() + 999000);
    const updated = await transitionDepositReservationFenced(doc, userId, token, {
      status: 'ON_HOLD',
      intentReservationState: 'manual_review',
      failureReason: 'Testing protected metadata clearing',
      quarantineReason: 'META_GUARD_TEST',
      extraMetadata: {
        reservationToken: 'attacker_injected_token',
        leaseExpiresAt: injectedExpiry,
        preservedDiagnosticNote: 'audit_value_retained',
      },
    });

    assert.ok(updated);
    assert.strictEqual(updated.status, 'ON_HOLD');
    assert.strictEqual(updated.reservationToken, null);
    assert.strictEqual(updated.leaseExpiresAt, null);
    assert.strictEqual(updated.metadata.reservationToken, null, 'metadata.reservationToken must stay null despite extraMetadata');
    assert.strictEqual(updated.metadata.leaseExpiresAt, null, 'metadata.leaseExpiresAt must stay null despite extraMetadata');
    assert.strictEqual(updated.metadata.preservedDiagnosticNote, 'audit_value_retained');

    const reloaded = await Deposit.findById(doc._id);
    assert.strictEqual(reloaded.reservationToken, null);
    assert.strictEqual(reloaded.leaseExpiresAt, null);
    assert.strictEqual(reloaded.metadata.reservationToken, null);
    assert.strictEqual(reloaded.metadata.leaseExpiresAt, null);
  });
});
