import { createHash, randomBytes } from 'node:crypto';
import { readBodyBounded, readJsonBounded } from '@hivemagnus/hive-common/fetch';
import { createRemoteJWKSet, customFetch, jwtVerify } from 'jose';
import { z } from 'zod';
import type { AppEnv } from './env.js';
import { chatAgentServer } from './oathweave.js';
import { safeEqualText } from './security.js';

export const SSO_COOKIE = '__Host-chattermost-login';
export const SSO_CALLBACK = '/api/v4/auth/oathweave/callback';
export const SSO_SECONDS = 300;
const MAX_PENDING = 1024;
const tokenResponse = z.object({
  access_token: z.string().min(1).max(16384),
  id_token: z.string().min(1).max(16384),
  token_type: z.literal('Bearer')
});
const random = () => randomBytes(32).toString('base64url');
const sha256 = (value: string) => createHash('sha256').update(value).digest();

interface PendingLogin {
  expires: number;
  state: string;
  verifier: string;
  nonce: string;
}

function endpoint(value: string | undefined): URL {
  if (!value) throw new Error('Native SSO configuration is incomplete');
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash || url.hostname.includes('*'))
    throw new Error('Native SSO requires explicit HTTPS endpoints without credentials, queries or fragments');
  return url;
}

/** Standalone public-client sign-in. The linked Agent flow still belongs to Ops.
 * Restarting this single-writer service cancels unfinished sign-ins. */
export function createNativeSso(env: AppEnv) {
  const client = env.OATHWEAVE_NATIVE_CLIENT_ID;
  if (!client && !env.OATHWEAVE_NATIVE_AUTHORIZATION_URL && !env.OATHWEAVE_NATIVE_TOKEN_URL) return undefined;
  const site = endpoint(env.SERVER_URL);
  const portal = endpoint(env.OATHWEAVE_NATIVE_AUTHORIZATION_URL);
  const tokenEndpoint = endpoint(env.OATHWEAVE_NATIVE_TOKEN_URL);
  endpoint(env.OATHWEAVE_ISSUER);
  endpoint(env.OATHWEAVE_USERINFO_URL);
  const jwks = endpoint(env.OATHWEAVE_JWKS_URL);
  if (!client || !/^hivexui-[a-z0-9-]{1,192}$/u.test(client) || chatAgentServer(env.OATHWEAVE_AUDIENCE) ||
      env.SESSION_COOKIE_NAME === SSO_COOKIE || site.pathname !== '/' || portal.origin === site.origin)
    throw new Error('Use a separate standalone HTTPS origin and a registered Oathweave browser client for native SSO');
  const clientId = client;
  const redirect = new URL(SSO_CALLBACK, site).href;
  const pending = new Map<string, PendingLogin>();
  const keys = createRemoteJWKSet(jwks, {
    timeoutDuration: 5000,
    [customFetch]: async (url, init) => {
      const response = await fetch(url, { ...init, redirect: 'error' });
      if (!response.ok) {
        await response.body?.cancel();
        throw new Error('Key set unavailable');
      }
      return new Response(Uint8Array.from(await readBodyBounded(response, 256 * 1024)));
    }
  });

  function begin(previous: string | undefined) {
    const now = Date.now();
    if (previous) pending.delete(previous);
    for (const [binding, attempt] of pending) if (attempt.expires <= now) pending.delete(binding);
    if (pending.size >= MAX_PENDING) return undefined;
    const binding = random();
    const state = random();
    const verifier = random();
    const nonce = random();
    pending.set(binding, { expires: now + SSO_SECONDS * 1000, state, verifier, nonce });
    const target = new URL(portal);
    target.search = new URLSearchParams({
      client_id: clientId, redirect_uri: redirect, response_type: 'code', scope: 'openid profile',
      code_challenge: sha256(verifier).toString('base64url'), code_challenge_method: 'S256', state, nonce
    }).toString();
    return { binding, authorization_url: target.href };
  }

  async function finish(binding: string | undefined, params: URLSearchParams) {
    const attempt = binding && pending.get(binding);
    if (!binding || !attempt) throw new Error('Missing login');
    // Consume before any network request, including on a refused exchange.
    pending.delete(binding);
    const issuer = env.OATHWEAVE_ISSUER;
    const code = params.get('code');
    if (!issuer || attempt.expires <= Date.now() || params.size !== 3 || !code || !/^[A-Za-z0-9_-]{1,2048}$/u.test(code) ||
        params.get('iss') !== issuer || !safeEqualText(params.get('state') ?? '', attempt.state)) throw new Error('Invalid callback');
    const answer = await fetch(tokenEndpoint, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(10000),
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'authorization_code', client_id: clientId, redirect_uri: redirect,
        code, code_verifier: attempt.verifier })
    });
    if (!answer.ok) {
      await answer.body?.cancel();
      throw new Error('Authorization refused');
    }
    const pair = tokenResponse.parse(await readJsonBounded(answer, 64 * 1024));
    const { payload } = await jwtVerify(pair.id_token, keys, {
      algorithms: ['RS256'], issuer, audience: clientId, maxTokenAge: '5m',
      requiredClaims: ['sub', 'exp', 'iat', 'sid', 'nonce', 'at_hash']
    });
    if (!payload.sub || payload.aud !== client || typeof payload.sid !== 'string' || !payload.sid ||
        payload.nonce !== attempt.nonce || payload.at_hash !== sha256(pair.access_token).subarray(0, 16).toString('base64url'))
      throw new Error('Mismatched sign-in');
    // SessionService independently verifies the resource token, explicit account link
    // and online session, and binds all three to this verified ID token.
    return { access: pair.access_token, expected: { clientId, subject: payload.sub, sessionId: payload.sid } };
  }
  return { origin: site.origin, begin, finish };
}
