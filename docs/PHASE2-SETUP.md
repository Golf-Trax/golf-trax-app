# Phase 2 setup — Auth0 + Cosmos DB (optional account sync)

This document covers provisioning the backend that Phase 2's optional
cross-device sync depends on. It implements the decisions in
[`docs/PHASE2.md`](./PHASE2.md).

> **Sync is optional.** With none of these settings configured, GolfTrax runs
> exactly like the MVP — offline-first, local-only, no login. Everything below
> only *enables* sign-in + sync; it never becomes required to log or view
> rounds (PHASE2.md §1, §2).

## Pre-flight (do this first — PHASE2.md §11.7)

Before writing any sync code against real infrastructure, confirm:

1. **Auth0 passwordless is in-plan.** The **Passwordless: Email** (magic link)
   connection is available on the free/essentials tiers, but confirm for your
   tenant.
2. **A production email provider is configured.** Auth0's built-in dev email is
   **rate-limited and not for production**. Wire up a real provider (SendGrid,
   Mailgun, Amazon SES, etc.) under **Auth0 → Branding → Email Provider** before
   go-live, or magic-link delivery will throttle.
3. **Cost check.** Serverless Cosmos is pay-per-request and Auth0 bills by
   monthly active users (MAU). For a personal app both sit comfortably in free
   allowances, but confirm the projected MAU + RU/storage against current
   pricing so sync doesn't introduce a surprise bill.

## 1. Auth0 — dedicated GolfTrax tenant/application

GolfTrax uses a **dedicated** Auth0 application and user directory — it shares
no identities with any other product (PHASE2.md §1.3).

1. Create (or reuse) an Auth0 tenant for GolfTrax.

   > **The live issuer is the custom domain `auth.golftrax.app`.** The
   > underlying tenant is still `dev-t2f04o583lwuw2ii.us.auth0.com`
   > (auto-generated at signup) — a custom domain fronts the tenant, it does not
   > replace it. Everything in this doc that takes a "domain" wants
   > `auth.golftrax.app`, and tokens carry `iss: https://auth.golftrax.app/`
   > (trailing slash included).
   >
   > **Why a custom domain and not a renamed/new tenant.** Auth0 tenant names are
   > immutable — not changeable via the dashboard, the Management API, or the
   > CLI, and a deleted tenant's name is burned permanently. Only `friendly_name`
   > (the display name on the dashboard and Universal Login screens) is editable,
   > via `PATCH /api/v2/tenants/settings`. A custom domain keeps the same tenant,
   > so user `sub` values are unchanged and synced data stays attached to its
   > owner. A *new* tenant would issue new `sub` values and orphan every synced
   > round in Cosmos (PHASE2.md §4) — a data migration, not a rename. The Free
   > plan includes one custom domain (credit card on file required for
   > verification; not charged).
   >
   > **Cutting the domain over is a lockstep change.** `VITE_AUTH0_DOMAIN` (build
   > time) and `AUTH0_DOMAIN` (SWA app setting) must move together —
   > `api/src/auth.js` derives both the expected issuer and the JWKS URI from
   > `AUTH0_DOMAIN`, so while the two disagree every sync request 401s. The
   > workflow value only takes effect on the next deploy, so there is an
   > unavoidable brief window whichever side you change first; only sync is
   > affected, local round entry keeps working. Existing sessions must re-login
   > after the cutover because `iss` changed, but `sub` is unchanged so nothing
   > in Cosmos is orphaned.
   >
   > Sanity-check a cutover with:
   > ```bash
   > curl -s https://auth.golftrax.app/.well-known/openid-configuration
   > curl -s https://auth.golftrax.app/.well-known/jwks.json
   > ```
   > A fresh custom domain can serve a TLS handshake failure for a few minutes
   > while Auth0 provisions the certificate — retry before assuming it's broken.

2. **Applications → Create Application → Single Page Web Application.** Note the
   **Domain** and **Client ID**.
   - **Allowed Callback URLs / Logout URLs / Web Origins:** your app origin(s),
     e.g. `http://localhost:5173` for dev and your SWA hostname for prod.
