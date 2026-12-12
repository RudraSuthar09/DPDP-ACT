import { Injectable, Logger, NotFoundException } from '@nestjs/common';
import {
  BREACH_GATE_LABELS,
  DPR_RIGHT_TYPE_LABELS,
  GRIEVANCE_CATEGORY_LABELS,
  REGISTERS,
  type RegisterFieldValues,
  type RegisterKey,
  type RegisterSnapshot,
  type RegisterSnapshotRow,
} from '@dpdp/shared';
import { BreachService } from '../breach/breach.service';
import { ConsentRegisterService, channelLabel } from '../consent/consent-register.service';
import { ConsentService } from '../consent/consent.service';
import { normaliseContact } from '../consent/consent-forms.dto';
import { DPRequestService } from '../dprequest/dprequest.service';
import { GrievanceService } from '../grievance/grievance.service';
import { IdentityService } from '../identity/identity.service';
import { RopaService } from '../inventory/ropa.service';
import { ProcessorsService } from '../processors/processors.service';
import { RequestService } from '../request/request.service';
import { RegisterDetailsService } from './register-details.service';

/** At most this many records per register in one snapshot. */
const MAX_RECORDS = 2000;

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** dd-Mmm-yyyy (the reference workbook's date style), in India time. */
export function registerDate(value: string | Date | null | undefined): string {
  if (!value) return '';
  if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value)) {
    const [y, m, d] = value.split('-');
    return `${d}-${MONTHS[Number(m) - 1]}-${y}`;
  }
  const date = typeof value === 'string' ? new Date(value) : value;
  if (Number.isNaN(date.getTime())) return '';
  const ist = new Date(date.getTime() + 330 * 60_000);
  const dd = String(ist.getUTCDate()).padStart(2, '0');
  return `${dd}-${MONTHS[ist.getUTCMonth()]}-${ist.getUTCFullYear()}`;
}

export function humanise(value: string | null | undefined): string {
  if (!value) return '';
  const s = value.replace(/_/g, ' ').trim();
  return s.charAt(0).toUpperCase() + s.slice(1);
}

const yesNo = (b: boolean): string => (b ? 'Yes' : 'No');
const joinUnique = (items: Array<string | null | undefined>, sep = '; '): string =>
  [...new Set(items.map((i) => (i ?? '').trim()).filter(Boolean))].join(sep);

/**
 * Builds the six registers' rows in the reference-workbook layout from each
 * module's own service (R2: no table of another module is read here). The
 * same rows feed the Gateway's consolidated workbooks and the "Register
 * fields" panel of each record page, so the file and the screen always agree.
 *
 * 'vault' columns (names, customer ids) are never produced here; the row
 * carries a pseudonymous `vaultMatch` key and the Gateway fills them in from
 * the local vault.
 */
@Injectable()
export class RegisterRowsService {
  private readonly logger = new Logger(RegisterRowsService.name);

  constructor(
    private readonly details: RegisterDetailsService,
    private readonly consentRegister: ConsentRegisterService,
    private readonly consent: ConsentService,
    private readonly ropa: RopaService,
    private readonly breach: BreachService,
    private readonly requests: RequestService,
    private readonly dpr: DPRequestService,
    private readonly grievance: GrievanceService,
    private readonly processors: ProcessorsService,
    private readonly identity: IdentityService,
  ) {}

  async snapshot(): Promise<RegisterSnapshot> {
    const user = await this.identity.organisationName().catch(() => '');
    const registers: RegisterSnapshot['registers'] = [];
    // Sequential: the request shares one transaction client.
    for (const key of Object.keys(REGISTERS) as RegisterKey[]) {
      registers.push({ key, rows: await this.rows(key) });
    }
    return {
      format: 'dpdp-register-snapshot',
      version: 1,
      generatedAt: new Date().toISOString(),
      organisationName: user,
      registers,
    };
  }

