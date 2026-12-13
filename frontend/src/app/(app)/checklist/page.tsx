'use client';

import { Suspense } from 'react';
import { ModuleRegisterViews } from '../../../components/ModuleRegisterViews';

/** Compliance Checklist: the 11-column checklist with its 15 predefined controls. */
export default function ComplianceChecklistPage() {
  return (
    <Suspense>
      <ModuleRegisterViews
        register="checklist"
        title="Compliance Checklist"
        subtitle="Your DPDP compliance controls: status, owners, evidence and target dates."
      />
    </Suspense>
  );
}
