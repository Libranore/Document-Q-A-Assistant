import { expect } from '@playwright/test';

// Arrange fresh bindings only. Stale and missing-header tests submit their original request.
export async function bindingHeaders(api) {
  const session = await api.get('/api/account-session');
  expect(session.status()).toBe(200);
  const headers = { 'X-Session-Generation': (await session.json()).generation };
  const response = await api.get('/api/gitlab', { headers });
  expect(response.status()).toBe(200);
  const revision = response.headers()['x-gitlab-revision'];
  expect(revision).toBeTruthy();
  return { ...headers, 'X-GitLab-Revision': revision };
}

export async function grantToken(api, token, path = '/api/gitlab/token') {
  return api.post(path, { data: { token }, headers: await bindingHeaders(api) });
}

export async function unbind(api) {
  return api.delete('/api/gitlab', { headers: await bindingHeaders(api) });
}
