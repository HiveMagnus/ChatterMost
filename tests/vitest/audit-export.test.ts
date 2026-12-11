import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { validateHiveAuditPage, type HiveAuditPage } from '@hivemagnus/hive-common/audit';
import { createTestServer, firstChannelId, inviteMember, login, sendJson, type TestServer } from './helpers.js';
import { loadEnv } from '../../src/server/env.js';
import { isExportedAction } from '../../src/server/audit-export.js';
import { createChatIdentity } from '../../src/server/oathweave.js';
import { AUDIT_LOG_RETENTION, SECURITY_AUDIT_RETENTION, trimAuditLog } from '../../src/server/services.js';
import { legacyAuditExportFloor } from '../../src/server/store.js';
import { encodeAuditCursor } from '@hivemagnus/hive-common/audit';
import type { AuditLogRecord, StoreState } from '../../src/server/domain.js';

const ISSUER = 'https://identity.example.test';
const must = <T>(value: T | undefined | null, what = 'value'): T => {
  if (value === undefined || value === null) throw new Error(`missing ${what}`);
  return value;
};
const oathweave = {
  OATHWEAVE_ISSUER: ISSUER,
  OATHWEAVE_JWKS_URL: `${ISSUER}/jwks`,
  OATHWEAVE_USERINFO_URL: `${ISSUER}/userinfo`
};

