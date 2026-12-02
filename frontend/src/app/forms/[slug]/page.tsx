import type { ConsentFormFileKind } from '@dpdp/shared';
import { formPortalFetchServer } from '../../../lib/form-portal-api';
import { FormIntake, type ItemisedNotice } from './FormIntake';
import { FormTemporarilyUnavailable, FormUnavailable } from './FormUnavailable';

interface PublicFormRow {
  consentPurposeId: string;
  label: string;
  noticeText: string;
  /** CONSENT = optional tick-box (unticked); STATUTORY_OR_SERVICE = required, no tick-box. */
  legalBasis: 'CONSENT' | 'STATUTORY_OR_SERVICE';
}
interface PublicFormField {
  id: string;
  label: string;
  fieldType: 'text' | 'file' | 'pdf' | 'excel';
  required: boolean;
  description: string | null;
  allowedFileKinds: ConsentFormFileKind | null;
  maxFileBytes: number | null;
  /** The purpose this field is collected for. */
  purposeLabel: string | null;
}
interface PublicFormDefinition {
  formId: string;
  name: string;
  description: string | null;
  /** Client-authored Notice/Terms text, shown on the form step. */
  noticeText: string | null;
  retentionMonths: number | null;
  rows: PublicFormRow[];
  fields: PublicFormField[];
  /** The standalone itemised notice shown before any tick-box. */
  notice: ItemisedNotice;
}

/** ?ch= on the share link -> how the consent was captured. */
function captureChannelFor(
  ch: string | string[] | undefined,
): 'WEB_LINK' | 'QR_DESK' | 'CA_ONBOARDING' {
  const v = Array.isArray(ch) ? ch[0] : ch;
  if (v === 'qr') return 'QR_DESK';
  if (v === 'ca') return 'CA_ONBOARDING';
  return 'WEB_LINK';
}

/**
 * The hosted consent form link. Server-rendered so the notice and purposes
 * are in the initial HTML. A link that does not open gets an honest page for
 * each reason (unknown link, form switched off, form unfinished, our API down).
 */
export default async function FormPortalPage({
  params,
  searchParams,
}: {
  params: Promise<{ slug: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { slug } = await params;
  const query = await searchParams;
  const lookup = await formPortalFetchServer<PublicFormDefinition>(
    `/forms/${encodeURIComponent(slug)}`,
  );
  if (!lookup.ok) {
    return lookup.kind === 'unavailable' ? (
      <FormUnavailable reason={lookup.reason} />
    ) : (
      <FormTemporarilyUnavailable />
    );
  }
  const def = lookup.data;

  return (
    <div className="portal-wrap">
      <div className="portal-card">
        <div className="portal-kicker">{def.notice.businessName ?? 'Consent form'}</div>
        <h1>{def.name}</h1>
        {def.description && <p className="muted">{def.description}</p>}
        <FormIntake
          slug={slug}
          rows={def.rows}
          fields={def.fields}
          notice={def.notice}
          formNoticeText={def.noticeText}
          captureChannel={captureChannelFor(query.ch)}
        />
      </div>
    </div>
  );
}
