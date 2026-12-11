/**
 * GATEWAY — Phase 3A CONTRACTS (the security contract, not the security).
 * ===========================================================================
 *
 * This file defines the wire shapes, names, scopes, TTLs and documented rules
 * for the future Gateway / Local Data Agent (I1 Mode-B, per-source raw access).
 * It is the same "define the seam now, build the system later" move the codebase
 * already makes for S2–S5 in `seams.ts`: those interfaces have only a Postgres
 * implementation today; these have NO implementation at all yet.
 *
 * READ THIS FIRST — WHAT THESE TYPES ARE, AND WHAT THEY ARE NOT.
 *
 * The Phase-3A types/contracts are SECURITY CONTRACTS, not implementations of
 * the security mechanisms. A shape that names a field does not enforce the rule
 * that field exists to serve. Concretely:
 *
 *   - token types do NOT by themselves make tokens non-replayable;
 *   - nonce types do NOT by themselves enforce single-use;
 *   - Origin constants do NOT by themselves enforce Origin validation;
 *   - device public-key types do NOT by themselves establish device identity;
 *   - audit metadata types do NOT by themselves guarantee audit safety;
 *   - filesystem path types do NOT by themselves enforce path containment.
 *
 * Every enforcement mechanism (the loopback listener that checks Origin, the
 * Azure store that marks a nonce consumed, the agent that canonicalises a path
 * and refuses one outside an allowed root, the crypto that proves device
 * identity) belongs to a LATER phase (3B onward). Nothing here runs. Nothing
 * here reads a customer value. Nothing here opens a port, a socket, a file, or a
 * database. There is no connector implementation, no endpoint, no listener.
 *
 * The raw-data boundary these contracts exist to protect (unchanged from I1):
 *
 *     Customer data source
 *            ↓
 *     Local Agent process memory          ← transient
 *            ↓  (direct localhost, NEVER via Azure)
 *     Authorized browser memory / UI      ← transient
 *            ↓
 *     cleared → gone
 *
 *   Central Azure / central PostgreSQL / logs : NO RAW CUSTOMER VALUES, EVER.
 *   Central audit                             : METADATA ONLY.
 *
 * Types only — no business logic (see CLAUDE.md, and every other file in
 * `shared/src`). Guarded by backend/src/modules/gateway/*.spec.ts.
 */

import type { DataSourceKind } from './datasource';

// ===========================================================================
// §1  Control plane vs data plane — the load-bearing separation
// ===========================================================================
//
// CONTROL PLANE  (Agent → outbound HTTPS → Azure):
//   enrollment, device identity, heartbeat, authorization, pairing/session
//   negotiation, revocation, configuration metadata, audit metadata.
//   Carries METADATA ONLY. Never a customer value.
//
// DATA PLANE  (Browser → localhost 127.0.0.1 → Local Agent → customer data):
//   discover/search/read/metadata of the customer's own source.
//   Raw values may transit this plane transiently. They MUST NOT be routed
//   through Azure — the browser and the agent are on the same machine.
//
// These are enumerated as documentation constants so the split is greppable and
// so a future reviewer can point at "which plane is this?" for any operation.

export const GATEWAY_PLANES = ['control', 'data'] as const;
export type GatewayPlane = (typeof GATEWAY_PLANES)[number];

// ===========================================================================
// §2  Localhost transport + Origin security (V1 decision: HTTP on 127.0.0.1)
// ===========================================================================

/**
 * The agent's data-plane listener binds ONLY to loopback. Never 0.0.0.0, never
 * a LAN IP, never a public IP. 127.0.0.1 is not routable off-host, so no inbound
 * firewall exposure exists — the browser reaching it is a same-machine call.
 *
 * (This constant DOCUMENTS the binding decision. It does not perform the bind —
 * that is the agent, a later phase.)
 */
export const GATEWAY_LOOPBACK_HOST = '127.0.0.1' as const;

/**
 * V1 uses plain HTTP on loopback (see the Phase-3A design doc). TLS/mTLS on the
 * loopback hop is documented there as a FUTURE hardening option, deliberately
 * out of scope for 3A. This constant records the selected transport for V1.
 */
export const GATEWAY_V1_TRANSPORT = 'http-loopback' as const;

/**
 * The EXACT origins the future agent will accept on a data-plane request. Two
 * controls exist together and both are required (documented, not enforced here):
 *
 *   1. Origin allowlist (this list) — a malicious website's fetch to the agent
 *      carries its own Origin, which is not on this list, so it is rejected. A
 *      page cannot forge the Origin header (browsers forbid it to script).
 *   2. A custom, non-simple auth header (GATEWAY_AUTH_HEADER) — its presence
 *      forces a CORS preflight, so a cross-site "simple request" cannot reach the
 *      agent's real handler at all without the browser first checking CORS.
 *
 * MUST be exact strings. No '*', no substring match, no loose hostname match —
 * the gateway-contract guard test fails the build if a wildcard appears here.
 * (Placeholder dev/staging/prod origins; the real deployment origins are wired
 * when the agent is built.)
 */
export const GATEWAY_ALLOWED_ORIGINS = [
  'http://localhost:3000',
  'https://app.dpdp-shield.example',
] as const;
export type GatewayAllowedOrigin = (typeof GATEWAY_ALLOWED_ORIGINS)[number];

/**
 * The custom request header the browser must send on every data-plane call. A
 * non-simple header by definition, so it triggers CORS preflight (see above).
 * Naming it here does NOT validate it — the agent validates it (later phase).
 */
export const GATEWAY_AUTH_HEADER = 'x-dpdp-gateway-session' as const;

// ===========================================================================
// §3  Device identity (contract only — no keypair is generated here)
// ===========================================================================

export const GATEWAY_DEVICE_STATUSES = ['active', 'revoked'] as const;
export type GatewayDeviceStatus = (typeof GATEWAY_DEVICE_STATUSES)[number];

export const GATEWAY_AGENT_PLATFORMS = ['windows', 'linux'] as const;
export type GatewayAgentPlatform = (typeof GATEWAY_AGENT_PLATFORMS)[number];

