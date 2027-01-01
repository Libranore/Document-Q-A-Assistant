import { expect } from '@playwright/test';

// Only for arranging fresh memberships. Stale-action tests retain their original
// version and submit it directly, without fetching a replacement or retrying.
export async function acceptInvitation(api, root) {
  const list = await api.get('/api/projects');
  expect(list.status()).toBe(200);
  const invitation = (await list.json()).find(p => '/api/projects/' + p.id === root);
  expect(invitation).toMatchObject({ accepted: false, membershipRevision: expect.any(String) });
  const result = await api.post(root + '/accept', {
    data: {}, headers: { 'X-Membership-Revision': invitation.membershipRevision },
  });
  expect(result.status(), await result.text()).toBe(200);
  return result;
}

export async function removeMembership(api, root, account) {
  const list = await api.get(root + '/members');
  expect(list.status()).toBe(200);
  const member = (await list.json()).find(m => m.account === account);
  expect(member).toMatchObject({ accepted: expect.any(Boolean), membershipRevision: expect.any(String) });
  const result = await api.delete(root + '/members/' + encodeURIComponent(account), { headers: {
    'X-Membership-Revision': member.membershipRevision, 'X-Expected-Accepted': String(member.accepted),
  } });
  expect(result.status(), await result.text()).toBe(200);
  return result;
}
