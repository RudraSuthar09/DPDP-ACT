import { registerWorkbookPath, type RegisterKey } from '@dpdp/shared';

/** Where the Gateway keeps this register's consolidated workbook. */
export function RegisterWorkbookNote({ register }: { register: RegisterKey }) {
  return (
    <p
      className="muted"
      style={{ fontSize: '0.85rem', marginTop: 0 }}
      data-testid={`workbook-note-${register}`}
    >
      Consolidated workbook, kept up to date by the DPDP Gateway:{' '}
      <span className="mono">{`<vault folder>\\${registerWorkbookPath(register)}`}</span>. Open a
      record to see and edit all its register columns.
    </p>
  );
}
