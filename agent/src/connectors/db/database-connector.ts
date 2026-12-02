import { randomUUID } from 'node:crypto';
import {
  GATEWAY_READ_DEFAULT_LIMIT,
  GATEWAY_READ_MAX_LIMIT,
  type DataConnector,
  type DataSourceKind,
  type GatewayCreateColumnResponse,
  type GatewayCreateCustomerResponse,
  type GatewayHealthResponse,
  type GatewayReadOptions,
  type GatewayResolveCustomerResponse,
  type GatewaySourceDiscoverResponse,
  type GatewaySourceFieldsResponse,
  type GatewaySourceMetadataResponse,
  type GatewaySourceReadResponse,
  type GatewaySourceSearchResponse,
  type GatewayWriteCustomerFieldsResponse,
  type NewCustomerColumnType,
  type ResourceHandle,
} from '@dpdp/shared';
import { AGENT_VERSION } from '../../version';
import { ConnectorError } from '../filesystem-connector';
import { MAX_ROWS } from '../parsers';
import type { SqlDialect } from './dialect';
import type { DbClient } from './db-client';

const MAX_TABLES = 500;
const DEFAULT_TIMEOUT_MS = 15_000;

/** A strict, conservative identifier check — letters/digits/underscore, must
 *  start with a letter/underscore, ≤63 chars (Postgres identifier limit). The
 *  agent NEVER trusts a caller-supplied identifier without re-checking this
 *  itself, independent of whatever the browser/backend already validated. */
const IDENTIFIER_RE = /^[A-Za-z_][A-Za-z0-9_]{0,62}$/;
function isValidIdentifier(value: string): boolean {
  return IDENTIFIER_RE.test(value);
}

interface TableTarget {
  schema: string;
  table: string;
}

/** Where a resolved customer's row lives — kept ONLY in agent memory, keyed by
 *  the opaque customerRef handed to the browser. Never the source of a value
 *  returned externally; used only to target the next write/read internally. */
interface CustomerLocator {
  schema: string;
  table: string;
  pkColumn: string;
  pkValue: string;
}

/** Phase 3G-2 configuration for the customer resolve/write/create/column-create
 *  operations — entirely agent-local, set by the operator, never sent by the
 *  browser and never fetched from the central platform. */
export interface DatabaseConnectorOptions {
  /** The column that identifies a customer in this source. Absent = these
   *  operations fail closed (IDENTITY_NOT_CONFIGURED). */
  identityColumn?: string;
  /** Whether creating a new customer is permitted for this source. */
  allowCustomerCreate?: boolean;
  /** The explicit allowlist of columns writeCustomerFields/createCustomer may
   *  touch. A key not in this list is rejected (COLUMN_NOT_MAPPED) — the
   *  browser cannot make an arbitrary column writable by naming it. */
  writableColumns?: readonly string[];
  /** A SEPARATE, privileged credential for writes/schema changes. Absent =
   *  every write/create/column-create operation fails closed
   *  (WRITE_NOT_CONFIGURED). Never the same client as reads by default. */
  makeWriteClient?: () => DbClient;
  timeoutMs?: number;
}

/**
 * One connector for ALL SQL databases — PostgreSQL, MySQL, SQL Server — differing
 * only by an injected SqlDialect and DbClient. It implements the SAME source-
 * agnostic DataConnector the browser already uses (opaque ResourceHandle,
 * resourceKind 'table'). Phase 3D/3E: safe, bounded, read-only operations. Phase
 * 3G-1: structure-only field discovery. Phase 3G-2 adds customer resolution and
 * CONTROLLED writes/creation/column-creation — every one gated on explicit,
 * agent-local configuration (identity column, writable-column allowlist,
 * creation flag, a separate privileged credential), never on browser input
 * alone. There is still no arbitrary-SQL path anywhere in this class.
 */
export class DatabaseConnector implements DataConnector {
  readonly sourceKind: DataSourceKind;
  private client: DbClient | null = null;
  private writeClient: DbClient | null = null;
  /** handle -> table it resolves to. */
  private readonly handleToTable = new Map<string, TableTarget>();
  private readonly tableToHandle = new Map<string, string>();
  /** the set of tables the Gateway has discovered + authorized ("schema table"). */
  private readonly authorized = new Set<string>();
  /** opaque customerRef -> where that row actually lives. Agent memory only. */
  private readonly customerRefs = new Map<string, CustomerLocator>();

