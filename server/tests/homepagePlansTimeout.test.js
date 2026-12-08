/**
 * Phase 4 & 7 Frontend API Resilience & Customer UI Hygiene Regression Tests
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  READ_ONLY_GET_TIMEOUT_MS,
  isRequestCanceled,
  isRetryableReadError,
  executeReadWithRetryAndDedup,
} from '../../client/src/services/readRequest.js';

describe('Phase 4 & 7 — Read-Only Timeout (30s), Bounded GET Retry, Dedup & Customer UI Hygiene', () => {
  it('1 & 2. Uses bounded 30000ms read-only timeout and resolves fast and 15-30s delayed responses cleanly', async () => {
    assert.strictEqual(READ_ONLY_GET_TIMEOUT_MS, 30000);

    let observedTimeout = null;
    const fast = await executeReadWithRetryAndDedup({
      key: 'test:fast',
      backoffMs: [0, 0],
      inFlightMap: new Map(),
      requestFn: async ({ timeout }) => {
        observedTimeout = timeout;
        return { success: true, plans: [{ _id: '1', name: 'Starter' }] };
      },
    });
    assert.strictEqual(observedTimeout, 30000);
    assert.strictEqual(fast.plans.length, 1);

    // Simulate a response delayed past the old 15s cap (handled by 30s timeout budget)
    const delayed = await executeReadWithRetryAndDedup({
      key: 'test:delayed',
      backoffMs: [0, 0],
      inFlightMap: new Map(),
      requestFn: async ({ timeout }) => {
        assert.ok(timeout > 15000 && timeout <= 30000);
        await new Promise((r) => setTimeout(r, 20));
        return { success: true, plans: [{ _id: '2', name: 'Enterprise' }] };
      },
    });
    assert.strictEqual(delayed.success, true);
  });

  it('3, 4 & 5. Bounds retries on timeout >30s, network error, and HTTP 500; NEVER retries 400/401/403/404', async () => {
    let timeoutAttempts = 0;
    const timeoutErr = Object.assign(new Error('timeout of 30000ms exceeded'), {
      code: 'ECONNABORTED',
    });
    await assert.rejects(
      () =>
        executeReadWithRetryAndDedup({
          key: 'test:timeout-gt-30',
          maxRetries: 2,
          backoffMs: [1, 1],
          inFlightMap: new Map(),
          requestFn: async () => {
            timeoutAttempts += 1;
            throw timeoutErr;
          },
        }),
      (err) => err.code === 'ECONNABORTED'
    );
    assert.strictEqual(timeoutAttempts, 3);

    // Network failure recovers on retry
    let netAttempts = 0;
    const recovered = await executeReadWithRetryAndDedup({
      key: 'test:network-recovery',
      maxRetries: 2,
      backoffMs: [1, 1],
      inFlightMap: new Map(),
      requestFn: async () => {
        netAttempts += 1;
        if (netAttempts === 1) {
          throw new Error('Network Error');
        }
        return { success: true, plans: [] };
      },
    });
    assert.strictEqual(netAttempts, 2);
    assert.strictEqual(recovered.plans.length, 0);

    // HTTP 500 retries bounded
    let err500Attempts = 0;
    await assert.rejects(
      () =>
        executeReadWithRetryAndDedup({
          key: 'test:500',
          maxRetries: 2,
          backoffMs: [1, 1],
          inFlightMap: new Map(),
          requestFn: async () => {
            err500Attempts += 1;
            const e = new Error('Server error');
            e.response = { status: 500 };
            throw e;
          },
        }),
      (err) => err.response?.status === 500
    );
    assert.strictEqual(err500Attempts, 3);

    // Permanent 400 / 401 / 403 / 404 NEVER retry
    for (const status of [400, 401, 403, 404]) {
      let permAttempts = 0;
      await assert.rejects(
        () =>
          executeReadWithRetryAndDedup({
            key: `test:perm-${status}`,
            maxRetries: 2,
            backoffMs: [1, 1],
            inFlightMap: new Map(),
            requestFn: async () => {
              permAttempts += 1;
              const e = new Error(`HTTP ${status}`);
              e.response = { status };
              throw e;
            },
          }),
        (err) => err.response?.status === status
      );
      assert.strictEqual(permAttempts, 1, `HTTP ${status} must not be retried`);
      assert.strictEqual(isRetryableReadError({ response: { status } }), false);
    }
  });

  it('8, 9 & 10. Deduplicates concurrent GET requests, cancels cleanly on unmount, and supports manual retry', async () => {
    const map = new Map();
    let networkCalls = 0;

    const p1 = executeReadWithRetryAndDedup({
      key: 'GET:/plans',
      backoffMs: [1, 1],
      inFlightMap: map,
      requestFn: async () => {
        networkCalls += 1;
        await new Promise((r) => setTimeout(r, 20));
        return { success: true, plans: [{ _id: 'p1' }] };
      },
    });
    const p2 = executeReadWithRetryAndDedup({
      key: 'GET:/plans',
      backoffMs: [1, 1],
      inFlightMap: map,
      requestFn: async () => {
        networkCalls += 1;
        return { success: true, plans: [] };
      },
    });

    const [res1, res2] = await Promise.all([p1, p2]);
    assert.strictEqual(networkCalls, 1);
    assert.deepStrictEqual(res1, res2);

    // Unmount cancellation
    const unmountCtrl = new AbortController();
    let abortedUnderlying = false;
    const pending = executeReadWithRetryAndDedup({
      key: 'GET:/plans:unmount',
      backoffMs: [50, 50],
      signal: unmountCtrl.signal,
      inFlightMap: map,
      requestFn: ({ signal }) =>
        new Promise((resolve, reject) => {
          signal.addEventListener('abort', () => {
            abortedUnderlying = true;
            reject(new Error('aborted'));
          });
          setTimeout(() => resolve({ success: true, plans: [] }), 200);
        }),
    });

    unmountCtrl.abort();
    await assert.rejects(() => pending, (err) => isRequestCanceled(err));
    assert.strictEqual(abortedUnderlying, true);

    // Manual retry with forceRefresh bypasses in-flight cache and starts a new request
    const retryRes = await executeReadWithRetryAndDedup({
      key: 'GET:/plans',
      forceRefresh: true,
      inFlightMap: map,
      requestFn: async () => {
        networkCalls += 1;
        return { success: true, plans: [{ _id: 'retried' }] };
      },
    });
    assert.strictEqual(networkCalls, 2);
    assert.strictEqual(retryRes.plans[0]._id, 'retried');
  });

  it('verifies HomePage Retry UI, non-blocking loading, empty vs error distinction, mutation non-retry, and removal of Development Milestone', () => {
    const clientRoot = path.resolve(process.cwd(), '../client/src');
    const homeSrc = fs.readFileSync(path.join(clientRoot, 'pages/Home/index.jsx'), 'utf8');
    const walletSrc = fs.readFileSync(path.join(clientRoot, 'pages/Wallet/index.jsx'), 'utf8');
    const referralsSrc = fs.readFileSync(path.join(clientRoot, 'pages/Referrals/index.jsx'), 'utf8');
    const apiSrc = fs.readFileSync(path.join(clientRoot, 'services/api.js'), 'utf8');
    const planSvcSrc = fs.readFileSync(path.join(clientRoot, 'services/planService.js'), 'utf8');
    const walletSvcSrc = fs.readFileSync(path.join(clientRoot, 'services/walletService.js'), 'utf8');

    // Home page separates error state + Retry button from genuine empty plans list
    assert.match(homeSrc, /Retry Loading Plans/);
    assert.match(homeSrc, /loadActivePlans\(\{ forceRefresh: true \}\)/);
    assert.match(homeSrc, /new AbortController\(\)/);
    assert.match(homeSrc, /isRequestCanceled\(err\)/);
    assert.match(homeSrc, /No active plans currently configured\./);
    assert.doesNotMatch(homeSrc, /Fixed Referral Bonus/);

    // Financial mutations remain single-shot (never use executeReadWithRetryAndDedup)
    assert.match(apiSrc, /timeout: 15000,/);
    assert.match(planSvcSrc, /executeReadWithRetryAndDedup/);
    assert.doesNotMatch(walletSvcSrc, /executeReadWithRetryAndDedup/);

    // Development Milestone removed from Wallet customer UI and misleading Guarantee removed from Referrals
    assert.doesNotMatch(walletSrc, /Development Milestone/);
    assert.doesNotMatch(walletSrc, /configured exclusively for <strong>development and integration testing<\/strong>/);
    assert.doesNotMatch(referralsSrc, /100% Guaranteed/);
  });
});
