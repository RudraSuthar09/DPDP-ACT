'use client';

import { useParams } from 'next/navigation';
import { useCallback, useEffect, useState } from 'react';
import QRCode from 'qrcode';
import {
  CONSENT_FORM_FIELD_TYPES,
  describeUploadKind,
  type ConsentFormFileKind,
  type ConsentDeliveryState,
  type ConsentFormCustomerField,
  type ConsentFormFieldType,
} from '@dpdp/shared';
import { apiFetch, ApiError, downloadFile } from '../../../../../lib/api';
import { useAuth } from '../../../../../lib/auth';
import { useToast } from '../../../../../components/Toast';
import { useDialog } from '../../../../../components/Dialog';

type LegalBasis = 'CONSENT' | 'STATUTORY_OR_SERVICE';
interface Row {
  id: string;
  label: string;
  noticeText: string;
  active: boolean;
  inventoryEntryId: string | null;
  inventoryEntryCategory: string | null;
  consentPurposeId: string;
  noticeVersionId: string;
  /** CONSENT = unchecked opt-in toggle; STATUTORY_OR_SERVICE = required, no toggle. */
  legalBasis: LegalBasis;
  /** Purpose key: prefixes this purpose's documents in the customer folder. */
  purposeKey: string | null;
  statutoryHoldReason: string | null;
  retentionMonths: number | null;
}
interface FormDetail {
  id: string;
  name: string;
  description: string | null;
  noticeText: string | null;
  slug: string | null;
  isActive: boolean;
  retentionMonths: number | null;
  rows: Row[];
  customerFields: ConsentFormCustomerField[];
  /** Why the form cannot go live yet (empty = ready). */
  goLiveProblems: string[];
}

const LEGAL_BASIS_LABEL: Record<LegalBasis, string> = {
  CONSENT: 'Consent (optional opt-in)',
  STATUTORY_OR_SERVICE: 'Required for service / by law',
};

/** The three ways a form link is handed out; each stamps its own capture channel. */
const SHARE_CHANNELS: Array<{ ch: string; title: string; hint: string }> = [
  { ch: 'web', title: 'Web link', hint: 'Send by WhatsApp, SMS or email.' },
  {
    ch: 'qr',
    title: 'Front-desk QR code',
    hint: 'Print and place at reception; guests scan with their phone.',
  },
  { ch: 'ca', title: 'CA client onboarding link', hint: 'Send to a new client during onboarding.' },
];
interface InventoryOption {
  id: string;
  category: string;
  status: string;
}
interface Submission {
  id: string;
  /** The system reference shown on the person's receipt (CR-…). */
  consentRefId: string | null;
  channel: 'widget' | 'link';
  localReference: string | null;
  submittedAt: string;
  answers: Array<{
    consentPurposeId: string;
    purposeName: string | null;
    granted: boolean;
    legalBasis?: LegalBasis;
  }>;
  /** Vault delivery only — the answers above are already recorded either way. */
  deliveryState: ConsentDeliveryState;
  deliveryAttempts: number;
}

/** Vault status badge for one submission. Wording keeps the consent (always
 *  recorded) separate from whether the Gateway has written it to the vault. */
function deliveryBadge(s: Submission): { className: string; label: string; title: string } {
  switch (s.deliveryState) {
    case 'delivered':
      return {
        className: 'badge success',
        label: 'In vault',
        title: 'Written to your local vault by the DPDP Gateway.',
      };
    case 'partially_delivered':
    case 'failed':
      return {
        className: 'badge denied',
        label: 'Vault write failed',
        title:
          'The Gateway could not write this submission to the vault after repeated attempts. The consent itself is recorded.',
      };
    default:
      return s.deliveryAttempts > 0
        ? {
            className: 'badge warning',
            label: `Retrying (${s.deliveryAttempts})`,
            title: 'A vault write failed and will be retried automatically.',
          }
        : {
            className: 'badge info',
            label: 'Waiting for Gateway',
            title:
              'Will be written to the vault when your DPDP Gateway is next online with a vault folder set.',
          };
  }
}

const MANAGE_ROLES = new Set(['owner', 'dpo', 'compliance_officer']);
const INVENTORY_NEW = '__new__';

/** Quick-fill presets: convenience only. Choosing one pre-fills the label
 *  and field type — it never selects or implies a storage location. The
 *  label and type both remain freely editable afterward, and "Custom
 *  field…" leaves the label blank for free typing. */
/** Plain words for each field type. The two legacy upload types are named as
 *  such so a form owner reaches for "File upload" on anything new. */
const FIELD_TYPE_LABEL: Record<ConsentFormFieldType, string> = {
  text: 'Text',
  file: 'File upload (photo or PDF)',
  pdf: 'PDF (older type)',
  excel: 'Excel (older type)',
};

/** Offered caps, in MB. Bounded by UPLOAD_MAX_BYTES_CEILING, which the
 *  backend and the table's own CHECK both enforce independently. */
const UPLOAD_SIZE_CHOICES_MB = [2, 5, 10, 15, 25];

/** Mirrors the server's own exportFilename, so the name the customer sees
 *  when downloading matches the one written into their folder. The server's
 *  version is authoritative for the Content-Disposition header. */
