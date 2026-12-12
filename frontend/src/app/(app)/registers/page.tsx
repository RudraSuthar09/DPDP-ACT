'use client';

import Link from 'next/link';
import { REGISTERS, REGISTER_KEYS, registerWorkbookPath } from '@dpdp/shared';
import { PageHeader } from '../../../components/PageHeader';

/** The seven registers kept in the local vault. */
export default function RegistersIndex() {
  return (
    <div>
      <PageHeader
        title="Registers"
        subtitle="The DPDP registers, kept as Excel workbooks in your local vault and opened here through your Gateway."
      />
      <div className="table-wrap">
        <table data-testid="registers-index">
          <thead>
            <tr>
              <th>Register</th>
              <th>Columns</th>
              <th>Workbook</th>
            </tr>
          </thead>
          <tbody>
            {REGISTER_KEYS.map((k) => (
              <tr key={k}>
                <td>
                  <Link href={`/registers/${k}`}>{REGISTERS[k].title}</Link>
                </td>
                <td>{REGISTERS[k].columns.length}</td>
                <td className="mono">{registerWorkbookPath(k)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