3. **Authentication → Passwordless → Email:** enable the **magic link** flow.
   Enable the Email connection for the SPA application.
4. **APIs → Create API** for the backend audience, e.g. identifier
   `https://api.golftrax.app` (this string is the `AUTH0_AUDIENCE` /
   `VITE_AUTH0_AUDIENCE`; it does not have to resolve to a real URL). Signing
   algorithm **RS256**.

### Client (SPA) settings

Set these in `.env.local` for dev (see `.env.example`) and as build-time
environment variables in CI for prod. They are **public** (a passwordless SPA
has no client secret):

| Variable | Value |
| --- | --- |
| `VITE_AUTH0_DOMAIN` | the Auth0 domain (no scheme) — live value `auth.golftrax.app` |
| `VITE_AUTH0_CLIENT_ID` | the SPA application's Client ID |
| `VITE_AUTH0_AUDIENCE` | the API identifier, e.g. `https://api.golftrax.app` |

### Server (Functions) settings

The Functions backend validates tokens against Auth0's JWKS and derives the
user id from the `sub` claim (PHASE2.md §4). It deliberately does **not** use
SWA EasyAuth, keeping the backend issuer-agnostic (§1.4).

| App setting | Value |
| --- | --- |
| `AUTH0_DOMAIN` | the Auth0 domain (no scheme) — live value `auth.golftrax.app`; must match `VITE_AUTH0_DOMAIN` |
| `AUTH0_AUDIENCE` | must match `VITE_AUTH0_AUDIENCE` |

### Account deletion settings

In-app account deletion (`DELETE /api/account`) also removes the user's sign-in
from Auth0. That takes a second Auth0 application, allowed to do that one thing.
**Until all three settings below exist, deletion answers 503 and deletes
nothing**; the rest of the app is unaffected.

1. Auth0 dashboard → **Applications → Applications → Create Application**. Name
   it `GolfTrax account deletion`, choose **Machine to Machine Applications**,
   and create it.
2. When asked which API to authorize, choose **Auth0 Management API**. In the
   permission list tick **only `delete:users`**, then **Authorize**. Don't
   "select all": this secret can delete users, and should be able to do nothing
   more.
3. On the new application's **Settings** tab, copy the **Client ID** and
   **Client Secret**.
4. Find the tenant's own domain: **Applications → APIs → Auth0 Management API**.
   Its identifier is `https://<tenant domain>/api/v2/`. For the live tenant the
   domain is `dev-t2f04o583lwuw2ii.us.auth0.com`. **Do not use
   `auth.golftrax.app` here**: the Management API's audience is always the
   tenant's own domain, and asking for it under the custom domain is refused.
   `AUTH0_DOMAIN` stays on the custom domain; the two settings differ on purpose.
5. Add the three settings to the Static Web App, either in the Azure portal
   (**Static Web App → Environment variables → Production**) or with:

   ```bash
   az staticwebapp appsettings set \
     --name golftrax --resource-group golftrax-rg \
     --setting-names \
       AUTH0_MGMT_DOMAIN=dev-t2f04o583lwuw2ii.us.auth0.com \
       AUTH0_MGMT_CLIENT_ID=<client-id> \
       AUTH0_MGMT_CLIENT_SECRET=<client-secret>
   ```

   The secret belongs only there. It must never be a `VITE_*` variable, which
   would publish it in the app, and never be committed.
6. Check the two Cosmos conditions deletion relies on:

   ```bash
   # Must print -1. Otherwise the deletion marker never expires.
   az cosmosdb sql container show --account-name golftrax-cosmos \
     --resource-group golftrax-rg --database-name golftrax --name rounds \
     --query "resource.defaultTtl" -o tsv

   # Must print Session (Azure's default), BoundedStaleness or Strong. With a
   # weaker level Cosmos refuses the deletion check, and ALL sync fails.
   az cosmosdb show --name golftrax-cosmos --resource-group golftrax-rg \
     --query "consistencyPolicy.defaultConsistencyLevel" -o tsv
   ```

   **Check the second one before deploying this version**, because sync and
   profile requests depend on it whether or not anyone deletes an account.