/**
 * What the DEVICE sends Azure at enrollment. The device generates an asymmetric
 * keypair locally; ONLY the public key and identifying metadata are sent. The
 * PRIVATE KEY is never modeled server-side — there is deliberately no field for
 * it anywhere in this file, because it must never leave the device, never reach
 * Azure, never reach the browser, and never be logged. (Contract; the actual key
 * generation, storage and proof happen in a later phase.)
 */
export interface DeviceEnrollmentRequest {
  /** Stable device id, generated on the device. */
  deviceId: string;
  /** PEM/DER-encoded PUBLIC key only. Never the private key. */
  publicKey: string;
  /** Which tenant this device is being bound to (single tenant per device). */
  tenantId: string;
  platform: GatewayAgentPlatform;
  agentVersion: string;
  /** Human-friendly label, e.g. "Finance workstation". Non-secret. */
  displayName: string;
}

/** Azure's stored view of an enrolled device — public identity + status only. */
export interface DeviceIdentity {
  deviceId: string;
  tenantId: string;
  publicKey: string;
  status: GatewayDeviceStatus;
  platform: GatewayAgentPlatform;
  agentVersion: string;
  displayName: string;
  enrolledAt: string;
  lastHeartbeatAt: string | null;
}

// ===========================================================================
// §4  Pairing nonce (contract only — single-use is enforced later, not here)
// ===========================================================================

/** How long a freshly-issued pairing nonce is valid. Short by design. */
export const GATEWAY_PAIRING_NONCE_TTL_SECONDS = 60 as const;

/**
 * The record Azure holds for a pairing nonce it issued. The `nonce` value itself
 * is an OPAQUE random string (no customer data, no meaning encoded in it). The
 * binding fields scope it to exactly one {tenant, user, source, device}. It is
 * meant to be redeemed once; `consumedAt` records when it was.
 *
 * IMPORTANT: this TYPE does not enforce single-use. The enforcement is Azure
 * atomically setting `consumedAt` and refusing a second redemption, in a later
 * phase. The type only gives that mechanism a shape to write into.
 */
export interface PairingNonceRecord {
  /** Opaque random value. Never encodes tenant/user/source or any customer data. */
  nonce: string;
  tenantId: string;
  userId: string;
  sourceId: string;
  deviceId: string;
  issuedAt: string;
  expiresAt: string;
  /** Set when the nonce is redeemed. Null while still unused. */
  consumedAt: string | null;
}

// ===========================================================================
// §5  Session token (contract only — opaque, scoped; non-replay enforced later)
// ===========================================================================

export const GATEWAY_SESSION_TTL_SECONDS = 900 as const;

export const GATEWAY_SESSION_STATUSES = ['active', 'expired', 'revoked'] as const;
export type GatewaySessionStatus = (typeof GATEWAY_SESSION_STATUSES)[number];

/**
 * A browser↔agent session, scoped to a single pairing. The `token` is an OPAQUE
 * random string — customer information is NEVER encoded into it (no Aadhaar, PAN,
 * name, email, or any value). It is:
 *   - tenant-scoped, user-scoped, source-scoped, device-scoped,
 *   - short-lived (GATEWAY_SESSION_TTL_SECONDS),
 *   - revocable (status → 'revoked'),
 *   - tied to exactly one pairing (pairingNonce),
 * and, in the enforcing phases: never persisted to disk, never in localStorage,
 * never in a cookie set by the agent, never in logs.
 *
 * This type gives those rules a home; it does not implement them. Non-replay,
 * revocation checks, and expiry checks are done by Azure + the agent later.
 */
export interface GatewaySession {
  /** Opaque random token. No customer data, ever. */
  token: string;
  tenantId: string;
  userId: string;
  sourceId: string;
  deviceId: string;
  /** The single pairing nonce this session was established from. */
  pairingNonce: string;
  issuedAt: string;
  expiresAt: string;
  status: GatewaySessionStatus;
}

// ===========================================================================
// §6  Control-plane API contract (Agent → Azure). RECOMMENDED ROUTE NAMES ONLY.
// ===========================================================================
//
// These are the eventual control-plane operations. They are enumerated as
// string constants — NOT Nest routes. Phase 3A creates NO endpoints; a later
// phase implements a subset behind the existing API conventions (TenantGuard /
// @Roles / @Audited). Auth/authz/TTL/replay/binding are documented per op.

export const GATEWAY_CONTROL_ROUTES = {
  /** Device redeems a one-time enrollment code → receives its device binding.
   *  Auth: enrollment code (short-lived, single-use). Binds: tenant + device. */
  enroll: '/gateway/enroll',
  /** Agent checks in: liveness, version, config pull. Auth: device credential.
   *  Binds: device (→ its tenant). Replay: heartbeats are idempotent. */
  heartbeat: '/gateway/heartbeat',
  /** Agent redeems a pairing nonce presented by the browser. Auth: device
   *  credential. Binds: nonce ↔ {tenant,user,source,device}. Replay: nonce is
   *  single-use (enforced by Azure, later). TTL: GATEWAY_PAIRING_NONCE_TTL. */
  pairRedeem: '/gateway/pair/redeem',
  /** Agent refreshes a session before expiry. Auth: device credential + active
   *  session. Binds: session. TTL: GATEWAY_SESSION_TTL. */
  sessionRefresh: '/gateway/session/refresh',
  /** Agent de-enrolls itself (clean uninstall). Auth: device credential. */
  deenroll: '/gateway/deenroll',
  /** Staff revoke a device from the platform. Auth: @Roles(MANAGE). Binds:
   *  device. Effect: Azure stops issuing sessions; agent shuts its listener. */
  revoke: '/gateway/revoke',
  /**
   * The agent registers a folder its OWN administrator authorized locally, and
   * receives the DPDP record ids for it — so nobody copies an id by hand.
   * Auth: device credential. Binds: tenant + device from the VERIFIED token,
   * never from the body. Carries a display LABEL and the permission only —
   * never a filesystem path (I1: the path stays on the Gateway). Idempotent:
   * the same label from the same device reuses the same records.
   */
  authorizeFolder: '/gateway/folders',
  /** The reverse direction: which of the folder records this Gateway holds
   *  have been revoked centrally (see GatewayFolderRevocations). */
  folderRevocations: '/gateway/folders/revocations',
} as const;
export type GatewayControlRoute =
  (typeof GATEWAY_CONTROL_ROUTES)[keyof typeof GATEWAY_CONTROL_ROUTES];

