// Registers the offline shell service worker in production builds.
// The worker never caches Supabase/API/auth traffic; see public/sw.js.

export function registerServiceWorker({
  windowRef = typeof window !== 'undefined' ? window : null,
  navigatorRef = typeof navigator !== 'undefined' ? navigator : null,
  isProduction = typeof import.meta !== 'undefined' && import.meta.env ? Boolean(import.meta.env.PROD) : false,
  force = false,
} = {}) {
  if (!windowRef || !navigatorRef || !('serviceWorker' in navigatorRef)) return Promise.resolve(null);
  if (!isProduction && !force) return Promise.resolve(null);
  return new Promise((resolve) => {
    const register = () => {
      navigatorRef.serviceWorker
        .register('/sw.js', { scope: '/', updateViaCache: 'none' })
        .then((registration) => {
          resolve(registration || null);
        })
        .catch((error) => {
          console.warn('[pwa] service worker registration failed; app continues online-first', error);
          resolve(null);
        });
    };
    if (windowRef.document?.readyState === 'complete') register();
    else windowRef.addEventListener('load', register, { once: true });
  });
}
