/**
 * Consent_Receipt.pdf in each customer folder — the human-readable consent
 * evidence of one submission: which business, when, how, which purposes were
 * consented to / required, under which notice version, and which documents
 * were received (by field and SHA-256).
 *
 * It deliberately contains NO submitted value, no name, no contact and no
 * original file name, so it stays valid evidence after an erasure without
 * having to be rewritten. Written once.
 */
import PDFDocument from 'pdfkit';

export interface ReceiptInput {
  consentRefId: string;
  businessName: string | null;
  formName: string;
  /** When the form definition was last edited before the submission (null when unknown). */
  formLastEditedAt?: string | null;
  submittedAt: string;
  storedAt: string;
  captureChannel: string;
  language: string;
  contacts: { dpo: string | null; grievanceOfficer: string | null };
  purposes: Array<{
    label: string;
    legalBasis: string;
    outcome: string;
    noticeVersionId: string;
    retentionUntil: string | null;
  }>;
  documents: Array<{ purpose: string; fieldLabel: string; bytes: number; sha256: string }>;
}

const OUTCOME_LABEL: Record<string, string> = {
  GRANTED: 'Consent given',
  NOT_GRANTED: 'Consent not given (nothing kept)',
  STATUTORY: 'Required for service / by law',
};

export function receiptPdf(input: ReceiptInput): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({
      size: 'A4',
      margin: 48,
      info: {
        Title: `Consent receipt ${input.consentRefId}`,
        CreationDate: new Date(input.storedAt),
      },
    });
    const chunks: Buffer[] = [];
    doc.on('data', (c: Buffer) => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);

    doc.fontSize(18).text('Consent receipt');
    doc
      .moveDown(0.3)
      .fontSize(11)
      .fillColor('#333')
      .text(input.businessName ?? '');
    doc.moveDown();
    doc.fillColor('#000').fontSize(10);
    const line = (k: string, v: string) =>
      doc.font('Helvetica-Bold').text(`${k}: `, { continued: true }).font('Helvetica').text(v);
    line('Consent ID', input.consentRefId);
    line('Form', input.formName);
    if (input.formLastEditedAt) line('Form last edited', input.formLastEditedAt);
    line('Submitted at', input.submittedAt);
    line('Recorded in the vault at', input.storedAt);
    line('Collected through', input.captureChannel);
    line('Language', input.language.toUpperCase());
    if (input.contacts.dpo) line('Data Protection Officer', input.contacts.dpo);
    if (input.contacts.grievanceOfficer) line('Grievance Officer', input.contacts.grievanceOfficer);

    doc.moveDown().fontSize(13).text('Purposes');
    doc.fontSize(10);
    for (const p of input.purposes) {
      doc.moveDown(0.4).font('Helvetica-Bold').text(p.label).font('Helvetica');
      doc.text(
        `${OUTCOME_LABEL[p.outcome] ?? p.outcome} · ${p.legalBasis === 'CONSENT' ? 'Basis: consent' : 'Basis: legal obligation / service'}` +
          ` · Privacy notice version ${p.noticeVersionId}` +
          (p.retentionUntil ? ` · Kept until ${p.retentionUntil.slice(0, 10)}` : ''),
      );
    }

    if (input.documents.length > 0) {
      doc.moveDown().fontSize(13).text('Documents received');
      doc.fontSize(9);
      for (const d of input.documents) {
        doc
          .moveDown(0.2)
          .text(`${d.purpose} · ${d.fieldLabel} · ${d.bytes} bytes · SHA-256 ${d.sha256}`);
      }
    }
    doc
      .moveDown(1.5)
      .fontSize(8)
      .fillColor('#666')
      .text(
        "This receipt records the consent decisions and the documents received. The submitted details themselves are kept in the business's own records (Consent_Register.xlsx).",
      );
    doc.end();
  });
}