/**
 * What an administrator allowed DPDP to do with one folder on the Gateway
 * computer. Read and write stay SEPARATE permissions end to end — 'both' is
 * two explicit grants on one folder, never one implying the other.
 */
export const GATEWAY_FOLDER_ACCESS = ['read', 'write', 'both'] as const;
export type GatewayFolderAccess = (typeof GATEWAY_FOLDER_ACCESS)[number];

/** The agent's request: a human label for the folder + the permission. There
 *  is deliberately NO tenantId, deviceId, path, or record id in this shape —
 *  the server derives identity from the device token and generates the ids. */
export interface GatewayAuthorizeFolderRequest {
  label: string;
  access: GatewayFolderAccess;
}

/** The ids the agent stores locally so the data/storage planes can serve this
 *  folder. `sourceId` is present iff reading was granted, `storageRootId` iff
 *  writing was. */
export interface GatewayAuthorizeFolderResponse {
  sourceId: string | null;
  storageRootId: string | null;
  /** The name DPDP recorded, after de-duplication. */
  label: string;
}

/**
 * Removing one connected folder — the reverse of authorizeFolder, and the
 * only way a customer undoes a folder grant.
 *
 * Keyed by LABEL, exactly as authorizeFolder is, for three reasons: it is the
 * one thing the customer actually sees; it is what makes authorization
 * idempotent, so it is what makes removal idempotent too; and it lets ONE
 * action revoke BOTH the read grant and the write grant of a folder that has
 * both, which are two separate records by design. No id is ever asked of, or
 * shown to, the customer.
 */
export interface GatewayRevokeFolderRequest {
  label: string;
}

/**
 * What the removal actually did. The ids are reported for the audit trail and
 * for the Gateway's own reconciliation — never shown to a customer.
 *
 * `gatewayPending` is the honest half: DPDP has stopped using the folder
 * CENTRALLY the moment this returns (no new read pairing, no new write
 * staging, no queued copy), but the Gateway computer only stops offering it
 * when it next checks in. True means it has not checked in since, so the
 * removal is recorded and waiting — not failed, and not finished.
 */
export interface GatewayRevokeFolderResponse {
  label: string;
  revokedSourceId: string | null;
  revokedStorageRootId: string | null;
  gatewayPending: boolean;
  /** Consent-form fields that pointed at this folder and now have no
   *  destination. The administrator must choose a replacement; DPDP never
   *  moves their data to a different folder on its own. */
  affectedFormFields: number;
}

/**
 * What the Gateway asks for on each check-in: which of the folder records it
 * holds locally have been revoked centrally. An EXPLICIT revocation list, not
 * "everything not in this active set" — the Gateway also holds entries an
 * operator configured by hand, and a reconciliation that deleted whatever the
 * central platform did not recognise would silently throw those away.
 */
export interface GatewayFolderRevocations {
  revokedSourceIds: string[];
  revokedStorageRootIds: string[];
}

/** A folder whose removal is recorded centrally but not yet applied on the
 *  Gateway computer. Labels only — no ids, no paths. */
export interface GatewayPendingFolderRemoval {
  label: string;
}

/** Enrollment: request carries the code + the device's public identity. */
export interface GatewayEnrollRequest {
  enrollmentCode: string;
  device: DeviceEnrollmentRequest;
}
export interface GatewayEnrollResponse {
  device: DeviceIdentity;
}

/** Heartbeat: liveness + version + which sources this device is bound to. */
export interface GatewayHeartbeatRequest {
  deviceId: string;
  agentVersion: string;
  /** Since agent 0.2.1: the compliance vault's state (older agents omit it). */
  vault?: GatewayVaultReport;
}

/**
 * The Gateway's local COMPLIANCE VAULT as the agent sees it — configuration
 * metadata, never a customer value. The vault is chosen in Gateway Setup
 * ("Use this folder") and is a different thing from the source folders an
 * administrator authorizes for DPDP to read/write (data_sources /
 * storage_roots): it is where the Gateway itself keeps registers, customer
 * documents, exports and backups.
 */
export interface GatewayVaultReport {
  /** A vault folder is set in the Gateway's config.json. */
  configured: boolean;
  /** The folder exists, its layout was created and the backup key loaded;
   *  null = not checked yet (the agent is still starting). */
  ready: boolean | null;
  /** The configured folder path on the Gateway computer (or null). */
  location: string | null;
  problem: GatewayVaultProblem | null;
}
export const GATEWAY_VAULT_PROBLEMS = ['NOT_WRITABLE', 'BACKUP_KEY_UNAVAILABLE'] as const;
export type GatewayVaultProblem = (typeof GATEWAY_VAULT_PROBLEMS)[number];
/** As stored centrally: the last report plus when it arrived. */
export interface GatewayVaultStatus extends GatewayVaultReport {
  reportedAt: string;
}
export interface GatewayHeartbeatResponse {
  deviceStatus: GatewayDeviceStatus;
  /** Source ids this device is currently permitted to serve (metadata only). */
  boundSourceIds: string[];
  /** If Azure wants the agent to update before continuing. */
  minSupportedVersion: string;
}

/** Pairing redemption: the agent presents the nonce it got from the browser. */
export interface GatewayPairRedeemRequest {
  deviceId: string;
  nonce: string;
}
export interface GatewayPairRedeemResponse {
  session: GatewaySession;
}

export interface GatewaySessionRefreshRequest {
  deviceId: string;
  token: string;
}
export interface GatewaySessionRefreshResponse {
  session: GatewaySession;
}

export interface GatewayDeenrollRequest {
  deviceId: string;
}
export interface GatewayRevokeRequest {
  deviceId: string;
  /** WHY — recorded as audit metadata (I4). Never a customer value. */
  reason: string;
}

