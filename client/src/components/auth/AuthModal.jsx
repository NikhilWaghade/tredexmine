import { useState, useEffect } from 'react';
import { useLocation } from 'react-router-dom';
import { useAuth } from '../../context';
import { Button } from '../common';
import { authService, referralService } from '../../services';

export function AuthModal() {
  const location = useLocation();
  const { isAuthModalOpen, closeAuthModal, login, register, authError, setAuthError } = useAuth();

  const [mode, setMode] = useState(() => {
    try {
      const sp = new URLSearchParams(window.location.search);
      return sp.get('ref') || window.location.pathname.includes('/register') ? 'register' : 'login';
    } catch {
      return 'login';
    }
  });

  const [isSubmitting, setIsSubmitting] = useState(false);
  const [showPassword, setShowPassword] = useState(false);
  const [forgotEmail, setForgotEmail] = useState('');
  const [forgotMessage, setForgotMessage] = useState('');
  const [forgotError, setForgotError] = useState('');

  const [formData, setFormData] = useState(() => {
    let initialRef = '';
    try {
      const sp = new URLSearchParams(window.location.search);
      const param = sp.get('ref');
      if (param) {
        initialRef = param.trim().toUpperCase();
      }
    } catch {
      initialRef = '';
    }
    return {
      name: '',
      email: '',
      password: '',
      referredBy: initialRef,
    };
  });

  const [referralValidation, setReferralValidation] = useState({
    checking: false,
    valid: null,
    referrerName: null,
    message: null,
  });

  // Reset form state helper (used after successful auth or modal close)
  const resetFormState = () => {
    setFormData({
      name: '',
      email: '',
      password: '',
      referredBy: '',
    });
    setForgotEmail('');
    setForgotMessage('');
    setForgotError('');
    setShowPassword(false);
    setReferralValidation({
      checking: false,
      valid: null,
      referrerName: null,
      message: null,
    });
    if (authError) setAuthError(null);
  };

  const handleClose = () => {
    resetFormState();
    closeAuthModal();
  };

  // Live validator for entered referral code
  const validateCodeDirectly = async (code) => {
    if (!code || code.trim().length < 4) {
      setReferralValidation({ checking: false, valid: null, referrerName: null, message: null });
      return;
    }
    setReferralValidation((prev) => ({ ...prev, checking: true }));
    try {
      const res = await referralService.validateReferralCode(code.trim().toUpperCase());
      if (res.success && res.data?.valid) {
        setReferralValidation({
          checking: false,
          valid: true,
          referrerName: res.data.referrerName,
          message: `Referral applied from ${res.data.referrerName}`,
        });
      } else {
        setReferralValidation({
          checking: false,
          valid: false,
          referrerName: null,
          message: 'Referral code not found',
        });
      }
    } catch {
      setReferralValidation({
        checking: false,
        valid: false,
        referrerName: null,
        message: 'Invalid referral code',
      });
    }
  };

  // Validate initial referral code if present when modal opens
  useEffect(() => {
    if (!isAuthModalOpen) return;
    let isMounted = true;
    Promise.resolve().then(() => {
      if (!isMounted) return;
      try {
        const sp = new URLSearchParams(location.search);
        const refParam = (sp.get('ref') || '').trim().toUpperCase();
        if (refParam) {
          validateCodeDirectly(refParam);
        }
      } catch (err) {
        void err;
      }
    });
    return () => {
      isMounted = false;
    };
  }, [isAuthModalOpen, location.search]);

  if (!isAuthModalOpen) return null;

  const handleChange = (e) => {
    const { name, value } = e.target;
    setFormData((prev) => ({ ...prev, [name]: value }));
    if (authError) setAuthError(null);

    if (name === 'referredBy') {
      const trimmed = value.trim().toUpperCase();
      if (!trimmed) {
        setReferralValidation({ checking: false, valid: null, referrerName: null, message: null });
      } else if (trimmed.length >= 4) {
        validateCodeDirectly(trimmed);
      }
    }
  };

  const handleSubmit = async (e) => {
    e.preventDefault();
    if (mode === 'forgot') {
      setIsSubmitting(true);
      setForgotMessage('');
      setForgotError('');
      try {
        const result = await authService.forgotPassword(forgotEmail.trim());
        setForgotMessage(
          result.message ||
            'If an account exists for this email address, password reset instructions may arrive shortly. If you do not receive an email, please try again later.'
        );
      } catch (err) {
        setForgotError(
          err.response?.data?.message ||
            err.message ||
            'Unable to process the password reset request.'
        );
      } finally {
        setIsSubmitting(false);
      }
      return;
    }

    setIsSubmitting(true);
    try {
      if (mode === 'login') {
        await login(formData.email, formData.password);
      } else {
        await register({
          name: formData.name,
          email: formData.email,
          password: formData.password,
          referredBy: formData.referredBy?.trim() ? formData.referredBy.trim().toUpperCase() : undefined,
        });
      }
      resetFormState();
    } catch {
      // Error is stored in authError
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/80 backdrop-blur-md animate-fadeIn">
      {/* Modal Backdrop */}
      <div
        className="fixed inset-0"
        onClick={handleClose}
        aria-hidden="true"
      />

      {/* Modal Dialog Card */}
      <div className="relative w-full max-w-md rounded-2xl bg-[#0f0920] border border-purple-900/50 p-6 sm:p-8 shadow-2xl shadow-purple-950/80 z-10">
        {/* Close Button */}
        <button
          onClick={handleClose}
          className="absolute top-4 right-4 text-gray-400 hover:text-white p-2 rounded-lg hover:bg-white/5 transition-colors focus:outline-none"
          aria-label="Close authentication modal"
        >
          <svg className="w-5 h-5" fill="none" viewBox="0 0 24 24" stroke="currentColor">
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
          </svg>
        </button>

        {/* Modal Header */}
        <div className="text-center mb-6">
          <div className="w-12 h-12 mx-auto mb-3 rounded-xl bg-gradient-to-tr from-[#7A56D6] to-purple-400 p-0.5 shadow-md shadow-[#7A56D6]/30">
            <div className="w-full h-full bg-black/90 rounded-[10px] flex items-center justify-center">
              <span className="text-transparent bg-clip-text bg-gradient-to-r from-purple-200 to-white font-extrabold text-xl">
                MT
              </span>
            </div>
          </div>
          <h3 className="text-2xl font-bold text-white tracking-tight">
            {mode === 'login'
              ? 'Sign In to Minetrades'
              : mode === 'register'
                ? 'Create an Account'
                : 'Forgot Password'}
          </h3>
          <p className="text-sm text-gray-400 mt-1">
            {mode === 'login'
              ? 'Access your mining plans, wallet, and compute rigs'
              : mode === 'register'
                ? 'Deploy cloud mining power and manage your assets'
                : 'Enter your registered email address'}
          </p>
        </div>

        {/* Tab Switcher */}
        {mode !== 'forgot' && (
        <div className="grid grid-cols-2 p-1 bg-white/[0.04] border border-white/10 rounded-xl mb-6">
          <button
            type="button"
            onClick={() => {
              setMode('login');
              setAuthError(null);
            }}
            className={`py-2 text-sm font-medium rounded-lg transition-all ${
              mode === 'login'
                ? 'bg-[#7A56D6] text-white shadow-sm shadow-[#7A56D6]/40'
                : 'text-gray-400 hover:text-white'
            }`}
          >
            Sign In
          </button>
          <button
            type="button"
            onClick={() => {
              setMode('register');
              setAuthError(null);
            }}
            className={`py-2 text-sm font-medium rounded-lg transition-all ${
              mode === 'register'
                ? 'bg-[#7A56D6] text-white shadow-sm shadow-[#7A56D6]/40'
                : 'text-gray-400 hover:text-white'
            }`}
          >
            Register
          </button>
        </div>
        )}

        {/* Error Alert */}
        {authError && (
          <div className="mb-4 p-3 rounded-xl bg-rose-950/60 border border-rose-800/60 text-rose-200 text-sm flex items-center gap-2">
            <svg className="w-5 h-5 flex-shrink-0 text-rose-400" fill="none" viewBox="0 0 24 24" stroke="currentColor">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 8v4m0 4h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z" />
            </svg>
            <span>{authError}</span>
          </div>
        )}

        {/* Auth Form */}
        <form onSubmit={handleSubmit} className="flex flex-col gap-4">
          {mode === 'forgot' && (
            <>
              {forgotMessage && (
                <div className="p-3 rounded-xl bg-emerald-950/60 border border-emerald-800/60 text-emerald-200 text-sm">
                  {forgotMessage}
                </div>
              )}
              {forgotError && (
                <div className="p-3 rounded-xl bg-rose-950/60 border border-rose-800/60 text-rose-200 text-sm">
                  {forgotError}
                </div>
              )}
              <div>
                <label className="block text-xs font-semibold uppercase tracking-wider text-gray-300 mb-1.5">
                  Registered Email Address
                </label>
                <input
                  type="email"
                  name="forgotEmail"
                  autoComplete="email"
                  required
                  value={forgotEmail}
                  onChange={(event) => {
                    setForgotEmail(event.target.value);
                    setForgotMessage('');
                    setForgotError('');
                  }}
                  placeholder="user@example.com"
                  className="w-full px-4 py-2.5 rounded-xl bg-white/[0.04] border border-purple-900/40 text-white placeholder-gray-500 text-sm focus:outline-none focus:ring-2 focus:ring-[#7A56D6] focus:border-transparent transition-all"
                />
              </div>
            </>
          )}

          {mode === 'register' && (
            <div>
              <label className="block text-xs font-semibold uppercase tracking-wider text-gray-300 mb-1.5">
                Full Name
              </label>
              <input
                type="text"
                name="name"
                autoComplete="name"
                required
                value={formData.name}
                onChange={handleChange}
                placeholder="Jane Doe"
                className="w-full px-4 py-2.5 rounded-xl bg-white/[0.04] border border-purple-900/40 text-white placeholder-gray-500 text-sm focus:outline-none focus:ring-2 focus:ring-[#7A56D6] focus:border-transparent transition-all"
              />
            </div>
          )}

          {mode !== 'forgot' && (
          <div>
            <label className="block text-xs font-semibold uppercase tracking-wider text-gray-300 mb-1.5">
              Email Address
            </label>
            <input
              type="email"
              name="email"
              autoComplete="email"
              required
              value={formData.email}
              onChange={handleChange}
              placeholder="user@example.com"
              className="w-full px-4 py-2.5 rounded-xl bg-white/[0.04] border border-purple-900/40 text-white placeholder-gray-500 text-sm focus:outline-none focus:ring-2 focus:ring-[#7A56D6] focus:border-transparent transition-all"
            />
          </div>
          )}

          {mode !== 'forgot' && (
          <div>
            <label className="block text-xs font-semibold uppercase tracking-wider text-gray-300 mb-1.5">
              Password
            </label>
            <div className="relative">
              <input
                type={showPassword ? 'text' : 'password'}
                name="password"
                autoComplete={mode === 'login' ? 'current-password' : 'new-password'}
                required
                value={formData.password}
                onChange={handleChange}
                placeholder="••••••••"
                className="w-full px-4 py-2.5 pr-11 rounded-xl bg-white/[0.04] border border-purple-900/40 text-white placeholder-gray-500 text-sm focus:outline-none focus:ring-2 focus:ring-[#7A56D6] focus:border-transparent transition-all"
              />
              <button
                type="button"
                onClick={() => setShowPassword((prev) => !prev)}
                aria-label={showPassword ? 'Hide password' : 'Show password'}
                aria-pressed={showPassword}
                className="absolute inset-y-0 right-0 flex items-center px-3 text-gray-400 hover:text-white transition-colors focus:outline-none"
              >
                {showPassword ? (
                  <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                    <path strokeLinecap="round" strokeLinejoin="round" d="M13.875 18.825A10.05 10.05 0 0112 19c-4.478 0-8.268-2.943-9.543-7a9.97 9.97 0 011.563-3.029m5.858.908a3 3 0 114.243 4.243M9.878 9.878l4.242 4.242M9.88 9.88l-3.29-3.29m7.532 7.532l3.29 3.29M3 3l3.59 3.59m0 0A9.953 9.953 0 0112 5c4.478 0 8.268 2.943 9.543 7a10.025 10.025 0 01-4.132 5.411m0 0L21 21" />
                  </svg>
                ) : (
                  <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                    <path strokeLinecap="round" strokeLinejoin="round" d="M15 12a3 3 0 11-6 0 3 3 0 016 0z" />
                    <path strokeLinecap="round" strokeLinejoin="round" d="M2.458 12C3.732 7.943 7.523 5 12 5c4.478 0 8.268 2.943 9.542 7-1.274 4.057-5.064 7-9.542 7-4.477 0-8.268-2.943-9.542-7z" />
                  </svg>
                )}
              </button>
            </div>
            {mode === 'login' && (
              <button
                type="button"
                onClick={() => {
                  setMode('forgot');
                  setAuthError(null);
                  setForgotMessage('');
                  setForgotError('');
                }}
                className="mt-2 ml-auto block text-xs font-semibold text-purple-300 hover:text-purple-200 transition-colors"
              >
                Forgot Password?
              </button>
            )}
          </div>
          )}

          {mode === 'register' && (
            <div>
              <div className="flex items-center justify-between mb-1.5">
                <label className="block text-xs font-semibold uppercase tracking-wider text-gray-300">
                  Referral Code (Optional)
                </label>
                {referralValidation.checking && (
                  <span className="text-[11px] text-purple-400 animate-pulse">Verifying...</span>
                )}
              </div>
              <input
                type="text"
                name="referredBy"
                value={formData.referredBy}
                onChange={handleChange}
                placeholder="TXM-..."
                className={`w-full px-4 py-2.5 rounded-xl bg-white/[0.04] text-white placeholder-gray-500 text-sm focus:outline-none transition-all uppercase ${
                  referralValidation.valid === true
                    ? 'border-emerald-500/80 focus:ring-2 focus:ring-emerald-500'
                    : referralValidation.valid === false
                    ? 'border-rose-500/80 focus:ring-2 focus:ring-rose-500'
                    : 'border-purple-900/40 focus:ring-2 focus:ring-[#7A56D6]'
                }`}
              />
              {referralValidation.valid === true && (
                <p className="mt-1.5 text-xs text-emerald-400 flex items-center gap-1.5">
                  <svg className="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M5 13l4 4L19 7" />
                  </svg>
                  <span>{referralValidation.message}</span>
                </p>
              )}
              {referralValidation.valid === false && (
                <p className="mt-1.5 text-xs text-rose-400 flex items-center gap-1.5">
                  <svg className="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
                  </svg>
                  <span>{referralValidation.message}</span>
                </p>
              )}
            </div>
          )}

          <Button
            type="submit"
            variant="primary"
            size="lg"
            disabled={isSubmitting}
            className="w-full mt-2"
          >
            {isSubmitting ? (
              <span className="flex items-center gap-2">
                <svg className="animate-spin w-4 h-4" fill="none" viewBox="0 0 24 24">
                  <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
                  <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8v8H4z" />
                </svg>
                Processing...
              </span>
            ) : mode === 'login'
              ? 'Sign In'
              : mode === 'register'
                ? 'Create Account'
                : 'Send Reset Link'}
          </Button>
          {mode === 'forgot' && (
            <button
              type="button"
              onClick={() => {
                setMode('login');
                setForgotMessage('');
                setForgotError('');
              }}
              className="text-sm text-center font-semibold text-gray-300 hover:text-white transition-colors"
            >
              Back to Login
            </button>
          )}
        </form>
      </div>
    </div>
  );
}

export default AuthModal;