  /** All rows of one register, or only the rows of one record. */
  async rows(key: RegisterKey, recordId?: string): Promise<RegisterSnapshotRow[]> {
    // The compliance checklist has no platform records: its rows are entered
    // (or imported) into the vault workbook and kept there by the Gateway.
    if (key === 'checklist') return [];
    const manual = recordId
      ? new Map([[recordId, (await this.details.get(key, recordId)).values]])
      : await this.details.all(key);
    switch (key) {
      case 'consent':
        return this.consentRows(manual, recordId);
      case 'inventory':
        return this.inventoryRows(manual, recordId);
      case 'breach':
        return this.breachRows(manual, recordId);
      case 'dpr':
        return this.dprRows(manual, recordId);
      case 'grievance':
        return this.grievanceRows(manual, recordId);
      case 'processors':
        return this.processorRows(manual, recordId);
      default: {
        const unreachable: never = key;
        throw new NotFoundException(`Unknown register ${String(unreachable)}.`);
      }
    }
  }

  /** Throws 404 unless `recordId` is a record of this register in this tenant. */
  async assertRecord(key: RegisterKey, recordId: string): Promise<void> {
    const rows = await this.rows(key, recordId).catch((err: unknown) => {
      if (err instanceof NotFoundException) return [];
      throw err;
    });
    if (rows.length === 0) throw new NotFoundException('Record not found in this register.');
  }

  // --- Consent Register: one row per consent reference x purpose -----------

  private async consentRows(
    manual: Map<string, RegisterFieldValues>,
    recordId?: string,
  ): Promise<RegisterSnapshotRow[]> {
    const items = recordId
      ? [await this.consentRegister.get(recordId)]
      : await this.consentRegister.list();
    const rows: RegisterSnapshotRow[] = [];
    for (const item of items) {
      const m = manual.get(item.consentRefId) ?? {};
      for (const p of item.purposes) {
        const statutory = p.legalBasis === 'STATUTORY_OR_SERVICE';
        rows.push({
          id: `${item.consentRefId}:${p.purposeId}`,
          vaultMatch: { consentRefId: item.consentRefId },
          cells: withManual('consent', m, {
            'Consent ID': item.consentRefId,
            'Data Principal ID': item.dataPrincipalId,
            'Purpose of Processing': p.label,
            'Personal Data Collected': p.fieldLabels.join(', '),
            'Processing Basis': statutory ? 'Legal obligation / required for service' : 'Consent',
            'Privacy Notice Version': p.noticeVersion ? `v${p.noticeVersion}` : '',
            'Consent Obtained': statutory ? 'Not applicable' : yesNo(p.granted),
            'Consent Date': registerDate(item.submittedAt),
            'Consent Method': channelLabel(item.captureChannel) || 'Consent form',
            'Consent Language': (item.language ?? '').toUpperCase(),
            'Proof of Consent': statutory
              ? `Consent_Receipt.pdf (customer folder …__${item.consentRefId})`
              : `Consent_Receipt.pdf (customer folder …__${item.consentRefId}) · proof-of-consent PDF in DPDP`,
            'Processing Status': p.status,
            'Withdrawal Date': registerDate(p.withdrawnAt),
            'Withdrawal Method': p.withdrawalMethod ?? '',
            'Deletion Completed': p.deletedAt ? 'Yes' : p.withdrawnAt ? 'No' : '',
            'Deletion Date': registerDate(p.deletedAt),
            'Retention exception': p.retentionException ?? '',
          }),
        });
      }
    }
    return rows;
  }

  // --- Data Inventory: one row per inventory entry --------------------------

  private async inventoryRows(
    manual: Map<string, RegisterFieldValues>,
    recordId?: string,
  ): Promise<RegisterSnapshotRow[]> {
    const entries = (await this.ropa.activeEntries()).filter((e) => !recordId || e.id === recordId);
    // A vendor linked to the processor register is written with its Vendor ID.
    const vendorIds = new Map((await this.processors.list(true)).map((p) => [p.id, p.vendorId]));
    const vendorLabel = (v: { name: string; processorId?: string | null }): string => {
      const vid = v.processorId ? vendorIds.get(v.processorId) : undefined;
      return vid ? `${v.name} (${vid})` : v.name;
    };
    return entries.slice(0, MAX_RECORDS).map((e) => ({
      id: e.id,
      cells: withManual('inventory', manual.get(e.id) ?? {}, {
        'Application/System': joinUnique(e.systems.map((s) => s.name)),
        'Dataset Name': e.category,
        'Personal Data Elements': joinUnique([
          e.description,
          e.pii_category ? humanise(e.pii_category) : null,
        ]),
        'Purpose of Processing': joinUnique(e.purposes.map((p) => p.purposeName)),
        'Legal Basis': joinUnique(e.purposes.map((p) => humanise(p.legalBasis))),
        'Storage Location': e.storage_location,
        Hosting: joinUnique(e.systems.map((s) => s.hostingLocation)),
        'Third Party Processor': joinUnique(e.vendors.map(vendorLabel)),
        'Retention Period': joinUnique(e.purposes.map((p) => p.retentionPeriod)),
        'Access Roles': joinUnique(e.systems.map((s) => s.accessControlNote)),
      }),
    }));
  }