// ===========================================================================
// §7  Data-plane API contract (Browser → Agent). SCHEMAS ONLY — no endpoints.
// ===========================================================================
//
// Bounded, paginated, cancelable, source-scoped, session-scoped. There is NO
// unrestricted "read everything" shape anywhere: no allData, no dump, no rows-
// without-bounds. The read/search requests require a sourceId + session and
// carry NO raw filesystem path, NO raw SQL, NO table name as a trusted
// identifier, and NO credential — the browser never names a resource directly;
// it can only reference an OPAQUE ResourceHandle that discover()/search() already
// returned, and the Gateway resolves that handle INTERNALLY to an authorized
// file/table/query. This is what makes the contract genuinely source-agnostic:
// a file and a database table are both just opaque handles to the browser.

export const GATEWAY_DATA_ROUTES = {
  health: '/health',
  sessionEstablish: '/session/establish',
  sourceDiscover: '/source/discover',
  sourceSearch: '/source/search',
  sourceRead: '/source/read',
  sourceMetadata: '/source/metadata',
  /** Phase 3G-1: list the FIELDS (columns/headers) of one resource — structure
   *  only, same class as discover()/metadata(), never a row. This is what lets
   *  the Consent Form Builder show "which existing columns can I map to?"
   *  without ever reading a customer value. */
  sourceFields: '/source/fields',
  /**
   * Phase 3G-2: customer resolution + controlled write/create + controlled
   * column creation. Every one of these is a STRUCTURED operation — never
   * arbitrary SQL, never a browser-supplied path/table/column the Gateway
   * "just trusts". The Gateway re-validates identity-column config, the
   * writable-column allowlist, and (for column creation) a strict identifier +
   * type allowlist, on every call. See the DataConnector methods below.
   */
  customerResolve: '/source/customer/resolve',
  customerWrite: '/source/customer/write',
  customerCreate: '/source/customer/create',
  columnCreate: '/source/column/create',
  /**
   * File picker: list ONE level (folders + approved files) of an authorized
   * folder source. Navigation is by OPAQUE folder handles issued by the
   * Gateway -- the browser never sends or receives a path. Metadata only
   * (name, kind, size), never file content.
   */
  sourceBrowse: '/source/browse',
} as const;
export type GatewayDataRoute = (typeof GATEWAY_DATA_ROUTES)[keyof typeof GATEWAY_DATA_ROUTES];

/** Default + hard-cap page size for any bounded read. The agent enforces these. */
export const GATEWAY_READ_DEFAULT_LIMIT = 100 as const;
export const GATEWAY_READ_MAX_LIMIT = 1000 as const;

/** Liveness only — no auth, no data, no source context. */
export interface GatewayHealthResponse {
  status: 'ok';
  agentVersion: string;
}

/**
 * The browser hands the agent the pairing nonce (obtained from Azure over the
 * app session) to establish a local session. The agent redeems it via its own
 * outbound control channel (§6) before returning success — so a forged nonce
 * cannot establish a session.
 */
export interface GatewaySessionEstablishRequest {
  sourceId: string;
  nonce: string;
}
export interface GatewaySessionEstablishResponse {
  /** Opaque session token to present (in GATEWAY_AUTH_HEADER) on later calls. */
  sessionToken: string;
  expiresAt: string;
}

/**
 * The kind of resource a handle points at. Source-agnostic on purpose: a file
 * source yields 'file' handles, a database yields 'table' (or a saved 'query')
 * handles — and the browser treats all of them identically, as opaque handles.
 */
export const RESOURCE_KINDS = ['file', 'table', 'query'] as const;
export type ResourceKind = (typeof RESOURCE_KINDS)[number];

/**
 * A NON-SENSITIVE descriptor of a resource, purely so the UI can render a list.
 * It carries a display label the GATEWAY chose (e.g. 'customers.xlsx' or
 * 'public.customers') — NOT a filesystem path, NOT raw SQL, NOT a credential, and
 * NOT a value. The label is for display only; it is never a trusted identifier
 * the browser can send back to name a resource (only the opaque handle is).
 */
export interface ResourceDescriptor {
  resourceKind: ResourceKind;
  /** Display label chosen by the Gateway. Never a path/SQL/credential/value. */
  label: string;
  /** Approx size for files; null where size is not meaningful (e.g. a table). */
  sizeBytes: number | null;
  /** Approx row count where known (files/tables); null otherwise. */
  estimatedRowCount: number | null;
}

/**
 * A source-agnostic, OPAQUE resource handle — the generalization of the former
 * file-specific handle. The `handle` is the ONLY thing the browser ever sends to
 * name a resource; it is meaningless to the browser and the Gateway resolves it
 * INTERNALLY to an authorized file/table/query. This type deliberately has NO
 * field for a filesystem path, raw SQL, a table name, a connection string, or a
 * credential — those must never travel from the browser, so they are not here.
 */
export interface ResourceHandle {
  /** Opaque, Gateway-issued. Resolved server-side to an authorized resource. */
  handle: string;
  descriptor: ResourceDescriptor;
}

export interface GatewaySourceDiscoverRequest {
  sourceId: string;
}
export interface GatewaySourceDiscoverResponse {
  sourceId: string;
  /** What this source can do — capability metadata, never data. */
  capabilities: GatewayConnectorCapability[];
  /** Bounded set of OPAQUE resource handles the caller is authorized to see —
   *  files under allowed roots, or authorized database tables. Source-agnostic. */
  handles: ResourceHandle[];
  /** True when the result was capped (there were more). */
  truncated: boolean;
}

/** File picker request: `folder` is an opaque handle from a previous browse
 *  response; omit it for the top of the authorized folder(s). */
export interface GatewaySourceBrowseRequest {
  sourceId: string;
  folder?: string;
}
/** One entry of a browse listing. `label` is the entry's own NAME (never a
 *  path); `handle` is opaque (a folder handle to browse into, or a file
 *  handle usable with read/metadata like a discovered one). */
export interface GatewaySourceBrowseEntry {
  handle: string;
  entryKind: 'folder' | 'file';
  label: string;
  sizeBytes: number | null;
}
export interface GatewaySourceBrowseResponse {
  entries: GatewaySourceBrowseEntry[];
  /** True when the listing was capped. */
  truncated: boolean;
}