describe('suite audit export', () => {
  let keys: Awaited<ReturnType<typeof generateKeyPair>>;
  beforeAll(async () => {
    keys = await generateKeyPair('RS256');
  });
  afterEach(() => vi.unstubAllGlobals());

  const stubIdentity = () =>
    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>().mockImplementation(async (input) =>
        (input instanceof Request ? input.url : input.toString()).endsWith('/jwks')
          ? Response.json({ keys: [{ ...(await exportJWK(keys.publicKey)), kid: 'test' }] })
          : Response.json({ sub: 'fake-subject' })
      )
    );
  const sign = (claims: Record<string, unknown>, options: { audience?: string; issuer?: string; subject?: string; skewSeconds?: number } = {}) => {
    const now = Math.floor(Date.now() / 1000) + (options.skewSeconds ?? 0);
    return new SignJWT(claims)
      .setProtectedHeader({ alg: 'RS256', kid: 'test' })
      .setSubject(options.subject ?? 'cindertrace-audit-chattermost')
      .setIssuer(options.issuer ?? ISSUER)
      .setAudience(options.audience ?? 'chattermost')
      .setJti('fake-jti')
      .setIssuedAt(now)
      .setNotBefore(now)
      .setExpirationTime(now + 300)
      .sign(keys.privateKey);
  };
  const serviceToken = (permissions: string[], options: { audience?: string; issuer?: string; skewSeconds?: number } = {}) =>
    sign({ actorType: 'SERVICE_ACCOUNT', token_type: 'access', clientId: 'cindertrace-audit-chattermost', roles: [], permissions }, options);
  const read = (server: TestServer, token: string | undefined, query = '') =>
    server.app.request(`/api/v1/audit/export${query}`, token === undefined ? {} : { headers: { authorization: `Bearer ${token}` } });
  const page = async (server: TestServer, token: string, query = ''): Promise<HiveAuditPage> => {
    const response = await read(server, token, query);
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    const body: unknown = await response.json();
    // Every page is a valid HiveAuditRecord v1 page, checked strictly as producers do.
    const checked = validateHiveAuditPage(body, { strict: true });
    expect(checked.ok).toBe(true);
    return body as HiveAuditPage;
  };

  it('accepts only Oathweave service tokens with chattermost:audit:read for the configured audience', async () => {
    stubIdentity();
    const server = await createTestServer(oathweave);
    expect((await read(server, undefined)).status).toBe(401);
    expect((await read(server, await serviceToken(['chattermost:session']))).status).toBe(403);
    expect((await read(server, await serviceToken(['chattermost:*']))).status).toBe(403);
    expect((await read(server, await serviceToken(['chattermost:audit:read'], { audience: 'chattermost@srv-a' }))).status).toBe(401);
    expect((await read(server, await serviceToken(['chattermost:audit:read'], { issuer: 'https://other.example.test' }))).status).toBe(401);
    const user = await sign({ actorType: 'USER', sessionId: 'fake-session', clientId: 'hivexui-chattermost', roles: ['SUPER_ADMIN'], permissions: ['chattermost:audit:read'] });
    expect((await read(server, user)).status).toBe(401);
    // The native session token of an administrator is not an audit reader either.
    expect((await read(server, await login(server))).status).toBe(401);
    expect((await read(server, await serviceToken(['chattermost:audit:read']))).status).toBe(200);
  });

  it('refuses every caller when Oathweave is not configured', async () => {
    const server = await createTestServer();
    stubIdentity();
    expect((await read(server, await serviceToken(['chattermost:audit:read']))).status).toBe(401);
  });

  it('uses OATHWEAVE_AUDIENCE for chat sign-in and the export', async () => {
    stubIdentity();
    const server = await createTestServer({ ...oathweave, OATHWEAVE_AUDIENCE: 'chattermost@srv-a' });
    expect((await read(server, await serviceToken(['chattermost:audit:read']))).status).toBe(401);
    expect((await read(server, await serviceToken(['chattermost:audit:read'], { audience: 'chattermost@srv-a' }))).status).toBe(200);
  });

  it('checks chat sign-in tokens against OATHWEAVE_AUDIENCE, chattermost by default', async () => {
    stubIdentity();
    const identity = (audience?: string) =>
      createChatIdentity(
        loadEnv({
          enforceFileMode: false,
          overrides: {
            NODE_ENV: 'test',
            ENABLE_DEV_DEFAULTS: 'true',
            SERVER_URL: 'https://chat.example.test',
            ...oathweave,
            OATHWEAVE_AUDIENCE: audience,
            OATHWEAVE_CHAT_IDENTITIES_JSON: JSON.stringify([{ issuer: ISSUER, subject: 'fake-subject', localUserId: 'local-user' }])
          }
        })
      );
    const user = (audience: string) =>
      sign({ actorType: 'USER', sessionId: 'fake-session', clientId: 'hivexui-chattermost', roles: ['SUPER_ADMIN'],
        permissions: ['chattermost:session'], ...(audience === 'chattermost@srv-a' ? { hive_installation: 'srv-a' } : {}) }, { audience, subject: 'fake-subject' });
    await expect(must(identity()).authenticate(await user('chattermost'))).resolves.toMatchObject({ localUserId: 'local-user' });
    await expect(must(identity()).authenticate(await user('chattermost@srv-a'))).rejects.toThrow();
    await expect(must(identity('chattermost@srv-a')).authenticate(await user('chattermost@srv-a'))).resolves.toMatchObject({ localUserId: 'local-user' });
    await expect(must(identity('chattermost@srv-a')).authenticate(await user('chattermost'))).rejects.toThrow();
  });

  it('accepts service tokens from a listed native issuer only', async () => {
    stubIdentity();
    const native = await serviceToken(['chattermost:audit:read'], { issuer: 'hive-iam' });
    expect((await read(await createTestServer(oathweave), native)).status).toBe(401);
    expect((await read(await createTestServer({ ...oathweave, OATHWEAVE_NATIVE_ISSUERS: 'hive-iam' }), native)).status).toBe(200);
  });

  it('exports security actions oldest first with redacted details and no content', async () => {
    stubIdentity();
    const server = await createTestServer(oathweave);
    const token = await serviceToken(['chattermost:audit:read']);
    const admin = await login(server);
    const channelId = await firstChannelId(server.app, admin);
    await sendJson(server, admin, '/api/v4/posts', { channel_id: channelId, message: 'secret plans for the launch' });
    const failed = await server.app.request('/api/v4/users/login', {
      method: 'POST',
      headers: server.baseHeaders,
      body: JSON.stringify({ login_id: 'nobody-here', password: 'typed-password-123' })
    });
    expect(failed.status).toBe(400);
    await server.services.auditLog.record({
      actorUserId: null,
      action: 'admin.config_changed',
      metadata: { keys: ['ServiceSettings'], password: 'never-export', message: 'never-export', request_sha256: 'never-export' }
    });

    const body = await page(server, token);
    const actions = body.data.map((record) => record.action);
    expect(actions).toContain('session.login');
    expect(actions).toContain('session.login_failed');
    expect(actions).not.toContain('post.created');
    expect(JSON.stringify(body)).not.toMatch(/secret plans|never-export|typed-password|nobody-here/u);
    const ids = body.data.map((record) => Number(record.id.split(':').at(-1)));
    expect(ids).toEqual([...ids].sort((left, right) => left - right));
    expect(body.data.every((record) => record.product === 'chattermost' && record.id.startsWith('chattermost:audit:'))).toBe(true);

    const login_ = must(body.data.find((record) => record.action === 'session.login'), 'session.login');
    expect(login_.actor).toMatchObject({ type: 'user', displayName: 'admin' });
    expect(login_.target).toEqual({ type: 'session' });
    const refused = must(body.data.find((record) => record.action === 'session.login_failed'), 'session.login_failed');
    expect(refused).toMatchObject({ outcome: 'failure', actor: { type: 'user', id: 'unknown' }, details: { reason: 'not_found_or_disabled' } });
    const config = must(body.data.find((record) => record.action === 'admin.config_changed'), 'admin.config_changed');
    expect(config).toMatchObject({ actor: { type: 'system', id: 'chattermost' }, details: { keys: 'ServiceSettings' } });
    expect(Object.keys(config.details)).toEqual(['keys']);
  });

  it('pages with an opaque cursor and reports null once caught up', async () => {
    stubIdentity();
    const server = await createTestServer(oathweave);
    const token = await serviceToken(['chattermost:audit:read']);
    for (let index = 0; index < 3; index += 1) {
      await server.services.auditLog.record({ actorUserId: null, action: 'admin.setting_changed', targetId: 'privacy' });
      await server.services.auditLog.record({ actorUserId: null, action: 'reaction.added' });
    }
    const all = await page(server, token);
    const first = await page(server, token, '?limit=2');
    expect(first.data.map((record) => record.id)).toEqual(all.data.slice(0, 2).map((record) => record.id));
    expect(first.nextCursor).toMatch(/^[A-Za-z0-9_-]+$/u);
    const rest = await page(server, token, `?limit=200&after=${first.nextCursor}`);
    expect(rest.data.map((record) => record.id)).toEqual(all.data.slice(2).map((record) => record.id));
    const done = await page(server, token, `?after=${rest.nextCursor}`);
    expect(done).toEqual({ data: [], nextCursor: null });
    for (const query of ['?limit=0', '?limit=-1', '?limit=abc', '?after=not-a-cursor', '?after=eyJpIjoiYSJ9']) {
      expect((await read(server, token, query)).status, query).toBe(400);
    }
    // A limit above 200 is held to 200, as every suite export does.
    expect((await page(server, token, '?limit=5000')).data).toHaveLength(all.data.length);
  });

  it('audits channel and team permission changes and exports them', async () => {
    stubIdentity();
    const server = await createTestServer(oathweave);
    const token = await serviceToken(['chattermost:audit:read']);
    const admin = await login(server);
    const member = await inviteMember(server, admin, 'carol');
    const teams = (await (await server.app.request('/api/v4/users/me/teams', { headers: { authorization: `Bearer ${admin}` } })).json()) as { id: string }[];
    const teamId = must(teams[0], 'team').id;
    const created = await sendJson(server, admin, '/api/v4/channels', { team_id: teamId, name: 'private-ops', display_name: 'Private ops', type: 'P' });
    expect(created.status).toBe(201);
    const channel = (await created.json()) as { id: string };
    expect((await sendJson(server, admin, `/api/v4/channels/${channel.id}/members`, { user_id: member.id })).status).toBe(200);
    expect((await server.app.request(`/api/v4/channels/${channel.id}/members/${member.id}`, { method: 'DELETE', headers: { authorization: `Bearer ${admin}` } })).status).toBe(200);
    expect((await sendJson(server, admin, `/api/v4/teams/${teamId}/members/${member.id}/roles`, { roles: 'team_user team_admin' }, 'PUT')).status).toBe(200);
    expect((await sendJson(server, admin, `/api/v4/channels/${channel.id}/agent-policy`, { mode: 'mention_only' }, 'PUT')).status).toBe(200);

    const records = (await page(server, token)).data;
    const added = records.find((record) => record.action === 'channel.member_added' && record.target?.id === member.id);
    expect(added).toMatchObject({ target: { type: 'user', id: member.id }, details: { channel_id: channel.id, channel_type: 'P', roles: 'channel_user' } });
    expect(records.find((record) => record.action === 'channel.member_removed')).toMatchObject({ target: { id: member.id }, details: { channel_id: channel.id } });
    expect(records.find((record) => record.action === 'team.member_roles_changed')).toMatchObject({
      target: { type: 'user', id: member.id },
      details: { team_id: teamId, roles: 'team_user team_admin' }
    });
    expect(records.find((record) => record.action === 'channel.agent_policy_changed')).toMatchObject({ target: { type: 'channel', id: channel.id }, details: { keys: 'mode' } });
  });

  it('accepts a collector token from a clock up to 30 seconds ahead', async () => {
    stubIdentity();
    const server = await createTestServer(oathweave);
    expect((await read(server, await serviceToken(['chattermost:audit:read'], { skewSeconds: 10 }))).status).toBe(200);
    expect((await read(server, await serviceToken(['chattermost:audit:read'], { skewSeconds: 120 }))).status).toBe(401);
  });

  it('audits team membership, private channel creation and channel deletion', async () => {
    stubIdentity();
    const server = await createTestServer(oathweave);
    const token = await serviceToken(['chattermost:audit:read']);
    const admin = await login(server);
    const member = await inviteMember(server, admin, 'dave');
    const teams = (await (await server.app.request('/api/v4/users/me/teams', { headers: { authorization: `Bearer ${admin}` } })).json()) as { id: string }[];
    const teamId = must(teams[0], 'team').id;
    expect((await server.app.request(`/api/v4/teams/${teamId}/members/${member.id}`, { method: 'DELETE', headers: { authorization: `Bearer ${admin}` } })).status).toBe(200);
    expect((await sendJson(server, admin, `/api/v4/teams/${teamId}/members`, { user_id: member.id })).status).toBe(200);
    const created = (await (await sendJson(server, admin, '/api/v4/channels', { team_id: teamId, name: 'incident-room', display_name: 'Incident room', type: 'P' })).json()) as { id: string };
    const open = (await (await sendJson(server, admin, '/api/v4/channels', { team_id: teamId, name: 'open-room', display_name: 'Open room', type: 'O' })).json()) as { id: string };
    expect((await server.app.request(`/api/v4/channels/${created.id}`, { method: 'DELETE', headers: { authorization: `Bearer ${admin}` } })).status).toBe(200);

    const records = (await page(server, token)).data;
    expect(records.find((record) => record.action === 'team.member_removed')).toMatchObject({ target: { type: 'user', id: member.id }, details: { team_id: teamId } });
    expect(records.find((record) => record.action === 'team.member_added' && record.target?.id === member.id)).toMatchObject({ details: { team_id: teamId } });
    expect(records.filter((record) => record.action === 'channel.created').map((record) => record.target?.id)).toEqual([created.id]);
    expect(records.find((record) => record.action === 'channel.deleted')).toMatchObject({ target: { type: 'channel', id: created.id }, details: { channel_type: 'P', team_id: teamId } });
    expect(records.some((record) => record.target?.id === open.id)).toBe(false);
  });

  it('keeps security entries apart from chat activity, so chat cannot push them out', async () => {
    stubIdentity();
    const server = await createTestServer(oathweave);
    const token = await serviceToken(['chattermost:audit:read']);
    await server.services.auditLog.record({ actorUserId: null, action: 'admin.config_changed', metadata: { keys: ['A'] } });
    for (let index = 0; index < AUDIT_LOG_RETENTION + 50; index += 1) await server.services.auditLog.record({ actorUserId: null, action: 'reaction.added' });
    const records = (await page(server, token)).data;
    expect(records.map((record) => record.action)).toContain('admin.config_changed');
    // Everything that reads the newest 2,000 entries reads what it read before.
    expect(server.services.auditLog.list(5000).filter((entry) => entry.action === 'reaction.added')).toHaveLength(AUDIT_LOG_RETENTION);
    expect(server.services.auditLog.list(2000).every((entry) => entry.action === 'reaction.added')).toBe(true);
  });

  it('refuses a cursor older than the security entries kept with 410, and one ahead of the newest with 400', async () => {
    stubIdentity();
    const server = await createTestServer(oathweave);
    const token = await serviceToken(['chattermost:audit:read']);
    for (let index = 0; index < 4; index += 1) await server.services.auditLog.record({ actorUserId: null, action: 'admin.setting_changed', targetId: 'privacy' });
    const sequence = server.store.read((state) => state.auditSequence);
    await server.store.write((state) => { state.auditExportFloor = sequence - 2; });
    const expired = await read(server, token, `?after=${encodeAuditCursor({ id: sequence - 3 })}`);
    expect(expired.status).toBe(410);
    const body = (await expired.json()) as { code: string; earliest_available_cursor: string };
    expect(body.code).toBe('CURSOR_EXPIRED');
    expect(body.earliest_available_cursor).toBe(encodeAuditCursor({ id: sequence - 2 }));
    expect((await page(server, token, `?after=${body.earliest_available_cursor}`)).data).toHaveLength(2);
    expect((await read(server, token, `?after=${encodeAuditCursor({ id: sequence + 1 })}`)).status).toBe(400);
    expect((await page(server, token, `?after=${encodeAuditCursor({ id: sequence })}`))).toEqual({ data: [], nextCursor: null });
  });

  it('leaves content activity out of the export', () => {
    for (const action of ['post.created', 'post.edited', 'post.deleted', 'reaction.added', 'file.uploaded', 'custom_emoji.created', 'push.notification_queued'])
      expect(isExportedAction(action), action).toBe(false);
    for (const action of ['login.success', 'token.creation', 'bot.token_regenerated', 'webhook.outgoing.created', 'admin.user.deactivated', 'invite.revoked'])
      expect(isExportedAction(action), action).toBe(true);
  });
});

