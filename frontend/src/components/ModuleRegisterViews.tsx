'use client';

import Link from 'next/link';
import { usePathname, useSearchParams } from 'next/navigation';
import type { ReactNode } from 'react';
import type { RegisterKey } from '@dpdp/shared';
import { PageHeader } from './PageHeader';
import { RegisterPage, type RegisterSection } from './RegisterPage';

export interface ModuleWorkflow {
  /** The `?view=` value that opens it, e.g. "inbox". */
  view: string;
  label: string;
  content: ReactNode;
  /** Still reachable by its link, but not offered as a button. */
  hidden?: boolean;
}

function AddIcon() {
  return (
    <svg
      width="22"
      height="22"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
    >
      <path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z" />
      <path d="M14 3v5h5M12 11v6M9 14h6" />
    </svg>
  );
}

function SheetIcon() {
  return (
    <svg
      width="22"
      height="22"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
    >
      <rect x="3" y="4" width="18" height="16" rx="2" />
      <path d="M3 9h18M3 14h18M9 4v16" />
    </svg>
  );
}

/**
 * One module page, the same in all seven modules:
 *   - two cards at the top — Add Records (default) and View Data — for the
 *     module's artifact register, kept in the local vault (RegisterPage);
 *   - the module's specialised workflows (inbox, queue, incidents, …) as
 *     secondary buttons in the header, opened with `?view=<workflow>`. They
 *     keep working from DPDP even while the Gateway is unavailable.
 * `?view=records` (older links) opens View Data.
 */
export function ModuleRegisterViews({
  register,
  title,
  subtitle,
  workflows = [],
}: {
  register: RegisterKey;
  title: string;
  subtitle?: ReactNode;
  workflows?: ModuleWorkflow[];
}) {
  const pathname = usePathname();
  const params = useSearchParams();
  const view = params?.get('view') ?? 'add';
  const workflow = workflows.find((w) => w.view === view);
  const section: RegisterSection = view === 'data' || view === 'records' ? 'data' : 'add';
  const href = (v: string) => `${pathname}?view=${v}`;

  const cards = [
    {
      view: 'add',
      title: 'Add Records',
      text: 'Add a record by hand, or import existing records from the Excel template.',
      icon: <AddIcon />,
    },
    {
      view: 'data',
      title: 'View Data',
      text: 'See every record in the register, with search, filters and full details.',
      icon: <SheetIcon />,
    },
  ];

  const visibleWorkflows = workflows.filter((w) => !w.hidden);

  return (
    <div data-testid={`module-${register}`} data-tour={`${register}-module`}>
      <PageHeader
        title={title}
        subtitle={subtitle}
        actions={
          visibleWorkflows.length > 0 && (
            <nav className="module-secondary" aria-label={`${title} workflows`}>
              {visibleWorkflows.map((w) => (
                <Link
                  key={w.view}
                  href={href(w.view)}
                  className={workflow?.view === w.view ? 'current' : undefined}
                  data-testid={`module-view-${w.view}`}
                  scroll={false}
                >
                  {w.label}
                </Link>
              ))}
            </nav>
          )
        }
      />

      {workflow ? (
        <>
          <Link href={href('add')} className="module-back" data-testid="module-back" scroll={false}>
            ← Back to {title}
          </Link>
          {workflow.content}
        </>
      ) : (
        <>
          <div className="module-cards" role="tablist" aria-label={`${title} register`}>
            {cards.map((c) => {
              const current = section === c.view;
              return (
                <Link
                  key={c.view}
                  href={href(c.view)}
                  className={`module-card${current ? ' current' : ''}`}
                  role="tab"
                  aria-selected={current}
                  data-testid={`module-view-${c.view}`}
                  scroll={false}
                >
                  <span className="module-card-icon">{c.icon}</span>
                  <span>
                    <span className="module-card-title" style={{ display: 'block' }}>
                      {c.title}
                    </span>
                    <span className="module-card-text" style={{ display: 'block' }}>
                      {c.text}
                    </span>
                  </span>
                </Link>
              );
            })}
          </div>
          <RegisterPage key={register} registerKey={register} section={section} />
        </>
      )}
    </div>
  );
}