export interface GatewaySourceSearchRequest {
  sourceId: string;
  /** A search term over resource METADATA (labels/handles) the caller is
   *  authorized for. NOT a path, glob, raw SQL, or arbitrary query — the Gateway
   *  matches it only against resources already within the authorized set. */
  term: string;
  limit?: number;
  cursor?: string;
}
export interface GatewaySourceSearchResponse {
  handles: ResourceHandle[];
  nextCursor: string | null;
  truncated: boolean;
}

/**
 * A bounded, cancelable read of one already-discovered handle. `requestId` lets
 * the browser cancel an in-flight read (agent stops working). There is NO field
 * for a path, raw SQL, or a table name — reads are by OPAQUE handle only, and the
 * handle came from discover/search, which only ever enumerate the authorized set.
 * The Gateway resolves the handle to the concrete file/table/query internally.
 */
export interface GatewaySourceReadRequest {
  sourceId: string;
  handle: string;
  /** Client-generated id, for cancellation + correlation. */
  requestId: string;
  limit?: number;
  cursor?: string;
}
export interface GatewaySourceReadResponse {
  /** Column headers for display. */
  headers: string[];
  /** A bounded batch of rows. These are RAW VALUES — they exist ONLY on the
   *  data plane (agent memory → browser memory), NEVER on the control plane,
   *  NEVER sent to Azure, NEVER persisted. This response type is DATA-PLANE
   *  ONLY, which is exactly why it lives on the browser↔agent contract and why
   *  no Azure control DTO above carries anything like it. */
  rows: string[][];
  nextCursor: string | null;
  truncated: boolean;
}

export interface GatewaySourceMetadataRequest {
  sourceId: string;
  handle: string;
}
export interface GatewaySourceMetadataResponse {
  /** Resource kind + size/row estimate — never content. Size is null where it is
   *  not meaningful (e.g. a database table). Source-agnostic, like ResourceHandle. */
  resourceKind: ResourceKind;
  sizeBytes: number | null;
  estimatedRowCount: number | null;
}

/**
 * One field (column/header) of a resource — STRUCTURE ONLY, never a value.
 * `type` is a best-effort, connector-reported label (e.g. 'text', 'integer',
 * 'timestamp') — this is NOT a schema-inference engine; it is whatever the
 * source itself reports (information_schema for databases, "always text" for a
 * CSV/XLSX header). Nothing here carries business meaning (no "this looks like
 * an Aadhaar column") — that judgement is made by a human in the Consent Form
 * Builder, explicitly, never inferred by the platform.
 */
export interface FieldDescriptor {
  name: string;
  type: string;
  nullable: boolean;
}

export interface GatewaySourceFieldsRequest {
  sourceId: string;
  handle: string;
}
export interface GatewaySourceFieldsResponse {
  fields: FieldDescriptor[];
}

// ===========================================================================
// Phase 3G-2 — customer resolution, controlled write/create, controlled
// column creation. Every shape below carries EITHER metadata (a column NAME,
// an opaque ref) OR exactly one bounded set of caller-supplied VALUES destined
// only for the data plane (never a control-plane/central request). None of
// these types is ever sent to Azure — see gateway.controller.ts (backend),
// which only ever receives a post-hoc {action, rowCount} audit fact.
// ===========================================================================

/**
 * Resolve a customer by the source's configured identity column. The browser
 * supplies ONLY the value to match — never the column name (the Gateway uses
 * its own configured identity column; the browser cannot choose one).
 */
export interface GatewayResolveCustomerRequest {
  sourceId: string;
  handle: string;
  identityValue: string;
}
export interface GatewayResolveCustomerResponse {
  exists: boolean;
  /** Opaque, Gateway-issued. Never the database primary key, never a value. */
  customerRef: string | null;
}

/**
 * Update an EXISTING customer's explicitly-mapped fields. `fields` is a flat
 * {columnName: value} map; the Gateway accepts a key ONLY if that column is in
 * its own configured writable-column allowlist for this source — an arbitrary
 * column name is rejected (COLUMN_NOT_MAPPED), never "just updated".
 */
export interface GatewayWriteCustomerFieldsRequest {
  sourceId: string;
  handle: string;
  customerRef: string;
  fields: Record<string, string>;
}
export interface GatewayWriteCustomerFieldsResponse {
  success: true;
}

/**
 * Create a customer ONLY when the source explicitly allows it. Same
 * writable-column enforcement as write; if the identity already exists, this
 * returns the EXISTING reference rather than creating a duplicate.
 */
export interface GatewayCreateCustomerRequest {
  sourceId: string;
  handle: string;
  identityValue: string;
  fields: Record<string, string>;
}
export interface GatewayCreateCustomerResponse {
  created: boolean;
  exists: boolean;
  customerRef: string | null;
}

/** The only column types "create new column" may request — a small, explicit
 *  allowlist, never an arbitrary SQL type string. */
export const NEW_CUSTOMER_COLUMN_TYPES = [
  'text',
  'integer',
  'boolean',
  'date',
  'datetime',
] as const;
export type NewCustomerColumnType = (typeof NEW_CUSTOMER_COLUMN_TYPES)[number];

/**
 * The CONTROLLED "create new column" operation (what Phase 3G-1 only recorded
 * as a request). A structured operation — not arbitrary SQL — gated on a
 * separate, optional, privileged write credential; absent that credential this
 * fails closed (WRITE_NOT_CONFIGURED). Unsupported for file sources.
 */
export interface GatewayCreateColumnRequest {
  sourceId: string;
  handle: string;
  columnName: string;
  columnType: NewCustomerColumnType;
}
export interface GatewayCreateColumnResponse {
  created: true;
}

// ===========================================================================
// §7b  Storage data-plane contract (Browser -> Agent). Folder browse/create/
// verify ONLY — no file content, no customer data, ever. This is a SEPARATE
// capability from the source data plane above (§7): a storage root is a WRITE
// destination for DPDP-generated artefacts, not a readable structured source.
// Kept as its own small route/type family rather than overloading
// GatewaySourceReadResponse's row-shaped contract, which must never carry a
// folder-listing (that would blur "raw customer rows" with "folder names").
// ===========================================================================