function exportFilenameFor(formName: string): string {
  const stem = formName
    .normalize('NFKD')
    .replace(/[^A-Za-z0-9 _-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^[-\s]+|[-\s]+$/g, '')
    .slice(0, 60);
  return `${stem || 'consent-form'} submissions ${new Date().toISOString().slice(0, 10)}.xlsx`;
}

const FIELD_LABEL_PRESETS: Array<{ label: string; fieldType: ConsentFormFieldType }> = [
  { label: 'Name', fieldType: 'text' },
  { label: 'Mobile Number', fieldType: 'text' },
  { label: 'Email', fieldType: 'text' },
  { label: 'Aadhaar Number', fieldType: 'text' },
  { label: 'PAN Number', fieldType: 'text' },
  { label: 'Address', fieldType: 'text' },
  { label: 'Date of Birth', fieldType: 'text' },
  { label: 'Identity Document', fieldType: 'pdf' },
  { label: 'Address Proof', fieldType: 'pdf' },
  { label: 'Financial Statement', fieldType: 'excel' },
  { label: 'Photo', fieldType: 'file' },
  { label: 'Passport Photo', fieldType: 'file' },
];

export default function ConsentFormBuilderPage() {
  const { id } = useParams<{ id: string }>();
  const { user } = useAuth();
  const canManage = !!user && MANAGE_ROLES.has(user.role);

  const [form, setForm] = useState<FormDetail | null>(null);
  const [inventory, setInventory] = useState<InventoryOption[]>([]);
  const [submissions, setSubmissions] = useState<Submission[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const { showToast } = useToast();
  const { confirm, promptText } = useDialog();

  // --- Notice / Terms ---------------------------------------------------------
  const [formNoticeText, setFormNoticeText] = useState('');

  // --- Form Fields: a simple, Google-Forms-like list ---
  const [cfLabel, setCfLabel] = useState('');
  const [cfType, setCfType] = useState<ConsentFormFieldType>('text');
  const [cfRequired, setCfRequired] = useState(false);
  const [cfPurposeRowId, setCfPurposeRowId] = useState('');
  const [cfDescription, setCfDescription] = useState('');
  const [cfFileKinds, setCfFileKinds] = useState<ConsentFormFileKind>('image_pdf');
  const [cfMaxMb, setCfMaxMb] = useState(10);
  const [exportBusy, setExportBusy] = useState(false);
  const [exportError, setExportError] = useState<string | null>(null);

  // Add-consent-item form state
  const [label, setLabel] = useState('');
  const [noticeText, setNoticeText] = useState('');
  const [inventoryChoice, setInventoryChoice] = useState('');
  const [newElementCategory, setNewElementCategory] = useState('');
  const [newElementStorage, setNewElementStorage] = useState('');
  const [copied, setCopied] = useState<string | null>(null);
  // Purpose settings for the "+ Add purpose" form
  const [legalBasis, setLegalBasis] = useState<LegalBasis>('CONSENT');
  const [purposeKey, setPurposeKey] = useState('');
  const [holdReason, setHoldReason] = useState('');
  const [purposeRetention, setPurposeRetention] = useState('');
  // Inline edit of an existing purpose
  const [editingRowId, setEditingRowId] = useState<string | null>(null);
  const [edit, setEdit] = useState<{
    label: string;
    noticeText: string;
    legalBasis: LegalBasis;
    purposeKey: string;
    holdReason: string;
    retention: string;
  }>({
    label: '',
    noticeText: '',
    legalBasis: 'CONSENT',
    purposeKey: '',
    holdReason: '',
    retention: '',
  });
  const [qrDataUrl, setQrDataUrl] = useState<string | null>(null);

  const load = useCallback(async () => {
    setError(null);
    try {
      const [formRes, invRes, subsRes] = await Promise.all([
        apiFetch<FormDetail>(`/consent/forms/${id}`),
        apiFetch<{ elements: InventoryOption[] }>('/inventory/register'),
        apiFetch<{ submissions: Submission[] }>(`/consent/forms/${id}/submissions`),
      ]);
      setForm(formRes);
      setFormNoticeText(formRes.noticeText ?? '');
      setInventory(invRes.elements.filter((e) => e.status === 'active'));
      setSubmissions(subsRes.submissions);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Failed to load this form.');
    }
  }, [id]);

  useEffect(() => {
    void load();
  }, [load]);

  // QR code for the front-desk link (?ch=qr), generated in the browser.
  const formSlug = form?.slug ?? null;
  useEffect(() => {
    if (!formSlug || typeof window === 'undefined') {
      setQrDataUrl(null);
      return;
    }
    QRCode.toDataURL(`${window.location.origin}/forms/${formSlug}?ch=qr`, { margin: 1, width: 220 })
      .then(setQrDataUrl)
      .catch(() => setQrDataUrl(null));
  }, [formSlug]);

  async function onRename() {
    if (!form) return;
    const name = await promptText({
      title: 'Rename form',
      label: 'Form name',
      initialValue: form.name,
      required: true,
      confirmLabel: 'Rename',
    });
    if (name === null || name.trim().length < 2) return;
    await mutate(
      () =>
        apiFetch(`/consent/forms/${id}`, {
          method: 'PUT',
          body: {
            name: name.trim(),
            description: form.description,
            noticeText: form.noticeText,
            retentionMonths: form.retentionMonths,
          },
        }),
      'Form renamed.',
    );
  }

  async function onSaveNotice() {
    if (!form) return;
    await mutate(
      () =>
        apiFetch(`/consent/forms/${id}`, {
          method: 'PUT',
          body: {
            name: form.name,
            description: form.description,
            noticeText: formNoticeText.trim() || null,
            retentionMonths: form.retentionMonths,
          },
        }),
      'Notice saved.',
    );
  }

  async function onToggleForm() {
    if (!form) return;
    const turningOn = !form.isActive;
    await mutate(
      () =>
        apiFetch(`/consent/forms/${id}/active`, { method: 'PATCH', body: { isActive: turningOn } }),
      turningOn ? 'Form turned on.' : 'Form turned off.',
    );
  }

  async function onAddRow() {
    if (!label.trim() || !noticeText.trim()) {
      setError('A consent item needs a label and a notice sentence.');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      let inventoryEntryId: string | null = null;
      if (inventoryChoice === INVENTORY_NEW) {
        if (!newElementCategory.trim() || !newElementStorage.trim()) {
          setError('A new Data Inventory element needs a category and a storage location.');
          setBusy(false);
          return;
        }
        // Inline "+ Add new" element — through the real inventory register API.
        const created = await apiFetch<{ id: string }>('/inventory/register', {
          method: 'POST',
          body: { category: newElementCategory.trim(), storageLocation: newElementStorage.trim() },
        });
        inventoryEntryId = created.id;
      } else if (inventoryChoice) {
        inventoryEntryId = inventoryChoice;
      }
      await apiFetch(`/consent/forms/${id}/rows`, {
        method: 'POST',
        body: {
          label: label.trim(),
          noticeText: noticeText.trim(),
          inventoryEntryId,
          legalBasis,
          purposeKey: purposeKey.trim() || null,
          statutoryHoldReason:
            legalBasis === 'STATUTORY_OR_SERVICE' ? holdReason.trim() || null : null,
          retentionMonths: purposeRetention.trim() ? Number(purposeRetention) : null,
        },
      });
      setLabel('');
      setNoticeText('');
      setInventoryChoice('');
      setNewElementCategory('');
      setNewElementStorage('');
      setLegalBasis('CONSENT');
      setPurposeKey('');
      setHoldReason('');
      setPurposeRetention('');
      showToast('Purpose added.');
      await load();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not add the consent item.');
    } finally {
      setBusy(false);
    }
  }

  function startEditRow(row: Row) {
    setEditingRowId(row.id);
    setEdit({
      label: row.label,
      noticeText: row.noticeText,
      legalBasis: row.legalBasis,
      purposeKey: row.purposeKey ?? '',
      holdReason: row.statutoryHoldReason ?? '',
      retention: row.retentionMonths != null ? String(row.retentionMonths) : '',
    });
  }

  async function onSaveRowEdit(row: Row) {
    await mutate(
      () =>
        apiFetch(`/consent/forms/${id}/rows/${row.id}`, {
          method: 'PUT',
          body: {
            label: edit.label.trim(),
            noticeText: edit.noticeText.trim(),
            inventoryEntryId: row.inventoryEntryId,
            legalBasis: edit.legalBasis,
            purposeKey: edit.purposeKey.trim() || null,
            statutoryHoldReason:
              edit.legalBasis === 'STATUTORY_OR_SERVICE' ? edit.holdReason.trim() || null : null,
            retentionMonths: edit.retention.trim() ? Number(edit.retention) : null,
          },
        }),
      'Purpose saved.',
    );
    setEditingRowId(null);
  }

  /** Assign (or change) the purpose an existing field belongs to. */
  async function onAssignFieldPurpose(field: ConsentFormCustomerField, purposeRowId: string) {
    await mutate(
      () =>
        apiFetch(`/consent/forms/${id}/customer-fields/${field.id}`, {
          method: 'PUT',
          body: {
            label: field.label,
            fieldType: field.fieldType,
            required: field.required,
            purposeRowId: purposeRowId || null,
            description: field.description,
            ...(field.fieldType === 'file'
              ? { allowedFileKinds: field.allowedFileKinds, maxFileBytes: field.maxFileBytes }
              : {}),
          },
        }),
      'Field purpose saved.',
    );
  }

  async function onToggleRow(row: Row) {
    const activating = !row.active;
    await mutate(
      () =>
        apiFetch(`/consent/forms/${id}/rows/${row.id}/active`, {
          method: 'PATCH',
          body: { active: activating },
        }),
      activating ? 'Consent item activated.' : 'Consent item deactivated.',
    );
  }

  async function onRemoveRow(row: Row) {
    if (
      !(await confirm({
        message: `Remove the "${row.label}" consent item from this form?`,
        confirmLabel: 'Remove',
        danger: true,
      }))
    )
      return;
    await mutate(
      () => apiFetch(`/consent/forms/${id}/rows/${row.id}`, { method: 'DELETE' }),
      'Consent item removed.',
    );
  }

  async function mutate(fn: () => Promise<unknown>, successMessage?: string) {
    setBusy(true);
    setError(null);
    try {
      await fn();
      if (successMessage) showToast(successMessage);
      await load();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Something went wrong.');
    } finally {
      setBusy(false);
    }
  }

  // --- Form Fields --------------------------------------------------------------

  function onPickPreset(presetLabel: string) {
    const preset = FIELD_LABEL_PRESETS.find((p) => p.label === presetLabel);
    if (!preset) return; // "Custom field…" — leave label as-is for free typing.
    setCfLabel(preset.label);
    setCfType(preset.fieldType);
  }

  async function onAddCustomerField() {
    if (!cfLabel.trim()) {
      setError('A field needs a label.');
      return;
    }
    await mutate(
      () =>
        apiFetch(`/consent/forms/${id}/customer-fields`, {
          method: 'POST',
          body: {
            label: cfLabel.trim(),
            fieldType: cfType,
            required: cfRequired,
            purposeRowId: cfPurposeRowId || null,
            description: cfDescription.trim() || null,
            // Sent ONLY for a file field: the backend refuses this
            // configuration on any other type rather than ignoring it.
            ...(cfType === 'file'
              ? { allowedFileKinds: cfFileKinds, maxFileBytes: cfMaxMb * 1024 * 1024 }
              : {}),
          },
        }),
      'Field added.',
    );
    setCfLabel('');
    setCfType('text');
    setCfRequired(false);
  }

  async function onRemoveCustomerField(field: ConsentFormCustomerField) {
    if (
      !(await confirm({
        message: `Remove the "${field.label}" field from this form?`,
        confirmLabel: 'Remove',
        danger: true,
      }))
    )
      return;
    await mutate(
      () => apiFetch(`/consent/forms/${id}/customer-fields/${field.id}`, { method: 'DELETE' }),
      'Field removed.',
    );
  }

  // --- submissions export ----------------------------------------------------

  /**
   * Downloads the spreadsheet. POST because the route is audited — taking a
   * copy of a submissions register is recorded, like every other export in
   * this product.
   */
  async function onDownloadExport(): Promise<void> {
    setExportBusy(true);
    setExportError(null);
    try {
      await downloadFile(`/consent/forms/${id}/submissions/export`, exportFilenameFor(form!.name), {
        method: 'POST',
      });
    } catch (err) {
      setExportError(err instanceof ApiError ? err.message : 'Could not prepare the spreadsheet.');
    } finally {
      setExportBusy(false);
    }
  }

  if (!form)
    return error ? <div className="error">{error}</div> : <p className="muted">Loading…</p>;

  const hostedLink =
    form.slug && typeof window !== 'undefined'
      ? `${window.location.origin}/forms/${form.slug}`
      : null;
  const shareText = encodeURIComponent('Please review and complete this consent form: ');
  /** A form with no consent item on it has nothing to ask, so the public page
   *  refuses to open it even while the form is switched on. Say so here rather
   *  than letting the owner share a link that looks live and is not. */
  const activeRowCount = form.rows.filter((r) => r.active).length;
  const liveButEmpty = form.isActive && activeRowCount === 0;

  return (
    <div>
      <div style={{ display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
        <h1 style={{ margin: 0 }}>{form.name}</h1>
        <span
          className={`badge ${liveButEmpty ? 'warning' : form.isActive ? 'success' : 'neutral'}`}
        >
          {liveButEmpty ? 'Unfinished' : form.isActive ? 'Live' : 'Off'}
        </span>
        {canManage && (
          <>
            <button type="button" disabled={busy} onClick={() => void onRename()}>
              Rename
            </button>
            <button
              type="button"
              className={form.isActive ? '' : 'primary'}
              disabled={busy}
              onClick={() => void onToggleForm()}
            >
              {form.isActive ? 'Turn off' : 'Turn on'}
            </button>
          </>
        )}
      </div>
      <p className="muted">
        Build your consent form in one place: a Notice, the fields you want to collect, and the
        consent items your customer agrees to. Toggle the form on to make it live on your website
        embed and its hosted link.
      </p>

      {error && <div className="error">{error}</div>}

      {!form.isActive && form.goLiveProblems.length > 0 && (
        <div className="notice" data-testid="go-live-problems">
          <strong>Before this form can go live:</strong>
          <ul style={{ margin: '6px 0 0 18px' }}>
            {form.goLiveProblems.map((p) => (
              <li key={p}>{p}</li>
            ))}
          </ul>
        </div>
      )}

      {/* ================= 1. NOTICE / TERMS ================= */}
      <div className="panel">
        <h2 style={{ marginTop: 0 }}>Notice / Terms</h2>
        <p className="muted" style={{ fontSize: '0.85rem' }}>
          Shown once, at the top of your form. This is your own content — write it however you want;
          DPDP never generates or edits it for you.
        </p>
        <label htmlFor="form-notice">Notice / Terms &amp; Conditions text (optional)</label>
        <textarea
          id="form-notice"
          rows={5}
          value={formNoticeText}
          onChange={(e) => setFormNoticeText(e.target.value)}
          placeholder="e.g. By submitting this form, I agree to the collection and processing of my personal data for the purposes described below."
          disabled={busy || !canManage}
        />
        {canManage && (
          <div style={{ marginTop: 8 }}>
            <button
              type="button"
              onClick={() => void onSaveNotice()}
              disabled={busy || formNoticeText === (form.noticeText ?? '')}
            >
              Save notice
            </button>
          </div>
        )}
      </div>

      {/* ================= 2. FORM FIELDS ================= */}
      <div className="panel" style={{ marginTop: 16 }}>
        <h2 style={{ marginTop: 0 }}>Form Fields</h2>
        <p className="muted" style={{ fontSize: '0.85rem' }}>
          Create the information you want to collect from the customer. Each answer is saved in your
          local vault, in <span className="mono">01_Registers/Consent/Consent_Register.xlsx</span>{' '}
          (sheet Submitted Form Data), and uploaded documents in the customer&apos;s folder (
          <span className="mono">
            01_Registers/Consent/Customers/&lt;Name&gt;__&lt;Consent ID&gt;/
          </span>
          ), named after the purpose. DPDP itself never keeps it.
        </p>

        {form.customerFields.length > 0 && (
          <div style={{ marginTop: 12 }}>
            {form.customerFields.map((f) => {
              return (
                <div
                  key={f.id}
                  style={{ padding: '10px 0', borderBottom: '1px solid var(--border)' }}
                >
                  <div style={{ display: 'flex', gap: 12, alignItems: 'flex-start' }}>
                    <div style={{ flex: 1, minWidth: 0 }}>
                      <div
                        style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}
                      >
                        <strong>{f.label}</strong>
                        <span className="badge neutral">{f.fieldType}</span>
                        {f.required && <span className="badge warning">required</span>}
                        {canManage ? (
                          <select
                            aria-label={`Purpose for ${f.label}`}
                            value={f.purposeRowId ?? ''}
                            onChange={(e) => void onAssignFieldPurpose(f, e.target.value)}
                            disabled={busy}
                            style={{ width: 'auto', fontSize: '0.8rem' }}
                            data-testid={`field-purpose-${f.id}`}
                          >
                            <option value="">— choose purpose —</option>
                            {form.rows.map((r) => (
                              <option key={r.id} value={r.id}>
                                For: {r.label}
                              </option>
                            ))}
                          </select>
                        ) : (
                          <span className="badge info">
                            For:{' '}
                            {form.rows.find((r) => r.id === f.purposeRowId)?.label ?? 'no purpose'}
                          </span>
                        )}
                      </div>
                    </div>
                    {canManage && (
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => void onRemoveCustomerField(f)}
                      >
                        Remove field
                      </button>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        )}
        {form.customerFields.length === 0 && (
          <p className="muted">No fields yet — add your first below.</p>
        )}

        {canManage && (
          <div style={{ marginTop: 16, borderTop: '2px solid var(--border)', paddingTop: 16 }}>
            <h3 style={{ marginTop: 0 }}>+ Add Field</h3>

            <label htmlFor="cf-preset">Quick add (optional)</label>
            <select
              id="cf-preset"
              onChange={(e) => onPickPreset(e.target.value)}
              disabled={busy}
              defaultValue=""
            >
              <option value="">Custom field…</option>
              {FIELD_LABEL_PRESETS.map((p) => (
                <option key={p.label} value={p.label}>
                  {p.label}
                </option>
              ))}
            </select>

            <label htmlFor="cf-label">Field Name</label>
            <input
              id="cf-label"
              value={cfLabel}
              onChange={(e) => setCfLabel(e.target.value)}
              placeholder="e.g. Aadhaar Number"
              disabled={busy}
            />

            <label htmlFor="cf-type">Field Type</label>
            <select
              id="cf-type"
              value={cfType}
              onChange={(e) => setCfType(e.target.value as ConsentFormFieldType)}
              disabled={busy}
            >
              {CONSENT_FORM_FIELD_TYPES.map((t) => (
                <option key={t} value={t}>
                  {FIELD_TYPE_LABEL[t]}
                </option>
              ))}
            </select>

            {/* Only a File upload field has anything more to configure. */}
            {cfType === 'file' && (
              <div
                className="reveal"
                style={{
                  marginTop: 8,
                  paddingLeft: 12,
                  borderLeft: '2px solid var(--accent-soft-border)',
                }}
              >
                <label htmlFor="cf-kinds">What can they upload?</label>
                <select
                  id="cf-kinds"
                  value={cfFileKinds}
                  onChange={(e) => setCfFileKinds(e.target.value as ConsentFormFileKind)}
                  disabled={busy}
                >
                  <option value="image_pdf">Photos or PDF</option>
                  <option value="image">Photos only</option>
                  <option value="pdf">PDF only</option>
                </select>
                <p className="muted" style={{ fontSize: '0.78rem', marginTop: 4 }}>
                  {describeUploadKind(cfFileKinds)}. DPDP checks the file itself, not its name — a
                  renamed program or any other file type is refused.
                </p>

                <label htmlFor="cf-max-mb">Largest file allowed</label>
                <select
                  id="cf-max-mb"
                  value={cfMaxMb}
                  onChange={(e) => setCfMaxMb(Number(e.target.value))}
                  disabled={busy}
                >
                  {UPLOAD_SIZE_CHOICES_MB.map((mb) => (
                    <option key={mb} value={mb}>
                      {mb} MB
                    </option>
                  ))}
                </select>

                <label htmlFor="cf-description">Instructions for the customer (optional)</label>
                <input
                  id="cf-description"
                  value={cfDescription}
                  onChange={(e) => setCfDescription(e.target.value)}
                  placeholder="e.g. Both sides of the card, in one file"
                  disabled={busy}
                />
              </div>
            )}

            <label style={{ display: 'flex', alignItems: 'center', gap: 6, marginTop: 8 }}>
              <input
                type="checkbox"
                style={{ width: 'auto' }}
                checked={cfRequired}
                onChange={(e) => setCfRequired(e.target.checked)}
                disabled={busy}
              />
              Required
            </label>

            <label htmlFor="cf-purpose">Collected for which purpose?</label>
            <select
              id="cf-purpose"
              value={cfPurposeRowId}
              onChange={(e) => setCfPurposeRowId(e.target.value)}
              disabled={busy}
            >
              <option value="">— choose purpose —</option>
              {form.rows.map((r) => (
                <option key={r.id} value={r.id}>
                  {r.label}
                </option>
              ))}
            </select>
            <p className="muted" style={{ fontSize: '0.78rem', marginTop: 4 }}>
              The value is listed under this purpose on the customer&apos;s notice and saved in that
              purpose&apos;s vault folder. Every form also asks for a mobile number or email, which
              identifies the person for withdrawal and rights requests; a system reference (CR-…)
              identifies each submission.
            </p>

            <div style={{ marginTop: 12 }}>
              <button
                className="primary"
                type="button"
                disabled={busy || !cfLabel.trim()}
                onClick={() => void onAddCustomerField()}
              >
                {busy ? 'Adding…' : 'Add Field'}
              </button>
            </div>
          </div>
        )}
      </div>

      {/* ================= 3. PURPOSES ================= */}
      <div className="panel" style={{ marginTop: 16 }}>
        <h2 style={{ marginTop: 0 }}>Purposes</h2>
        <p className="muted" style={{ fontSize: '0.85rem' }}>
          Each purpose says why you collect data. <strong>Consent</strong> purposes appear as an
          optional tick-box that starts unticked. <strong>Required for service / by law</strong>{' '}
          purposes are shown as information with no tick-box; their records are kept (not erased)
          when someone withdraws, for the reason and period you give. Each purpose has its own vault
          folder.
        </p>
        {form.rows.length === 0 && (
          <p className="muted">
            No purposes yet — add your first below, or start from a Hotel / CA preset.
          </p>
        )}
        {form.rows.map((row) => (
          <div
            key={row.id}
            style={{ padding: '10px 0', borderBottom: '1px solid var(--border)' }}
            data-testid={`purpose-${row.purposeKey ?? row.id}`}
          >
            <div style={{ display: 'flex', gap: 12, alignItems: 'flex-start' }}>
              <div style={{ flex: 1, minWidth: 0 }}>
                <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
                  <strong>
                    {row.legalBasis === 'CONSENT' ? '☐' : '■'} {row.label}
                  </strong>
                  <span className={`badge ${row.legalBasis === 'CONSENT' ? 'info' : 'warning'}`}>
                    {LEGAL_BASIS_LABEL[row.legalBasis]}
                  </span>
                  {row.purposeKey ? (
                    <span className="badge neutral mono">{row.purposeKey}__…</span>
                  ) : (
                    <span className="badge error">no vault folder</span>
                  )}
                  {!row.active && <span className="badge neutral">inactive</span>}
                  {row.inventoryEntryCategory && (
                    <span className="badge info">→ {row.inventoryEntryCategory}</span>
                  )}
                </div>
                <div className="muted" style={{ fontSize: '0.85rem', marginTop: 2 }}>
                  {row.noticeText}
                </div>
                {row.legalBasis === 'STATUTORY_OR_SERVICE' && (
                  <div className="muted" style={{ fontSize: '0.8rem', marginTop: 2 }}>
                    Held because: {row.statutoryHoldReason ?? '— not stated —'} · Keep for:{' '}
                    {row.retentionMonths ? `${row.retentionMonths} months` : '— not stated —'}
                  </div>
                )}
              </div>
              {canManage && (
                <div style={{ display: 'flex', gap: 6 }}>
                  <button type="button" disabled={busy} onClick={() => startEditRow(row)}>
                    Edit
                  </button>
                  <button type="button" disabled={busy} onClick={() => void onToggleRow(row)}>
                    {row.active ? 'Deactivate' : 'Activate'}
                  </button>
                  <button type="button" disabled={busy} onClick={() => void onRemoveRow(row)}>
                    Remove
                  </button>
                </div>
              )}
            </div>
            {editingRowId === row.id && (
              <div
                className="reveal"
                style={{
                  marginTop: 8,
                  paddingLeft: 12,
                  borderLeft: '2px solid var(--accent-soft-border)',
                }}
              >
                <label htmlFor={`edit-label-${row.id}`}>Purpose</label>
                <input
                  id={`edit-label-${row.id}`}
                  value={edit.label}
                  onChange={(e) => setEdit({ ...edit, label: e.target.value })}
                  disabled={busy}
                />
                <label htmlFor={`edit-notice-${row.id}`}>What you tell the person</label>
                <textarea
                  id={`edit-notice-${row.id}`}
                  rows={2}
                  value={edit.noticeText}
                  onChange={(e) => setEdit({ ...edit, noticeText: e.target.value })}
                  disabled={busy}
                />
                <PurposeSettingsFields
                  idPrefix={`edit-${row.id}`}
                  legalBasis={edit.legalBasis}
                  purposeKey={edit.purposeKey}
                  holdReason={edit.holdReason}
                  retention={edit.retention}
                  disabled={busy}
                  onChange={(v) => setEdit({ ...edit, ...v })}
                />
                <div style={{ display: 'flex', gap: 8, marginTop: 10 }}>
                  <button
                    className="primary"
                    type="button"
                    disabled={busy || !edit.label.trim() || !edit.noticeText.trim()}
                    onClick={() => void onSaveRowEdit(row)}
                  >
                    Save purpose
                  </button>
                  <button type="button" disabled={busy} onClick={() => setEditingRowId(null)}>
                    Cancel
                  </button>
                </div>
              </div>
            )}
          </div>
        ))}

        {canManage && (
          <div style={{ marginTop: 16, borderTop: '2px solid var(--border)', paddingTop: 16 }}>
            <h3 style={{ marginTop: 0 }}>+ Add purpose</h3>
            <label htmlFor="row-label">Purpose</label>
            <input
              id="row-label"
              value={label}
              onChange={(e) => setLabel(e.target.value)}
              placeholder="e.g. Offers & updates"
              disabled={busy}
            />
            <label htmlFor="row-notice">What you tell the person</label>
            <textarea
              id="row-notice"
              rows={2}
              value={noticeText}
              onChange={(e) => setNoticeText(e.target.value)}
              placeholder="e.g. Send you offers by SMS or email. Optional — you can withdraw any time."
              disabled={busy}
            />
            <PurposeSettingsFields
              idPrefix="row"
              legalBasis={legalBasis}
              purposeKey={purposeKey}
              holdReason={holdReason}
              retention={purposeRetention}
              disabled={busy}
              onChange={(v) => {
                if (v.legalBasis !== undefined) setLegalBasis(v.legalBasis);
                if (v.purposeKey !== undefined) setPurposeKey(v.purposeKey);
                if (v.holdReason !== undefined) setHoldReason(v.holdReason);
                if (v.retention !== undefined) setPurposeRetention(v.retention);
              }}
            />
            <label htmlFor="row-inv">Link to a Data Inventory element (optional)</label>
            <select
              id="row-inv"
              value={inventoryChoice}
              onChange={(e) => setInventoryChoice(e.target.value)}
              disabled={busy}
            >
              <option value="">Not linked</option>
              {inventory.map((e) => (
                <option key={e.id} value={e.id}>
                  {e.category}
                </option>
              ))}
              <option value={INVENTORY_NEW}>+ Add new element…</option>
            </select>
            {inventoryChoice === INVENTORY_NEW && (
              <div
                className="reveal"
                style={{
                  marginTop: 8,
                  paddingLeft: 12,
                  borderLeft: '2px solid var(--accent-soft-border)',
                }}
              >
                <label htmlFor="new-el-cat" style={{ marginTop: 0 }}>
                  New element category
                </label>
                <input
                  id="new-el-cat"
                  value={newElementCategory}
                  onChange={(e) => setNewElementCategory(e.target.value)}
                  placeholder="e.g. Aadhaar Card"
                  disabled={busy}
                />
                <label htmlFor="new-el-store">Storage location</label>
                <input
                  id="new-el-store"
                  value={newElementStorage}
                  onChange={(e) => setNewElementStorage(e.target.value)}
                  placeholder="e.g. Firm's document server"
                  disabled={busy}
                />
              </div>
            )}
            <div style={{ marginTop: 12 }}>
              <button
                className="primary"
                type="button"
                disabled={busy || !label.trim() || !noticeText.trim()}
                onClick={() => void onAddRow()}
              >
                {busy ? 'Adding…' : 'Add purpose'}
              </button>
            </div>
          </div>
        )}
      </div>

      {/* --- per-form hosted share link --- */}
      <div className="panel" style={{ marginTop: 16 }}>
        <h2 style={{ marginTop: 0 }}>Share this specific form</h2>
        <p className="muted" style={{ fontSize: '0.85rem' }}>
          A direct link to just this form, for sending one consent ask to one person. Your website
          embed is separate and covers all live forms at once — see the{' '}
          <a href="/consent/integration">Integration</a> tab.
        </p>
        {!form.isActive && (
          <div className="notice">
            This form is currently off — the link will not work until you turn it on.
          </div>
        )}
        {liveButEmpty && (
          <div className="notice">
            This form has no consent item turned on yet, so the link will not open for your
            customers. Add at least one consent item above, then share the link.
          </div>
        )}
        {hostedLink &&
          SHARE_CHANNELS.map(({ ch, title, hint }) => {
            // Each link records how the consent was captured (WEB_LINK,
            // QR_DESK or CA_ONBOARDING) on every consent event it produces.
            const link = ch === 'web' ? hostedLink : `${hostedLink}?ch=${ch}`;
            return (
              <div key={ch} style={{ marginTop: 12 }}>
                <strong>{title}</strong>{' '}
                <span className="muted" style={{ fontSize: '0.8rem' }}>
                  {hint}
                </span>
                <div
                  className="mono panel"
                  style={{
                    wordBreak: 'break-all',
                    display: 'flex',
                    gap: 10,
                    alignItems: 'center',
                    marginTop: 4,
                  }}
                >
                  <span style={{ flex: 1 }} data-testid={`share-link-${ch}`}>
                    {link}
                  </span>
                  <button
                    type="button"
                    onClick={() => {
                      void navigator.clipboard?.writeText(link);
                      setCopied(ch);
                    }}
                  >
                    {copied === ch ? 'Copied' : 'Copy link'}
                  </button>
                </div>
                {ch === 'web' && (
                  <div style={{ display: 'flex', gap: 10, marginTop: 8, flexWrap: 'wrap' }}>
                    <a
                      className="badge success"
                      href={`https://wa.me/?text=${shareText}${encodeURIComponent(link)}`}
                      target="_blank"
                      rel="noopener noreferrer"
                    >
                      Share on WhatsApp
                    </a>
                    <a
                      className="badge neutral"
                      href={`mailto:?subject=${encodeURIComponent(form.name)}&body=${shareText}${encodeURIComponent(link)}`}
                    >
                      Share by email
                    </a>
                    <a
                      className="badge neutral"
                      href={`sms:?body=${shareText}${encodeURIComponent(link)}`}
                    >
                      Share by SMS
                    </a>
                  </div>
                )}
                {ch === 'qr' && qrDataUrl && (
                  <div style={{ marginTop: 8 }}>
                    {/* eslint-disable-next-line @next/next/no-img-element */}
                    <img
                      src={qrDataUrl}
                      alt={`QR code for ${form.name}`}
                      width={180}
                      height={180}
                      data-testid="share-qr"
                    />
                    <div>
                      <a
                        className="badge neutral"
                        href={qrDataUrl}
                        download={`${form.name.replace(/[^\w-]+/g, '_')}_QR.png`}
                      >
                        Download QR to print
                      </a>
                    </div>
                  </div>
                )}
              </div>
            );
          })}
      </div>

      {/* --- submissions --- */}
      <div className="panel" style={{ marginTop: 16 }}>
        <div style={{ display: 'flex', alignItems: 'baseline', gap: 12, flexWrap: 'wrap' }}>
          <h2 style={{ marginTop: 0, marginBottom: 8 }}>Submissions</h2>
          {canManage && (
            <>
              <button type="button" disabled={exportBusy} onClick={() => void onDownloadExport()}>
                {exportBusy ? 'Preparing…' : 'Download as Excel'}
              </button>
            </>
          )}
        </div>

        {exportError && <div className="error">{exportError}</div>}

        {canManage && (
          <p className="muted" style={{ fontSize: '0.8rem', marginTop: 0 }}>
            The spreadsheet lists every submission with its consent reference and answers. What the
            customer typed or uploaded is kept in your local vault, not in DPDP — use Gateway Setup
            → Vault &amp; exports on your PC for full PDF/Excel exports and one person&apos;s
            records.
          </p>
        )}

        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Reference</th>
                <th>Channel</th>
                <th>Submitted</th>
                <th>Consent (recorded)</th>
                <th>Vault</th>
              </tr>
            </thead>
            <tbody>
              {submissions.map((s) => (
                <tr key={s.id}>
                  <td className="mono">
                    {s.consentRefId ?? '—'}
                    {s.localReference && (
                      <div className="muted" style={{ fontSize: '0.75rem' }}>
                        {s.localReference}
                      </div>
                    )}
                  </td>
                  <td>{s.channel === 'widget' ? 'Website embed' : 'Shared link'}</td>
                  <td className="muted">{new Date(s.submittedAt).toLocaleString()}</td>
                  <td>
                    <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                      {s.answers
                        .filter((a) => a.legalBasis !== 'STATUTORY_OR_SERVICE')
                        .map((a) => (
                          <span
                            key={a.consentPurposeId}
                            className={`badge ${a.granted ? 'success' : 'denied'}`}
                          >
                            {a.purposeName ?? a.consentPurposeId}:{' '}
                            {a.granted ? 'granted' : 'declined'}
                          </span>
                        ))}
                    </div>
                  </td>
                  <td>
                    {(() => {
                      const b = deliveryBadge(s);
                      return (
                        <span className={b.className} title={b.title}>
                          {b.label}
                        </span>
                      );
                    })()}
                  </td>
                </tr>
              ))}
              {submissions.length === 0 && (
                <tr>
                  <td colSpan={5} className="muted" style={{ textAlign: 'center', padding: 24 }}>
                    No submissions yet.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}

/** Legal basis + vault folder + (for statutory purposes) hold reason and
 *  retention — shared by "+ Add purpose" and the inline purpose editor. */
function PurposeSettingsFields(props: {
  idPrefix: string;
  legalBasis: LegalBasis;
  purposeKey: string;
  holdReason: string;
  retention: string;
  disabled: boolean;
  onChange: (
    v: Partial<{
      legalBasis: LegalBasis;
      purposeKey: string;
      holdReason: string;
      retention: string;
    }>,
  ) => void;
}) {
  const { idPrefix, legalBasis, purposeKey, holdReason, retention, disabled, onChange } = props;
  return (
    <>
      <label htmlFor={`${idPrefix}-basis`}>Legal basis</label>
      <select
        id={`${idPrefix}-basis`}
        value={legalBasis}
        onChange={(e) => onChange({ legalBasis: e.target.value as LegalBasis })}
        disabled={disabled}
      >
        <option value="CONSENT">{LEGAL_BASIS_LABEL.CONSENT}</option>
        <option value="STATUTORY_OR_SERVICE">{LEGAL_BASIS_LABEL.STATUTORY_OR_SERVICE}</option>
      </select>
      <label htmlFor={`${idPrefix}-key`}>Vault folder name (optional)</label>
      <input
        id={`${idPrefix}-key`}
        value={purposeKey}
        onChange={(e) => onChange({ purposeKey: e.target.value.toLowerCase() })}
        placeholder="e.g. stay_billing — left empty, it is made from the purpose name"
        disabled={disabled}
      />
      {legalBasis === 'STATUTORY_OR_SERVICE' && (
        <>
          <label htmlFor={`${idPrefix}-hold`}>Why these records must be kept</label>
          <input
            id={`${idPrefix}-hold`}
            value={holdReason}
            onChange={(e) => onChange({ holdReason: e.target.value })}
            placeholder="e.g. Guest register and GST billing records required by law"
            disabled={disabled}
          />
          <label htmlFor={`${idPrefix}-retention`}>Keep for (months)</label>
          <input
            id={`${idPrefix}-retention`}
            type="number"
            min={1}
            style={{ maxWidth: 120 }}
            value={retention}
            onChange={(e) => onChange({ retention: e.target.value })}
            disabled={disabled}
          />
          <p className="muted" style={{ fontSize: '0.78rem', marginTop: 4 }}>
            Check the period with your CA or legal adviser; presets use common working figures, not
            legal advice.
          </p>
        </>
      )}
    </>
  );
}
