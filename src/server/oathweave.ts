import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { z } from 'zod';
import {
  createOathweaveVerifier,
  requireIdentityLink,
  requirePermissions,
  type OathweaveServicePrincipal,
  type OathweaveUserPrincipal,
  type OathweaveVerifierOptions
} from '@hivemagnus/hive-common/oathweave';
import { classifyRetry, retry, retryAfterFromHeaders, type RetryPolicy } from '@hivemagnus/hive-common/retry';
import type { AppEnv } from './env.js';

const linksSchema = z
  .array(
    z
      .object({
        issuer: z.url(),
        subject: z.string().min(1).max(256),
        localUserId: z.string().min(1).max(256)
      })
      .strict()
  )
  .max(10000);

/** The resource audience when `OATHWEAVE_AUDIENCE` is unset. */
export const CHAT_AUDIENCE = 'chattermost';
export const CHAT_SESSION_PERMISSION = 'chattermost:session';
export function chatAgentServer(audience: string): string | undefined {
  return audience.startsWith(CHAT_AUDIENCE + '@') ? audience.slice(CHAT_AUDIENCE.length + 1) : undefined;
}
/** The permission an Oathweave service token needs to read the suite audit export. */
export const CHAT_AUDIT_READ_PERMISSION = 'chattermost:audit:read';

export type ChatVerifierOptions = Pick<
  OathweaveVerifierOptions,
  'issuer' | 'jwksUrl' | 'userinfoUrl' | 'fetch' | 'now'
> & { audience?: string };

/**
 * The shared Oathweave verifier with ChatterMost's established rules: user principals only,
 * no clock tolerance, a required `roles` array and an online session check on every call,
 * so a signed-out session stops working immediately rather than after a cache window.
 */
export function createChatVerifier(options: ChatVerifierOptions) {
  const verifier = createOathweaveVerifier({
    ...options,
    fetch: retryingReadFetch(options.fetch ?? fetch),
    audience: options.audience ?? CHAT_AUDIENCE,
    accept: 'user',
    clockToleranceSec: 0,
    sessionCacheTtlMs: 0,
    // A token without a `roles` array is refused (`invalid_claims`) before the session check.
    requireRoles: true
  });
  return async (token: string): Promise<OathweaveUserPrincipal> => verifier.verifyUser(token);
}

/** Sign-in waits for Oathweave, so retries stay short: three attempts within about half a second. */
export const OATHWEAVE_READ_RETRY: RetryPolicy = { maxAttempts: 3, baseMs: 100, maxMs: 400, maxRetryAfterMs: 1000 };

class RetryableResponse extends Error {
  public constructor(public readonly status: number, public readonly retryAfterMs: number | undefined) {
    super(`HTTP ${status}`);
  }
}

/**
 * Retries the verifier's GET requests (JWKS and userinfo, both reads) after a network failure or a
 * transient status (408, 429, 5xx). The final attempt's response is returned as received, so the
 * verifier still reports the peer's own failure. Other methods pass through unchanged.
 */
