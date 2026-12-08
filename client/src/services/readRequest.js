/**
 * Bounded Read-Only GET Request Helper
 *
 * Designed for idempotent GET requests (such as public plan catalog and read-only
 * dashboard/wallet queries) against Render cold starts without retrying mutations:
 * - Bounded 30s timeout for read-only GET requests (never mutating POST/PUT/PATCH/DELETE).
 * - Small bounded retry with backoff on timeouts, network errors, and transient 5xx/408/429.
 * - Never retries permanent 4xx errors (400, 401, 403, 404) or aborted requests.
 * - In-flight GET deduplication across concurrent callers with safe AbortSignal cancellation.
 */

export const READ_ONLY_GET_TIMEOUT_MS = 30000;
export const DEFAULT_READ_MAX_RETRIES = 2;
export const DEFAULT_READ_BACKOFF_MS = [400, 1000];

const sharedInFlightRequests = new Map();

export const createCancelError = (message = 'Request cancelled') => {
  const err = new Error(message);
  err.name = 'CanceledError';
  err.code = 'ERR_CANCELED';
  return err;
};

export const isRequestCanceled = (error) => {
  if (!error) return false;
  return Boolean(
    error.code === 'ERR_CANCELED' ||
      error.name === 'CanceledError' ||
      error.name === 'AbortError' ||
      error.__CANCEL__ === true
  );
};

export const isRetryableReadError = (error) => {
  if (!error || isRequestCanceled(error)) return false;

  const status = error.response?.status;
  if (typeof status === 'number') {
    if (status >= 400 && status < 500 && status !== 408 && status !== 429) {
      return false;
    }
    return status === 408 || status === 429 || status >= 500;
  }

  return true;
};

const sleepWithSignal = (ms, signal) => {
  if (ms <= 0) return Promise.resolve();
  if (signal?.aborted) return Promise.reject(createCancelError());

  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      if (signal && onAbort) {
        signal.removeEventListener('abort', onAbort);
      }
      resolve();
    }, ms);

    const onAbort = () => {
      clearTimeout(timer);
      if (signal) {
        signal.removeEventListener('abort', onAbort);
      }
      reject(createCancelError());
    };

    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
    }
  });
};

const awaitWithCallerSignal = (promise, signal, onCallerAbort) => {
  if (!signal) return promise;
  if (signal.aborted) {
    if (onCallerAbort) onCallerAbort();
    return Promise.reject(createCancelError());
  }

  return new Promise((resolve, reject) => {
    let settled = false;
    const handleAbort = () => {
      if (settled) return;
      settled = true;
      if (onCallerAbort) onCallerAbort();
      reject(createCancelError());
    };

    signal.addEventListener('abort', handleAbort, { once: true });

    promise.then(
      (res) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', handleAbort);
        resolve(res);
      },
      (err) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', handleAbort);
        reject(err);
      }
    );
  });
};

/**
 * Execute a read-only GET request with bounded retries, backoff, AbortSignal support,
 * and optional in-flight deduplication.
 *
 * @param {Object} params
 * @param {string} [params.key] - Deduplication key (e.g., 'GET:/plans')
 * @param {Function} params.requestFn - Async callback receiving ({ signal, timeout })
 * @param {AbortSignal} [params.signal]
 * @param {number} [params.timeoutMs=30000]
 * @param {number} [params.maxRetries=2]
 * @param {number[]} [params.backoffMs=[400, 1000]]
 * @param {boolean} [params.forceRefresh=false]
 * @param {Map} [params.inFlightMap]
 * @returns {Promise<any>}
 */
export const executeReadWithRetryAndDedup = ({
  key,
  requestFn,
  signal,
  timeoutMs = READ_ONLY_GET_TIMEOUT_MS,
  maxRetries = DEFAULT_READ_MAX_RETRIES,
  backoffMs = DEFAULT_READ_BACKOFF_MS,
  forceRefresh = false,
  inFlightMap = sharedInFlightRequests,
}) => {
  if (signal?.aborted) {
    return Promise.reject(createCancelError());
  }

  const effectiveTimeout = Math.min(Math.max(1000, Number(timeoutMs) || READ_ONLY_GET_TIMEOUT_MS), READ_ONLY_GET_TIMEOUT_MS);

  if (!forceRefresh && key && inFlightMap.has(key)) {
    const existing = inFlightMap.get(key);
    existing.waiters += 1;
    return awaitWithCallerSignal(existing.promise, signal, () => {
      existing.waiters -= 1;
      if (existing.waiters <= 0) {
        existing.controller.abort();
        inFlightMap.delete(key);
      }
    });
  }

  const controller = new AbortController();
  const entry = {
    controller,
    waiters: 1,
    promise: null,
  };

  entry.promise = (async () => {
    try {
      let attempt = 0;
      while (true) {
        if (controller.signal.aborted) {
          throw createCancelError();
        }
        try {
          return await requestFn({
            signal: controller.signal,
            timeout: effectiveTimeout,
          });
        } catch (err) {
          if (attempt >= maxRetries || !isRetryableReadError(err) || controller.signal.aborted) {
            throw err;
          }
          const delay = Array.isArray(backoffMs)
            ? backoffMs[Math.min(attempt, backoffMs.length - 1)] ?? 0
            : 0;
          attempt += 1;
          await sleepWithSignal(delay, controller.signal);
        }
      }
    } finally {
      if (key && inFlightMap.get(key) === entry) {
        inFlightMap.delete(key);
      }
    }
  })();

  if (!forceRefresh && key) {
    inFlightMap.set(key, entry);
  }

  return awaitWithCallerSignal(entry.promise, signal, () => {
    entry.waiters -= 1;
    if (entry.waiters <= 0) {
      controller.abort();
      if (key && inFlightMap.get(key) === entry) {
        inFlightMap.delete(key);
      }
    }
  });
};

export default {
  READ_ONLY_GET_TIMEOUT_MS,
  DEFAULT_READ_MAX_RETRIES,
  DEFAULT_READ_BACKOFF_MS,
  createCancelError,
  isRequestCanceled,
  isRetryableReadError,
  executeReadWithRetryAndDedup,
};
