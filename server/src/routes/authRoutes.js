import { Router } from 'express';
import rateLimit from 'express-rate-limit';
import {
  register,
  login,
  refresh,
  logout,
  getMe,
  devProvisionAdmin,
  forgotPassword,
  resetPassword,
} from '../controllers/auth/index.js';
import {
  registerValidation,
  loginValidation,
  forgotPasswordValidation,
  resetPasswordValidation,
  devAdminProvisionValidation,
} from '../validators/index.js';
import { protect, devProvisionGuard, validateAuthCsrf } from '../middleware/index.js';

const router = Router();

const forgotPasswordIpLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 5,
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    success: false,
    message: 'Too many password reset requests. Please try again later.',
  },
});

const forgotPasswordAccountLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 3,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => String(req.body?.email || '').trim().toLowerCase() || 'unknown',
  message: {
    success: false,
    message: 'Too many password reset requests. Please try again later.',
  },
});

const resetPasswordIpLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 10,
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    success: false,
    message: 'Too many password reset attempts. Please try again later.',
  },
});

// Public routes (standard authentication)
router.post('/register', registerValidation, register);
router.post('/login', loginValidation, login);
router.post(
  '/forgot-password',
  forgotPasswordValidation,
  forgotPasswordIpLimiter,
  forgotPasswordAccountLimiter,
  forgotPassword
);
router.post(
  '/reset-password',
  resetPasswordValidation,
  resetPasswordIpLimiter,
  resetPassword
);
router.post('/refresh', validateAuthCsrf, refresh);
router.post('/logout', validateAuthCsrf, logout);

// Protected routes
router.get('/me', protect, getMe);

// Development-only guarded admin provisioning
// Permanently disabled in production (returns 404); requires 32-character secret in x-dev-provision-secret header
router.post(
  '/dev-provision-admin',
  devProvisionGuard,
  devAdminProvisionValidation,
  devProvisionAdmin
);

export default router;