  private readonly identityColumn: string | undefined;
  private readonly allowCustomerCreate: boolean;
  private readonly writableColumns: ReadonlySet<string>;
  private readonly makeWriteClient: (() => DbClient) | undefined;

  constructor(
    private readonly dialect: SqlDialect,
    private readonly makeClient: () => DbClient,
    private readonly timeoutMsOrOptions: number | DatabaseConnectorOptions = DEFAULT_TIMEOUT_MS,
    options: DatabaseConnectorOptions = {},
  ) {
    this.sourceKind = dialect.kind;
    // Accept either the legacy positional timeout (Phase 3E callers/tests) or
    // an options object as the 3rd argument — kept backward compatible so
    // existing read-only construction sites/tests need no change.
    const opts = typeof this.timeoutMsOrOptions === 'object' ? this.timeoutMsOrOptions : options;
    this.identityColumn = opts.identityColumn;
    this.allowCustomerCreate = opts.allowCustomerCreate ?? false;
    this.writableColumns = new Set(opts.writableColumns ?? []);
    this.makeWriteClient = opts.makeWriteClient;
  }

  private get timeoutMs(): number {
    return typeof this.timeoutMsOrOptions === 'number'
      ? this.timeoutMsOrOptions
      : DEFAULT_TIMEOUT_MS;
  }

  private db(): DbClient {
    if (!this.client) this.client = this.makeClient();
    return this.client;
  }

  /** The separate, privileged write client. Fails closed if none was configured
   *  — a missing write credential must never silently fall back to the
   *  read-only one. */
  private writeDb(): DbClient {
    if (!this.makeWriteClient) throw new ConnectorError('WRITE_NOT_CONFIGURED');
    if (!this.writeClient) this.writeClient = this.makeWriteClient();
    return this.writeClient;
  }

  private key(t: TableTarget): string {
    return `${t.schema} ${t.table}`;
  }

  private issueHandle(t: TableTarget): string {
    const k = this.key(t);
    const existing = this.tableToHandle.get(k);
    if (existing) return existing;
    const handle = randomUUID();
    this.handleToTable.set(handle, t);
    this.tableToHandle.set(k, handle);
    return handle;
  }

  /** Resolve an opaque handle to a table AND re-check it is still authorized. A
   *  tampered/unknown handle, or one for a table not in the discovered allow-list,
   *  fails closed. */
  private resolve(handle: string): TableTarget {
    const t = this.handleToTable.get(handle);
    if (!t) throw new ConnectorError('FILE_NOT_FOUND'); // unknown/tampered handle
    if (!this.authorized.has(this.key(t))) throw new ConnectorError('SOURCE_NOT_AUTHORIZED');
    return t;
  }

  private async listTables(): Promise<TableTarget[]> {
    const { sql, params } = this.dialect.listTablesSql(MAX_TABLES);
    const res = await this.run(sql, params);
    const tables = res.rows.map((r) => ({ schema: String(r[0] ?? ''), table: String(r[1] ?? '') }));
    // Refresh the authorization allow-list from what discovery actually returned.
    this.authorized.clear();
    for (const t of tables) this.authorized.add(this.key(t));
    return tables;
  }

  /** Run a query on the READ client, converting any driver error into a
   *  sanitized ConnectorError — the raw message (which can contain
   *  host/credentials/SQL) never escapes. */
  private async run(sql: string, params: unknown[]) {
    return this.runOn(this.db(), sql, params);
  }

  /** Same as run(), against an explicit client — used for the privileged write
   *  client so the sanitization/timeout discipline is identical either way. */
  private async runOn(client: DbClient, sql: string, params: unknown[]) {
    try {
      return await client.query(sql, params, { timeoutMs: this.timeoutMs });
    } catch (err) {
      if (err instanceof ConnectorError) throw err; // already coded (e.g. TIMEOUT)
      throw new ConnectorError('PERMISSION_DENIED'); // sanitized — no driver text
    }
  }

