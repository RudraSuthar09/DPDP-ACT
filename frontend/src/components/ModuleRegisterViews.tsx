'use client';

import Link from 'next/link';
import { usePathname, useSearchParams } from 'next/navigation';
import type { ReactNode } from 'react';
import { REGISTERS, type RegisterKey } from '@dpdp/shared';
import { PageHeader } from './PageHeader';
import { RegisterPage } from './RegisterPage';

/**
 * One module page with two views, switched by `?view=`:
 *   - the module's register records (default): the artifact register read
 *     from the local vault through the Gateway — add, import, export, view,
 *     edit (RegisterPage);
 *   - the module's own operational workflow (tickets, incidents, …), which
 *     keeps working from DPDP even while the Gateway is unavailable.
 */
export function ModuleRegisterViews({
  register,
  title,
  subtitle,
  workflowView,
  workflowLabel,
  workflow,
}: {
  register: RegisterKey;
  title: string;
  subtitle?: ReactNode;
  /** The `?view=` value that opens the workflow, e.g. "inbox". */
  workflowView: string;
  workflowLabel: string;
  workflow: ReactNode;
}) {
  const pathname = usePathname();
  const params = useSearchParams();
  const showWorkflow = params?.get('view') === workflowView;
  const tabs = [
    {
      view: 'records',
      label: `Register records (${REGISTERS[register].columns.length} columns)`,
      current: !showWorkflow,
    },
    { view: workflowView, label: workflowLabel, current: showWorkflow },
  ];

  return (
    <div data-testid={`module-${register}`}>
      <PageHeader title={title} subtitle={subtitle} />
      <div className="subtabs" style={{ marginBottom: 16 }} role="tablist">
        {tabs.map((t) => (
          <Link
            key={t.view}
            href={`${pathname}?view=${t.view}`}
            className={`subtab${t.current ? ' current' : ''}`}
            role="tab"
            aria-selected={t.current}
            data-testid={`module-view-${t.view}`}
            scroll={false}
          >
            {t.label}
          </Link>
        ))}
      </div>
      {showWorkflow ? workflow : <RegisterPage key={register} registerKey={register} embedded />}
    </div>
  );
}