7. Test with a throwaway account: sign in, save a round, delete the account in
   the app. Then look in Auth0 → **User Management → Users**: the user is gone.

| App setting | Value |
| --- | --- |
| `AUTH0_MGMT_DOMAIN` | the tenant's own domain (no scheme), **not** the custom domain |
| `AUTH0_MGMT_CLIENT_ID` | the Machine to Machine application's Client ID |
| `AUTH0_MGMT_CLIENT_SECRET` | its Client Secret |

**What deletion does.** In order: writes a deletion marker, deletes every synced
round (deleted ones included), deletes the profile, deletes the Auth0 user,
sets the marker to expire, then checks once more for rounds that arrived late. If
a step fails the app gets a 502 and the same request again finishes the job. If
nobody retries, the server finishes it by itself: at most once an hour per server
process, a sync or profile request from any user also completes deletions that
have sat unfinished for 15 minutes. Repeating a finished deletion answers 200 with
`alreadyDeleted: true`. A function log line starting `Account deletion`
names the failed step; it contains no user id and no secret.

**The marker.** One document per deleted account in the `rounds` container, id
`account-deletion-marker`, holding the user id it is filed under, a type, a state
and, once finished, `completedAt` (epoch seconds). While the deletion is
unfinished every sync and profile request answers 410, and the marker has no
expiry, because until the Auth0 user is gone another phone can keep renewing its
sign-in, and a marker that lapsed would let it upload the data again. That is a
deliberate choice of "the data cannot come back" over a fixed time limit; the
automatic finishing above is what keeps the unfinished state short. Once finished:

- Sign-ins from before `completedAt` still get 410, so another phone cannot
  upload the old rounds again.
- **Someone who signs up again is let in**, even if Auth0 gives them the same
  user id. Their access token was issued (`iat`) after `completedAt`, which no
  old session can achieve, since its refresh token went with the old user.
- The marker expires after 31 days: an API access token can be set to live for
  at most 30 days, plus a day for clock differences.

Each synced round and profile also stores `tokenIat`, the issue time of the
sign-in token that wrote it. That is how clean-up after a deletion tells old data
from a returning user's. It is never sent to the app.

Privacy wording should say that the account identifier and the time of deletion
are kept for 31 days after the deletion is complete, only to stop the data coming
back.

To see deletions still unfinished, run the query below. It should be empty within
hours as long as anyone is using sync. Entries that stay mean the automatic
finishing keeps failing: look for `Account deletion still unfinished` in the
function log, most likely a changed or revoked `AUTH0_MGMT_*` setting. **Don't
remove those settings while this query returns anything.**

```sql
SELECT c.userId FROM c WHERE c.type = 'account-deletion' AND c.state = 'pending'
```

**What it does not delete.** Public share cards (`/r/...`) are anonymous: the
server stores no link from a share to an account, so it cannot find them. The
app revokes the ones it holds revoke tokens for, and must do that before it
clears its local data. A link made on another device stays up unless it is
revoked from that device. Cosmos's own backups also keep deleted documents until
they age out under the account's backup policy.

**Preview environments** use the production settings, so deleting an account on
a pull request preview deletes the real one.

## 2. Cosmos DB — serverless account

Two containers, both partitioned by `/userId` (PHASE2.md §5.1):