  async healthCheck(): Promise<GatewayHealthResponse> {
    await this.run(this.dialect.healthSql(), []);
    return { status: 'ok', agentVersion: AGENT_VERSION };
  }

  /** Release the underlying database connection(s) (e.g. on shutdown). */
  async close(): Promise<void> {
    if (this.client) {
      await this.client.close().catch(() => undefined);
      this.client = null;
    }
    if (this.writeClient) {
      await this.writeClient.close().catch(() => undefined);
      this.writeClient = null;
    }
  }

  private toHandle(t: TableTarget): ResourceHandle {
    return {
      handle: this.issueHandle(t),
      descriptor: {
        resourceKind: 'table',
        label: `${t.schema}.${t.table}`,
        sizeBytes: null,
        estimatedRowCount: null,
      },
    };
  }

  async discover(): Promise<GatewaySourceDiscoverResponse> {
    const tables = await this.listTables();
    return {
      sourceId: '',
      capabilities: [
        'discover',
        'search',
        'read',
        'metadata',
        'listFields',
        'healthCheck',
        'resolveCustomer',
        'writeCustomerFields',
        'createCustomer',
        'createColumn',
      ],
      handles: tables.slice(0, MAX_TABLES).map((t) => this.toHandle(t)),
      truncated: tables.length >= MAX_TABLES,
    };
  }

  async search(term: string, opts: GatewayReadOptions = {}): Promise<GatewaySourceSearchResponse> {
    // Search is over discovered table NAMES, in memory — the term is NEVER put
    // into SQL, so there is no injection surface from search values.
    const q = term.trim().toLowerCase();
    const all = (await this.listTables()).filter((t) =>
      `${t.schema}.${t.table}`.toLowerCase().includes(q),
    );
    const start = Number(opts.cursor ?? 0) || 0;
    const limit = clampLimit(opts.limit);
    return {
      handles: all.slice(start, start + limit).map((t) => this.toHandle(t)),
      nextCursor: start + limit < all.length ? String(start + limit) : null,
      truncated: all.length > start + limit,
    };
  }

  async metadata(handle: string): Promise<GatewaySourceMetadataResponse> {
    this.resolve(handle); // fail closed on bad/unauthorized handle
    return { resourceKind: 'table', sizeBytes: null, estimatedRowCount: null };
  }

  /**
   * Phase 3G-1: columns of one authorized table — STRUCTURE ONLY (name, reported
   * data type, nullability), from information_schema, parameterized. Never a row.
   * This is what the Consent Form Builder reads to offer "map to an existing
   * column"; it reports whatever the database calls the column and nothing more
   * — no inference of what the column MEANS.
   */
  async listFields(handle: string): Promise<GatewaySourceFieldsResponse> {
    const target = this.resolve(handle); // fail closed on bad/unauthorized handle
    const columns = await this.columnsOf(target);
    return { fields: columns.map((c) => ({ name: c.name, type: c.type, nullable: c.nullable })) };
  }

  async read(handle: string, opts: GatewayReadOptions = {}): Promise<GatewaySourceReadResponse> {
    const target = this.resolve(handle);
    const start = Number(opts.cursor ?? 0) || 0;
    const limit = clampLimit(opts.limit);
    const { sql, params } = this.dialect.readSql(target.schema, target.table, limit, start);
    const res = await this.run(sql, params);
    const rows = res.rows.slice(0, MAX_ROWS);
    const more = rows.length >= limit;
    return {
      headers: res.columns,
      rows,
      nextCursor: more ? String(start + limit) : null,
      truncated: more,
    };
  }

  // ===========================================================================
  // Phase 3G-2 — customer resolution, controlled write/create, column creation
  // ===========================================================================

  private async columnsOf(
    target: TableTarget,
  ): Promise<{ name: string; type: string; nullable: boolean }[]> {
    const { sql, params } = this.dialect.listColumnsSql(target.schema, target.table);
    const res = await this.run(sql, params);
    return res.rows.map((r) => ({
      name: String(r[0] ?? ''),
      type: String(r[1] ?? ''),
      nullable: String(r[2] ?? '').toUpperCase() !== 'NO',
    }));
  }

