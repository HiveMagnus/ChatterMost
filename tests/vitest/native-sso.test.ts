import { createHash, randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { createNativeSso, SSO_CALLBACK, SSO_COOKIE } from '../../src/server/native-sso.js';
import { createTestServer, loadTestEnv, login } from './helpers.js';

const site = 'https://chat.example.test';
const issuer = 'https://identity.example.test/api/oathweave';
const clientId = 'hivexui-native-chat';
const localUserId = 'e'.repeat(26);
const subject = 'example-linked-user';
const env = {
  SERVER_URL: site,
  ADMIN_INITIAL_ID: localUserId,
  OATHWEAVE_ISSUER: issuer,
  OATHWEAVE_JWKS_URL: issuer + '/oauth/jwks',
  OATHWEAVE_USERINFO_URL: issuer + '/oauth/userinfo',
  OATHWEAVE_CHAT_IDENTITIES_JSON: JSON.stringify([{ issuer, subject, localUserId }]),
  OATHWEAVE_NATIVE_CLIENT_ID: clientId,
  OATHWEAVE_NATIVE_AUTHORIZATION_URL: 'https://identity.example.test/auth/authorize',
  OATHWEAVE_NATIVE_TOKEN_URL: issuer + '/oauth/token'
};

describe('native Oathweave sign-in', () => {
  afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

  it('is opt-in, rejects partial setups, linked servers, ambiguous links and non-HTTPS origins', async () => {
    expect(createNativeSso(await loadTestEnv())).toBeUndefined();
    for (const patch of [
      { OATHWEAVE_NATIVE_TOKEN_URL: '' },
      { OATHWEAVE_NATIVE_AUTHORIZATION_URL: site + '/auth/authorize' },
      { OATHWEAVE_AUDIENCE: 'chattermost@agents-one' },
      { OATHWEAVE_NATIVE_CLIENT_ID: 'not-registered' },
      { SERVER_URL: 'http://chat.example.test' },
      { OATHWEAVE_NATIVE_TOKEN_URL: 'https://user@identity.example.test/token' }
    ]) {
      const config = await loadTestEnv({ ...env, ...patch });
      expect(() => createNativeSso(config)).toThrow();
    }
    await expect(createTestServer({ ...env, OATHWEAVE_CHAT_IDENTITIES_JSON: JSON.stringify([
      { issuer, subject, localUserId }, { issuer, subject: 'other', localUserId }
    ]) })).rejects.toThrow('Ambiguous');
  });

  it('checks browser, expiry, callback binding, token pair and explicit account, then revalidates the session', async () => {
    const { publicKey, privateKey } = await generateKeyPair('RS256');
    const jwk = { ...(await exportJWK(publicKey)), kid: 'native' };
    const signed = (claims: Record<string, unknown>, audience: string, user = subject) =>
      new SignJWT(claims).setProtectedHeader({ alg: 'RS256', kid: 'native' }).setSubject(user).setAudience(audience)
        .setIssuer(issuer).setIssuedAt().setJti(randomUUID()).setExpirationTime('5m').sign(privateKey);
    let active = true;
    let attempted = 0;
    let fault = '';
    let token = '';
    let current = new URL(site);
    const exchange = vi.fn<typeof fetch>().mockImplementation(async (input, init) => {
      const target = input instanceof Request ? input.url : String(input);
      if (target === env.OATHWEAVE_JWKS_URL) return Response.json({ keys: [jwk] });
      if (target === env.OATHWEAVE_USERINFO_URL) return active ? Response.json({ sub: fault === 'unlinked' ? 'other' : subject }) : new Response(null, { status: 401 });
      attempted++;
      expect(target).toEqual(env.OATHWEAVE_NATIVE_TOKEN_URL);
      expect(init?.redirect).toBe('error');
      const fields = init?.body as URLSearchParams;
      expect(fields.get('redirect_uri')).toBe(site + SSO_CALLBACK);
      expect(fields.get('client_id')).toBe(clientId);
      expect(createHash('sha256').update(fields.get('code_verifier') ?? '').digest('base64url')).toBe(current.searchParams.get('code_challenge'));
      const person = fault === 'unlinked' ? 'other' : subject;
      token = await signed({ actorType: 'USER', sessionId: 'testing', clientId: fault === 'client' ? 'hivexui-other' : clientId,
        permissions: fault === 'permission' ? ['*'] : ['chattermost:session'], roles: [], email: 'admin@example.test' }, 'chattermost', person);
      const id = await signed({ nonce: fault === 'nonce' ? 'other' : current.searchParams.get('nonce'),
        sid: fault === 'session' ? 'other' : 'testing',
        at_hash: fault === 'token' ? 'mismatch' : createHash('sha256').update(token).digest().subarray(0,16).toString('base64url')
      }, clientId, fault === 'sub' ? 'mismatch' : person);
      return Response.json({ access_token: token, id_token: id, token_type: 'Bearer' });
    });
    vi.stubGlobal('fetch', exchange);
    const server = await createTestServer(env);
    const native = await login(server);
    const start = (origin = site) => server.app.request('/api/v4/auth/oathweave/start', { method: 'POST', headers: { origin } });
    expect((await server.app.request('/api/v4/sso/providers')).status).toBe(200);
    expect((await start('https://other.example.test')).status).toBe(403);
    const begin = async () => {
      const response = await start();
      expect(response.status).toBe(200);
      const header = response.headers.get('set-cookie') ?? '';
      expect(header).toContain(SSO_COOKIE);
      expect(header).toContain('Secure');
      expect(header).toContain('HttpOnly');
      expect(header).toContain('SameSite=Lax');
      current = new URL((await response.json() as { authorization_url: string }).authorization_url);
      expect(current.origin + current.pathname).toBe(env.OATHWEAVE_NATIVE_AUTHORIZATION_URL);
      expect(current.searchParams.get('code_challenge_method')).toBe('S256');
      expect(current.searchParams.has('code_verifier')).toBe(false);
      const state = current.searchParams.get('state') ?? '';
      const query = new URLSearchParams({ state, code: 'synthetic-code', iss: issuer });
      return async (extra = '', cookie = header.split(';')[0] ?? '') =>
        server.app.request(SSO_CALLBACK + '?' + query.toString() + extra, { headers: { cookie } });
    };
    for (const value of ['&state=twice', '&iss=second', '&error=denied']) {
      const finish = await begin();
      expect((await finish(value)).headers.get('location')).toBe('/login?sso=refused');
    }
    const stale = await begin();
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.now() + 301000);
    expect((await stale()).headers.get('location')).toBe('/login?sso=refused');
    vi.useRealTimers();
    expect(attempted).toBe(0);

    for (fault of ['nonce', 'client', 'session', 'token', 'sub', 'unlinked', 'permission']) {
      const finish = await begin();
      const response = await finish();
      expect(response.headers.get('location'), fault).toBe('/login?sso=refused');
      expect(response.headers.get('set-cookie')).not.toContain('MMSID=');
    }
    expect(server.store.read(s => s.sessions.filter(session => session.oathweaveContext))).toHaveLength(0);
    fault = '';
    const finish = await begin();
    expect((await finish('', '')).headers.get('location')).toBe('/login?sso=refused');
    const accepted = await finish();
    expect(accepted.status).toBe(303);
    expect(accepted.headers.get('location')).toBe('/');
    expect(accepted.headers.get('referrer-policy')).toBe('no-referrer');
    expect(accepted.headers.get('token')).toBeNull();
    const cookie = accepted.headers.getSetCookie().find(value => value.startsWith('MMSID='))?.split(';')[0];
    if (!cookie) throw new Error('No bound session');
    const check = () => server.app.request('/api/v4/users/me', { headers: { cookie } });
    expect((await check()).status).toBe(200);
    expect((await finish()).headers.get('location')).toBe('/login?sso=refused');
    expect(attempted).toBe(8);
    const persisted = server.store.read(s => JSON.stringify(s));
    expect(persisted).not.toContain(token);
    expect(persisted).not.toContain('synthetic-code');
    expect(persisted).toContain('native_sso_refused');
    active = false;
    expect((await check()).status).toBe(401);
    expect(server.services.sessions.authenticateToken(native)).not.toBeNull();
    await server.abuseControl.close();
    await server.store.close();
  });
});
