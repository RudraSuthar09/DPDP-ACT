'use client';

import Link from 'next/link';
import { useCallback, useEffect, useMemo, useState } from 'react';
import type { ConsentRegisterItem, VaultNamesView } from '@dpdp/shared';
import { apiFetch, ApiError } from '../../../../lib/api';
import { useAuth } from '../../../../lib/auth';
import { useDialog } from '../../../../components/Dialog';
import { useToast } from '../../../../components/Toast';
import { PageHeader } from '../../../../components/PageHeader';
import { CustomerMatchPanel, type CustomerMatch } from '../../../../components/CustomerMatchPanel';
import { formatDate, readVaultNames, VaultReadError } from '../../../../lib/registers';
import { ImportedConsentCustomers } from '../../../../components/ImportedConsentCustomers';

const DIRECTORY_ROLES = new Set(['owner', 'dpo', 'compliance_officer']);
const PAGE_SIZE = 25;

type LookupBy = 'consent_ref' | 'local_reference' | 'contact' | 'subject_key';
const LOOKUP_OPTIONS: Array<{ by: LookupBy; label: string; placeholder: string }> = [
  { by: 'consent_ref', label: 'Consent reference', placeholder: 'CR-7K3M9QXA' },
  { by: 'local_reference', label: 'Folio / client code', placeholder: 'ROOM-204' },
  { by: 'contact', label: 'Mobile or email', placeholder: '98765 43210' },
  { by: 'subject_key', label: 'Subject key', placeholder: '64-character key' },
];

type VaultName = VaultNamesView['names'][number];

/**
 * One customer = one subject key (the pseudonymous HMAC every submission
 * carries, I2). Submissions are grouped ONLY by that key — never by name, which
 * two different people can share.
 */
interface CustomerRow {
  subjectRef: string;
  records: ConsentRegisterItem[]; // newest first
}

function statusBadge(status: string): string {
  if (status === 'Active') return 'success';
  if (status === 'Withdrawn' || status === 'Erased') return 'error';
  if (status === 'Partly withdrawn') return 'warning';
  return 'neutral';
}

/** The one value all records agree on, or null (never guess between two). */
function agreed(values: Array<string | null | undefined>): string | null {
  const distinct = [
    ...new Set(values.filter((v): v is string => !!v && !!v.trim()).map((v) => v.trim())),
  ];
  return distinct.length === 1 ? distinct[0]! : null;
}

/**
 * Customer Directory: every customer who submitted a consent form, shown
 * immediately and paginated. What DPDP holds (consent IDs, form, dates,
 * status) comes from the Consent Register; the name and a MASKED email/mobile
 * are read live from the business's own vault through the Gateway and never
 * stored in DPDP. Open a customer for the full detail. The original lookup
 * (by consent reference, folio, contact or subject key) is kept below.
 */
