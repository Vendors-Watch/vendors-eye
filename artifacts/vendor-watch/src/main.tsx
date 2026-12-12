import { createRoot, hydrateRoot } from 'react-dom/client';

import App from './App';
import { ErrorBoundary } from '@/components/error-boundary';
import { parsePublicLocalePath } from '@/lib/public-locale';

import './index.css';

const root = document.getElementById('root')!;
const options = {
  // Keeps caught errors off reportError(), which would raise the dev overlay.
  onCaughtError: (error: unknown, errorInfo: { componentStack?: string | null }) => {
    console.error(error, errorInfo.componentStack);
  },
};
const app = (
  <ErrorBoundary>
    <App />
  </ErrorBoundary>
);
const basePath = import.meta.env.BASE_URL.replace(/\/$/, '');
const pathname = window.location.pathname;
const appPath = basePath && pathname.startsWith(`${basePath}/`)
  ? pathname.slice(basePath.length)
  : pathname;
const isLocalizedPublicRoute = parsePublicLocalePath(appPath).isPrefixed;
if (root.dataset.prerendered && !isLocalizedPublicRoute) hydrateRoot(root, app, options);
else {
  if (isLocalizedPublicRoute) document.documentElement.dataset.localePending = 'true';
  createRoot(root, options).render(app);
}
