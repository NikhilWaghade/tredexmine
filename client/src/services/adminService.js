import api from './api';

/**
 * Admin Service - Provides administrative data queries for overview, users,
 * investments, wallets, deposits, referrals, and payments.
 */

export const getOverview = async () => {
  const response = await api.get('/admin/overview');
  return response.data;
};

export const getUsers = async (params = {}) => {
  const response = await api.get('/admin/users', { params });
  return response.data;
};

export const getActiveInvestments = async (params = {}) => {
  const response = await api.get('/admin/active-investments', { params });
  return response.data;
};

export const getWallets = async (params = {}) => {
  const response = await api.get('/admin/wallets', { params });
  return response.data;
};

export const getDeposits = async (params = {}) => {
  const response = await api.get('/admin/deposits', { params });
  return response.data;
};

export const getReferrals = async (params = {}) => {
  const response = await api.get('/admin/referrals', { params });
  return response.data;
};

export const getPayments = async (params = {}) => {
  const response = await api.get('/admin/payments', { params });
  return response.data;
};

export const approveDeposit = async (id, data = {}) => {
  const response = await api.patch(`/wallet/admin/deposits/${id}/approve`, data);
  return response.data;
};

export const rejectDeposit = async (id, data = {}) => {
  const payload = typeof data === 'string'
    ? { reason: data, rejectionReason: data }
    : {
        reason: data?.reason || data?.rejectionReason || 'Rejected by administrator',
        rejectionReason: data?.rejectionReason || data?.reason || 'Rejected by administrator',
        ...(data?.adminNotes ? { adminNotes: data.adminNotes } : {}),
      };
  const response = await api.patch(`/wallet/admin/deposits/${id}/reject`, payload);
  return response.data;
};

export const holdDeposit = async (id, data = {}) => {
  const response = await api.patch(`/wallet/admin/deposits/${id}/hold`, data);
  return response.data;
};

export default {
  getOverview,
  getUsers,
  getActiveInvestments,
  getWallets,
  getDeposits,
  getReferrals,
  getPayments,
  approveDeposit,
  rejectDeposit,
  holdDeposit,
};