export default function CustomerDirectoryPage() {
  const { user } = useAuth();
  const canUse = !!user && DIRECTORY_ROLES.has(user.role);
  const { promptText } = useDialog();
  const { showToast } = useToast();

  const [items, setItems] = useState<ConsentRegisterItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [names, setNames] = useState<Map<string, VaultName>>(new Map());
  const [namesState, setNamesState] = useState<'idle' | 'loading' | 'ok' | 'failed'>('idle');
  const [namesNote, setNamesNote] = useState<string | null>(null);
  const [query, setQuery] = useState('');
  const [page, setPage] = useState(0);

  // Exact lookup (kept from Customer lookup).
  const [by, setBy] = useState<LookupBy>('consent_ref');
  const [value, setValue] = useState('');
  const [busy, setBusy] = useState(false);
  const [lookupError, setLookupError] = useState<string | null>(null);
  const [matches, setMatches] = useState<CustomerMatch[] | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      setItems((await apiFetch<{ items: ConsentRegisterItem[] }>('/consent/register')).items);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not load customers.');
    } finally {
      setLoading(false);
    }
  }, []);

  const loadNames = useCallback(async () => {
    setNamesState('loading');
    setNamesNote(null);
    try {
      const view = await readVaultNames();
      setNames(new Map(view.names.map((n) => [n.consentRefId, n])));
      setNamesState('ok');
    } catch (err) {
      setNames(new Map());
      setNamesState('failed');
      setNamesNote(
        err instanceof VaultReadError
          ? err.message
          : 'Customer details could not be read from the vault.',
      );
    }
  }, []);

  useEffect(() => {
    if (canUse) void load();
  }, [canUse, load]);

  useEffect(() => {
    if (canUse && items.length > 0) void loadNames();
  }, [canUse, items.length, loadNames]);

  const customers = useMemo<CustomerRow[]>(() => {
    const groups = new Map<string, ConsentRegisterItem[]>();
    for (const i of items) groups.set(i.subjectRef, [...(groups.get(i.subjectRef) ?? []), i]);
    return [...groups.entries()]
      .map(([subjectRef, records]) => ({
        subjectRef,
        records: [...records].sort((a, b) => b.submittedAt.localeCompare(a.submittedAt)),
      }))
      .sort((a, b) => b.records[0]!.submittedAt.localeCompare(a.records[0]!.submittedAt));
  }, [items]);

  const view = useCallback(
    (c: CustomerRow) => {
      const vault = c.records.map((r) => names.get(r.consentRefId));
      const contacts = (kind: 'email' | 'mobile') =>
        agreed(vault.filter((n) => n?.contactKind === kind).map((n) => n?.contactMasked));
      return {
        name: agreed(vault.map((n) => n?.customerName)),
        reference:
          agreed(c.records.map((r) => r.localReference)) ??
          agreed(vault.map((n) => n?.localReference)) ??
          c.records[0]!.dataPrincipalId,
        email: contacts('email'),
        mobile: contacts('mobile'),
      };
    },
    [names],
  );

  const visible = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return customers;
    return customers.filter((c) => {
      const v = view(c);
      return [
        v.name ?? '',
        v.reference,
        v.email ?? '',
        v.mobile ?? '',
        ...c.records.flatMap((r) => [r.consentRefId, r.dataPrincipalId, r.formName, r.status]),
      ]
        .join(' ')
        .toLowerCase()
        .includes(q);
    });
  }, [customers, query, view]);

  useEffect(() => setPage(0), [query]);
  const pageCount = Math.max(1, Math.ceil(visible.length / PAGE_SIZE));
  const shown = visible.slice(page * PAGE_SIZE, page * PAGE_SIZE + PAGE_SIZE);

  async function search(e?: React.FormEvent) {
    e?.preventDefault();
    if (!value.trim()) return;
    setBusy(true);
    setLookupError(null);
    try {
      const res = await apiFetch<{ matches: CustomerMatch[] }>('/consent/lookup', {
        method: 'POST',
        body: { by, value: value.trim() },
      });
      setMatches(res.matches);
    } catch (err) {
      setLookupError(err instanceof ApiError ? err.message : 'Lookup failed.');
      setMatches(null);
    } finally {
      setBusy(false);
    }
  }

  async function requestErasure(subjectKey: string) {
    const reason = await promptText({
      title: 'Erase this person’s vault records',
      label: 'Reason (e.g. guest asked at the front desk)',
      required: true,
      confirmLabel: 'Send to Gateway',
    });
    if (reason === null) return;
    setBusy(true);
    setLookupError(null);
    try {
      await apiFetch('/consent/lookup/erasure', { method: 'POST', body: { subjectKey, reason } });
      showToast('Erasure task sent to your Gateway. Records required by law will be held.');
      await search();
    } catch (err) {
      setLookupError(err instanceof ApiError ? err.message : 'Could not queue the erasure.');
    } finally {
      setBusy(false);
    }
  }

  if (!canUse)
    return (
      <p className="muted">
        The Customer Directory is available to the owner, DPO and compliance officer.
      </p>
    );
  const option = LOOKUP_OPTIONS.find((o) => o.by === by)!;

  return (
    <div>
      <PageHeader
        title="Customers"
        subtitle="Everyone who has submitted one of your consent forms. Names and contact details are read live from your local vault through the DPDP Gateway and are never stored in DPDP; email and mobile are masked here — open a customer to see everything they submitted."
      />

      {error && <div className="error">{error}</div>}
      {namesState === 'failed' && (
        <div className="notice" data-testid="directory-gateway-note">
          <strong>Customer names and contact details are not available right now.</strong>{' '}
          {namesNote} The list below still shows what DPDP holds (consent IDs, forms, dates and
          status).{' '}
          <button type="button" className="link-button" onClick={() => void loadNames()}>
            Try again
          </button>
        </div>
      )}
      {namesState === 'loading' && (
        <p className="muted" data-testid="directory-names-loading">
          Reading names from your vault…
        </p>
      )}

      <div className="toolbar">
        <input
          placeholder="Search by name, client reference, consent ID, form, status…"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          style={{ maxWidth: 420 }}
          data-testid="directory-search"
        />
        <span className="muted" style={{ marginLeft: 'auto' }}>
          {visible.length} of {customers.length} customers · {items.length} consent records
        </span>
      </div>

      {loading && <p className="muted">Loading…</p>}
      {!loading && customers.length === 0 && !error && (
        <p className="muted" data-testid="directory-empty">
          No customers yet. They appear here as soon as someone submits one of your forms.
        </p>
      )}
      {!loading && customers.length > 0 && (
        <>
          <div className="table-wrap">
            <table data-testid="directory-table">
              <thead>
                <tr>
                  <th>Customer name</th>
                  <th>Customer ID / client reference</th>
                  <th>Consent ID</th>
                  <th>Email</th>
                  <th>Mobile</th>
                  <th>Form</th>
                  <th>Submitted</th>
                  <th>Consent status</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {shown.map((c) => {
                  const v = view(c);
                  const latest = c.records[0]!;
                  const more = c.records.length - 1;
                  const forms = [...new Set(c.records.map((r) => r.formName))];
                  return (
                    <tr key={c.subjectRef} data-testid={`customer-row-${latest.consentRefId}`}>
                      <td>{v.name ?? <span className="muted">—</span>}</td>
                      <td className="mono">{v.reference}</td>
                      <td className="mono">
                        {latest.consentRefId}
                        {more > 0 && (
                          <div className="muted" style={{ fontSize: '0.75rem' }}>
                            +{more} more
                          </div>
                        )}
                      </td>
                      <td>{v.email ?? <span className="muted">—</span>}</td>
                      <td className="mono">{v.mobile ?? <span className="muted">—</span>}</td>
                      <td>
                        {forms[0]}
                        {forms.length > 1 && (
                          <div className="muted" style={{ fontSize: '0.75rem' }}>
                            +{forms.length - 1} other form{forms.length > 2 ? 's' : ''}
                          </div>
                        )}
                      </td>
                      <td className="muted">{formatDate(latest.submittedAt)}</td>
                      <td>
                        <span className={`badge ${statusBadge(latest.status)}`}>
                          {latest.status}
                        </span>
                      </td>
                      <td>
                        <Link
                          href={`/consent/customers/${encodeURIComponent(latest.consentRefId)}`}
                          data-testid={`customer-view-${latest.consentRefId}`}
                        >
                          View details
                        </Link>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          {pageCount > 1 && (
            <div className="toolbar" style={{ justifyContent: 'flex-end', gap: 8 }}>
              <button type="button" disabled={page === 0} onClick={() => setPage((p) => p - 1)}>
                ← Previous
              </button>
              <span className="muted" data-testid="directory-page">
                Page {page + 1} of {pageCount}
              </span>
              <button
                type="button"
                disabled={page + 1 >= pageCount}
                onClick={() => setPage((p) => p + 1)}
              >
                Next →
              </button>
            </div>
          )}
        </>
      )}

      <h2 style={{ marginTop: 32 }}>Find one person exactly</h2>
      <p className="muted">
        Look up by consent reference, folio or client code, mobile or email, or subject key. The
        value is sent to DPDP only to find the person and is never stored.
      </p>
      <form
        onSubmit={(e) => void search(e)}
        className="panel"
        style={{ display: 'flex', gap: 12, alignItems: 'flex-end', flexWrap: 'wrap' }}
      >
        <div>
          <label htmlFor="lookup-by">Look up by</label>
          <select
            id="lookup-by"
            value={by}
            onChange={(e) => setBy(e.target.value as LookupBy)}
            disabled={busy}
          >
            {LOOKUP_OPTIONS.map((o) => (
              <option key={o.by} value={o.by}>
                {o.label}
              </option>
            ))}
          </select>
        </div>
        <div style={{ flex: '1 1 260px' }}>
          <label htmlFor="lookup-value">{option.label}</label>
          <input
            id="lookup-value"
            value={value}
            onChange={(e) => setValue(e.target.value)}
            placeholder={option.placeholder}
            disabled={busy}
            autoComplete="off"
          />
        </div>
        <button
          className="primary"
          type="submit"
          disabled={busy || !value.trim()}
          data-testid="lookup-submit"
        >
          {busy ? 'Searching…' : 'Look up'}
        </button>
      </form>

      {lookupError && (
        <div className="error" style={{ marginTop: 12 }}>
          {lookupError}
        </div>
      )}
      {matches && matches.length === 0 && (
        <p className="muted" style={{ marginTop: 12 }}>
          No one found for that {option.label.toLowerCase()}.
        </p>
      )}
      {matches && matches.length > 1 && (
        <div className="notice" style={{ marginTop: 12 }}>
          {matches.length} people share this {option.label.toLowerCase()} — each is shown separately
          below.
        </div>
      )}
      {matches?.map((m) => (
        <CustomerMatchPanel
          key={m.subjectKey}
          m={m}
          busy={busy}
          onErase={(k) => void requestErasure(k)}
        />
      ))}

      <ImportedConsentCustomers />
    </div>
  );
}
