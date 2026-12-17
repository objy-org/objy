# OBJY DB HTTP API

<p align="center"><strong>Dynamic objects. One public API.</strong></p>

Public HTTP reference. The [JavaScript client](https://github.com/objy-org/objy-client) exposes these operations in Node and browsers.

[Start here](#start-here) | [JavaScript client](https://github.com/objy-org/objy-client) | [OBJY DB](README.md)

## Start Here

Examples use `{URL}` for the server base URL. Send requests to any node; the database routes them to the owning shard.

Creation/meta changes use fixed administrative primaries; deletion/topology use the first shard's primary. If unavailable, administration returns `503` or forwarding timeout `504`, without failover. Ordinary writes can use surviving replicas in the default `cluster.writeMode: "multiwriter"`. With `"primary"`, every object write routes to the first peer of its shard; its failure returns `503`/`504` without replica fallback. Single, bulk, NDJSON, and files share this rule. Reads still use replicas unless requesting a [CAS version](#conditional-writes-cas). [Write mode](DB.md#write-mode) changes neither WAL acknowledgement nor asynchronous replication. [Live resharding](DB.md#availability-and-resharding) keeps CRUD running during copying, with a short handover barrier that can return `503`. Schema changes wait until migration completes.

```text
database
  collection
    object _id=...
```

| Placeholder | Meaning |
| --- | --- |
| `{URL}` | Public node or gateway URL, without a trailing slash. |
| `{db}` | Database namespace. |
| `{collection}` | Collection inside the database. |
| `{_id}` | Caller-provided or generated object id. |

Most routes require a bearer token:

```http
Authorization: Bearer <accessToken>
Content-Type: application/json
```

Quick path:

```text
POST /api/_global/users/auth       -> access token
POST /api/{db}/{collection}/object -> stored object
POST /api/{db}/{collection}/search -> result array
```

Objects need no shared schema. `PUT` replaces, `PATCH` applies `$set`/`$unset`, and `DELETE` replicates deletion. Queries, search, and aggregation return plain arrays. Each endpoint below includes a request and response.

Replication is asynchronous and whole-object last-write-wins. Successive writes reaching different replicas are not guaranteed to execute in client order; a lagging replica can report an object missing or skip its update. An interrupted request may already have written data. Internal forwarding does not replay ambiguous mutations on another replica.

## Endpoint Map

| Area | Routes |
| --- | --- |
| [Authentication](#authentication) | Login and renew against any auth-enabled collection. |
| [Databases](#databases) | List, create, bootstrap an administrator, and delete. |
| [Collections](#collections) | List, create, delete, and manage collection metadata. |
| [Objects](#objects) | Single and bulk create, read, replace, patch, and delete. |
| [Imports](#streamed-bulk-writes) | Bounded NDJSON insert, replace, patch, and delete. |
| [Permissions](#permissions) | Collection grants and object-level authorization rules. |
| [Files](#file-handling) | Object-backed multipart upload, replacement, download, and deletion. |
| [Search](#query) | Filters, sorting, paging, aggregation, vectors, and references. |
| [Operations](#health-and-cluster-status) | Health and authenticated public cluster status. |

## Authentication

Any collection can contain users. First boot creates `admin` in `_global/users` and prints its password once; `OBJYDB_ADMIN_PASSWORD` can supply it instead.

Top-level passwords are hashed on write. With authentication enabled, public object responses and login/renewal `user` objects omit each database object's top-level `password`, including expanded reference targets. Nested application fields such as `settings.password` remain ordinary data. Stored data and token permissions are unchanged. Tokens are scoped to the database and collection used for authentication.

Password inputs are plaintext, even if hash-like, limited to 1024 UTF-8 bytes. Hashing uses salted PBKDF2-HMAC-SHA256 (600,000 iterations); login durably upgrades weaker hashes. Work is asynchronous and bounded; overload returns `503` / `Retry-After`.

Public login attempts are throttled before password verification: by default, 30 per IP and 10 per database/collection/username in independent 60-second windows starting with the first attempt. Successful attempts count too. Exceeding either budget returns `429` with `Retry-After`; rejected attempts do not extend the window. Login JSON bodies are limited to 16 KiB, or the smaller configured server limit. Existing success responses and token renewal are unchanged.

Limits apply per ingress node, reset on restart, and do not persist or replicate counters. Authenticated cluster forwarding is counted only at ingress. See [login protection configuration](DB.md#login-protection), including trusted proxies and shared-IP considerations.

Access tokens remain valid until expiry, even after account deletion or permission changes. Renewal reloads the current user and permissions; it fails if the account is missing or its `tokenVersion` changed.

### Login

**Request**

```http
POST {URL}/api/_global/users/auth
Content-Type: application/json

{
  "username": "admin",
  "password": "<initial-password>"
}
```

**Response**

```json
{
  "user": { "_id": "admin", "username": "admin", "role": "admin" },
  "accessToken": "...",
  "refreshToken": "...",
  "expiresIn": 3600,
  "expires_in": 3600
}
```

### Renew Token

**Request**

```http
POST {URL}/api/_global/users/renew
Content-Type: application/json

{
  "refreshToken": "..."
}
```

**Response**

```json
{
  "user": { "_id": "admin", "username": "admin", "role": "admin" },
  "accessToken": "...",
  "refreshToken": "...",
  "expiresIn": 3600,
  "expires_in": 3600
}
```

Refresh tokens must be renewed against the same database and collection that issued them.

<details>
<summary><strong>Safe renewal and replay</strong></summary>

Only `401` with `code: "ACCESS_TOKEN_EXPIRED"` and `operationStarted: false` permits renewal and one replay. Never replay if `operationStarted` or `writeMayHaveSucceeded` is true; other auth/permission errors are not expiry signals.

</details>

## Databases

### List Databases

**Request**

```http
GET {URL}/api/databases
Authorization: Bearer <accessToken>
```

**Response**

```json
{
  "databases": ["_global", "{db}"]
}
```

### Create Database

**Request**

```http
POST {URL}/api/databases
Authorization: Bearer <accessToken>
Content-Type: application/json

{
  "name": "{db}",
  "meta": { "owner": "team-a" }
}
```

**Response**

```json
{
  "name": "{db}",
  "created": true,
  "meta": { "owner": "team-a" }
}
```

### Create Database With First Admin User

**Request**

```http
POST {URL}/api/databases
Authorization: Bearer <accessToken>
Content-Type: application/json

{
  "name": "{db}",
  "adminUser": {
    "collection": "users",
    "username": "owner",
    "password": "secret"
  }
}
```

**Response**

```json
{
  "name": "{db}",
  "created": true,
  "meta": {},
  "adminUser": {
    "collection": "users",
    "user": {
      "_id": "mHzQzLE6k9P9s6b2",
      "username": "owner",
      "admin": true
    }
  }
}
```

If `adminUser.collection` is omitted, `users` is used. The users collection receives a `username` index.

### Delete Database

`DELETE /api/databases/{db}`

Requires a global admin token. Removes metadata, objects, persisted snapshots/journals, and associated file blobs. `_global` cannot be deleted.

Database/collection deletion blocks writes, meta changes, and recreation with `409`. `204` means all configured peers drained the context and shared cleanup finished. On unavailable peers or cleanup failure, `503` leaves deletion pending: retry DELETE on any node. Timeouts never reopen it. Other contexts remain writable, except children of a deleting database. Recreation is allowed after completion. Clusters require shared S3; standalone deletion can be memory-only.

Shared state needs strongly consistent S3 GET/PUT/LIST/DELETE, not ETags. Preserve each node's WAL directory, `publication-clock.json`, and secrets; run one process per identity. Stop the cluster and upgrade together: older servers/tools may not understand publication records. See [recovery and operations](DB.md#persistence-and-recovery).

A DELETE sent after explicit recreation is a new operation against the recreated context, not a retry of its previous deletion.

**Request**

```http
DELETE {URL}/api/databases/{db}
Authorization: Bearer <accessToken>
```

**Response**

```http
HTTP/1.1 204 No Content
```

## Collections

A collection holds dynamic objects and in-memory meta, persisted separately when enabled. Meta also accepts application keys.

These built-in keys change runtime behavior:

| Key | Purpose |
| --- | --- |
| `indexes` | Field indexes for equality filters, candidate narrowing, grouped values, and sorting. |
| `columns` | RID-addressed typed values for compact storage and numeric aggregation. |
| `tiering` | Compressed-memory offloading for selected cold object fields. |
| `structure` | Conditional virtual values applied only to returned objects. |
| `templates` | Query ordinary objects as read defaults, optionally for selected target objects. |
| `hooks` | Names and activation settings for server-registered object middleware. |

```json
{
  "indexes": ["status", "tenantId"],
  "columns": ["score"],
  "tiering": {
    "mode": "compressedMemory",
    "keep": ["name", "status", "tenantId"],
    "minBytes": 4096
  },
  "structure": [
    {
      "condition": { "type": "asset" },
      "apply": { "status": "managed" }
    }
  ],
  "hooks": {
    "enabled": true,
    "use": ["timestamps", "audit"]
  }
}
```

Indexes accelerate supported filters/sorts. Columns store numbers/booleans in typed arrays, strings as dictionary codes, and unsupported values in overflow. They support ordinary/grouped `$sum`, `$avg`, `$min`, `$max`, and `$count`; returned objects stay unchanged.

Tiering accepts `keep` or `offload`, never both. `"offload": ["history", "rawPayload"]` compresses those paths; indexed/column fields stay hot. Unindexed compressed-field queries require hydration.

Structure conditions inspect physical fields; `{}` matches all. Later matching defaults override earlier ones; physical values win. Identity, file, vector, and auth fields cannot be virtual.

Virtual defaults appear only in reads, never filters, sorts, paging membership, aggregates, indexes, columns, or durable/replicated data. Unsetting an override reveals its fallback. Structure changes apply on the next read without rewriting data or rebuilding state.

Hooks reference server-registered code. `use` selects registered operations; optional per-operation arrays target `create`, `read`, `update`, or `delete`. `enabled: false` bypasses hooks.

Index, column, and tiering changes schedule bounded background work; responses accept settings, not completed conversion. Reads/writes remain available. Hook changes only invalidate the cached plan.

Removing columns moves values back into objects before release. Migration preserves reads but costs time and temporary memory. Compression preserves arrays, including nested array paths. See [meta concepts](DB.md#collection-meta).

#### Object Templates

Store templates as ordinary objects in any collection in the same database. Bind them separately from `structure`:

**Request**

```http
POST {URL}/api/{db}/templates/object

{ "_id": "asset-base", "kind": "asset", "currency": "EUR", "settings": { "managed": true } }
```

**Example Response** `201`

```json
{ "_id": "asset-base", "kind": "asset", "currency": "EUR", "settings": { "managed": true } }
```

**Request**

```http
PUT {URL}/api/{db}/{collection}/meta

{
  "templates": [
    {
      "when": { "type": "asset" },
      "merge": {
        "collection": "templates",
        "query": { "kind": "asset", "$sort": { "_id": "asc" } }
      }
    }
  ]
}
```

**Example Response** `200`

```json
{
  "indexes": [],
  "columns": [],
  "templates": [{
    "when": { "type": "asset" },
    "merge": {
      "collection": "templates",
      "query": { "kind": "asset", "$sort": { "_id": "asc" } }
    }
  }]
}
```

`when` selects physical target objects; omitted or `{}` matches all. `merge.collection` names the source collection in the same database. `merge.query` is required (`{}` selects all) and uses the normal query engine, including indexes, sorting and explicit paging. It must return objects, not aggregates. Without explicit paging, all matches are consumed within the operation budget, not just the first page. Source objects are read without their own defaults, hooks, or expanded references.

Rules run in array order; template objects follow query order (default `_id`). Later defaults win, then inline `structure`, then physical values. Explicit `null`, arrays, and scalar parent values remain untouched. Source `_id`, `_score`, and reserved identity/auth/file/vector fields are not inherited. Template payloads have no special wrapper.

Only returned object views change, including CRUD object responses and expanded references. Virtual fields remain non-queryable. No template defaults are persisted or indexed. Sources require normal read permission, are fetched once per distinct query per request when needed, and are not cached across requests. Primary mode reads sources from their writers; multiwriter mode retains replica consistency, not a cross-shard snapshot.

Missing sources fail with `503`, missing source read permission with `403`; configured bulk object/byte budgets also bound template loading and added defaults (`413`). Full create/update responses preflight template dependencies before writing. This is not a transaction: concurrent changes or a later response failure do not roll back committed writes. Minimal bulk and NDJSON writes, counts and aggregates do not load templates. Existing partial-bulk semantics are unchanged. Each matching remote source adds a query round trip; keep templates and their selected result sets small.

### List Collections

**Request**

```http
GET {URL}/api/{db}/collections
Authorization: Bearer <accessToken>
```

**Response**

```json
{
  "database": "{db}",
  "collections": ["{collection}", "users"]
}
```

### Create Collection

**Request**

```http
POST {URL}/api/{db}/collections
Authorization: Bearer <accessToken>
Content-Type: application/json

{
  "name": "{collection}",
  "indexes": ["status", "tenantId"],
  "columns": ["score"],
  "structure": [
    {
      "condition": { "type": "asset" },
      "apply": { "status": "managed" }
    }
  ],
  "hooks": {
    "enabled": true,
    "use": ["timestamps", "audit"]
  },
  "tiering": {
    "mode": "compressedMemory",
    "keep": ["name", "status", "tenantId"],
    "minBytes": 4096
  }
}
```

**Response**

```json
{
  "name": "{collection}",
  "created": true,
  "meta": {
    "indexes": ["status", "tenantId"],
    "columns": ["score"],
    "hooks": {
      "enabled": true,
      "use": ["timestamps", "audit"]
    },
    "tiering": {
      "mode": "compressedMemory",
      "keep": ["name", "status", "tenantId"],
      "minBytes": 4096
    }
  }
}
```

You may also send `{ "name": "{collection}", "meta": { ... } }`.

### Read Collection Meta

**Request**

```http
GET {URL}/api/{db}/{collection}/meta
Authorization: Bearer <accessToken>
```

**Response**

```json
{
  "indexes": ["status", "tenantId"],
  "columns": ["score"],
  "hooks": {
    "enabled": true,
    "use": ["timestamps", "audit"]
  },
  "tiering": {
    "mode": "compressedMemory",
    "keep": ["name", "status", "tenantId"],
    "minBytes": 4096
  }
}
```

### Replace Collection Meta

**Request**

```http
PUT {URL}/api/{db}/{collection}/meta
Authorization: Bearer <accessToken>
Content-Type: application/json

{
  "indexes": ["status", "tenantId"],
  "columns": ["score"],
  "hooks": {
    "enabled": true,
    "use": ["timestamps", "audit"]
  },
  "tiering": {
    "mode": "compressedMemory",
    "keep": ["name", "status", "tenantId"],
    "minBytes": 4096
  }
}
```

**Response**

```json
{
  "indexes": ["status", "tenantId"],
  "columns": ["score"],
  "hooks": {
    "enabled": true,
    "use": ["timestamps", "audit"]
  },
  "tiering": {
    "mode": "compressedMemory",
    "keep": ["name", "status", "tenantId"],
    "minBytes": 4096
  }
}
```

### Delete Collection

Uses the same [coordinated deletion lifecycle](#delete-database) as databases. Until completion, object writes, metadata edits, and recreating this collection return `409`. A failed DELETE is safe to retry.

**Request**

```http
DELETE {URL}/api/{db}/collections/{collection}
Authorization: Bearer <accessToken>
```

**Response**

```http
HTTP/1.1 204 No Content
```

## Objects

Objects accept strings, numbers, booleans, arrays, nested objects, and `null` in any shape. Omitted `_id` values become 16-character URL-safe IDs. Single/bulk operations share the base route. With vector handling enabled, the configured vector field (default `_vec`) is extracted into separate storage and is not part of ordinary object reads.

### Insert One

**Request**

```http
POST {URL}/api/{db}/{collection}/object
Authorization: Bearer <accessToken>
Content-Type: application/json

{
  "_id": "object-1",
  "status": "active",
  "score": 42,
  "tags": ["new", "paid"]
}
```

**Response**

```json
{
  "_id": "object-1",
  "status": "active",
  "score": 42,
  "tags": ["new", "paid"]
}
```

### Get One

**Request**

```http
GET {URL}/api/{db}/{collection}/object/object-1
Authorization: Bearer <accessToken>
```

**Response**

```json
{
  "_id": "object-1",
  "status": "active",
  "score": 42
}
```

### Replace One

`PUT /api/{db}/{collection}/object/{_id}`

Full replacement; the URL ID is authoritative.

**Request**

```http
PUT {URL}/api/{db}/{collection}/object/object-1
Authorization: Bearer <accessToken>
Content-Type: application/json

{
  "status": "archived",
  "score": 11
}
```

**Response**

```json
{
  "_id": "object-1",
  "status": "archived",
  "score": 11
}
```

### Patch One

`PATCH /api/{db}/{collection}/object/{_id}`

Use `$set` / `$unset` for dot-path changes/removals. `_id` is immutable.

Numeric segments address array elements (`items.0.score`); unsetting an element leaves `null`, without shifting. Updates/meta field paths reject `__proto__`, `prototype`, and `constructor`.

**Request**

```http
PATCH {URL}/api/{db}/{collection}/object/object-1
Authorization: Bearer <accessToken>
Content-Type: application/json

{
  "$set": {
    "score": 12,
    "profile.city": "Hamburg"
  },
  "$unset": ["legacyFlag"]
}
```

**Response**

```json
{
  "_id": "object-1",
  "status": "archived",
  "score": 12,
  "profile": {
    "city": "Hamburg"
  }
}
```

### Delete One

**Request**

```http
DELETE {URL}/api/{db}/{collection}/object/object-1
Authorization: Bearer <accessToken>
```

**Response**

```http
HTTP/1.1 204 No Content
```

### Conditional Writes (CAS)

Optional compare-and-set prevents a stale edit from overwriting a newer object. Requires `cluster.writeMode: "primary"` on every node. Existing URLs, bodies, response shapes and requests without CAS headers are unchanged. Any API node can handle the request; CAS reads and writes route to the shard's fixed writer.

**Request a version**

```http
GET {URL}/api/{db}/{collection}/object/object-1
Authorization: Bearer <accessToken>
X-ObjyDB-CAS: 1
```

**Response**

```http
HTTP/1.1 200 OK
X-ObjyDB-Version: <opaque-version>
Cache-Control: no-store
Content-Type: application/json

{"_id":"object-1","status":"active","score":42}
```

**Write only if that version still matches**

```http
PATCH {URL}/api/{db}/{collection}/object/object-1
Authorization: Bearer <accessToken>
Content-Type: application/json
X-ObjyDB-If-Version: <opaque-version>

{"$set":{"score":43}}
```

**Response**

```http
HTTP/1.1 200 OK
X-ObjyDB-Version: <new-opaque-version>
Cache-Control: no-store
Content-Type: application/json

{"_id":"object-1","status":"active","score":43}
```

The same condition header works on single-object `PUT` (including multipart file replacement) and `DELETE`. Successful deletion still returns `204` without a new version. A mismatch or missing target returns `412` with the usual `{ "error": "..." }` error format; no object mutation is committed. Read again before deciding whether to retry. Invalid headers, CAS in `multiwriter` mode, and CAS on bulk, NDJSON, query, blob or schema routes return `400` before those operations begin.

Tokens belong to the physical source object, including its reference links, not expanded reference targets, virtual structure defaults or hook-rendered output. Changes to a referenced object do not invalidate the source version. Tokens expire across writer-process restarts, topology changes or database/collection recreation. They are opaque, not timestamps, and are not HTTP cache ETags.

The comparison and mutation share one synchronous commit step after hashing/backpressure waits. Normal writes still work without conditions and can overwrite an earlier CAS write. CAS adds neither transactions nor stronger crash durability: existing WAL acknowledgement and asynchronous replication remain unchanged. Trusted plugin side effects are not rolled back. Deploy matching CAS-capable code and write mode across the cluster before use.

## Bulk Objects

Batches are split by object shard internally. Duplicate ids inside one bulk request are rejected.

### Insert Many

**Request**

```http
POST {URL}/api/{db}/{collection}/object
Authorization: Bearer <accessToken>
Content-Type: application/json

[
  { "_id": "object-1", "status": "active", "score": 42 },
  { "_id": "object-2", "status": "archived", "score": 10 }
]
```

**Response**

```json
{
  "inserted": 2,
  "items": [
    { "_id": "object-1", "status": "active", "score": 42 },
    { "_id": "object-2", "status": "archived", "score": 10 }
  ]
}
```

### Insert Many With Minimal Response

**Request**

```http
POST {URL}/api/{db}/{collection}/object
Authorization: Bearer <accessToken>
Content-Type: application/json
Prefer: return=minimal

[
  { "_id": "object-1", "status": "active" },
  { "_id": "object-2", "status": "archived" }
]
```

**Response**

```json
{
  "inserted": 2
}
```

### Replace Many

**Request**

```http
PUT {URL}/api/{db}/{collection}/object
Authorization: Bearer <accessToken>
Content-Type: application/json

[
  { "_id": "object-1", "status": "active", "score": 50 },
  { "_id": "object-2", "status": "archived", "score": 12 }
]
```

**Response**

```json
{
  "replaced": 2,
  "items": [
    { "_id": "object-1", "status": "active", "score": 50 },
    { "_id": "object-2", "status": "archived", "score": 12 }
  ]
}
```

### Patch Many

**Request**

```http
PATCH {URL}/api/{db}/{collection}/object
Authorization: Bearer <accessToken>
Content-Type: application/json

[
  { "_id": "object-1", "$set": { "score": 51 }, "$unset": ["legacyFlag"] },
  { "_id": "object-2", "$set": { "score": 13 } }
]
```

**Response**

```json
{
  "updated": 2,
  "skipped": [],
  "items": [
    { "_id": "object-1", "status": "active", "score": 51 },
    { "_id": "object-2", "status": "archived", "score": 13 }
  ]
}
```

### Delete Many

**Request**

```http
DELETE {URL}/api/{db}/{collection}/object
Authorization: Bearer <accessToken>
Content-Type: application/json

{
  "ids": ["object-1", "object-2"]
}
```

**Response**

```json
{
  "deleted": 2,
  "ids": ["object-1", "object-2"],
  "skipped": []
}
```

The delete body may also be a plain array of ids.

### Streamed Bulk Writes

NDJSON sends one JSON value per line instead of a giant array. Bounded batches use the ordinary bulk storage, routing, replication, durability, permissions, and indexes.

Streamed writes require minimal responses:

```http
Content-Type: application/x-ndjson
Prefer: return=minimal
```

Earlier batches stay committed after failure. Use stable IDs for retries; inserts may omit `_id`, but minimal responses do not return generated IDs.

Persistence pressure pauses unapplied batches using flush notifications, also for ordinary writes and replication. `imports.persistenceWaitMs` defaults to 60000 ms; timeout, storage failure, or full waiting capacity returns `503` / `Retry-After`. Disconnect cancels unapplied waits. Allow for client/proxy timeouts; acknowledgement policy is unchanged.

#### Stream Insert

**Request**

```http
POST {URL}/api/{db}/{collection}/object
Authorization: Bearer <accessToken>
Content-Type: application/x-ndjson
Prefer: return=minimal

{"_id":"object-1","status":"active","score":42}
{"_id":"object-2","status":"archived","score":10}
{"_id":"object-3","status":"generated","score":3}
```

**Response**

```json
{
  "inserted": 3
}
```

#### Stream Replace

**Request**

```http
PUT {URL}/api/{db}/{collection}/object
Authorization: Bearer <accessToken>
Content-Type: application/x-ndjson
Prefer: return=minimal

{"_id":"object-1","status":"active","score":50}
{"_id":"object-2","status":"archived","score":12}
```

**Response**

```json
{
  "replaced": 2
}
```

#### Stream Patch

**Request**

```http
PATCH {URL}/api/{db}/{collection}/object
Authorization: Bearer <accessToken>
Content-Type: application/x-ndjson
Prefer: return=minimal

{"_id":"object-1","$set":{"score":51},"$unset":["legacyFlag"]}
{"_id":"object-2","$set":{"score":13}}
{"_id":"missing","$set":{"score":99}}
```

**Response**

```json
{
  "updated": 2,
  "skipped": 1
}
```

#### Stream Delete

**Request**

```http
DELETE {URL}/api/{db}/{collection}/object
Authorization: Bearer <accessToken>
Content-Type: application/x-ndjson
Prefer: return=minimal

{"_id":"object-1"}
{"_id":"object-2"}
{"_id":"missing"}
```

**Response**

```json
{
  "deleted": 2,
  "skipped": 1
}
```


## Permissions

Database users stay within their login database; global users can address others. Context/meta administration requires `admin: true` or `role: "admin"`; database creation/deletion and `/api/config` require a global admin.

`_global` is publicly read-only after bootstrap, including objects, meta, and context changes, even for global admins.

Collection grants provide broad read or write access by collection name:

```json
{
  "_id": "editor",
  "username": "editor",
  "password": "secret",
  "collectionPermissions": {
    "read": ["articles", "media"],
    "write": ["articles"]
  }
}
```

`read` allows reads/queries; `write` grants create/update/delete, not read. Updating an existing object also requires read access, from a collection grant or a matching read rule. Write-only access still permits creation and deletion. Create users at `POST /api/{db}/users/object`; permission changes require login or renewal.

Object-level rules combine a query with `c`, `r`, `u`, and `d` permissions:

```json
{
  "_id": "editor",
  "username": "editor",
  "password": "secret",
  "permissions": [
    {
      "name": "own articles",
      "query": { "ownerId": "editor" },
      "perm": "crud"
    }
  ]
}
```

Read rules merge into queries. PUT/PATCH of an existing object requires `r` on the stored object and `u` on both stored and resulting values; `u` alone is not sufficient. PUT creating a missing object requires `c`, as does POST. Non-admins without matching rules or grants are denied.

Write responses include only readable objects. If an allowed write produces an unreadable object, a single request returns a count-only acknowledgement: `{"inserted": 1}` (POST), `{"replaced": 1}` (PUT), or `{"updated": 1}` (PATCH), with the usual success status. Bulk `items` omit unreadable objects; counts still report all successful writes. Read permission on the resulting object is not required to commit the write.

Account security is separate from ordinary collection-write access, in every collection:

- Only a database admin (for that database) or global admin may assign or change an account's `admin`, `role`, `permissions`, `collectionPermissions`, or `tokenVersion`.
- Users may change their own credentials with read and update access, or delete their account with delete access. Other accounts' credentials and deletion require an admin. Ownership matches database, collection, and `_id`, not username alone.
- Creating an unprivileged account is allowed with create permission; activating an object with existing privilege fields requires an admin. Ordinary non-account objects may still use those field names as business data.

Checks cover single, bulk, NDJSON, multipart, and hook-modified writes on the handling shard, and are rechecked after waiting for write capacity. Permission violations return `403` before that batch is written; earlier streamed batches may already have succeeded. Replication and restore do not use public-user permissions. Issued access tokens retain authority until expiry.

## File Handling

One object wraps one private S3 blob through `_file`. Blob reads use the API and the object's read permissions; keep the bucket private.

```json
{
  "_file": {
    "storage": "s3",
    "key": "objydb/files/db/{db}/collection/{collection}/object/object-1/blob/{fileId}",
    "mimeType": "application/pdf"
  }
}
```

The server derives `_file.key` from context, `_id`, and a generated file ID; do not set it yourself. Replacement writes a blob, commits its pointer, then removes the old blob best-effort. Upload one multipart file object per request; bulk uploads are unsupported.

### Create Object With File

**Request**

```http
POST {URL}/api/{db}/{collection}/object
Authorization: Bearer <accessToken>
Content-Type: multipart/form-data

part "object":
{
  "_id": "object-1",
  "name": "invoice.pdf",
  "status": "received"
}

part "file":
<binary file content>
```

**Response**

```json
{
  "_id": "object-1",
  "name": "invoice.pdf",
  "status": "received",
  "_file": {
    "storage": "s3",
    "key": "objydb/files/db/{db}/collection/{collection}/object/object-1/blob/{fileId}",
    "mimeType": "application/pdf"
  }
}
```

### Read File Blob

**Request**

```http
GET {URL}/api/{db}/{collection}/object/object-1/blob
Authorization: Bearer <accessToken>
```

**Response**

```http
HTTP/1.1 200 OK
Content-Type: application/pdf

<binary file content>
```

### Replace Object With File

`PUT /api/{db}/{collection}/object/{_id}`

`PUT` replaces the full wrapping object and stores the new file under a new server-derived blob key. No old file version is exposed by OBJY DB; old blob cleanup is best-effort after the object pointer is durable.

**Request**

```http
PUT {URL}/api/{db}/{collection}/object/object-1
Authorization: Bearer <accessToken>
Content-Type: multipart/form-data

part "object":
{
  "name": "invoice-final.pdf",
  "status": "approved"
}

part "file":
<binary file content>
```

**Response**

```json
{
  "_id": "object-1",
  "name": "invoice-final.pdf",
  "status": "approved",
  "_file": {
    "storage": "s3",
    "key": "objydb/files/db/{db}/collection/{collection}/object/object-1/blob/{fileId}",
    "mimeType": "application/pdf"
  }
}
```

### Delete File Object

`DELETE /api/{db}/{collection}/object/{_id}`

Delete the wrapping object through normal object CRUD. The object delete is durable first; blob deletion is then attempted best-effort.

**Request**

```http
DELETE {URL}/api/{db}/{collection}/object/object-1
Authorization: Bearer <accessToken>
```

**Response**

```http
HTTP/1.1 204 No Content
```

## Query

Use GET for small queries or POST `/search` for larger bodies. Object pages default/cap at 250 rows; advance with `offset` / `$skip` or `$page`.

Default sort: `_id` ascending, also the tie-breaker for explicit sorts. Ascending types: numbers, strings, booleans, arrays, objects, `null`, missing. Strings use case-sensitive UTF-16 order, not locale. Arrays compare elements; objects compare sorted keys/values. Descending reverses field order, not the ID tie-breaker.

Indexes/scans share this ordering across shards. Pages read live data, not snapshots; writes or replica lag can shift boundaries.

### GET Query

`GET /api/{db}/{collection}/object`

`q` is URL-encoded JSON. The decoded query in this example is `{"status":"active","score":{"$gte":10}}`.

**Request**

```http
GET {URL}/api/{db}/{collection}/object?q=%7B%22status%22%3A%22active%22%2C%22score%22%3A%7B%22%24gte%22%3A10%7D%7D&sortBy=score&sort=desc&limit=50&offset=0
Authorization: Bearer <accessToken>
```

**Response**

```json
[
  { "_id": "object-1", "status": "active", "score": 42 },
  { "_id": "object-9", "status": "active", "score": 31 }
]
```

### POST Search

**Request**

```http
POST {URL}/api/{db}/{collection}/search
Authorization: Bearer <accessToken>
Content-Type: application/json

{
  "status": "active",
  "$sort": { "score": -1 },
  "$page": 1,
  "$pageSize": 50,
  "$refDepth": 1
}
```

You may also use `$limit` and `$skip` in the POST body. URL `limit` / `offset` parameters take precedence when both are present. Page size is capped at `250`.

**Response**

```json
[
  { "_id": "object-1", "status": "active", "score": 42 }
]
```

### Operator Query

**Request**

```http
POST {URL}/api/{db}/{collection}/search
Authorization: Bearer <accessToken>
Content-Type: application/json

{
  "status": { "$in": ["active", "queued"] },
  "score": { "$gte": 10, "$lt": 100 },
  "tags": { "$contains": "paid" },
  "$or": [
    { "status": "active" },
    { "score": { "$gt": 1000 } }
  ]
}
```

**Response**

```json
[
  { "_id": "object-1", "status": "active", "score": 42, "tags": ["paid"] }
]
```

Also supported: `$eq`, `$equal`, `$deepEquals`, `$ne`, `$in`, `$nin`, `$regex`, `$like`, `$likeI`, `$startsWith`, `$endsWith`, `$contains`, `$elemMatch`, `$exists`, `$null`, `$type`, `$size`, `$mod`, `$between`, `$before`, `$after`, `$and`, `$or`, `$nor`, `$not`, `$all`, and `$any`.

### Query Path

Query, vector-search, and aggregation responses include the planner decision in:

```http
x-objydb-query-path: index-full
```

<details>
<summary><strong>Planner path values</strong></summary>

Read paths include `scan`, `index-full`, `index-partial`, and `ordered-index`. Vector paths are `vector-index` and `vector-filter`. Aggregate paths include `aggregate-column-summary`, `aggregate-column-scan`, `aggregate-group-index`, `aggregate-group-forward-index`, `aggregate-group-column-scan`, and `aggregate-scan`.

Permission-denied reads report `permission-denied`; reference queries add `reference-` or `aggregate-reference-`. A sharded response may contain multiple comma-separated paths when shards use different plans.

</details>

## Aggregation

Aggregation is supplied as `$aggregate` inside the query object. Supported operators are `$sum`, `$avg`, `$min`, `$max`, and `$count`.

With authentication enabled, using an object's top-level `password` as a grouping or metric input returns `403`, for administrators too. This also protects reference targets' own root passwords; returning a whole reference target containing its password is rejected, not silently changed. Nested application fields such as `settings.password` and vector fields are not blocked. Output aliases are unrestricted: `"password": { "$sum": "score" }` computes a public score sum. This applies to both query endpoints and legacy aggregates; `auth: false` disables this protection along with ordinary read redaction.

**Request**

```http
POST {URL}/api/{db}/{collection}/search
Authorization: Bearer <accessToken>
Content-Type: application/json

{
  "status": "active",
  "$aggregate": {
    "groupBy": "status",
    "fields": {
      "totalScore": { "$sum": "score" },
      "avgScore": { "$avg": "score" },
      "count": { "$count": true }
    },
    "$sort": { "totalScore": -1 },
    "$page": 1,
    "$pageSize": 20
  }
}
```

**Response**

```json
[
  { "status": "active", "totalScore": 1234, "avgScore": 38.56, "count": 32 }
]
```

## Vector Search

Supply embeddings on `_vec` (the default vector field). With vector handling enabled, vectors are extracted from the object body, stored and indexed separately, and are not reattached to ordinary reads. This is storage behavior, not response redaction; with vector handling disabled, `_vec` is ordinary object data.

### Insert Vector Object

**Request**

```http
POST {URL}/api/{db}/{collection}/object
Authorization: Bearer <accessToken>
Content-Type: application/json

{
  "_id": "doc-1",
  "title": "Hello",
  "_vec": [0.1, 0.2, 0.3]
}
```

**Response**

```json
{
  "_id": "doc-1",
  "title": "Hello"
}
```

### Search Vectors

**Request**

```http
POST {URL}/api/{db}/{collection}/search
Authorization: Bearer <accessToken>
Content-Type: application/json

{
  "$vector": {
    "vector": [0.1, 0.2, 0.3],
    "limit": 10,
    "ef": 64
  }
}
```

**Response**

```json
[
  { "_id": "doc-1", "title": "Hello", "_score": 0.98 }
]
```

If the needed vector index is still warming:

```json
{
  "error": "vector index warming",
  "indexKey": "all",
  "indexStatus": "pending"
}
```

## Live References

Reference descriptors point to another object without embedding a stored copy. `database` is optional; if omitted, the current database is used. Reads expand references by default with depth `1`; use `$refDepth: 0` to retain the descriptor only.

### Store Reference

**Request**

```http
POST {URL}/api/{db}/{collection}/object?$refDepth=0
Authorization: Bearer <accessToken>
Content-Type: application/json

{
  "_id": "post-1",
  "title": "Hello",
  "author": {
    "type": "reference",
    "collection": "users",
    "value": "user-1"
  }
}
```

**Response**

```json
{
  "_id": "post-1",
  "title": "Hello",
  "author": {
    "type": "reference",
    "collection": "users",
    "value": "user-1"
  }
}
```

### Read Expanded Reference

`GET /api/{db}/{collection}/object/{_id}`

Reads expand references by default with depth `1`.

**Request**

```http
GET {URL}/api/{db}/{collection}/object/post-1
Authorization: Bearer <accessToken>
```

**Response**

```json
{
  "_id": "post-1",
  "title": "Hello",
  "author": {
    "type": "reference",
    "collection": "users",
    "value": "user-1",
    "object": { "_id": "user-1", "username": "alice" }
  }
}
```

### Read Unexpanded Reference

**Request**

```http
GET {URL}/api/{db}/{collection}/object/post-1?$refDepth=0
Authorization: Bearer <accessToken>
```

**Response**

```json
{
  "_id": "post-1",
  "title": "Hello",
  "author": {
    "type": "reference",
    "collection": "users",
    "value": "user-1"
  }
}
```

### Query Reference Path

**Request**

```http
POST {URL}/api/{db}/{collection}/search
Authorization: Bearer <accessToken>
Content-Type: application/json

{
  "author.object.username": "alice"
}
```

**Response**

```json
[
  {
    "_id": "post-1",
    "title": "Hello",
    "author": {
      "type": "reference",
      "collection": "users",
      "value": "user-1",
      "object": { "_id": "user-1", "username": "alice" }
    }
  }
]
```

Vector search cannot currently be combined with reference object paths.

## Health and Cluster Status

### Health

The health route does not require authentication. During restore it remains available while data routes return `503` with `Retry-After: 5`.

**Request**

```http
GET {URL}/health
```

**Response**

```json
{
  "ok": true,
  "node": "node-8080",
  "restore": null
}
```

While restoring, the response also has `"restoring": true` and `restore` contains current progress.

### Public Cluster Status

`/api/config` is the compact public status endpoint for the UI and operators. It requires a global admin token. Cluster collection is cached for one second so concurrent status requests reuse the same peer fan-out.

**Request**

```http
GET {URL}/api/config
Authorization: Bearer <accessToken>
```

<details>
<summary><strong>Response example</strong></summary>

```json
{
  "ok": true,
  "generatedAt": "2026-09-18T08:41:22.000Z",
  "node": { "id": "node-8080", "url": "{URL}" },
  "rss": {
    "cluster": { "rss": 2190999552, "nodeCount": 1, "onlineNodeCount": 1 },
    "logical": { "rss": 2190999552, "nodeCount": 1, "onlineNodeCount": 1 },
    "physical": { "rss": 2190999552, "nodeCount": 1, "onlineNodeCount": 1 }
  },
  "heap": {
    "cluster": { "used": 1701040128, "total": 4294967296, "percent": 39.6 },
    "logical": { "used": 1701040128, "total": 4294967296, "percent": 39.6 },
    "physical": { "used": 1701040128, "total": 4294967296, "percent": 39.6 }
  },
  "indexes": {
    "ready": 18,
    "building": 2,
    "error": 0,
    "activeTasks": 1
  },
  "vectors": {
    "storedVectors": 4200,
    "activeIndexes": 2,
    "warmingIndexes": 0,
    "errors": 0
  },
  "compression": {
    "compressedObjects": 120000,
    "uncompressedBytes": 2899102924,
    "compressedBytes": 577136230,
    "savedPercent": 80.1
  },
  "nodes": [
    {
      "node": { "id": "node-8080", "url": "{URL}" },
      "ownedShards": ["shard-0", "shard-3"],
      "memory": { "rss": 2190999552, "heapUsed": 1701040128 },
      "replication": {
        "healthy": true,
        "lastSuccessfulSyncAt": "2026-09-18T08:41:22.000Z",
        "pendingHints": 0,
        "inflightPulls": 0,
        "error": null
      }
    }
  ],
  "shards": [
    {
      "name": "shard-0",
      "peers": [
        { "url": "{URL}", "online": true }
      ]
    }
  ]
}
```

</details>

Compact status includes topology, node health, logical/physical memory, memory guards, and index/vector/compression totals. Logical totals select one reachable replica per shard; physical totals count every process. Memory summaries above are abbreviated; live responses also include byte/MiB totals, percentages, and reachability counts.

`indexes.activeTasks` counts active cooperative index, column, and vector maintenance tasks in the node process.

`replication.healthy` means no known failure or pending/in-flight catch-up, not a replica checksum match.

Detailed request:

```http
GET {URL}/api/config?details=1
Authorization: Bearer <accessToken>
```

Details add per-collection index/vector/compression state and replication diagnostics. The UI requests them on opening cluster status. Restore progress appears only during restore.

## Responses, Errors, and Limits

OBJY DB keeps public responses close to the requested operation:

| Operation | Response shape |
| --- | --- |
| Single create, read, replace, or patch | One object. |
| Query, search, vector search, or aggregation | An array. |
| Bulk write | Count fields plus returned items unless minimal response was requested. |
| Bulk delete | `{ deleted, ids, skipped }`. |
| Successful delete | `204 No Content`. |

Errors use a JSON body containing at least `error`. Additional fields may include `code`, `operationStarted`, `writeMayHaveSucceeded`, committed import counts, restore progress, or index readiness.

Malformed request URLs or invalid percent-encoded paths return `400`, including during restore. If a response has already started when its handler fails, the connection closes instead of sending a second response.

Unexpected request-handler failures are logged to stderr during startup/restore only; malformed-request errors are not logged.

Configuration bounds JSON bodies, objects, bulk counts/bytes, file uploads, and persistence pressure. Oversized requests return `413`; restore/pressure responses may include `Retry-After`. Object page limits are listed under [Query](#query).

Regex syntax is unchanged. Regex evaluation exceeding `server.regexTimeoutMs` (default 15000 ms per synchronous local evaluation) returns `422` with `{ "error": "regex execution exceeded 15000ms", "code": "E_REGEX_TIMEOUT" }`. This bounds local regex work, not the complete distributed request or network waits. Permission checks run before local mutations; NDJSON retains already committed chunks as usual. A timeout does not mean "no matches" and must not be retried blindly.

For partial-commit behavior and retries, see [streamed writes](#streamed-bulk-writes).