export const GATEWAY_STORAGE_ROUTES = {
  /** Device redeems a storage-pairing nonce (mirrors pairRedeem, scoped to a
   *  storageRootId instead of a sourceId). Auth: device credential. */
  storagePairRedeem: '/storage/gateway/pair/redeem',
} as const;

/** The agent's storage data-plane routes (mounted alongside GATEWAY_DATA_ROUTES,
 *  under a distinct path family so a data-source session can never be reused
 *  to reach a storage operation, or vice versa). */
export const GATEWAY_STORAGE_DATA_ROUTES = {
  storageSessionEstablish: '/storage/session/establish',
  storageBrowse: '/storage/browse',
  storageFolderCreate: '/storage/folder/create',
  storageFolderVerify: '/storage/folder/verify',
} as const;

/**
 * A folder path is ALWAYS an array of plain folder NAME segments — the exact
 * chain the browser already knows from the central storage_folders metadata
 * (walking parentFolderId). It is NEVER an OS path string, so syntax like
 * '..' or 'C:\' is not even representable as a valid segment; the agent
 * additionally validates every segment (see agent/src/storage/path-safety.ts).
 */
export type GatewayStoragePath = string[];

/** One real folder entry found while browsing. Name only — never a full path,
 *  never a file (this endpoint lists folders only). */
export interface GatewayStorageEntry {
  name: string;
}

export interface GatewayStorageSessionEstablishRequest {
  storageRootId: string;
  nonce: string;
}
export interface GatewayStorageSessionEstablishResponse {
  sessionToken: string;
  expiresAt: string;
}

export interface GatewayStorageBrowseRequest {
  storageRootId: string;
  path: GatewayStoragePath;
}
export interface GatewayStorageBrowseResponse {
  entries: GatewayStorageEntry[];
}

export interface GatewayStorageCreateFolderRequest {
  storageRootId: string;
  path: GatewayStoragePath;
  name: string;
}
export interface GatewayStorageCreateFolderResponse {
  created: true;
}

export interface GatewayStorageVerifyFolderRequest {
  storageRootId: string;
  path: GatewayStoragePath;
}
export interface GatewayStorageVerifyFolderResponse {
  exists: boolean;
}

/**
 * StorageConnector — the agent-side storage contract. Implemented by
 * GatewayStorageProvider (agent/src/storage), a Node `fs`-backed adapter
 * rooted at ONE configured local path on the Enterprise machine, reusing the
 * same containment discipline as DataConnector's filesystem connector
 * (§9 below) — canonicalize, resolve symlinks, verify descendant-of-root —
 * but for folders, not files, and with no read-content capability at all.
 */
export interface StorageConnector {
  browse(path: GatewayStoragePath): Promise<GatewayStorageBrowseResponse>;
  createFolder(path: GatewayStoragePath, name: string): Promise<GatewayStorageCreateFolderResponse>;
  verifyFolder(path: GatewayStoragePath): Promise<GatewayStorageVerifyFolderResponse>;
  /**
   * Writes ONE file's content into an ALREADY-AUTHORIZED, ALREADY-EXISTING
   * folder (`path` — createFolder is the only way to make a new one; write
   * never auto-creates directories). The one deliberate, narrow exception to
   * this interface's original "folders only, no file content" design —
   * added for consent-form field delivery to Enterprise storage, nowhere
   * else. Every implementation must: re-validate containment exactly like
   * browse/createFolder; validate the filename (reject unsafe characters and
   * dangerous executable extensions -> INVALID_FILENAME); enforce a size cap
   * (-> RATE_LIMITED, same code the filesystem connector already uses for an
   * oversized file); refuse to overwrite an existing file unless `overwrite`
   * is explicitly true (-> FILE_ALREADY_EXISTS); and write atomically (a
   * crash leaves either the old file or the new one, never a partial write).
   */
  writeFile(
    path: GatewayStoragePath,
    filename: string,
    contentBase64: string,
    overwrite?: boolean,
  ): Promise<GatewayStorageWriteResponse>;
  healthCheck(): Promise<GatewayHealthResponse>;
}

export interface GatewayStorageWriteRequest {
  storageRootId: string;
  /** The folder to write into. Must already exist (see writeFile's doc). */
  path: GatewayStoragePath;
  /** A bare file NAME, never a path (no '/', no '\\', no '..'). */
  filename: string;
  contentBase64: string;
  /** Default false: a write that would replace an existing file is refused
   *  (FILE_ALREADY_EXISTS) unless this is explicitly true. There is still no
   *  way to delete or rename a file through this interface. */
  overwrite?: boolean;
}
export interface GatewayStorageWriteResponse {
  written: true;
  bytesWritten: number;
}

// ===========================================================================
// §8  Connector interface (agent-side). SEPARATE from SchemaSource (S4).
// ===========================================================================
//
// SchemaSource (S4, seams.ts) is metadata-only FOREVER and has no readRows().
// The Gateway connector is a DIFFERENT capability: it may read bounded raw rows,
// but only on the data plane, in agent memory, for an authorized session. It is
// intentionally its own interface and does not extend or import SchemaSource.

export const GATEWAY_CONNECTOR_CAPABILITIES = [
  'discover',
  'search',
  'read',
  'metadata',
  'listFields',
  'healthCheck',
  // Phase 3G-2 — structured, always-enforced-at-call-time. A connector
  // advertising these still fails closed per-call (unconfigured identity
  // column, unmapped column, disabled creation, missing write credential).
  'resolveCustomer',
  'writeCustomerFields',
  'createCustomer',
  'createColumn',
] as const;
export type GatewayConnectorCapability = (typeof GATEWAY_CONNECTOR_CAPABILITIES)[number];

/** Options every read/search carries: bounded, cancelable, time-limited. */
export interface GatewayReadOptions {
  limit?: number;
  cursor?: string;
  /** Cooperative cancellation token id — the caller can ask the agent to stop. */
  requestId?: string;
  /** Hard timeout in ms; the connector aborts past this. */
  timeoutMs?: number;
}