  private async primaryKeyColumn(target: TableTarget): Promise<string> {
    const { sql, params } = this.dialect.primaryKeySql(target.schema, target.table);
    const res = await this.run(sql, params);
    const pk = res.rows[0]?.[0];
    // "If the database table does not have a suitable stable identifier, fail
    // safely rather than guessing" — no column named 'id' is ever assumed.
    if (!pk) throw new ConnectorError('UNSUPPORTED_SOURCE');
    return String(pk);
  }

  /** Validate the set of caller-supplied field keys against the writable-column
   *  allowlist AND the table's real columns. Rejects empty input too — there is
   *  no legitimate "write nothing" call. */
  private async validateWritableFields(
    target: TableTarget,
    fields: Record<string, string>,
  ): Promise<void> {
    const keys = Object.keys(fields);
    if (keys.length === 0) throw new ConnectorError('COLUMN_NOT_MAPPED');
    for (const key of keys) {
      if (!this.writableColumns.has(key)) throw new ConnectorError('COLUMN_NOT_MAPPED');
    }
    // Defense in depth: a stale writable-column allowlist referencing a column
    // that no longer exists must not become an UPDATE/INSERT against nothing.
    const realColumns = new Set((await this.columnsOf(target)).map((c) => c.name));
    for (const key of keys) {
      if (!realColumns.has(key)) throw new ConnectorError('COLUMN_NOT_MAPPED');
    }
  }

  /**
   * Resolve an existing customer by this connector's OWN configured identity
   * column (never one the browser names). Returns an opaque ref bound to the
   * resolved row's primary key — never the primary key itself, never any other
   * column's value. A read-only operation (uses the read client).
   */
  async resolveCustomer(
    handle: string,
    identityValue: string,
  ): Promise<GatewayResolveCustomerResponse> {
    if (!this.identityColumn) throw new ConnectorError('IDENTITY_NOT_CONFIGURED');
    const target = this.resolve(handle);
    const columns = await this.columnsOf(target);
    if (!columns.some((c) => c.name === this.identityColumn))
      throw new ConnectorError('IDENTITY_NOT_CONFIGURED');

    const pkColumn = await this.primaryKeyColumn(target);
    const { sql, params } = this.dialect.resolveCustomerSql(
      target.schema,
      target.table,
      pkColumn,
      this.identityColumn,
      identityValue,
    );
    const res = await this.run(sql, params);
    const pkValue = res.rows[0]?.[0];
    if (pkValue === undefined) return { exists: false, customerRef: null };

    const customerRef = randomUUID();
    this.customerRefs.set(customerRef, {
      schema: target.schema,
      table: target.table,
      pkColumn,
      pkValue: String(pkValue),
    });
    return { exists: true, customerRef };
  }

  private locatorFor(customerRef: string): CustomerLocator {
    const loc = this.customerRefs.get(customerRef);
    if (!loc) throw new ConnectorError('CUSTOMER_NOT_FOUND');
    if (!this.authorized.has(this.key({ schema: loc.schema, table: loc.table }))) {
      throw new ConnectorError('SOURCE_NOT_AUTHORIZED');
    }
    return loc;
  }

  /**
   * Update an existing, already-resolved customer's explicitly mapped fields.
   * Requires the privileged write credential; values are always bound
   * parameters, columns are dialect-quoted identifiers drawn only from the
   * writable-column allowlist.
   */
  async writeCustomerFields(
    customerRef: string,
    fields: Record<string, string>,
  ): Promise<GatewayWriteCustomerFieldsResponse> {
    const loc = this.locatorFor(customerRef);
    const target = { schema: loc.schema, table: loc.table };
    await this.validateWritableFields(target, fields);

    const columns = Object.keys(fields);
    const values = columns.map((c) => fields[c]!);
    const { sql, params } = this.dialect.updateCustomerSql(
      loc.schema,
      loc.table,
      loc.pkColumn,
      loc.pkValue,
      columns,
      values,
    );
    await this.runOn(this.writeDb(), sql, params);
    return { success: true };
  }

