import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createIntegrationsHandler } from '../server/integrations.ts';
import { seal, unseal } from '../server/integration-security.ts';

const owner = '11111111-1111-4111-8111-111111111111';
const other = '22222222-2222-4222-8222-222222222222';
const sessionId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const env = { SUPABASE_URL: 'https://workspace-db.example.test', SUPABASE_SECRET_KEY: 'fixture-admin-key', VITE_SUPABASE_PUBLISHABLE_KEY: 'fixture-public-key', APP_URL: 'http://localhost:5173', GITHUB_CLIENT_ID: 'fixture-oauth-client', GITHUB_CLIENT_SECRET: 'fixture-oauth-secret' };
const jwt = userId => `${Buffer.from('{"alg":"HS256"}').toString('base64url')}.${Buffer.from(JSON.stringify({ sub: userId, session_id: sessionId })).toString('base64url')}.test`;

async function fixture(t) {
  const connections = new Map(); const states = new Map(); const reports = new Map(); const savedReports = []; let active = true; let authUnavailable = false; let disconnectOnRefresh = false; let exchanges = 0;
  const providerCalls = [];
  const originalFetch = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', async (input, options = {}) => {
    const url = new URL(String(input));
    if (url.hostname === '127.0.0.1') return originalFetch(input, options);
    if (url.hostname === 'api.github.com') {
      providerCalls.push({ url: url.href, authorization: new Headers(options.headers).get('authorization') });
      if (url.pathname.includes('/commits/')) return Response.json({ sha: url.pathname.split('/').at(-1), stats: { additions: 5, deletions: 1 }, files: [] });
      return Response.json({ login: 'provider-owner' });
    }
    if (url.hostname === 'github.com') { exchanges++; if (disconnectOnRefresh) connections.clear(); return Response.json({ access_token: 'private-oauth-token', token_type: 'bearer', expires_in: 3600 }); }
    assert.equal(url.hostname, 'workspace-db.example.test');
    const headers = new Headers(options.headers); const method = options.method || 'GET'; const body = options.body ? JSON.parse(options.body) : null;
    if (url.pathname === '/auth/v1/user') {
      if (authUnavailable) return Response.json({ message: 'Temporarily unavailable' }, { status: 503 });
      const userId = headers.get('authorization') === `Bearer ${jwt(other)}` ? other : owner;
      return Response.json({ id: userId, email: `${userId}@example.test`, app_metadata: {}, user_metadata: {} });
    }
    if (url.pathname.endsWith('/workspace_session_active')) return Response.json(active);
    if (url.pathname.endsWith('/claim_workspace_request')) return Response.json(true);
    if (url.pathname.endsWith('/workspace_feature_access')) return Response.json(true);
    if (url.pathname.endsWith('/workspace_claim_token_refresh')) return Response.json(true);
    if (url.pathname.endsWith('/rpc/workspace_save_repository_report')) {
      savedReports.push(body.p_payload);
      return Response.json('44444444-4444-4444-8444-444444444444');
    }
    if (url.pathname.endsWith('/integration_connections')) {
      if (method === 'POST') { connections.set(`${body.user_id}:${body.provider}`, { id: 'connection-id', ...body }); return Response.json(null, { status: 201 }); }
      const userId = url.searchParams.get('user_id')?.slice(3); const provider = url.searchParams.get('provider')?.slice(3);
      const found = [...connections.values()].filter(row => row.user_id === userId && (!provider || provider === row.provider)
        && (!url.searchParams.has('id') || `eq.${row.id}` === url.searchParams.get('id'))
        && (!url.searchParams.has('credentials') || `eq.${row.credentials}` === url.searchParams.get('credentials')));
      if (method === 'DELETE') { for (const row of found) connections.delete(`${row.user_id}:${row.provider}`); return Response.json(null); }
      const select = url.searchParams.get('select');
      if (method === 'PATCH') { for (const row of found) Object.assign(row, body); if (!select) return Response.json(null); }
      const selected = found.map(row => select === '*' ? row : Object.fromEntries(select.split(',').map(key => [key, row[key]])));
      return Response.json(headers.get('accept')?.includes('object') ? selected[0] || null : selected);
    }
    if (url.pathname.endsWith('/integration_oauth_states')) {
      if (method === 'POST') { states.set(body.state_hash, body); return Response.json(null, { status: 201 }); }
      const hash = url.searchParams.get('state_hash')?.slice(3);
      if (!hash) return Response.json(null);
      const state = states.get(hash);
      if (!state || Date.parse(state.expires_at) <= Date.now()) return Response.json(null);
      states.delete(hash); return Response.json(state);
    }
    if (url.pathname.endsWith('/workspace_repository_reports')) {
      const ownerId = url.searchParams.get('owner_id')?.slice(3);
      const reportId = url.searchParams.get('id')?.slice(3);
      const selected = [...reports.values()].filter(row => row.owner_id === ownerId && (!reportId || row.id === reportId));
      const columns = url.searchParams.get('select')?.split(',') || [];
      const result = selected.map(row => Object.fromEntries(columns.map(column => [column, row[column]])));
      return Response.json(headers.get('accept')?.includes('object') ? result[0] || null : result);
    }
    throw new Error(`Unexpected fixture request: ${url.pathname}`);
  });
  const server = createServer(createIntegrationsHandler(env)); await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const url = `http://127.0.0.1:${server.address().port}/api/integrations`;
  const post = (body, userId = owner) => fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${jwt(userId)}` }, body: JSON.stringify(body) });
  return { url, post, connections, states, reports, savedReports, providerCalls, revoke: () => { active = false; }, failAuth: () => { authUnavailable = true; }, disconnectDuringRefresh: () => { disconnectOnRefresh = true; }, exchanges: () => exchanges };
}

test('GitHub Fetch previews are not saved, while Add Repository persists the owner snapshot', async t => {
  const app = await fixture(t);
  const preview = await app.post({ action: 'inspect', provider: 'github', access: 'public', target: 'owner/repository', persist: false });
  assert.equal(preview.status, 200);
  assert.equal(app.savedReports.length, 0);
  assert.equal((await preview.json()).savedReportId, undefined);

  const added = await app.post({ action: 'inspect', provider: 'github', access: 'public', target: 'owner/repository', persist: true });
  assert.equal(added.status, 200);
  assert.equal(app.savedReports.length, 1);
  assert.equal(app.savedReports[0].repository, 'owner/repository');
  assert.equal((await added.json()).savedReportId, '44444444-4444-4444-8444-444444444444');
});

test('authenticated token connection encrypts credentials and isolates status/disconnect by user', async t => {
  const app = await fixture(t);
  const connected = await app.post({ action: 'connect-token', provider: 'github', token: 'private-pat-credential' });
  assert.equal(connected.status, 200);
  const saved = app.connections.get(`${owner}:github`);
  assert.ok(saved.credentials.startsWith('v1.'));
  assert.ok(!saved.credentials.includes('private-pat-credential'));
  assert.equal(JSON.parse(unseal(saved.credentials, `${owner}:github`, env)).accessToken, 'private-pat-credential');
  const status = await (await app.post({ action: 'status' })).json();
  assert.equal(status.connections[0].account, 'provider-owner');
  assert.ok(!JSON.stringify(status).includes('credentials'));
  assert.ok(!JSON.stringify(status).includes('private-pat-credential'));
  assert.deepEqual((await (await app.post({ action: 'status' }, other)).json()).connections, []);
  const listed = await app.post({ action: 'list', provider: 'github', access: 'token' });
  assert.equal(listed.status, 200);
  assert.equal(app.providerCalls.at(-1).authorization, 'Bearer private-pat-credential');
  const replaced = await app.post({ action: 'connect-token', provider: 'github', token: 'replacement-private-pat' });
  assert.equal(replaced.status, 200);
  assert.equal(JSON.parse(unseal(app.connections.get(`${owner}:github`).credentials, `${owner}:github`, env)).accessToken, 'replacement-private-pat');
  await app.post({ action: 'disconnect', provider: 'github' }, other);
  assert.equal(app.connections.size, 1);
  await app.post({ action: 'disconnect', provider: 'github' });
  assert.equal(app.connections.size, 0);
  const reconnected = await app.post({ action: 'connect-token', provider: 'github', token: 'another-private-pat' });
  assert.equal(reconnected.status, 200);
  assert.equal(JSON.parse(unseal(app.connections.get(`${owner}:github`).credentials, `${owner}:github`, env)).accessToken, 'another-private-pat');
});

test('saved repository analyses can be listed and opened only by their owner', async t => {
  const app = await fixture(t);
  const id = '33333333-3333-4333-8333-333333333333';
  const report = { id, owner_id: owner, repository: 'owner/private-repo', branch: 'main', snapshot_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-02T00:00:00Z', loaded_commits: 4, ai_marked: 1, payload: { provider: 'github', github: { repository: { visibility: 'private' } } } };
  app.reports.set(id, report);
  const list = await app.post({ action: 'repositories.list', provider: 'github' });
  assert.equal(list.status, 200);
  assert.deepEqual((await list.json()).items, [{ id, repository: report.repository, branch: report.branch, snapshot_at: report.snapshot_at, updated_at: report.updated_at, loaded_commits: 4, ai_marked: 1 }]);
  const opened = await app.post({ action: 'repositories.get', provider: 'github', id });
  assert.equal((await opened.json()).payload.github.repository.visibility, 'private');
  assert.equal((await app.post({ action: 'repositories.list', provider: 'github' }, other).then(response => response.json())).items.length, 0);
  assert.equal((await app.post({ action: 'repositories.get', provider: 'github', id }, other)).status, 404);
  assert.equal((await app.post({ action: 'repositories.get', provider: 'github', id: 'invalid' })).status, 400);
});

test('OAuth uses cookie/PKCE state bound to the starting account and consumes it once', async t => {
  const app = await fixture(t);
  const start = await app.post({ action: 'connect-oauth', provider: 'github' });
  assert.equal(start.status, 200);
  const authorization = new URL((await start.json()).url);
  assert.equal(authorization.hostname, 'github.com');
  assert.equal(authorization.searchParams.get('code_challenge_method'), 'S256');
  assert.ok(authorization.searchParams.get('code_challenge'));
  assert.ok(!authorization.href.includes(env.GITHUB_CLIENT_SECRET));
  const cookie = start.headers.get('set-cookie'); assert.match(cookie, /HttpOnly/); assert.match(cookie, /SameSite=Lax/);
  const callback = `${app.url}?action=callback&provider=github&state=${authorization.searchParams.get('state')}&code=provider-code`;
  const result = await fetch(callback, { redirect: 'manual', headers: { Cookie: cookie.split(';')[0] } });
  assert.equal(result.status, 303);
  assert.match(result.headers.get('location'), /connected=github/);
  assert.equal(app.connections.get(`${owner}:github`).mode, 'oauth');
  assert.equal(app.connections.has(`${other}:github`), false);
  assert.equal(app.exchanges(), 1);
  const replay = await fetch(callback, { redirect: 'manual', headers: { Cookie: cookie.split(';')[0] } });
  assert.match(replay.headers.get('location'), /connection_error=/);
  assert.equal(app.exchanges(), 1);
});

test('commit statistics use only the authenticated account connection and reject revoked sessions', async t => {
  const app = await fixture(t);
  app.connections.set(`${owner}:github`, { id: 'owner-connection', user_id: owner, provider: 'github', account: 'owner', mode: 'oauth', expires_at: null, credentials: seal(JSON.stringify({ accessToken: 'owner-private-oauth-token', mode: 'oauth' }), `${owner}:github`, env) });
  const input = { action: 'commit-stats', provider: 'github', access: 'oauth', target: 'team/repo', shas: ['a'.repeat(40)], token: 'ignored-browser-token' };
  const response = await app.post(input);
  assert.equal(response.status, 200);
  const report = await response.json();
  assert.equal(report.commits[0].stats.additions, 5);
  assert.ok(!JSON.stringify(report).includes('owner-private-oauth-token'));
  assert.equal(app.providerCalls[0].authorization, 'Bearer owner-private-oauth-token');
  const count = app.providerCalls.length;
  assert.equal((await app.post(input, other)).status, 409);
  assert.equal(app.providerCalls.length, count);
  app.revoke();
  assert.equal((await app.post(input)).status, 401);
  assert.equal(app.providerCalls.length, count);
});

test('revoked sessions cannot use the integration vault or complete pending OAuth', async t => {
  const app = await fixture(t);
  const start = await app.post({ action: 'connect-oauth', provider: 'github' });
  const authorization = new URL((await start.json()).url); const cookie = start.headers.get('set-cookie');
  app.revoke();
  assert.equal((await app.post({ action: 'status' })).status, 401);
  const callback = await fetch(`${app.url}?action=callback&provider=github&state=${authorization.searchParams.get('state')}&code=provider-code`, { redirect: 'manual', headers: { Cookie: cookie.split(';')[0] } });
  assert.match(callback.headers.get('location'), /connection_error=/);
  assert.equal(app.exchanges(), 0);
  assert.equal(app.connections.size, 0);
});

test('an authentication service outage is retryable rather than an instruction to sign the user out', async t => {
  const app = await fixture(t); app.failAuth();
  const response = await app.post({ action: 'status' });
  assert.equal(response.status, 503);
  assert.match((await response.json()).error, /temporarily unavailable/);
});

test('OAuth refresh preserves its refresh token and cannot resurrect a disconnected connection', async t => {
  const app = await fixture(t);
  const expired = () => ({ id: 'connection-id', user_id: owner, provider: 'github', account: 'provider-owner', mode: 'oauth', expires_at: '2020-01-01T00:00:00Z', credentials: seal(JSON.stringify({ accessToken: 'expired-token', refreshToken: 'private-refresh-token', mode: 'oauth' }), `${owner}:github`, env) });
  app.connections.set(`${owner}:github`, expired());
  const refreshed = await app.post({ action: 'list', provider: 'github', access: 'oauth' });
  assert.equal(refreshed.status, 200);
  const credential = JSON.parse(unseal(app.connections.get(`${owner}:github`).credentials, `${owner}:github`, env));
  assert.equal(credential.accessToken, 'private-oauth-token');
  assert.equal(credential.refreshToken, 'private-refresh-token');
  app.connections.set(`${owner}:github`, expired()); app.disconnectDuringRefresh();
  const disconnected = await app.post({ action: 'list', provider: 'github', access: 'oauth' });
  assert.equal(disconnected.status, 409);
  assert.equal(app.connections.size, 0);
});