describe('OATHWEAVE_AUDIENCE', () => {
  const env = (value?: string) =>
    loadEnv({ enforceFileMode: false, overrides: { NODE_ENV: 'test', ENABLE_DEV_DEFAULTS: 'true', SERVER_URL: 'http://localhost:8065', OATHWEAVE_AUDIENCE: value } });

  it('defaults to chattermost when unset or blank', () => {
    expect(env().OATHWEAVE_AUDIENCE).toBe('chattermost');
    expect(env('').OATHWEAVE_AUDIENCE).toBe('chattermost');
    expect(env('  ').OATHWEAVE_AUDIENCE).toBe('chattermost');
  });

  it('accepts only the ChatterMost or per-server ChatterMost audience', () => {
    expect(env('chattermost').OATHWEAVE_AUDIENCE).toBe('chattermost');
    expect(env('chattermost@srv-a').OATHWEAVE_AUDIENCE).toBe('chattermost@srv-a');
    for (const value of ['hivemem', 'hivemem@srv-a', 'chattermost hivemem', 'https://chat.example.test', 'Chattermost', 'chattermost@', 'chattermost@srv--a', 'chattermost,hivemem'])
      expect(() => env(value), value).toThrow();
  });
});

describe('audit retention', () => {
  const entry = (sequence: number, action: string): AuditLogRecord =>
    ({ id: `entry-${String(sequence)}`, exportSequence: sequence, createAt: sequence, actorUserId: null, action, targetId: null, ip: null, metadata: {} });

  it('keeps the newest security and other entries apart and raises the floor past dropped security entries', () => {
    const total = 2 * (SECURITY_AUDIT_RETENTION + 30);
    // Newest first: odd sequences are security entries, even ones chat activity.
    const all = Array.from({ length: total }, (_, index) => entry(total - index, (total - index) % 2 ? 'login.success' : 'post.created'));
    const state = { auditExportFloor: 0, auditLogs: all } as unknown as StoreState;
    trimAuditLog(state);
    const security = state.auditLogs.filter((record) => record.action === 'login.success');
    const others = state.auditLogs.filter((record) => record.action === 'post.created');
    expect(security).toHaveLength(SECURITY_AUDIT_RETENTION);
    expect(others).toHaveLength(AUDIT_LOG_RETENTION);
    const droppedSecurity = all.filter((record) => record.action === 'login.success').slice(SECURITY_AUDIT_RETENTION);
    expect(state.auditExportFloor).toBe(Math.max(...droppedSecurity.map((record) => record.exportSequence)));
    expect(state.auditExportFloor).toBeLessThan(Math.min(...security.map((record) => record.exportSequence)));
    const sequences = state.auditLogs.map((record) => record.exportSequence);
    expect(sequences).toEqual([...sequences].sort((left, right) => right - left));
  });

  it('counts everything before the oldest kept entry as gone for a state from before the floor', () => {
    expect(legacyAuditExportFloor([entry(9, 'post.created'), entry(5, 'login.success')], 9)).toBe(4);
    expect(legacyAuditExportFloor([entry(1, 'login.success')], 1)).toBe(0);
    expect(legacyAuditExportFloor([], 0)).toBe(0);
    expect(legacyAuditExportFloor([], 12)).toBe(12);
  });
});