```bash
az cosmosdb create \
  --name golftrax-cosmos --resource-group golftrax-rg \
  --capabilities EnableServerless \
  --locations regionName=eastus2

az cosmosdb sql database create \
  --account-name golftrax-cosmos --resource-group golftrax-rg \
  --name golftrax

# rounds: one doc per round, incl. tombstones (per-item TTL enabled so
# tombstones self-GC 90 days after the server accepts them — PHASE2.md §11.3).
# `pull` orders by (serverTs ASC, id ASC) for stable keyset paging, so the
# container needs a matching composite index (see rounds-index.json below).
az cosmosdb sql container create \
  --account-name golftrax-cosmos --resource-group golftrax-rg \
  --database-name golftrax --name rounds \
  --partition-key-path /userId \
  --ttl -1 \
  --idx @rounds-index.json   # TTL enabled but no default expiry; tombstones set their own ttl

# profile: one doc per user (id === userId).
az cosmosdb sql container create \
  --account-name golftrax-cosmos --resource-group golftrax-rg \
  --database-name golftrax --name profile \
  --partition-key-path /userId
```

> `--ttl -1` turns the TTL feature **on** for the container without expiring
> live documents; only tombstones carry a positive per-item `ttl`, so live
> rounds never expire while deleted ones GC after 90 days. Account deletion
> relies on it too: its marker lives in `rounds` because `profile` has no TTL.

The `rounds-index.json` referenced above keeps the default indexing and adds the
composite index `pull` needs for its `ORDER BY c.serverTs ASC, c.id ASC` (a total
order is required so keyset paging can't skip records that share a timestamp —
PHASE2.md §11.9):

```json
{
  "indexingMode": "consistent",
  "automatic": true,
  "includedPaths": [{ "path": "/*" }],
  "excludedPaths": [{ "path": "/\"_etag\"/?" }],
  "compositeIndexes": [
    [
      { "path": "/serverTs", "order": "ascending" },
      { "path": "/id", "order": "ascending" }
    ]
  ]
}
```

> `pull` paginates on **`serverTs`** — a server-stamped epoch-ms field on each
> round — rather than the Cosmos-native `_ts`. `_ts` is a *system* property, and
> composite indexes over system paths aren't reliably supported; a user-owned
> field is always indexable, and epoch-ms also gives finer resolution than
> `_ts`'s seconds. The server sets `serverTs` on every accepted write.

### Server (Functions) settings

| App setting | Value |
| --- | --- |
| `COSMOS_ENDPOINT` | e.g. `https://golftrax-cosmos.documents.azure.com:443/` |
| `COSMOS_KEY` | a primary key from **Keys** (or use managed identity later) |
| `COSMOS_DATABASE` | `golftrax` (defaults to `golftrax` if unset) |

Fetch the endpoint/key:

```bash
az cosmosdb show --name golftrax-cosmos --resource-group golftrax-rg \
  --query "documentEndpoint" -o tsv
az cosmosdb keys list --name golftrax-cosmos --resource-group golftrax-rg \
  --query "primaryMasterKey" -o tsv
```

## 3. Apply the app settings

```bash
az staticwebapp appsettings set \
  --name golftrax --resource-group golftrax-rg \
  --setting-names \
    AUTH0_DOMAIN=auth.golftrax.app \
    AUTH0_AUDIENCE=https://api.golftrax.app \
    COSMOS_ENDPOINT=https://golftrax-cosmos.documents.azure.com:443/ \
    COSMOS_KEY=<primary-key> \
    COSMOS_DATABASE=golftrax
```

The three `AUTH0_MGMT_*` settings are covered under
[Account deletion settings](#account-deletion-settings).

For local proxy-mode dev, copy the same values into
`api/local.settings.json` (see `api/local.settings.json.example`).

## 4. Verify the auth path (slice 2a)

With the settings in place and an access token from the SPA:

```bash
# 401 without a token:
curl -i https://<host>/api/profile

# 200 with a valid token; body is { "profile": null } until first PUT:
curl -i -H "Authorization: Bearer $TOKEN" https://<host>/api/profile

# Upsert a display name (server stamps version/serverUpdatedAt):
curl -i -X PUT -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"name":"Matt"}' https://<host>/api/profile
```

A successful round-trip exercises token issuance → JWKS validation → a per-user
Cosmos read/write end to end, before any round-sync logic exists.
