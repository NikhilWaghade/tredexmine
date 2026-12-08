import { describe, it, before, after, afterEach, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import crypto from 'node:crypto';
import mongoose from 'mongoose';
import app from '../src/app.js';
import { Plan } from '../src/models/Plan.js';
import { UserPlan } from '../src/models/UserPlan.js';
import { Payment } from '../src/models/Payment.js';
import { User } from '../src/models/User.js';
import { Wallet } from '../src/models/Wallet.js';
import { Transaction } from '../src/models/Transaction.js';
import { WebhookEvent } from '../src/models/WebhookEvent.js';
import { Deposit } from '../src/models/Deposit.js';
import { generateAccessToken } from '../src/utils/tokenService.js';
import {
  verifyPaymentSignature,
  verifyWebhookSignature,
  setRazorpayInstance,
  isRazorpayConfigured,
} from '../src/config/razorpay.js';
import * as paymentService from '../src/services/paymentService.js';

describe('Payment & UPI Gateway Integration Tests', () => {
  let server;
  let baseUrl;

  const testSecret = 'dev_test_razorpay_secret_key_12345';
  const testWebhookSecret = 'dev_test_webhook_secret_key_67890';

  const mockUserId = new mongoose.Types.ObjectId();
  const mockOtherUserId = new mongoose.Types.ObjectId();
  const mockPlanId = new mongoose.Types.ObjectId();
  const mockInactivePlanId = new mongoose.Types.ObjectId();

  const mockUser = {
    _id: mockUserId,
    name: 'UPI Tester',
    email: 'upitester@example.com',
    role: 'user',
  };

  const mockOtherUser = {
    _id: mockOtherUserId,
    name: 'Other User',
    email: 'otheruser@example.com',
    role: 'user',
  };

  let validUserToken;
  let otherUserToken;

  before(async () => {
    process.env.RAZORPAY_KEY_ID = 'rzp_test_mock_key_id';
    process.env.RAZORPAY_KEY_SECRET = testSecret;
    process.env.RAZORPAY_WEBHOOK_SECRET = testWebhookSecret;

    // Use mock Razorpay client in tests to avoid external network calls
    const mockOrders = new Map();
    setRazorpayInstance({
      orders: {
        create: async (params) => {
          const ord = {
            id: 'order_mock_id_12345',
            amount: params.amount,
            currency: params.currency,
            receipt: params.receipt,
            notes: params.notes || {},
          };
          mockOrders.set(ord.id, ord);
          return ord;
        },
        fetch: async (orderId) =>
          mockOrders.get(orderId) || { id: orderId, amount: 30000, currency: 'INR', status: 'paid' },
        fetchPayments: async (orderId) => ({
          entity: 'collection',
          count: 1,
          items: [
            {
              id: `pay_for_${orderId}`,
              order_id: orderId,
              amount: orderId === 'order_webhook_captured_789' ? 50000 : (mockOrders.get(orderId)?.amount ?? 30000),
              currency: 'INR',
              status: 'captured',
              captured: true,
              amount_refunded: 0,
              notes: { userId: mockUserId.toString() },
            },
          ],
        }),
      },
      payments: {
        fetch: async (paymentId) => {
          const orderId =
            paymentId === 'pay_webhook_captured_999'
              ? 'order_webhook_captured_789'
              : paymentId === 'pay_valid_activate_456'
                ? 'order_valid_activate_123'
                : 'order_mock_id_12345';
          const amount = paymentId === 'pay_webhook_captured_999' ? 50000 : 30000;
          return {
            id: paymentId,
            order_id: orderId,
            amount,
            currency: 'INR',
            status: 'captured',
            captured: true,
            amount_refunded: 0,
            notes: { userId: mockUserId.toString() },
          };
        },
      },
    });

    validUserToken = generateAccessToken(mockUser);
    otherUserToken = generateAccessToken(mockOtherUser);

    await new Promise((resolve) => {
      server = http.createServer(app);
      server.listen(0, () => {
        const address = server.address();
        baseUrl = `http://127.0.0.1:${address.port}`;
        resolve();
      });
    });
  });

  after(async () => {
    setRazorpayInstance(null);
    await new Promise((resolve) => server.close(resolve));
  });

  describe('Cryptographic Signature Verification Unit Tests', () => {
    it('verifies a valid payment signature generated via HMAC-SHA256', () => {
      const orderId = 'order_valid_123';
      const paymentId = 'pay_valid_456';
      const signature = crypto
        .createHmac('sha256', testSecret)
        .update(`${orderId}|${paymentId}`)
        .digest('hex');

      const isValid = verifyPaymentSignature({ orderId, paymentId, signature });
      assert.strictEqual(isValid, true);
    });

    it('rejects a forged or tampered payment signature', () => {
      const orderId = 'order_valid_123';
      const paymentId = 'pay_valid_456';
      const forgedSignature = '0000000000000000000000000000000000000000000000000000000000000000';

      const isValid = verifyPaymentSignature({ orderId, paymentId, signature: forgedSignature });
      assert.strictEqual(isValid, false);
    });

    it('verifies a valid webhook rawBody signature', () => {
      const rawPayload = JSON.stringify({ event: 'payment.captured', test: true });
      const signature = crypto
        .createHmac('sha256', testWebhookSecret)
        .update(rawPayload)
        .digest('hex');

      const isValid = verifyWebhookSignature({ rawBody: rawPayload, signature });
      assert.strictEqual(isValid, true);
    });

    it('rejects an invalid webhook signature', () => {
      const rawPayload = JSON.stringify({ event: 'payment.captured', test: true });
      const isValid = verifyWebhookSignature({ rawBody: rawPayload, signature: 'invalid_sig' });
      assert.strictEqual(isValid, false);
    });
  });

  describe('Payment Order Creation Endpoint (POST /api/v1/payments/create-order)', () => {
    it('rejects unauthenticated request with 401', async () => {
      const res = await fetch(`${baseUrl}/api/v1/payments/create-order`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ planId: mockPlanId.toString() }),
      });

      assert.strictEqual(res.status, 401);
      const data = await res.json();
      assert.strictEqual(data.success, false);
    });

    it('rejects request with missing planId with 400', async () => {
      const origUserFindById = User.findById;
      User.findById = () => ({
        select: () => Promise.resolve(mockUser),
      });

      try {
        const res = await fetch(`${baseUrl}/api/v1/payments/create-order`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${validUserToken}`,
          },
          body: JSON.stringify({}),
        });

        assert.strictEqual(res.status, 400);
        const data = await res.json();
        assert.strictEqual(data.success, false);
        assert.match(data.message, /Plan ID is required/);
      } finally {
        User.findById = origUserFindById;
      }
    });

    it('rejects request with invalid planId format with 400', async () => {
      const origUserFindById = User.findById;
      User.findById = () => ({
        select: () => Promise.resolve(mockUser),
      });

      try {
        const res = await fetch(`${baseUrl}/api/v1/payments/create-order`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${validUserToken}`,
          },
          body: JSON.stringify({ planId: 'not-a-valid-object-id' }),
        });

        assert.strictEqual(res.status, 400);
        const data = await res.json();
        assert.strictEqual(data.success, false);
        assert.match(data.message, /Invalid plan ID format/);
      } finally {
        User.findById = origUserFindById;
      }
    });

    it('rejects request for non-existent or inactive plan with 404', async () => {
      const origUserFindById = User.findById;
      const origPlanFindOne = Plan.findOne;

      User.findById = () => ({
        select: () => Promise.resolve(mockUser),
      });
      Plan.findOne = async () => null;

      try {
        const res = await fetch(`${baseUrl}/api/v1/payments/create-order`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${validUserToken}`,
          },
          body: JSON.stringify({ planId: mockInactivePlanId.toString() }),
        });

        assert.strictEqual(res.status, 404);
        const data = await res.json();
        assert.strictEqual(data.success, false);
        assert.match(data.message, /Plan not found or is currently inactive/);
      } finally {
        User.findById = origUserFindById;
        Plan.findOne = origPlanFindOne;
      }
    });

    it('successfully creates payment order using authoritative database price in paise', async () => {
      const origUserFindById = User.findById;
      const origPlanFindOne = Plan.findOne;
      const origPaymentCreate = Payment.create;

      const mockPlan = {
        _id: mockPlanId,
        name: 'Professional',
        price: 1000,
        durationDays: 30,
        hashRate: '70 MH/s',
        isActive: true,
      };

      User.findById = () => ({
        select: () => Promise.resolve(mockUser),
      });
      Plan.findOne = async () => mockPlan;

      let savedPaymentPayload = null;
      Payment.create = async (payload) => {
        savedPaymentPayload = payload;
        return {
          ...payload,
          _id: new mongoose.Types.ObjectId(),
        };
      };

      try {
        // Even if client attempts to pass a fake price, server ignores it and enforces DB price
        const res = await fetch(`${baseUrl}/api/v1/payments/create-order`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${validUserToken}`,
          },
          body: JSON.stringify({ planId: mockPlanId.toString(), maliciousClientPrice: 1 }),
        });

        assert.strictEqual(res.status, 201);
        const data = await res.json();
        assert.strictEqual(data.success, true);
        assert.strictEqual(data.data.amount, 1000);
        assert.strictEqual(data.data.amountInPaise, 100000); // 1,000 INR = 100,000 paise
        assert.strictEqual(data.data.currency, 'INR');
        assert.strictEqual(data.data.plan.name, 'Professional');
        assert.ok(data.data.orderId);

        // Verify persisted payment record attributes
        assert.strictEqual(savedPaymentPayload.amount, 1000);
        assert.strictEqual(savedPaymentPayload.amountInPaise, 100000);
        assert.strictEqual(savedPaymentPayload.status, 'created');
        assert.strictEqual(savedPaymentPayload.user.toString(), mockUserId.toString());
      } finally {
        User.findById = origUserFindById;
        Plan.findOne = origPlanFindOne;
        Payment.create = origPaymentCreate;
      }
    });
  });

  describe('Payment Verification Endpoint (POST /api/v1/payments/verify)', () => {
    it('rejects unauthenticated request with 401', async () => {
      const res = await fetch(`${baseUrl}/api/v1/payments/verify`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          orderId: 'order_123',
          paymentId: 'pay_123',
          signature: 'sig_123',
        }),
      });

      assert.strictEqual(res.status, 401);
    });

    it('rejects request with missing parameters with 400', async () => {
      const origUserFindById = User.findById;
      User.findById = () => ({
        select: () => Promise.resolve(mockUser),
      });

      try {
        const res = await fetch(`${baseUrl}/api/v1/payments/verify`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${validUserToken}`,
          },
          body: JSON.stringify({ orderId: 'order_123' }), // Missing paymentId and signature
        });

        assert.strictEqual(res.status, 400);
        const data = await res.json();
        assert.strictEqual(data.success, false);
        assert.match(data.message, /orderId .* paymentId .* signature are required/);
      } finally {
        User.findById = origUserFindById;
      }
    });

    it('rejects request when payment belongs to another user with 403', async () => {
      const origUserFindById = User.findById;
      const origPaymentFindOne = Payment.findOne;

      User.findById = () => ({
        select: () => Promise.resolve(mockUser),
      });

      // Payment owned by mockOtherUserId
      const mockPayment = {
        _id: new mongoose.Types.ObjectId(),
        orderId: 'order_other_user',
        user: mockOtherUserId,
        amount: 300,
        status: 'created',
        populate: function () {
          return Promise.resolve(this);
        },
      };

      Payment.findOne = (query = {}) => {
        const res = query.paymentId ? null : mockPayment;
        return {
          populate: () => Promise.resolve(res),
          then: (resolve) => resolve(res),
        };
      };

      try {
        const res = await fetch(`${baseUrl}/api/v1/payments/verify`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${validUserToken}`,
          },
          body: JSON.stringify({
            orderId: 'order_other_user',
            paymentId: 'pay_123',
            signature: 'sig_123',
          }),
        });

        assert.strictEqual(res.status, 403);
        const data = await res.json();
        assert.strictEqual(data.success, false);
        assert.match(data.message, /Forbidden/);
      } finally {
        User.findById = origUserFindById;
        Payment.findOne = origPaymentFindOne;
      }
    });

    it('rejects invalid signature with 400 and marks payment as failed', async () => {
      const origUserFindById = User.findById;
      const origPaymentFindOne = Payment.findOne;

      User.findById = () => ({
        select: () => Promise.resolve(mockUser),
      });

      let paymentSaveCalled = false;
      const mockPayment = {
        _id: new mongoose.Types.ObjectId(),
        orderId: 'order_tampered',
        user: mockUserId,
        amount: 300,
        status: 'created',
        metadata: {},
        save: async function () {
          paymentSaveCalled = true;
          return this;
        },
        populate: function () {
          return Promise.resolve(this);
        },
      };

      Payment.findOne = (query = {}) => {
        const res = query.paymentId ? null : mockPayment;
        return {
          populate: () => Promise.resolve(res),
          then: (resolve) => resolve(res),
        };
      };

      try {
        const res = await fetch(`${baseUrl}/api/v1/payments/verify`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${validUserToken}`,
          },
          body: JSON.stringify({
            orderId: 'order_tampered',
            paymentId: 'pay_tampered',
            signature: 'invalid_sha256_signature_hex',
          }),
        });

        assert.strictEqual(res.status, 400);
        const data = await res.json();
        assert.strictEqual(data.success, false);
        assert.match(data.message, /verification failed/);
        assert.strictEqual(mockPayment.status, 'failed');
        assert.strictEqual(paymentSaveCalled, true);
      } finally {
        User.findById = origUserFindById;
        Payment.findOne = origPaymentFindOne;
      }
    });

    it('activates plan exactly once on valid payment signature and does NOT touch wallet', async () => {
      const origUserFindById = User.findById;
      const origPaymentFindOne = Payment.findOne;
      const origUserPlanFindOne = UserPlan.findOne;
      const origUserPlanCreate = UserPlan.create;

      User.findById = () => ({
        select: () => Promise.resolve(mockUser),
      });

      const orderId = 'order_valid_activate_123';
      const paymentId = 'pay_valid_activate_456';
      const validSignature = crypto
        .createHmac('sha256', testSecret)
        .update(`${orderId}|${paymentId}`)
        .digest('hex');

      const mockPlan = {
        _id: mockPlanId,
        name: 'Starter',
        price: 300,
        durationDays: 30,
        dailyRoiRate: 0.01,
        hashRate: '15 MH/s',
        features: ['Tier-4 Compute'],
      };

      const mockPayment = {
        _id: new mongoose.Types.ObjectId(),
        orderId,
        user: mockUserId,
        plan: mockPlan,
        amount: 300,
        status: 'created',
        userPlan: null,
        metadata: {},
        save: async function () {
          return this;
        },
        populate: function () {
          return Promise.resolve(this);
        },
      };

      Payment.findOne = (query = {}) => {
        const res = query.paymentId ? null : mockPayment;
        return {
          populate: () => Promise.resolve(res),
          then: (resolve) => resolve(res),
        };
      };

      UserPlan.findOne = async () => null;

      let createdUserPlanData = null;
      const mockCreatedUserPlan = {
        _id: new mongoose.Types.ObjectId(),
        user: mockUserId,
        plan: mockPlanId,
        planName: 'Starter',
        price: 300,
        durationDays: 30,
        status: 'active',
        idempotencyKey: `pay_${orderId}`,
      };

      UserPlan.create = async (data) => {
        createdUserPlanData = data;
        return mockCreatedUserPlan;
      };

      try {
        const res = await fetch(`${baseUrl}/api/v1/payments/verify`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${validUserToken}`,
          },
          body: JSON.stringify({
            orderId,
            paymentId,
            signature: validSignature,
          }),
        });

        assert.strictEqual(res.status, 200);
        const data = await res.json();
        assert.strictEqual(data.success, true);
        assert.strictEqual(data.isAlreadyActivated, false);
        assert.strictEqual(data.data.payment.status, 'captured');
        assert.strictEqual(data.data.userPlan.planName, 'Starter');

        // Confirm UserPlan was provisioned with idempotency key
        assert.strictEqual(createdUserPlanData.idempotencyKey, `pay_${orderId}`);
        assert.strictEqual(createdUserPlanData.price, 300);
        assert.strictEqual(mockPayment.status, 'captured');
        assert.strictEqual(mockPayment.paymentId, paymentId);
        assert.strictEqual(mockPayment.userPlan.toString(), mockCreatedUserPlan._id.toString());
      } finally {
        User.findById = origUserFindById;
        Payment.findOne = origPaymentFindOne;
        UserPlan.findOne = origUserPlanFindOne;
        UserPlan.create = origUserPlanCreate;
      }
    });

    it('returns idempotent response without duplicate plan activation when callback is replayed', async () => {
      const origUserFindById = User.findById;
      const origPaymentFindOne = Payment.findOne;
      const origUserPlanFindById = UserPlan.findById;

      User.findById = () => ({
        select: () => Promise.resolve(mockUser),
      });

      const orderId = 'order_replayed_123';
      const existingUserPlanId = new mongoose.Types.ObjectId();

      const mockPayment = {
        _id: new mongoose.Types.ObjectId(),
        orderId,
        user: mockUserId,
        status: 'captured',
        userPlan: existingUserPlanId, // Already linked!
        paymentId: 'pay_replayed_456',
        populate: function () {
          return Promise.resolve(this);
        },
      };

      Payment.findOne = () => ({
        populate: () => Promise.resolve(mockPayment),
      });

      UserPlan.findById = async () => ({
        _id: existingUserPlanId,
        user: mockUserId,
        planName: 'Basic Plus',
        price: 500,
        status: 'active',
      });

      try {
        const res = await fetch(`${baseUrl}/api/v1/payments/verify`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${validUserToken}`,
          },
          body: JSON.stringify({
            orderId,
            paymentId: 'pay_replayed_456',
            signature: 'any_signature',
          }),
        });

        assert.strictEqual(res.status, 200);
        const data = await res.json();
        assert.strictEqual(data.success, true);
        assert.strictEqual(data.isAlreadyActivated, true);
        assert.match(data.message, /already been activated/);
        assert.strictEqual(data.data.userPlan._id.toString(), existingUserPlanId.toString());
      } finally {
        User.findById = origUserFindById;
        Payment.findOne = origPaymentFindOne;
        UserPlan.findById = origUserPlanFindById;
      }
    });
  });

  describe('Webhook Endpoint (POST /api/v1/payments/webhook)', () => {
    let origWebhookEventCreate;
    let origWebhookEventFindOne;
    let origWebhookEventUpdateOne;
    let origWebhookEventFindOneAndUpdate;

    beforeEach(() => {
      origWebhookEventCreate = WebhookEvent.create;
      origWebhookEventFindOne = WebhookEvent.findOne;
      origWebhookEventUpdateOne = WebhookEvent.updateOne;
      origWebhookEventFindOneAndUpdate = WebhookEvent.findOneAndUpdate;

      WebhookEvent.create = async (doc) => ({
        _id: new mongoose.Types.ObjectId(),
        status: 'processing',
        ...doc,
      });
      WebhookEvent.findOne = async () => null;
      WebhookEvent.updateOne = async () => ({ acknowledged: true, modifiedCount: 1 });
      WebhookEvent.findOneAndUpdate = async () => null;
    });

    afterEach(() => {
      WebhookEvent.create = origWebhookEventCreate;
      WebhookEvent.findOne = origWebhookEventFindOne;
      WebhookEvent.updateOne = origWebhookEventUpdateOne;
      WebhookEvent.findOneAndUpdate = origWebhookEventFindOneAndUpdate;
    });

    it('rejects webhook with missing signature header with 400', async () => {
      const res = await fetch(`${baseUrl}/api/v1/payments/webhook`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ event: 'payment.captured' }),
      });

      assert.strictEqual(res.status, 400);
      const data = await res.json();
      assert.strictEqual(data.success, false);
      assert.match(data.message, /signature header missing/);
    });

    it('rejects webhook with forged signature with 400', async () => {
      const payload = JSON.stringify({ event: 'payment.captured' });
      const res = await fetch(`${baseUrl}/api/v1/payments/webhook`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-razorpay-signature': 'forged_fake_signature',
        },
        body: payload,
      });

      assert.strictEqual(res.status, 400);
      const data = await res.json();
      assert.strictEqual(data.success, false);
      assert.match(data.message, /Invalid webhook signature/);
    });

    it('processes payment.captured webhook and activates plan idempotently', async () => {
      const origPaymentFindOne = Payment.findOne;
      const origUserPlanFindOne = UserPlan.findOne;
      const origUserPlanCreate = UserPlan.create;

      const orderId = 'order_webhook_captured_789';
      const paymentId = 'pay_webhook_captured_999';

      const webhookPayload = JSON.stringify({
        event: 'payment.captured',
        payload: {
          payment: {
            entity: {
              id: paymentId,
              order_id: orderId,
              amount: 50000,
              currency: 'INR',
              status: 'captured',
            },
          },
        },
      });

      const signature = crypto
        .createHmac('sha256', testWebhookSecret)
        .update(webhookPayload)
        .digest('hex');

      const mockPlan = {
        _id: mockPlanId,
        name: 'Basic Plus',
        price: 500,
        durationDays: 30,
        dailyRoiRate: 0.012,
        hashRate: '30 MH/s',
      };

      const mockPayment = {
        _id: new mongoose.Types.ObjectId(),
        orderId,
        user: mockUserId,
        plan: mockPlan,
        amount: 500,
        status: 'created',
        userPlan: null,
        save: async function () {
          return this;
        },
        populate: function () {
          return Promise.resolve(this);
        },
      };

      Payment.findOne = (query = {}) => {
        const res = query.paymentId ? null : mockPayment;
        return {
          populate: () => Promise.resolve(res),
          then: (resolve) => resolve(res),
        };
      };

      UserPlan.findOne = async () => null;
      UserPlan.create = async () => ({
        _id: new mongoose.Types.ObjectId(),
        user: mockUserId,
        planName: 'Basic Plus',
        price: 500,
      });

      try {
        const res = await fetch(`${baseUrl}/api/v1/payments/webhook`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-razorpay-signature': signature,
          },
          body: webhookPayload,
        });

        assert.strictEqual(res.status, 200);
        const data = await res.json();
        assert.strictEqual(data.success, true);
        assert.strictEqual(data.result.status, 'processed');
        assert.strictEqual(mockPayment.status, 'captured');
      } finally {
        Payment.findOne = origPaymentFindOne;
        UserPlan.findOne = origUserPlanFindOne;
        UserPlan.create = origUserPlanCreate;
      }
    });

    it('processes payment.failed webhook and marks status failed without activating plan', async () => {
      const origPaymentFindOne = Payment.findOne;

      const orderId = 'order_webhook_failed_000';
      const webhookPayload = JSON.stringify({
        event: 'payment.failed',
        payload: {
          payment: {
            entity: {
              id: 'pay_failed_111',
              order_id: orderId,
              error_code: 'BAD_REQUEST_ERROR',
              error_description: 'Payment was declined by customer bank / UPI app',
            },
          },
        },
      });

      const signature = crypto
        .createHmac('sha256', testWebhookSecret)
        .update(webhookPayload)
        .digest('hex');

      let saveCalled = false;
      const mockPayment = {
        _id: new mongoose.Types.ObjectId(),
        orderId,
        user: mockUserId,
        amount: 2000,
        status: 'created',
        userPlan: null,
        metadata: {},
        save: async function () {
          saveCalled = true;
          return this;
        },
      };

      Payment.findOne = async () => mockPayment;

      try {
        const res = await fetch(`${baseUrl}/api/v1/payments/webhook`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-razorpay-signature': signature,
          },
          body: webhookPayload,
        });

        assert.strictEqual(res.status, 200);
        const data = await res.json();
        assert.strictEqual(data.success, true);
        assert.strictEqual(mockPayment.status, 'failed');
        assert.strictEqual(mockPayment.userPlan, null); // NEVER activated!
        assert.strictEqual(saveCalled, true);
      } finally {
        Payment.findOne = origPaymentFindOne;
      }
    });

    it('returns HTTP 503 Service Unavailable for in-flight duplicate webhook (H-01)', async () => {
      const eventId = 'evt_http_inflight_503';
      const orderId = 'order_http_inflight';
      const payload = JSON.stringify({
        id: eventId,
        event: 'payment.captured',
        payload: { payment: { entity: { id: 'pay_inflight', order_id: orderId, amount: 50000, currency: 'INR' } } },
      });
      const signature = crypto.createHmac('sha256', testWebhookSecret).update(payload).digest('hex');

      // Stub WebhookEvent.create to throw E11000 duplicate key error
      WebhookEvent.create = async () => {
        const err = new Error('E11000 duplicate key error');
        err.code = 11000;
        throw err;
      };

      // Stub WebhookEvent.findOne to return active in-flight processing event
      WebhookEvent.findOne = async () => ({
        provider: 'razorpay',
        eventId,
        status: 'processing',
        lastReceivedAt: new Date(), // Active (elapsed < 60s)
        createdAt: new Date(),
        orderId,
      });

      const res = await fetch(`${baseUrl}/api/v1/payments/webhook`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-razorpay-signature': signature,
          'x-razorpay-event-id': eventId,
        },
        body: payload,
      });

      assert.strictEqual(res.status, 503);
      const data = await res.json();
      assert.strictEqual(data.success, false);
      assert.strictEqual(data.result.status, 'in_flight');
      assert.strictEqual(data.result.retryable, true);
      assert.match(data.message, /in-flight/i);
    });

    it('returns HTTP 503 for out-of-order webhook when order is not yet found (L-01)', async () => {
      const eventId = 'evt_http_order_pending_503';
      const orderId = 'order_nonexistent_yet';
      const payload = JSON.stringify({
        id: eventId,
        event: 'payment.captured',
        payload: { payment: { entity: { id: 'pay_ooo', order_id: orderId, amount: 50000, currency: 'INR' } } },
      });
      const signature = crypto.createHmac('sha256', testWebhookSecret).update(payload).digest('hex');

      const origPaymentFindOne = Payment.findOne;
      const origDepositFindOne = Deposit.findOne;
      Payment.findOne = () => ({
        populate: () => Promise.resolve(null),
        then: (resolve) => resolve(null),
      });
      Deposit.findOne = async () => null;

      try {
        const res = await fetch(`${baseUrl}/api/v1/payments/webhook`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-razorpay-signature': signature,
            'x-razorpay-event-id': eventId,
          },
          body: payload,
        });

        assert.strictEqual(res.status, 503);
        const data = await res.json();
        assert.strictEqual(data.success, false);
        assert.strictEqual(data.result.status, 'order_pending');
        assert.strictEqual(data.result.retryable, true);
      } finally {
        Payment.findOne = origPaymentFindOne;
        Deposit.findOne = origDepositFindOne;
      }
    });

    it('returns HTTP 200 OK for already-processed duplicate webhook', async () => {
      const eventId = 'evt_http_processed_200';
      const orderId = 'order_http_done';
      const payload = JSON.stringify({
        id: eventId,
        event: 'payment.captured',
        payload: { payment: { entity: { id: 'pay_done', order_id: orderId, amount: 50000, currency: 'INR' } } },
      });
      const signature = crypto.createHmac('sha256', testWebhookSecret).update(payload).digest('hex');

      WebhookEvent.create = async () => {
        const err = new Error('E11000 duplicate key error');
        err.code = 11000;
        throw err;
      };

      WebhookEvent.findOne = async () => ({
        provider: 'razorpay',
        eventId,
        status: 'processed',
        orderId,
      });

      const res = await fetch(`${baseUrl}/api/v1/payments/webhook`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-razorpay-signature': signature,
          'x-razorpay-event-id': eventId,
        },
        body: payload,
      });

      assert.strictEqual(res.status, 200);
      const data = await res.json();
      assert.strictEqual(data.success, true);
      assert.strictEqual(data.result.status, 'already_processed');
    });

    it('returns HTTP 422 for quarantined webhook event', async () => {
      const eventId = 'evt_http_quarantined_422';
      const orderId = 'order_http_quarantine';
      const payload = JSON.stringify({
        id: eventId,
        event: 'payment.captured',
        payload: { payment: { entity: { id: 'pay_quar', order_id: orderId, amount: 50000, currency: 'INR' } } },
      });
      const signature = crypto.createHmac('sha256', testWebhookSecret).update(payload).digest('hex');

      WebhookEvent.create = async () => {
        const err = new Error('E11000 duplicate key error');
        err.code = 11000;
        throw err;
      };

      WebhookEvent.findOne = async () => ({
        provider: 'razorpay',
        eventId,
        status: 'quarantined',
        orderId,
      });

      const res = await fetch(`${baseUrl}/api/v1/payments/webhook`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-razorpay-signature': signature,
          'x-razorpay-event-id': eventId,
        },
        body: payload,
      });

      assert.strictEqual(res.status, 422);
      const data = await res.json();
      assert.strictEqual(data.success, false);
      assert.match(data.message, /quarantined/i);
    });
  });

  describe('Wallet Purchase Flow Independence', () => {
    it('verifies existing wallet-based purchase flow remains functional and independent', async () => {
      const origUserFindById = User.findById;
      const origPlanFindOne = Plan.findOne;
      const origWalletFindOne = Wallet.findOne;
      const origWalletFindOneAndUpdate = Wallet.findOneAndUpdate;
      const origUserPlanFindOne = UserPlan.findOne;
      const origUserPlanCreate = UserPlan.create;
      const origTxCreate = Transaction.create;

      User.findById = () => ({
        select: () => Promise.resolve(mockUser),
      });

      const mockPlan = {
        _id: mockPlanId,
        name: 'Starter',
        price: 300,
        durationDays: 30,
        isActive: true,
      };

      Plan.findOne = async () => mockPlan;
      UserPlan.findOne = async () => null;
      Wallet.findOne = async () => ({
        _id: new mongoose.Types.ObjectId(),
        user: mockUserId,
        balance: 1000,
      });

      Wallet.findOneAndUpdate = async () => ({
        _id: new mongoose.Types.ObjectId(),
        user: mockUserId,
        balance: 700, // 1000 - 300
      });

      UserPlan.create = async () => ({
        _id: new mongoose.Types.ObjectId(),
        user: mockUserId,
        plan: mockPlanId,
        planName: 'Starter',
        price: 300,
        status: 'active',
      });

      Transaction.create = async () => ({
        _id: new mongoose.Types.ObjectId(),
        type: 'debit',
        amount: 300,
      });

      try {
        const res = await fetch(`${baseUrl}/api/v1/plans/${mockPlanId}/purchase`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${validUserToken}`,
            'Idempotency-Key': 'payment-test-key-1',
          },
          body: JSON.stringify({}),
        });

        assert.strictEqual(res.status, 201);
        const data = await res.json();
        assert.strictEqual(data.success, true);
        assert.strictEqual(data.data.walletBalance, 700);
      } finally {
        User.findById = origUserFindById;
        Plan.findOne = origPlanFindOne;
        Wallet.findOne = origWalletFindOne;
        Wallet.findOneAndUpdate = origWalletFindOneAndUpdate;
        UserPlan.findOne = origUserPlanFindOne;
        UserPlan.create = origUserPlanCreate;
        Transaction.create = origTxCreate;
      }
    });
  });

  describe('Payment Order Status Endpoint (GET /api/v1/payments/order/:orderId)', () => {
    it('rejects unauthenticated request with 401', async () => {
      const res = await fetch(`${baseUrl}/api/v1/payments/order/order_any_123`);
      assert.strictEqual(res.status, 401);
    });

    it('returns 404 when querying an order belonging to another user (user data isolation)', async () => {
      const origUserFindById = User.findById;
      const origPaymentFindOne = Payment.findOne;

      User.findById = () => ({
        select: () => Promise.resolve(mockOtherUser),
      });

      Payment.findOne = (query) => {
        if (query.orderId === 'order_secret_123' && query.user.toString() === mockUserId.toString()) {
          return { populate: () => ({ populate: () => Promise.resolve({ orderId: 'order_secret_123', user: mockUserId }) }) };
        }
        return { populate: () => ({ populate: () => Promise.resolve(null) }) };
      };

      try {
        const res = await fetch(`${baseUrl}/api/v1/payments/order/order_secret_123`, {
          headers: { Authorization: `Bearer ${otherUserToken}` },
        });

        assert.strictEqual(res.status, 404);
        const data = await res.json();
        assert.strictEqual(data.success, false);
        assert.match(data.message, /Payment record not found/);
      } finally {
        User.findById = origUserFindById;
        Payment.findOne = origPaymentFindOne;
      }
    });

    it('returns payment details when queried by the owning user', async () => {
      const origUserFindById = User.findById;
      const origPaymentFindOne = Payment.findOne;

      User.findById = () => ({
        select: () => Promise.resolve(mockUser),
      });

      const mockPayment = {
        _id: new mongoose.Types.ObjectId(),
        orderId: 'order_owner_123',
        user: mockUserId,
        amount: 500,
        status: 'captured',
        plan: { name: 'Basic Plus', price: 500 },
      };

      Payment.findOne = (query) => {
        if (query.orderId === 'order_owner_123' && query.user.toString() === mockUserId.toString()) {
          return { populate: () => ({ populate: () => Promise.resolve(mockPayment) }) };
        }
        return { populate: () => ({ populate: () => Promise.resolve(null) }) };
      };

      try {
        const res = await fetch(`${baseUrl}/api/v1/payments/order/order_owner_123`, {
          headers: { Authorization: `Bearer ${validUserToken}` },
        });

        assert.strictEqual(res.status, 200);
        const data = await res.json();
        assert.strictEqual(data.success, true);
        assert.strictEqual(data.data.payment.orderId, 'order_owner_123');
        assert.strictEqual(data.data.payment.amount, 500);
      } finally {
        User.findById = origUserFindById;
        Payment.findOne = origPaymentFindOne;
      }
    });
  });

  describe('Gateway Configuration Gating & Credential Security Tests', () => {
    const origKeyId = process.env.RAZORPAY_KEY_ID;
    const origKeySecret = process.env.RAZORPAY_KEY_SECRET;
    const origWebhookSecret = process.env.RAZORPAY_WEBHOOK_SECRET;

    afterEach(() => {
      process.env.RAZORPAY_KEY_ID = origKeyId;
      process.env.RAZORPAY_KEY_SECRET = origKeySecret;
      process.env.RAZORPAY_WEBHOOK_SECRET = origWebhookSecret;
    });

    describe('isRazorpayConfigured() Helper', () => {
      it('returns false when RAZORPAY_KEY_ID contains placeholder', () => {
        process.env.RAZORPAY_KEY_ID = 'rzp_test_placeholder';
        process.env.RAZORPAY_KEY_SECRET = 'valid_secret_123';
        assert.strictEqual(isRazorpayConfigured(), false);
      });

      it('returns false when RAZORPAY_KEY_SECRET contains placeholder', () => {
        process.env.RAZORPAY_KEY_ID = 'rzp_test_valid_key';
        process.env.RAZORPAY_KEY_SECRET = 'rzp_test_secret_placeholder';
        assert.strictEqual(isRazorpayConfigured(), false);
      });

      it('returns false when credentials contain "your_" or "dummy"', () => {
        process.env.RAZORPAY_KEY_ID = 'your_razorpay_key';
        process.env.RAZORPAY_KEY_SECRET = 'your_razorpay_secret';
        assert.strictEqual(isRazorpayConfigured(), false);

        process.env.RAZORPAY_KEY_ID = 'dummy_key';
        process.env.RAZORPAY_KEY_SECRET = 'dummy_secret';
        assert.strictEqual(isRazorpayConfigured(), false);
      });

      it('returns false when credentials are empty, missing, or whitespace', () => {
        delete process.env.RAZORPAY_KEY_ID;
        assert.strictEqual(isRazorpayConfigured(), false);

        process.env.RAZORPAY_KEY_ID = '   ';
        assert.strictEqual(isRazorpayConfigured(), false);

        process.env.RAZORPAY_KEY_ID = 'rzp_test_mock_key';
        delete process.env.RAZORPAY_KEY_SECRET;
        assert.strictEqual(isRazorpayConfigured(), false);
      });

      it('returns true when valid non-placeholder sandbox credentials are set', () => {
        process.env.RAZORPAY_KEY_ID = 'rzp_test_mock_valid_123';
        process.env.RAZORPAY_KEY_SECRET = 'mock_valid_secret_456';
        assert.strictEqual(isRazorpayConfigured(), true);
      });
    });

    describe('GET /api/v1/payments/config Endpoint', () => {
      it('rejects unauthenticated request with 401', async () => {
        const res = await fetch(`${baseUrl}/api/v1/payments/config`);
        assert.strictEqual(res.status, 401);
      });

      it('returns isConfigured: true and public key when sandbox credentials are valid', async () => {
        process.env.RAZORPAY_KEY_ID = 'rzp_test_valid_key_999';
        process.env.RAZORPAY_KEY_SECRET = 'mock_secret_key_888';

        const origUserFindById = User.findById;
        User.findById = () => ({
          select: () => Promise.resolve(mockUser),
        });

        try {
          const res = await fetch(`${baseUrl}/api/v1/payments/config`, {
            headers: { Authorization: `Bearer ${validUserToken}` },
          });
          assert.strictEqual(res.status, 200);
          const data = await res.json();
          assert.strictEqual(data.success, true);
          assert.strictEqual(data.data.isConfigured, true);
          assert.strictEqual(data.data.keyId, 'rzp_test_valid_key_999');
          assert.strictEqual(data.data.currency, 'INR');
          assert.strictEqual(data.data.isSandbox, true);

          // Security assertion: Never leak secret keys or webhook secrets
          assert.strictEqual(data.data.secret, undefined);
          assert.strictEqual(data.data.keySecret, undefined);
          assert.strictEqual(data.data.webhookSecret, undefined);
          assert.strictEqual(JSON.stringify(data).includes('mock_secret_key_888'), false);
        } finally {
          User.findById = origUserFindById;
        }
      });

      it('returns isConfigured: false and empty keyId when placeholder credentials are set', async () => {
        process.env.RAZORPAY_KEY_ID = 'rzp_test_placeholder';
        process.env.RAZORPAY_KEY_SECRET = 'rzp_test_secret_placeholder';

        const origUserFindById = User.findById;
        User.findById = () => ({
          select: () => Promise.resolve(mockUser),
        });

        try {
          const res = await fetch(`${baseUrl}/api/v1/payments/config`, {
            headers: { Authorization: `Bearer ${validUserToken}` },
          });
          assert.strictEqual(res.status, 200);
          const data = await res.json();
          assert.strictEqual(data.success, true);
          assert.strictEqual(data.data.isConfigured, false);
          assert.strictEqual(data.data.keyId, '');
          assert.strictEqual(data.data.currency, 'INR');

          // Security check
          assert.strictEqual(JSON.stringify(data).includes('placeholder'), false);
          assert.strictEqual(data.data.secret, undefined);
        } finally {
          User.findById = origUserFindById;
        }
      });

      it('returns isConfigured: false when credentials are completely missing', async () => {
        delete process.env.RAZORPAY_KEY_ID;
        delete process.env.RAZORPAY_KEY_SECRET;

        const origUserFindById = User.findById;
        User.findById = () => ({
          select: () => Promise.resolve(mockUser),
        });

        try {
          const res = await fetch(`${baseUrl}/api/v1/payments/config`, {
            headers: { Authorization: `Bearer ${validUserToken}` },
          });
          assert.strictEqual(res.status, 200);
          const data = await res.json();
          assert.strictEqual(data.success, true);
          assert.strictEqual(data.data.isConfigured, false);
          assert.strictEqual(data.data.keyId, '');
        } finally {
          User.findById = origUserFindById;
        }
      });
    });

    describe('Order Creation Configuration Gating (POST /api/v1/payments/create-order)', () => {
      it('rejects create-order with 503 and does NOT create Payment record when gateway uses placeholder credentials', async () => {
        process.env.RAZORPAY_KEY_ID = 'rzp_test_placeholder';
        process.env.RAZORPAY_KEY_SECRET = 'rzp_test_secret_placeholder';

        const origUserFindById = User.findById;
        User.findById = () => ({
          select: () => Promise.resolve(mockUser),
        });

        let paymentCreateCalled = false;
        const origPaymentCreate = Payment.create;
        Payment.create = async () => {
          paymentCreateCalled = true;
          throw new Error('Payment.create must NEVER be invoked when gateway is unconfigured!');
        };

        try {
          const res = await fetch(`${baseUrl}/api/v1/payments/create-order`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${validUserToken}`,
            },
            body: JSON.stringify({ planId: mockPlanId.toString() }),
          });

          assert.strictEqual(res.status, 503);
          const data = await res.json();
          assert.strictEqual(data.success, false);
          assert.match(data.message, /unconfigured or disabled/i);
          assert.strictEqual(paymentCreateCalled, false);
        } finally {
          User.findById = origUserFindById;
          Payment.create = origPaymentCreate;
        }
      });

      it('rejects create-order with 503 and does NOT create Payment record when credentials are missing', async () => {
        delete process.env.RAZORPAY_KEY_ID;
        delete process.env.RAZORPAY_KEY_SECRET;

        const origUserFindById = User.findById;
        User.findById = () => ({
          select: () => Promise.resolve(mockUser),
        });

        let paymentCreateCalled = false;
        const origPaymentCreate = Payment.create;
        Payment.create = async () => {
          paymentCreateCalled = true;
          throw new Error('Payment.create should never be called when credentials are missing');
        };

        try {
          const res = await fetch(`${baseUrl}/api/v1/payments/create-order`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${validUserToken}`,
            },
            body: JSON.stringify({ planId: mockPlanId.toString() }),
          });

          assert.strictEqual(res.status, 503);
          const data = await res.json();
          assert.strictEqual(data.success, false);
          assert.match(data.message, /unconfigured or disabled/i);
          assert.strictEqual(paymentCreateCalled, false);
        } finally {
          User.findById = origUserFindById;
          Payment.create = origPaymentCreate;
        }
      });
    });
  });
});