export function retryingReadFetch(fetchImpl: typeof fetch, policy: RetryPolicy = OATHWEAVE_READ_RETRY): typeof fetch {
  return async (input, init) => {
    const method = (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase();
    if (method !== 'GET') return fetchImpl(input, init);
    return retry(
      async (attempt) => {
        const response = await fetchImpl(input, init);
        if (attempt < policy.maxAttempts && classifyRetry({ status: response.status, effect: 'none' }) === 'retryable') {
          await response.body?.cancel().catch(() => undefined);
          throw new RetryableResponse(response.status, retryAfterFromHeaders(response.headers));
        }
        return response;
      },
      {
        policy,
        ...(init?.signal ? { signal: init.signal } : {}),
        classify: (error) =>
          error instanceof RetryableResponse
            ? { retry: true, retryAfterMs: error.retryAfterMs, reason: `status_${error.status}` }
            : { retry: classifyRetry({ network: true, effect: 'none' }) === 'retryable', reason: 'network' }
      }
    );
  };
}

export interface ExpectedLogin {
  clientId: string;
  subject: string;
  sessionId: string;
}

export function createChatIdentity(env: AppEnv) {
  if (!env.OATHWEAVE_ISSUER && !env.OATHWEAVE_JWKS_URL && !env.OATHWEAVE_USERINFO_URL)
    return undefined;
  if (!env.OATHWEAVE_ISSUER || !env.OATHWEAVE_JWKS_URL || !env.OATHWEAVE_USERINFO_URL)
    throw new Error('Oathweave configuration is incomplete');
  const links = linksSchema.parse(JSON.parse(env.OATHWEAVE_CHAT_IDENTITIES_JSON));
  const agentServer = chatAgentServer(env.OATHWEAVE_AUDIENCE);
  const seen = new Set<string>();
  const localUsers = new Set<string>();
  for (const link of links) {
    const id = JSON.stringify([link.issuer, link.subject]);
    if (seen.has(id)) throw new Error('Duplicate identity account link');
    if (env.OATHWEAVE_NATIVE_CLIENT_ID && localUsers.has(link.localUserId)) throw new Error('Ambiguous native SSO account link');
    seen.add(id);
    localUsers.add(link.localUserId);
  }
  const verify = createChatVerifier({
    issuer: env.OATHWEAVE_ISSUER,
    jwksUrl: env.OATHWEAVE_JWKS_URL,
    userinfoUrl: env.OATHWEAVE_USERINFO_URL,
    audience: env.OATHWEAVE_AUDIENCE
  });
  const key = createHash('sha256')
    .update('chattermost:oathweave:session:v1\0')
    .update(env.COOKIE_SECRET)
    .digest();
  async function authenticate(token: string, expected?: ExpectedLogin) {
    const principal = await verify(token);
    if (expected && (principal.subject !== expected.subject || principal.sessionId !== expected.sessionId ||
        principal.clientId !== expected.clientId || expected.clientId !== env.OATHWEAVE_NATIVE_CLIENT_ID))
      throw new Error('Resource token does not match the requested native sign-in');
    requirePermissions(principal, [CHAT_SESSION_PERMISSION], { wildcards: false });
    if (agentServer && principal.claims.hive_installation !== agentServer) throw new Error('The token names another Agent server');
    const expiresAt = principal.expiresAt * 1000;
    const explicitlyLinked = links.some(link => link.issuer === principal.issuer && link.subject === principal.subject);
    if (!agentServer || explicitlyLinked)
      return { localUserId: requireIdentityLink(links, principal).localUserId, expiresAt, identityKey: undefined };
    const identityKey = createHash('sha256').update(JSON.stringify([principal.issuer, principal.subject])).digest('hex');
    return { localUserId: identityKey.slice(0, 26), expiresAt, identityKey };
  }
  function seal(token: string): string {
    const nonce = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', key, nonce);
    const value = Buffer.concat([cipher.update(token, 'utf8'), cipher.final()]);
    return [nonce, cipher.getAuthTag(), value]
      .map((bytes) => bytes.toString('base64url'))
      .join('.');
  }
  function open(value: string): string {
    const parts = value.split('.');
    if (parts.length !== 3) throw new Error('Invalid identity context');
    const [nonce, tag, ciphertext] = parts.map((part) => Buffer.from(part, 'base64url'));
    if (!nonce || nonce.length !== 12 || !tag || tag.length !== 16 || !ciphertext)
      throw new Error('Invalid identity context');
    const decipher = createDecipheriv('aes-256-gcm', key, nonce);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
  }
  return { authenticate, seal, open };
}

/** Comma-separated `OATHWEAVE_NATIVE_ISSUERS`; empty when unset. */
export const nativeIssuers = (value: string): string[] =>
  value.split(',').map((item) => item.trim()).filter(Boolean);

export type AuditReaderVerifier = (token: string) => Promise<OathweaveServicePrincipal>;

/**
 * Verifies the Oathweave service tokens that read the suite audit export (Cindertrace's
 * collector): service principals only, the configured audience, and the exact
 * `chattermost:audit:read` permission. Undefined when Oathweave is not configured, so no token
 * is accepted. Native issuers (`OATHWEAVE_NATIVE_ISSUERS`) are accepted for service tokens only.
 */
export function createAuditReaderVerifier(
  env: AppEnv,
  options: Pick<OathweaveVerifierOptions, 'fetch' | 'now' | 'keys'> = {}
): AuditReaderVerifier | undefined {
  if (!env.OATHWEAVE_ISSUER || !env.OATHWEAVE_JWKS_URL) return undefined;
  const natives = nativeIssuers(env.OATHWEAVE_NATIVE_ISSUERS);
  const verifier = createOathweaveVerifier({
    issuer: env.OATHWEAVE_ISSUER,
    jwksUrl: env.OATHWEAVE_JWKS_URL,
    ...(natives.length ? { nativeIssuers: natives } : {}),
    audience: env.OATHWEAVE_AUDIENCE,
    // The collector's tokens come from Oathweave on the Ops server, another machine: the shared
    // verifier's default 30-second clock tolerance, as Emberfold uses.
    accept: 'service',
    ...options,
    fetch: retryingReadFetch(options.fetch ?? fetch)
  });
  return async (token: string) => {
    const principal = await verifier.verifyService(token);
    requirePermissions(principal, [CHAT_AUDIT_READ_PERMISSION], { wildcards: false });
    return principal;
  };
}

/** Exact opt-in console origins preserve the native Mattermost public URL. */
export function configuredBrowserOrigins(env: AppEnv): readonly string[] {
  const origins = z
    .array(
      z.string().refine((value) => {
        try {
          const url = new URL(value);
          return url.protocol === 'https:' && !url.hostname.includes('*') && url.origin === value;
        } catch {
          return false;
        }
      })
    )
    .max(20)
    .parse(JSON.parse(env.OATHWEAVE_BROWSER_ORIGINS_JSON));
  if (origins.length && !env.OATHWEAVE_ISSUER)
    throw new Error('Browser origins require configured Oathweave identity');
  return [...new Set([new URL(env.SERVER_URL).origin, ...origins])];
}
