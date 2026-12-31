// A 401 may come from the tested provider. Only the hub can invalidate an admin session.
export async function checkAdminSession(requestToken) {
  const key = 'cph_admin_token';
  const unchanged = () => (localStorage.getItem(key) || '') === (requestToken || '');
  try {
    if (!unchanged()) return;
    const res = await fetch('/api/auth/status', {
      credentials: 'same-origin', cache: 'no-store', redirect: 'error',
      headers: requestToken ? { Authorization: `Bearer ${requestToken}` } : {},
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok || (await res.json())?.authenticated !== false || !unchanged()) return;
    localStorage.removeItem(key);
    window.dispatchEvent(new CustomEvent('cph:unauthorized'));
  } catch {
    // A timeout or malformed response is not proof of expiry. Keep the original API error.
  }
}