  // --- Data Breach Tracker ----------------------------------------------------

  private async breachRows(
    manual: Map<string, RegisterFieldValues>,
    recordId?: string,
  ): Promise<RegisterSnapshotRow[]> {
    const ids = recordId
      ? [recordId]
      : (await this.breach.list({ limit: MAX_RECORDS })).map((i) => i.id);
    const names = await this.teamNames();
    const rows: RegisterSnapshotRow[] = [];
    for (const id of ids) {
      const d = await this.breach.detail(id);
      const i = d.incident;
      const gate = (g: string) => d.gateEvents.find((e) => e.gate === g);
      rows.push({
        id: i.id,
        cells: withManual('breach', manual.get(i.id) ?? {}, {
          'Incident ID': i.referenceCode,
          'Date Reported': registerDate(i.createdAt),
          'Reported By': (i.openedBy && names.get(i.openedBy)) || '',
          'Incident Description': joinUnique([i.title, i.whatHappened], ' — '),
          'Personal Data Involved': d.dataCategories.length ? 'Yes' : 'Not yet assessed',
          'Categories of Personal Data': joinUnique(d.dataCategories.map((c) => c.category)),
          'Estimated Records Affected':
            i.estimatedAffectedCount === null ? '' : String(i.estimatedAffectedCount),
          'Systems Affected': i.systemsAffected.join('; '),
          'Root Cause': gate('rca')?.notes ?? '',
          'Risk Severity': humanise(i.severity),
          'Board Notification Date': registerDate(gate('notify_board')?.completedAt),
          'Investigation Status':
            i.status === 'closed'
              ? 'Closed'
              : `Open — ${BREACH_GATE_LABELS[i.currentGate] ?? i.currentGate}`,
          'Corrective Actions': gate('remediate')?.notes ?? '',
          'Actual Closure Date': registerDate(i.closedAt),
          'Evidence Location': d.evidence.length
            ? `DPDP platform (${d.evidence.length} file${d.evidence.length === 1 ? '' : 's'}): ${d.evidence.map((e) => e.fileName).join(', ')}`
            : '',
        }),
      });
    }
    return rows;
  }

  // --- Data Principal Requests -------------------------------------------------

  private async dprRows(
    manual: Map<string, RegisterFieldValues>,
    recordId?: string,
  ): Promise<RegisterSnapshotRow[]> {
    const ids = recordId
      ? [recordId]
      : (await this.requests.list({ requestType: 'dprequest', limit: MAX_RECORDS })).map(
          (t) => t.id,
        );
    const names = await this.teamNames();
    const rows: RegisterSnapshotRow[] = [];
    for (const id of ids) {
      const d = await this.dpr.detail(id);
      const t = d.ticket;
      const verified =
        d.identityVerification?.status === 'completed' && d.identityVerification.outcome;
      rows.push({
        id: t.id,
        vaultMatch: { subjectKey: d.dpr?.subjectRef ?? (await this.subjectKeyOf(t.contactValue)) },
        cells: withManual('dpr', manual.get(t.id) ?? {}, {
          'Request ID': t.referenceCode,
          'Date Received': registerDate(t.createdAt),
          'Request Channel': 'Online request portal',
          'Contact Details': `${t.contactChannel === 'sms' ? 'Mobile' : 'Email'}: ${t.contactValue}`,
          'Identity Verification Completed': verified
            ? `Yes (${humanise(String(verified))})`
            : 'No',
          'Verification Method': joinUnique([
            t.contactVerifiedAt
              ? `One-time code to ${t.contactChannel === 'sms' ? 'mobile' : 'email'}`
              : null,
            d.identityVerification ? 'Identity check by staff' : null,
          ]),
          'Request Type': d.dpr ? DPR_RIGHT_TYPE_LABELS[d.dpr.rightType].split(' — ')[0]! : '',
          'Request Description': t.subject,
          'Privacy Officer Assigned': (t.assignedTo && names.get(t.assignedTo)) || '',
          'Target Response Date': registerDate(t.slaDueAt),
          Status: humanise(t.status),
          'Request Outcome': t.resolution ?? '',
          'Date Closed': registerDate(t.closedAt),
          'Escalated to Grievance Officer': yesNo(
            d.escalations.some((e) => e.rung === 'grievance_officer'),
          ),
        }),
      });
    }
    return rows;
  }

