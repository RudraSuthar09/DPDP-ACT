import Link from 'next/link';
import { registerWorkbookPath, type RegisterKey } from '@dpdp/shared';

/** Where the Gateway keeps this register's consolidated workbook, and a link to open it. */
export function RegisterWorkbookNote({ register }: { register: RegisterKey }) {
  return (
    <p
      className="muted"
      style={{ fontSize: '0.85rem', marginTop: 0 }}
      data-testid={`workbook-note-${register}`}
    >
      Consolidated workbook, kept up to date by the DPDP Gateway:{' '}
      <span className="mono">{`<vault folder>\\${registerWorkbookPath(register)}`}</span>.{' '}
      <Link href={`/registers/${register}`} data-testid={`open-register-${register}`}>
        Open the Excel register
      </Link>{' '}
      to add, import, export or edit rows in it.
    </p>
  );
}
