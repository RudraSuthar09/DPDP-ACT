'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useState } from 'react';
import type { ThirdPartyProcessor } from '@dpdp/shared';
import { apiFetch, ApiError } from '../../../../lib/api';
import { PageHeader } from '../../../../components/PageHeader';
import { ProcessorForm } from '../../../../components/ProcessorForm';
import { useToast } from '../../../../components/Toast';

export default function NewProcessorPage() {
  const router = useRouter();
  const { showToast } = useToast();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function onSubmit(values: Record<string, string>) {
    setBusy(true);
    setError(null);
    try {
      const res = await apiFetch<{ processor: ThirdPartyProcessor }>('/processors', {
        method: 'POST',
        body: { fields: values },
      });
      showToast(`Processor ${res.processor.vendorId} added.`);
      router.push(`/processors/${res.processor.id}`);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not add this processor.');
      setBusy(false);
    }
  }

  return (
    <div>
      <p>
        <Link href="/processors?view=manage">← Third Party Processors</Link>
      </p>
      <PageHeader
        title="Add processor"
        subtitle="A Vendor ID (VND-001, VND-002…) is generated when you save."
      />
      {error && <div className="error">{error}</div>}
      <ProcessorForm
        initial={{ Status: 'Active' }}
        submitLabel="Add processor"
        busy={busy}
        onSubmit={(v) => void onSubmit(v)}
        onCancel={() => router.push('/processors?view=manage')}
      />
    </div>
  );
}
