export async function apiFetch<T = any>(url: string, init?: RequestInit): Promise<T> {
  const token = localStorage.getItem('cph_admin_token') || '';
  const headers: Record<string, string> = {
    ...(init?.headers as Record<string, string> | undefined),
  };
  // Only send Content-Type: application/json when a request body is actually present
  // (Fastify v5 rejects DELETE/POST with Content-Type: application/json and empty body with HTTP 400)
  if (init?.body !== undefined && !Object.keys(headers).some((k) => k.toLowerCase() === 'content-type')) {
    headers['Content-Type'] = 'application/json';
  }
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }
  const res = await fetch(url, { ...init, headers, credentials: 'include' });
  const text = await res.text();
  let data: any = null;
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    data = { rawText: text };
  }
  if (res.status === 401 && url !== '/api/auth/login') {
    localStorage.removeItem('cph_admin_token');
    window.dispatchEvent(new CustomEvent('cph:unauthorized'));
  }
  if (!res.ok) {
    const err: any = new Error(data?.error?.message || data?.error || `HTTP ${res.status}`);
    if (data?.captchaFailed) err.captchaFailed = true;
    throw err;
  }
  return data as T;
}
