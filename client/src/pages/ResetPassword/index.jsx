import { useEffect, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { authService } from '../../services';
import { useAuth } from '../../context';
import { Container, Button } from '../../components/common';
import { ROUTES } from '../../constants';

function PasswordToggle({ visible, onToggle, label }) {
  return (
    <button
      type="button"
      onClick={onToggle}
      aria-label={visible ? `Hide ${label}` : `Show ${label}`}
      aria-pressed={visible}
      className="absolute inset-y-0 right-0 flex items-center px-3 text-gray-400 hover:text-white transition-colors"
    >
      {visible ? (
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
  );
}

export function ResetPasswordPage() {
  const [searchParams] = useSearchParams();
  const navigate = useNavigate();
  const { openAuthModal } = useAuth();
  const token = (searchParams.get('token') || '').trim();
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [showConfirmPassword, setShowConfirmPassword] = useState(false);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [error, setError] = useState(() =>
    token ? '' : 'Invalid or missing password reset token.'
  );
  const [success, setSuccess] = useState(false);

  useEffect(() => {
    if (token) {
      window.history.replaceState(window.history.state, '', window.location.pathname);
    }
  }, [token]);

  const handleSubmit = async (event) => {
    event.preventDefault();
    setError('');

    if (!token) {
      setError('Invalid or missing password reset token.');
      return;
    }
    if (!password || !confirmPassword) {
      setError('Both password fields are required.');
      return;
    }
    if (password.length < 6) {
      setError('Password must be at least 6 characters long.');
      return;
    }
    if (password !== confirmPassword) {
      setError('New Password and Confirm Password must match.');
      return;
    }

    setIsSubmitting(true);
    try {
      await authService.resetPassword(token, password);
      setPassword('');
      setConfirmPassword('');
      setSuccess(true);
      window.setTimeout(() => {
        navigate(ROUTES.LOGIN);
        openAuthModal();
      }, 1500);
    } catch (err) {
      setError(
        err.response?.data?.message ||
          err.message ||
          'Unable to reset your password.'
      );
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <div className="min-h-[70vh] flex items-center justify-center py-10">
      <Container>
        <div className="w-full max-w-md mx-auto rounded-2xl bg-[#0f0920] border border-purple-900/50 p-6 sm:p-8 shadow-2xl">
          <h1 className="text-2xl font-bold text-white text-center">Reset Password</h1>

          {success && (
            <div className="mt-6 p-3 rounded-xl bg-emerald-950/60 border border-emerald-800/60 text-emerald-200 text-sm text-center">
              Password Reset Successfully
            </div>
          )}
          {error && (
            <div className="mt-6 p-3 rounded-xl bg-rose-950/60 border border-rose-800/60 text-rose-200 text-sm">
              {error}
            </div>
          )}

          {!success && (
            <form onSubmit={handleSubmit} className="mt-6 flex flex-col gap-4">
              <div>
                <label className="block text-xs font-semibold uppercase tracking-wider text-gray-300 mb-1.5">
                  New Password
                </label>
                <div className="relative">
                  <input
                    type={showPassword ? 'text' : 'password'}
                    value={password}
                    onChange={(event) => setPassword(event.target.value)}
                    autoComplete="new-password"
                    required
                    className="w-full px-4 py-2.5 pr-16 rounded-xl bg-white/[0.04] border border-purple-900/40 text-white placeholder-gray-500 text-sm focus:outline-none focus:ring-2 focus:ring-[#7A56D6]"
                    placeholder="••••••••"
                  />
                  <PasswordToggle
                    visible={showPassword}
                    onToggle={() => setShowPassword((value) => !value)}
                    label="new password"
                  />
                </div>
              </div>

              <div>
                <label className="block text-xs font-semibold uppercase tracking-wider text-gray-300 mb-1.5">
                  Confirm New Password
                </label>
                <div className="relative">
                  <input
                    type={showConfirmPassword ? 'text' : 'password'}
                    value={confirmPassword}
                    onChange={(event) => setConfirmPassword(event.target.value)}
                    autoComplete="new-password"
                    required
                    className="w-full px-4 py-2.5 pr-16 rounded-xl bg-white/[0.04] border border-purple-900/40 text-white placeholder-gray-500 text-sm focus:outline-none focus:ring-2 focus:ring-[#7A56D6]"
                    placeholder="••••••••"
                  />
                  <PasswordToggle
                    visible={showConfirmPassword}
                    onToggle={() => setShowConfirmPassword((value) => !value)}
                    label="confirm password"
                  />
                </div>
              </div>

              <Button type="submit" variant="primary" size="lg" disabled={isSubmitting} className="w-full">
                {isSubmitting ? 'Resetting...' : 'Reset Password'}
              </Button>
            </form>
          )}

          <button
            type="button"
            onClick={() => {
              navigate(ROUTES.LOGIN);
              openAuthModal();
            }}
            className="mt-5 w-full text-sm text-center font-semibold text-gray-300 hover:text-white transition-colors"
          >
            Back to Login
          </button>
        </div>
      </Container>
    </div>
  );
}

export default ResetPasswordPage;
