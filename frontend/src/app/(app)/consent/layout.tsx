'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';

// The primary Consent workflow — everything a client normally touches.
const PRIMARY = [
  { href: '/consent/register', label: 'Register' },
  { href: '/consent/forms', label: 'Forms' },
  { href: '/consent/subjects', label: 'History' },
  { href: '/consent/customers', label: 'Customers' },
  { href: '/consent/integration', label: 'Integration' },
];

// Purposes & notices (/consent), Inventory mapping (/consent/purpose-links)
// and Webhooks (/consent/settings) are deliberately NOT in this navigation:
// they are occasional, technical screens. Nothing was removed — the pages,
// their data and APIs are unchanged and stay reachable by their links (the
// versioned purpose+notice model still underpins every consent event).

/**
 * Sub-nav for the Consent Register. The new UX model (single-screen form
 * builder + one tenant-wide embed) makes Forms / History / Integration the
 * whole everyday surface (see the note above on the screens kept out of it).
 */
export default function ConsentLayout({ children }: { children: React.ReactNode }) {
  const pathname = usePathname();
  const isCurrent = (href: string) => pathname === href || pathname.startsWith(href + '/');

  return (
    <div>
      <div className="subtabs" style={{ marginBottom: 20 }}>
        {PRIMARY.map((tab) => (
          <Link
            key={tab.href}
            href={tab.href}
            className={`subtab${isCurrent(tab.href) ? ' current' : ''}`}
          >
            {tab.label}
          </Link>
        ))}
      </div>
      {children}
    </div>
  );
}