/**
 * DataConnector — the agent-side connector contract (Phase 3A: interface only,
 * NO implementation). Filesystem/Excel/CSV connectors implement this against the
 * allowed-roots model in a later phase; DB connectors implement the same shape
 * against a read-only credential much later. It has healthCheck for liveness,
 * bounded reads, cursors, cancellation and a connector-specific error.
 *
 *   ✗ There is NO implementation of this interface in Phase 3A.
 *   ✗ It is NOT SchemaSource, and must never be merged into it.
 */
export interface DataConnector {
  readonly sourceKind: DataSourceKind;
  discover(): Promise<GatewaySourceDiscoverResponse>;
  /** Folder-shaped connectors only (filesystem): one level of an authorized
   *  folder, by opaque handle (null = top). Absent on database connectors. */
  browse?(folderHandle: string | null): Promise<GatewaySourceBrowseResponse>;
  search(term: string, opts?: GatewayReadOptions): Promise<GatewaySourceSearchResponse>;
  read(handle: string, opts?: GatewayReadOptions): Promise<GatewaySourceReadResponse>;
  metadata(handle: string): Promise<GatewaySourceMetadataResponse>;
  /** Phase 3G-1: the fields (columns/headers) of one resource — structure only,
   *  never a row. Backs the Consent Form Builder's "map to an existing column"
   *  picker. */
  listFields(handle: string): Promise<GatewaySourceFieldsResponse>;
  /**
   * Phase 3G-2: resolve an existing customer by the connector's OWN configured
   * identity column. Returns an opaque ref — never the row, never the primary
   * key. Fails closed (IDENTITY_NOT_CONFIGURED) if no identity column is set.
   */
  resolveCustomer(handle: string, identityValue: string): Promise<GatewayResolveCustomerResponse>;
  /**
   * Phase 3G-2: update an existing customer's EXPLICITLY MAPPED fields only.
   * Any key not in the connector's writable-column allowlist is rejected
   * (COLUMN_NOT_MAPPED) — the browser cannot make an arbitrary column writable
   * by simply naming it. Requires a privileged write credential to be
   * configured; fails closed (WRITE_NOT_CONFIGURED) otherwise.
   */
  writeCustomerFields(
    customerRef: string,
    fields: Record<string, string>,
  ): Promise<GatewayWriteCustomerFieldsResponse>;
  /**
   * Phase 3G-2: create a customer ONLY when explicitly allowed for this
   * source (CUSTOMER_CREATION_DISABLED otherwise). Same writable-column
   * enforcement as writeCustomerFields; never creates a duplicate — an
   * existing identity match is returned instead of inserting a new row.
   */
  createCustomer(
    handle: string,
    identityValue: string,
    fields: Record<string, string>,
  ): Promise<GatewayCreateCustomerResponse>;
  /**
   * Phase 3G-2: the CONTROLLED "create new column" operation — a structured
   * ALTER, never arbitrary SQL. Strict identifier validation, a small type
   * allowlist (NEW_CUSTOMER_COLUMN_TYPES), and the separate privileged write
   * credential are all enforced here, every call. Unsupported for file sources
   * (UNSUPPORTED_SOURCE) — a CSV/XLSX column must be added externally.
   */
  createColumn(
    handle: string,
    columnName: string,
    columnType: NewCustomerColumnType,
  ): Promise<GatewayCreateColumnResponse>;
  healthCheck(): Promise<GatewayHealthResponse>;
}

// ===========================================================================
// §9  Filesystem security contract (contract only — containment enforced later)
// ===========================================================================
//
// The browser must NEVER hand the agent an arbitrary path to open. A source is
// configured with an ALLOWLIST of roots; the agent only ever touches paths that
// (a) resolve — after canonicalisation and symlink/junction resolution — to a
// strict descendant of an allowed root, and (b) match the file-type allowlist.
// The pipeline below is the CONTRACT the agent's resolver must satisfy; this
// file does not perform any resolution or open any file.

export const GATEWAY_ROOT_KINDS = ['local_path', 'unc'] as const;
export type GatewayRootKind = (typeof GATEWAY_ROOT_KINDS)[number];

/** Only these file types may be surfaced or read (this phase's scope). */
export const GATEWAY_FILE_TYPE_ALLOWLIST = ['.csv', '.xlsx'] as const;
export type GatewayAllowedFileType = (typeof GATEWAY_FILE_TYPE_ALLOWLIST)[number];

/** One allowed root, configured by an admin and stored in Azure metadata (so it
 *  is auditable/centrally reviewable), enforced by the agent. `unc` roots are a
 *  distinct, higher-risk kind requiring explicit opt-in. */
export interface GatewayAllowedRoot {
  sourceId: string;
  rootKind: GatewayRootKind;
  /** The configured root, e.g. 'D:\\Customers\\'. NOT a file — a boundary. */
  rootPath: string;
}

/** The steps the agent's resolver MUST perform, in order, before any read. This
 *  is documentation-as-contract; the guard test asserts every step is named. */
export const GATEWAY_PATH_RESOLUTION_STEPS = [
  'canonicalize',
  'resolve_symlinks_and_junctions',
  'verify_descendant_of_allowed_root',
  'verify_extension_allowlist',
] as const;
export type GatewayPathResolutionStep = (typeof GATEWAY_PATH_RESOLUTION_STEPS)[number];

/** The threats the resolver must defeat (named so review can check coverage). */
export const GATEWAY_PATH_THREATS = [
  'dot_dot_traversal',
  'absolute_path_injection',
  'symlink',
  'junction',
  'unc_path',
  'hidden_file',
  'system_file',
  'executable_file',
  'path_encoding_trick',
  'case_sensitivity',
] as const;
export type GatewayPathThreat = (typeof GATEWAY_PATH_THREATS)[number];

/** The outcome shape a resolver returns. `allowed:false` carries a reason CODE
 *  (never the offending path/value — see the error model). */
export interface GatewayPathResolutionResult {
  allowed: boolean;
  /** Present only when allowed:false. A code, not a path or value. */
  deniedReason?: GatewayErrorCode;
}

