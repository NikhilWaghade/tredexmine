import api from './api';
import {
  executeReadWithRetryAndDedup,
  READ_ONLY_GET_TIMEOUT_MS,
} from './readRequest';

/**
 * Dashboard Service - Fetches consolidated authenticated user account metrics,
 * active subscriptions, wallet balances, honest verified earnings, and transaction history.
 */

/**
 * Fetch authenticated user dashboard data
 * @param {Object} [options]
 * @param {AbortSignal} [options.signal]
 * @param {boolean} [options.forceRefresh=false]
 * @returns {Promise<Object>}
 */
export const getDashboard = async (options = {}) => {
  return executeReadWithRetryAndDedup({
    key: 'GET:/dashboard',
    signal: options.signal,
    forceRefresh: Boolean(options.forceRefresh),
    timeoutMs: READ_ONLY_GET_TIMEOUT_MS,
    requestFn: async ({ signal, timeout }) => {
      const response = await api.get('/dashboard', { signal, timeout });
      return response.data;
    },
  });
};

export default {
  getDashboard,
};
