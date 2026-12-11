'use client';

import Link from 'next/link';
import { VAULT_FOLDERS } from '@dpdp/shared';
import { useAuth } from '../../../lib/auth';
import { useCapabilities } from '../../../lib/capabilities';
import { GatewayStorageLocations } from '../../../components/GatewayStorageLocations';
import { SourceAdministration } from '../../../components/SourceAdministration';

const MANAGE_ROLES = new Set(['owner', 'dpo', 'compliance_officer']);

/**
 * Gateway & storage administration. Consent submissions are stored in ONE
 * local vault folder, chosen on the business's own PC in Gateway Setup — this
 * page only explains that and keeps the Gateway source/location tools. Nothing
 * here (file contents, documents, customer data) is ever stored centrally.
 */
export default function StoragePage() {
  const { user } = useAuth();
  const canManage = !!user && MANAGE_ROLES.has(user.role);
  // Hidden while loading — see the Data Sources page's EnterpriseGatewayPanel gate.
  const { capabilities } = useCapabilities();
  const hasGateway = capabilities?.features.enterpriseGateway ?? false;

  return (
    <div>
      <h1>Gateway &amp; storage administration</h1>
      <p className="muted">
        Technical setup, for administrators. Day to day, nobody needs this page: connected folders
        are listed under <Link href="/data-sources">Sources &amp; Storage</Link>. Nothing here —
        file contents, documents, customer data — is ever sent to or stored in DPDP&apos;s central
        database; only the configuration is remembered centrally.
      </p>

      <div className="panel" style={{ marginBottom: 16 }} data-testid="vault-panel">
        <h2 style={{ marginTop: 0 }}>Local vault</h2>
        <p className="muted" style={{ fontSize: '0.85rem', marginTop: 0 }}>
          Every consent form submission is stored in one vault folder on your own PC (default{' '}
          <span className="mono">C:\DPDP_Vault</span>). Choose or change it in{' '}
          <strong>Gateway Setup → Vault &amp; exports</strong> on that PC. The six compliance
          registers are kept in <span className="mono">01_Registers</span> (the Consent Register
          workbook also holds what customers submitted; their documents and consent receipts are in{' '}
          <span className="mono">01_Registers\Consent\Customers</span>); on-demand exports (PDF,
          Excel, a person&apos;s records) are saved in <span className="mono">02_Exports</span>.
        </p>
        <ul style={{ margin: 0, paddingLeft: 18, fontSize: '0.85rem' }}>
          {VAULT_FOLDERS.map((f) => (
            <li key={f} className="mono">
              {f}
            </li>
          ))}
        </ul>
      </div>

      <div className="panel" style={{ marginBottom: 16 }}>
        <SourceAdministration />
      </div>

      {hasGateway && <GatewayStorageLocations canManage={canManage} />}
    </div>
  );
}