  // --- Grievance Register ------------------------------------------------------

  private async grievanceRows(
    manual: Map<string, RegisterFieldValues>,
    recordId?: string,
  ): Promise<RegisterSnapshotRow[]> {
    const ids = recordId
      ? [recordId]
      : (await this.grievance.list({ limit: MAX_RECORDS })).map((t) => t.id);
    const names = await this.teamNames();
    const rows: RegisterSnapshotRow[] = [];
    for (const id of ids) {
      const d = await this.grievance.detail(id);
      const t = d.ticket;
      rows.push({
        id: t.id,
        vaultMatch: { subjectKey: await this.subjectKeyOf(t.contactValue) },
        cells: withManual('grievance', manual.get(t.id) ?? {}, {
          'Grievance ID': t.referenceCode,
          'Date Received': registerDate(t.createdAt),
          'Received Through': 'Online grievance portal',
          'Contact Details': `${t.contactChannel === 'sms' ? 'Mobile' : 'Email'}: ${t.contactValue}`,
          'Grievance Category': d.category ? GRIEVANCE_CATEGORY_LABELS[d.category] : '',
          'Grievance Description': t.subject,
          'Assigned To': (t.assignedTo && names.get(t.assignedTo)) || '',
          'Target Resolution Date': registerDate(t.slaDueAt),
          'Investigation Status': humanise(t.status),
          Resolution: t.resolution ?? '',
          'Escalated to Grievance Officer': yesNo(
            d.escalations.some((e) => e.rung === 'grievance_officer'),
          ),
          'Closure Date': registerDate(t.closedAt),
        }),
      });
    }
    return rows;
  }

  // --- Third Party Processors --------------------------------------------------

  private async processorRows(
    manual: Map<string, RegisterFieldValues>,
    recordId?: string,
  ): Promise<RegisterSnapshotRow[]> {
    const list = recordId ? [await this.processors.get(recordId)] : await this.processors.list();
    return list.map((p) => ({
      id: p.id,
      cells: withManual('processors', manual.get(p.id) ?? p.values, { 'Vendor ID': p.vendorId }),
    }));
  }

  private async teamNames(): Promise<Map<string, string>> {
    const team = await this.identity.listTeam().catch(() => []);
    return new Map(team.map((m) => [m.userId, m.fullName]));
  }

  /** The same per-tenant HMAC the consent form uses, so the Gateway can find
   *  the person's vault receipt. Null when the contact can't be normalised. */
  private async subjectKeyOf(contact: string): Promise<string | undefined> {
    try {
      return await this.consent.deriveSubjectRef(normaliseContact(contact));
    } catch {
      return undefined;
    }
  }
}

/** Fills every 'record' and 'manual' column; manual dates in dd-Mmm-yyyy. */
function withManual(
  key: RegisterKey,
  manual: RegisterFieldValues,
  record: Record<string, string>,
): Record<string, string> {
  const cells: Record<string, string> = {};
  for (const c of REGISTERS[key].columns) {
    if (c.source === 'record') cells[c.name] = record[c.name] ?? '';
    else if (c.source === 'manual') {
      const value = manual[c.name] ?? '';
      cells[c.name] = c.input === 'date' ? registerDate(value) || value : value;
    }
  }
  return cells;
}
