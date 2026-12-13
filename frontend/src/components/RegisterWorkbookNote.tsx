import { REGISTERS, registerWorkbookPath, type RegisterKey } from '@dpdp/shared';

/**
 * "Storage details": where the Gateway keeps this register's workbook in the
 * local vault. Collapsed by default — the path is reference information, not
 * something a user needs to read to work with the register.
 */
export function RegisterWorkbookNote({ register }: { register: RegisterKey }) {
  const def = REGISTERS[register];
  return (
    <details style={{ marginTop: 12 }} data-testid={`workbook-note-${register}`}>
      <summary className="muted" style={{ fontSize: '0.85rem' }}>
        Storage details
      </summary>
      <p className="muted" style={{ fontSize: '0.85rem', margin: '6px 0 0' }}>
        Kept in your local vault by the DPDP Gateway, worksheet &ldquo;{def.sheetName}&rdquo;:{' '}
        <span className="mono">{`<vault folder>\\${registerWorkbookPath(register)}`}</span>
        {register === 'processors' &&
          '. Processors are business records kept in DPDP and written to this workbook'}
        .
      </p>
    </details>
  );
}