  /**
   * Create a customer ONLY when this source explicitly allows it. Never
   * duplicates: if the identity already resolves, the existing reference is
   * returned instead of inserting. Only writable-column fields are inserted,
   * plus the identity column's own value.
   */
  async createCustomer(
    handle: string,
    identityValue: string,
    fields: Record<string, string>,
  ): Promise<GatewayCreateCustomerResponse> {
    if (!this.allowCustomerCreate) throw new ConnectorError('CUSTOMER_CREATION_DISABLED');
    if (!this.identityColumn) throw new ConnectorError('IDENTITY_NOT_CONFIGURED');

    const existing = await this.resolveCustomer(handle, identityValue);
    if (existing.exists) return { created: false, exists: true, customerRef: existing.customerRef };

    const target = this.resolve(handle);
    // Only writable-column fields may be inserted; the identity column's value
    // is always included (and authoritative over any same-named field entry),
    // so the new row is resolvable by identity afterward.
    const insertFields = { ...fields, [this.identityColumn]: identityValue };
    await this.validateIdentityAndWritable(target, insertFields);

    const columns = Object.keys(insertFields);
    const values = columns.map((c) => insertFields[c]!);
    const { sql, params } = this.dialect.insertCustomerSql(
      target.schema,
      target.table,
      columns,
      values,
    );
    await this.runOn(this.writeDb(), sql, params);

    // Re-resolve (read-after-write) to obtain the new row's opaque reference,
    // rather than depending on dialect-specific RETURNING/OUTPUT/LAST_INSERT_ID
    // differences. Relies on the identity value being unique and immediately
    // visible to the read connection — true for a single-instance database;
    // noted as a limitation for read-replica topologies.
    const created = await this.resolveCustomer(handle, identityValue);
    if (!created.exists) throw new ConnectorError('PERMISSION_DENIED');
    return { created: true, exists: false, customerRef: created.customerRef };
  }

  /** Like validateWritableFields, but also allows the identity column itself
   *  (which is not necessarily in the writable-column allowlist) — used only
   *  by createCustomer, where the identity value is always inserted. */
  private async validateIdentityAndWritable(
    target: TableTarget,
    fields: Record<string, string>,
  ): Promise<void> {
    const keys = Object.keys(fields);
    for (const key of keys) {
      if (key !== this.identityColumn && !this.writableColumns.has(key))
        throw new ConnectorError('COLUMN_NOT_MAPPED');
    }
    const realColumns = new Set((await this.columnsOf(target)).map((c) => c.name));
    for (const key of keys) {
      if (!realColumns.has(key)) throw new ConnectorError('COLUMN_NOT_MAPPED');
    }
  }

  /**
   * The CONTROLLED "create new column" operation. Strict identifier validation
   * (independent of whatever the browser/backend already checked), a small
   * type allowlist, a duplicate-column check, and the privileged write
   * credential are all enforced here. Not arbitrary SQL: the column name and
   * type are the only inputs, and both are validated before any SQL is built.
   */
  async createColumn(
    handle: string,
    columnName: string,
    columnType: NewCustomerColumnType,
  ): Promise<GatewayCreateColumnResponse> {
    if (!this.makeWriteClient) throw new ConnectorError('WRITE_NOT_CONFIGURED');
    if (!isValidIdentifier(columnName)) throw new ConnectorError('INVALID_IDENTIFIER');

    const target = this.resolve(handle);
    const nativeType = this.dialect.nativeColumnType(columnType);
    if (!nativeType) throw new ConnectorError('UNSUPPORTED_SOURCE');

    const existingColumns = await this.columnsOf(target);
    if (existingColumns.some((c) => c.name === columnName))
      throw new ConnectorError('COLUMN_ALREADY_EXISTS');

    const { sql, params } = this.dialect.addColumnSql(
      target.schema,
      target.table,
      columnName,
      nativeType,
    );
    await this.runOn(this.writeDb(), sql, params);
    return { created: true };
  }
}

function clampLimit(limit: number | undefined): number {
  if (!limit || limit < 1) return GATEWAY_READ_DEFAULT_LIMIT;
  return Math.min(limit, GATEWAY_READ_MAX_LIMIT);
}
