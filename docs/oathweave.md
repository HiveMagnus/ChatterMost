# Oathweave sign-in for HiveXUI

The optional suite integration exchanges an audience-restricted Oathweave resource
token for a native ChatterMost browser session. Existing Mattermost-compatible
password, bot and personal-token clients keep their existing protocols.

Configure `OATHWEAVE_ISSUER`, `OATHWEAVE_JWKS_URL` and
`OATHWEAVE_USERINFO_URL` with verified HTTPS endpoints. Private CAs can be supplied
through Node's normal `NODE_EXTRA_CA_CERTS` trust configuration. Never disable TLS
verification. In Oathweave, the browser client needs audience `chattermost` and an
explicit `chattermost:session` permission.

`OATHWEAVE_AUDIENCE` sets the one audience ChatterMost accepts on Oathweave tokens,
for chat sign-in and for the audit export below. Unset or blank means `chattermost`,
so existing installations change nothing. A suite v4 Agent server sets
`chattermost@<serverId>`, the audience Oathweave issues for that server. Any other
form (another product, several audiences, spaces, upper case, a URL) stops the start.

`OATHWEAVE_CHAT_IDENTITIES_JSON` is a private installation-owned array of
`{issuer, subject, localUserId}` entries. Standalone and Suite 3 require an explicit
mapping to an existing active, non-bot user. On a linked Agent server, a verified
Ops user whose token names this server can create a local chat account on first
sign-in. An existing mapping keeps roles, memberships, posts and ownership attached
to that local ID. Provisioned users start with standard chat permissions.

HiveXUI calls `POST /api/v4/auth/oathweave/session` with the resource bearer and
an Origin matching `SERVER_URL`. The response sets the native secure HttpOnly
cookie and returns the user plus `expires_at`; it does not return a native token.
The session expires within fifteen minutes and never outlives the resource token.
The resource credential is encrypted with an installation-specific, purpose-bound
key derived from `COOKIE_SECRET`; only ciphertext enters RuntimeState.

HTTP authentication and bound WebSocket traffic revalidate the credential against
Oathweave. Disabled users, revoked local sessions, removed mappings, expired
tokens and unavailable identity verification fail closed. Browser file downloads
use the same native cookie. WebSocket URLs never carry credentials. Native
authentication challenges cannot bypass bound-session checks.

Token verification uses the suite's shared verifier from
`@hivemagnus/hive-common`, configured with ChatterMost's established rules: user
tokens only, RS256, the exact `OATHWEAVE_AUDIENCE` (`chattermost` by default), no clock tolerance, a required
`roles` array, an exact `chattermost:session` permission (no wildcards) and an
online userinfo check on every validation, without a session cache. The JWKS and
userinfo reads are retried up to three times within about half a second after a
network failure or a 408, 429 or 5xx response. The key set is read with a 256 KiB
limit and must be a key set. Any refusal, including an identity provider that
stays unreachable or answers with something else, remains a Mattermost-shaped 401.

Keep the identity mappings, cookie secret and RuntimeState together in private
backups. Revoke all bound sessions before downgrading to a runtime that predates
this integration: older binaries do not enforce the new identity binding. The
suite migration and downgrade adapters must prove this boundary before release.

Set `OATHWEAVE_BROWSER_ORIGINS_JSON` to an explicit array of HTTPS UI origins
when HiveXUI has a different origin from the existing `SERVER_URL`. The same
allowlist protects session exchange, cookie mutations and WebSocket upgrades.
Native Mattermost URLs and clients retain their existing `SERVER_URL`; unlisted
origins remain denied. No wildcard or origin-with-path entry is accepted.

For a fresh empty account store, an installer may set `ADMIN_INITIAL_ID` to an
explicit 26-character lowercase alphanumeric product ID before first startup.
Use that exact local ID in the reviewed issuer/subject link. Repeated startup
requires the same ID for the configured administrator and preserves its password.
A changed ID or an existing store without the matching administrator fails closed;
this option never renames, combines or adopts existing accounts. Existing
installations leave it unset and retain their reviewed account mappings.

