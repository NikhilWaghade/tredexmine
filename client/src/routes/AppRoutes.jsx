import { lazy, Suspense, useEffect } from 'react';
import { Routes, Route, Navigate } from 'react-router-dom';
import { MainLayout } from '../layouts';
import { HomePage } from '../pages/Home';
import { ProtectedRoute } from '../components/auth';
import { useAuth } from '../context';
import { ROUTES } from '../constants';

const PlansPage = lazy(() => import('../pages/Plans').then((m) => ({ default: m.PlansPage })));
const DashboardPage = lazy(() =>
  import('../pages/Dashboard').then((m) => ({ default: m.DashboardPage }))
);
const WalletPage = lazy(() => import('../pages/Wallet').then((m) => ({ default: m.WalletPage })));
const ReferralsPage = lazy(() =>
  import('../pages/Referrals').then((m) => ({ default: m.ReferralsPage }))
);
const AdminDashboardPage = lazy(() =>
  import('../pages/Admin').then((m) => ({ default: m.AdminDashboardPage }))
);
const AboutPage = lazy(() => import('../pages/About').then((m) => ({ default: m.AboutPage })));
const ContactPage = lazy(() => import('../pages/Contact').then((m) => ({ default: m.ContactPage })));
const ResetPasswordPage = lazy(() =>
  import('../pages/ResetPassword').then((m) => ({ default: m.ResetPasswordPage }))
);
const NotFoundPage = lazy(() =>
  import('../pages/NotFound').then((m) => ({ default: m.NotFoundPage }))
);

function RouteLoadingFallback() {
  return (
    <div className="min-h-[50vh] flex items-center justify-center text-gray-400 text-sm">
      Loading page...
    </div>
  );
}

function LoginRoute() {
  const { isAuthenticated, openAuthModal } = useAuth();
  useEffect(() => {
    if (!isAuthenticated) {
      openAuthModal();
    }
  }, [isAuthenticated, openAuthModal]);
  return <Navigate to={isAuthenticated ? ROUTES.DASHBOARD : ROUTES.HOME} replace />;
}

function RegisterRoute() {
  const { isAuthenticated, openAuthModal } = useAuth();
  useEffect(() => {
    if (!isAuthenticated) {
      openAuthModal();
    }
  }, [isAuthenticated, openAuthModal]);
  return <Navigate to={isAuthenticated ? ROUTES.DASHBOARD : ROUTES.HOME} replace />;
}

export function AppRoutes() {
  return (
    <Suspense fallback={<RouteLoadingFallback />}>
      <Routes>
        <Route element={<MainLayout />}>
          <Route path={ROUTES.HOME} element={<HomePage />} />
          <Route path={ROUTES.PLANS} element={<PlansPage />} />
          <Route
            path={ROUTES.DASHBOARD}
            element={
              <ProtectedRoute>
                <DashboardPage />
              </ProtectedRoute>
            }
          />
          <Route
            path={ROUTES.WALLET}
            element={
              <ProtectedRoute>
                <WalletPage />
              </ProtectedRoute>
            }
          />
          <Route
            path={ROUTES.REFERRALS}
            element={
              <ProtectedRoute>
                <ReferralsPage />
              </ProtectedRoute>
            }
          />
          <Route
            path={ROUTES.ADMIN}
            element={
              <ProtectedRoute requireAdmin={true}>
                <AdminDashboardPage initialTab="overview" />
              </ProtectedRoute>
            }
          />
          <Route
            path={ROUTES.ADMIN_PLANS}
            element={
              <ProtectedRoute requireAdmin={true}>
                <AdminDashboardPage initialTab="plans" />
              </ProtectedRoute>
            }
          />
          <Route
            path={ROUTES.ADMIN_WITHDRAWALS}
            element={
              <ProtectedRoute requireAdmin={true}>
                <AdminDashboardPage initialTab="withdrawals" />
              </ProtectedRoute>
            }
          />
          <Route path={ROUTES.LOGIN} element={<LoginRoute />} />
          <Route path={ROUTES.REGISTER} element={<RegisterRoute />} />
          <Route path={ROUTES.RESET_PASSWORD} element={<ResetPasswordPage />} />
          <Route path={ROUTES.ABOUT} element={<AboutPage />} />
          <Route path={ROUTES.CONTACT} element={<ContactPage />} />
          <Route path={ROUTES.NOT_FOUND} element={<NotFoundPage />} />
        </Route>
      </Routes>
    </Suspense>
  );
}

export default AppRoutes;

