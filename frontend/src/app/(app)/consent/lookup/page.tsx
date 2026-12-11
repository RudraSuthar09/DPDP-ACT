'use client';

import { useRouter } from 'next/navigation';
import { useEffect } from 'react';

/**
 * Customer lookup became the Customer Directory (/consent/customers), which
 * keeps the exact lookup form. This route stays so old links and bookmarks
 * still land in the right place.
 */
export default function CustomerLookupRedirect() {
  const router = useRouter();
  useEffect(() => {
    router.replace('/consent/customers');
  }, [router]);
  return <p className="muted">Opening Customers…</p>;
}