// ===========================================================================
// §10  Error model — codes only; never carry a raw value or a sensitive path
// ===========================================================================

export const GATEWAY_ERROR_CODES = [
  'AGENT_NOT_ENROLLED',
  'AGENT_REVOKED',
  'SESSION_EXPIRED',
  'INVALID_ORIGIN',
  'INVALID_TOKEN',
  'INVALID_NONCE',
  'TENANT_MISMATCH',
  'SOURCE_MISMATCH',
  'DEVICE_MISMATCH',
  'SOURCE_NOT_AUTHORIZED',
  /** A storage session/pairing does not match the storageRootId a request
   *  names — the storage-plane sibling of SOURCE_MISMATCH. */
  'STORAGE_ROOT_MISMATCH',
  /** This Gateway has no configured filesystem root for the given
   *  storageRootId — the storage-plane sibling of SOURCE_NOT_AUTHORIZED. */
  'STORAGE_ROOT_NOT_AUTHORIZED',
  'PATH_NOT_ALLOWED',
  'FILE_NOT_FOUND',
  'PERMISSION_DENIED',
  'UNSUPPORTED_SOURCE',
  'RATE_LIMITED',
  'TIMEOUT',
  // Phase 3G-2: customer resolution/write/create + controlled column creation.
  /** No privileged write credential is configured for this source — writes,
   *  customer creation, and column creation all fail closed with this code. */
  'WRITE_NOT_CONFIGURED',
  /** The caller named a column that is not in this source's explicit writable-
   *  column allowlist (or it sent no fields at all). Never "the column doesn't
   *  exist" — that distinction is not leaked. */
  'COLUMN_NOT_MAPPED',
  /** An opaque customerRef does not resolve to a known, still-authorized row. */
  'CUSTOMER_NOT_FOUND',
  /** Customer creation was attempted but this source does not allow it. */
  'CUSTOMER_CREATION_DISABLED',
  /** "Create new column" was attempted for a column name that already exists. */
  'COLUMN_ALREADY_EXISTS',
  /** No identity column is configured for this source — resolution/creation
   *  cannot run without one. */
  'IDENTITY_NOT_CONFIGURED',
  /** A caller-supplied identifier (column name) failed strict validation. */
  'INVALID_IDENTIFIER',
  // Storage-plane file write (writeFile) — see StorageConnector below.
  /** The target file already exists and the caller did not explicitly ask to
   *  overwrite it. Never silently replaced — see GatewayStorageWriteRequest. */
  'FILE_ALREADY_EXISTS',
  /** The filename failed validation (unsafe characters, a disallowed/dangerous
   *  extension, or too long) — distinct from PATH_NOT_ALLOWED, which is about
   *  the containing folder. */
  'INVALID_FILENAME',
] as const;
export type GatewayErrorCode = (typeof GATEWAY_ERROR_CODES)[number];

/** A safe Gateway error: a code + a generic, value-free message. It has NO field
 *  for a path, a filename, a row, a cell, or any customer value — by design. */
export interface GatewayError {
  code: GatewayErrorCode;
  /** A generic, human-readable message. MUST NOT contain a customer value or a
   *  sensitive filename/path. Enforcement is the sender's; this is the shape. */
  message: string;
}

// ===========================================================================
// §11  Audit contract — METADATA ONLY (does not change the S5 implementation)
// ===========================================================================
//
// The eventual Gateway audit action names, and the exact metadata an entry may
// carry. This defines the CONTRACT; it does not modify the S5 interceptor, the
// sink, or the hash chain (that stays exactly as it is). When the Gateway is
// built, its control-plane operations are @Audited with these names and annotate
// with this metadata shape — the same discipline as datasource.raw_access.viewed.

export const GATEWAY_AUDIT_ACTIONS = [
  'gateway.session.created',
  'gateway.session.closed',
  'gateway.source.discovered',
  'gateway.source.searched',
  'gateway.raw_access.viewed',
  'gateway.raw_access.failed',
  // Phase 3G-2: customer resolution/write/create + controlled column creation.
  // Recorded by the CENTRAL backend as a post-hoc, metadata-only fact — the
  // Gateway operation itself already completed entirely within the client
  // environment; these actions never carry an identity value or a field value.
  'gateway.customer.resolved',
  'gateway.customer.updated',
  'gateway.customer.created',
  'gateway.customer.write_failed',
  'gateway.column.created',
] as const;
export type GatewayAuditAction = (typeof GATEWAY_AUDIT_ACTIONS)[number];

/**
 * The ONLY fields a Gateway audit entry may carry. Every field here is metadata:
 * ids, an operation name, timing, a status, and an optional COUNT. There is
 * deliberately NO field for a customer name, Aadhaar, PAN, phone, email, address,
 * a row, a cell, a file's contents, a query result, or a sensitive filename.
 *
 * (rowCount is a count, in the same safe class as Tier-2's relay byte-count. In
 * rare contexts a count can be weakly informative — that residual is an
 * organisational access-policy matter, noted as an open question, not something
 * this shape can or should encode away.)
 */
export interface GatewayAuditMetadata {
  tenantId: string;
  userId: string;
  sourceId: string;
  deviceId: string;
  operation: GatewayAuditAction;
  timestamp: string;
  durationMs: number;
  status: 'success' | 'denied' | 'error';
  rowCount?: number;
}

// ===========================================================================
// §12  Agent log allowlist — the ONLY fields the agent may log
// ===========================================================================
//
// The future agent's own local logs use an ALLOWLISTED metadata schema. These
// are the only field names permitted. Everything else — above all customer
// values and sensitive file/directory NAMES — is forbidden. (A filename such as
// 'Divorce_Settlement_Priya.xlsx' leaks even if the file is never opened, which
// is why the agent references files by opaque handle, not by name — see §7.)

export const GATEWAY_LOG_FIELDS = [
  'sourceId',
  'deviceId',
  'operation',
  'timestamp',
  'durationMs',
  'status',
  'rowCount',
  'errorCategory',
  'fileHandle',
] as const;
export type GatewayLogField = (typeof GATEWAY_LOG_FIELDS)[number];