Native backend TLS is optional. Set both `TLS_CERT_PATH` and `TLS_KEY_PATH` to
regular files when the API is reached across hosts or through a separate container
edge. Keep the key owner-only. The TLS listener also serves the existing native
WebSocket upgrade path. `BIND_HOST` controls its local bind address;
`TLS_PROBE_SERVER_NAME` names the certificate for verified container probes and
defaults to `localhost`. Set `TLS_PROBE_CA_PATH` to the issuing authority bundle when the server certificate is CA-signed; its default is the server certificate for self-signed TLS. Trust the certificate chain using
`NODE_EXTRA_CA_CERTS` or the calling product's explicit CA configuration. The
container probes use the configured port, verified HTTPS and WSS, and native
login credentials. Existing standalone HTTP behind an HTTPS edge remains the
default when both TLS references are unset.

## Standalone native browser sign-in

A standalone ChatterMost website or desktop web view can use **Continue with
Oathweave**. This is an optional OpenID Connect authorization-code flow through
a separate [HiveXUI authorization portal](https://github.com/HiveMagnus/HiveXUI).
Mobile bearer sessions, password sign-in, bots and personal tokens continue to
work independently. A linked Agent server continues to use the Ops sign-in flow.

1. Configure the verified HTTPS issuer, JWKS, userinfo and identity links above.
   Use the exact Oathweave issuer and subject and the existing active user's
   26-character local ID. Each local ID may appear only once when native SSO
   is enabled. Resolve collisions before starting. Never link by matching email,
   display name, password or invite. This flow does not provision accounts.
2. Add a dedicated public client policy to the existing Oathweave
   `IAM_BROWSER_CLIENT_POLICIES` object. Preserve other entries and activate
   the configuration before registration. The policy sets the maximum access.
   Each person still needs `chattermost:session` on their Oathweave account.

   ```json
   {
     "hivexui-native-chat": {
       "audience": "chattermost",
       "permissions": ["chattermost:session"]
     }
   }
   ```

3. Register the same name through Oathweave's authorized clients API. The
   first-start suite bootstrap only accepts console callbacks. Standalone
   chat has its own HTTPS origin and callback. Never reuse the console client.
   Use an authorized operator account with `iam:clients:write`. This example
   requests explicit user consent and uses a public client with S256 PKCE.
   Chat requests the OpenID scopes `openid profile`. The example separates the
   direct Oathweave API at `iam.example.test` from the HiveXUI portal at
   `identity.example.test`.
   Replace the example origins and use a protected mode-0600 file containing
   the operator's short-lived Authorization header. Keep the credential out
   of shell history and arguments. Remove that temporary file after use.

   ```sh
   curl --fail --silent --show-error --write-out '\nHTTP %{http_code}\n' \
     --header "@${OATHWEAVE_HEADER_FILE:?supply a protected header file}" \
     --header 'Content-Type: application/json' --data-binary @- \
     https://iam.example.test/api/v1/clients <<'JSON'
   {
     "name": "hivexui-native-chat",
     "clientType": "public",
     "firstParty": false,
     "grantTypes": ["authorization_code"],
     "redirectUris": ["https://chat.example.test/api/v4/auth/oathweave/callback"]
   }
   JSON
   ```

   Check for HTTP 201 and `client.id` equal to `hivexui-native-chat`. If the
   name exists or the ID differs, stop and review the policy and registration.
   Never overwrite an unrelated client. Use the trusted issuer's own URL for
   the token exchange. No client secret belongs in the browser.
4. Set all three options in the protected ChatterMost environment. Leaving all
   unset disables the feature. An incomplete configuration fails at startup.

```dotenv
OATHWEAVE_NATIVE_CLIENT_ID=hivexui-native-chat
OATHWEAVE_NATIVE_AUTHORIZATION_URL=https://identity.example.test/auth/authorize
OATHWEAVE_NATIVE_TOKEN_URL=https://iam.example.test/api/v1/oauth/token
```

Verify in two isolated browser sessions. Sign in with a password in one.
In the other, decline the permission request and confirm that chat returns to
login. Start again, review `chattermost:session` and approve. Confirm the local
user ID with `GET /api/v4/users/me`. Ending the Oathweave session must make
that request fail with 401 while the password session continues working.
Repeat with an unmapped test identity to verify that matching email alone is
refused.

The login form checks `GET /api/v4/sso/providers` and starts an attempt with a
same-origin `POST /api/v4/auth/oathweave/start`. The server holds the S256 PKCE
verifier and nonce for at most five minutes. A separate Secure HttpOnly cookie
binds the browser. The callback consumes that attempt once and checks state,
issuer, signature, client, nonce, subject, session and access-token hash. Reuse,
refusal or an unavailable identity service returns to login. Restarting the
service cancels pending sign-ins. Exclude callback query strings from proxy
logs, analytics and traces. Never record the authorization code or cookies.

The validated access token goes through the existing account link and encrypted
session checks. Only an HttpOnly session cookie is issued. **Log out** ends
the local chat session. To sign out of Oathweave as well, end the issuer
session. To revoke access, remove the link, revoke sessions or disable the
account. Disable discovery by removing the three settings and restarting.
Revoke already issued sessions separately. Check password recovery before
altering identity configuration.

## Suite health and request IDs

`GET /health/live` and `GET /health/ready` serve the suite health format
(`service: "chattermost"`, no version). Liveness answers whenever the process
can. Readiness runs a `store` check and answers 503 `not_ready` when a failed
write has put persistence on hold or, with Postgres, the database does not
answer; the image's container health check calls it. Preflight mode allows both
alongside `/api/v4/system/ping`, which remains the Mattermost-compatible probe
for native clients and always answers while the process runs. Every response carries a freshly
generated UUID in `X-Request-Id`. Because ChatterMost is internet-facing, inbound
`x-request-id`, `x-hive-request-id`, `x-correlation-id` and `traceparent` headers
are ignored, so callers cannot choose request IDs. The same ID appears in
Mattermost error bodies (`request_id`) and request error logs.

## Hive administrator provisioning

The running server can create a new native administrator for an explicitly reviewed
Oathweave identity. This is installation maintenance, separate from browser roles
and installing the identity link. It never infers account ownership from an email,
username or IAM administrator role.

Set a separately generated 64-character lowercase hexadecimal
`HIVE_ADMIN_PROVISIONING_SECRET` in the protected server environment. Never reuse a
cookie, token, bot or native administrator credential. The routes are absent when
it is unset. Native TLS must be configured. The installer calls verified HTTPS on
localhost from inside the existing container, with the secret only in the
`x-hive-admin-provisioning-secret` header. Only the actual loopback socket peer is
accepted; forwarded addresses establish no authority. Origin, Referer, forwarding, cookie and
Authorization headers are refused. Keep this endpoint outside browser routing;
never disable TLS verification or put the secret in arguments or transcripts.

- `POST /internal/hive/admin-accounts/OPERATION_UUID` accepts exactly
  `{version:1, issuer, subject, user_id, username, email}`. `issuer` must exactly
  match the configured HTTPS Oathweave issuer; `subject` is the existing human ID
  resolved and approved by the owning installer. `user_id` is a new preallocated
  26-character lowercase alphanumeric native ID. Usernames retain their exact lowercase value, including leading `_` or `-`; email
  addresses are normalized to lowercase. The role is fixed to
  `system_admin system_user`, active and non-bot. The installer revalidates the
  exact IAM identity immediately before calling the product.
- `GET /internal/hive/admin-accounts/OPERATION_UUID` reads the retained result.
  Both return `{schema:1,operation_id,user_id,issuer,subject,username,email,role,
  status:"committed",request_sha256,created_at}` with no credentials. Current
  account drift or deactivation is refused rather than repaired.

The account, default supervised-team public memberships, audit outbox event and
permanent receipt commit in one existing serialized store mutation. POST returns success only after that durable audit outbox event is published. GET is observational: it can return the committed account receipt even when a prior POST failed only during audit publication; that proves account ownership and durable audit intent, not external audit delivery. Repeating the exact POST publishes any retained audit event without creating another account or duplicate audit event. The native
password is generated randomly, hashed and discarded; it is never returned or
retained in recoverable form. No existing users, sessions or messages are replaced.

Persist the operation UUID, account ID and exact request before the POST. An
unchanged repeat returns the same account; different inputs, an existing account
ID/username/email, a previously linked identity or another operation owning the
identity are refused. On a lost reply, read or repeat only that exact operation.
Never choose another ID, reset a password or reactivate an account. Receipts
survive backup/restore and audit compaction; older stores load an empty receipt
collection without a SQL migration.

After creation, Hive separately installs the explicitly approved
`{issuer,subject,localUserId}` entry in `OATHWEAVE_CHAT_IDENTITIES_JSON`, preserving
all other links, and recreates the server with its protected environment. It never
substitutes another person's account or signs in on their behalf. Use this running
server boundary: opening a second writable RuntimeState store can lose concurrent
messages. See also [deployment configuration](deployment.md#optional-hive-administrator-provisioning).

## Suite audit export

`GET /api/v1/audit/export?after=<cursor>&limit=<n>` serves ChatterMost's
security-relevant audit entries as HiveAuditRecord v1 pages for Cindertrace's
collector, the same contract HiveMem, HiveSkills, ArdentStudio, Embermend and
Proser serve. Only Oathweave service tokens are accepted: the configured
`OATHWEAVE_AUDIENCE`, the exact permission `chattermost:audit:read` (no
wildcards), signed by `OATHWEAVE_ISSUER` or, for service tokens only, by an
issuer listed in `OATHWEAVE_NATIVE_ISSUERS`. A missing or invalid token is a
`401`, a token without the permission a `403`, and without Oathweave configured
every caller gets `401`. Service tokens get the shared verifier's 30-second clock
tolerance, because they come from Oathweave on another machine. In Oathweave, register the collector's machine client
(`cindertrace-audit-chattermost`) with ChatterMost's audience and that
permission.

Pages are oldest first, `limit` 1 to 200 (default 100; a larger value is held
to 200). `nextCursor` is opaque; pass it back as `after`. It is null only on an
empty page, once caught up. Record IDs are `chattermost:audit:<sequence>`.

Exported entries are kept apart from chat activity: the newest 10,000 of them,
beside the newest 2,000 other audit entries, so a busy chat cannot push sign-ins
or administration out while the collector cannot reach ChatterMost. The newest
2,000 entries of all are always kept, so `/api/v4/logs` and the older exporter
read what they read before. A cursor older than the exported entries still kept
gets `410` with `code: "CURSOR_EXPIRED"` and `earliest_available_cursor`, never a
page that silently skips them; record the loss before resuming from that cursor.
A cursor past the newest entry (a store restored from an older backup) gets `400`.

What is exported: sign-ins (`session.login`, `session.login_failed`,
`session.logout`) with the client address, session revocation, password
changes, personal access token creation, account and bot creation, bot token
regeneration and removal, account deactivation, export and erasure,
configuration and privacy settings, supervision policy and moderator
decisions, agent registry changes, invitations, incoming and outgoing webhook
changes, channel retention and agent policy, members added to or removed from
a channel by someone else or in a private channel, team members added or removed
by a person, team role changes, private channel creation, channel deletion,
archive imports and refused slash commands (ChatterMost has no custom slash
commands: every attempt to register one is refused and recorded). Posts, reactions, files, emoji, profile
images, push notifications and retention sweeps are not exported. Records
carry IDs and a short list of metadata keys only: never message text, file
names, the name typed at a refused sign-in, passwords, tokens or request
digests.

The older `/api/v4/security/events` exporter with
`SECURITY_FUSION_SERVICE_TOKEN_HASH` is unchanged.
