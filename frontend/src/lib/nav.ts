/**
 * The left-nav model. The five product modules plus the cross-cutting Audit Log.
 *
 * `active: false` items are shown but not linked — marked "Coming in your pilot".
 * They are NOT faked with dummy data (that would misrepresent what exists); they
 * are honestly labelled as not-yet-built. Data Inventory, Consent Register
 * (purpose + notice setup, and the per-subject consent timeline), the
 * Grievance Register (staff inbox over the shared request substrate), Team,
 * Dashboard, and the Audit Log are live in this shell.
 */
export interface NavItem {
  href: string;
  label: string;
  active: boolean;
  /** Note shown next to inactive items. */
  note?: string;
}

export const OVERVIEW_NAV: NavItem[] = [{ href: '/dashboard', label: 'Dashboard', active: true }];

export const MODULE_NAV: NavItem[] = [
  { href: '/inventory', label: 'Data Inventory', active: true },
  { href: '/consent/register', label: 'Consent Register', active: true },
  { href: '/grievance', label: 'Grievance Register', active: true },
  { href: '/dprequest', label: 'Data Principal Requests', active: true },
  { href: '/breach', label: 'Breach Register', active: true },
  { href: '/processors', label: 'Third Party Processors', active: true },
];

/** The seven registers, opened from the local vault through the Gateway
 *  (sheet names in the files may be spelt differently; these are not). */
export const REGISTER_NAV: NavItem[] = [
  { href: '/registers/consent', label: 'Consent Register', active: true },
  { href: '/registers/inventory', label: 'Data Inventory', active: true },
  { href: '/registers/breach', label: 'Data Breach Tracker', active: true },
  { href: '/registers/dpr', label: 'Data Principal Request Register', active: true },
  { href: '/registers/grievance', label: 'Grievance Register', active: true },
  { href: '/registers/processors', label: 'Third Party Processor Register', active: true },
  { href: '/registers/checklist', label: 'DPDP Compliance Checklist', active: true },
];

export const PLATFORM_NAV: NavItem[] = [
  { href: '/team', label: 'Team', active: true },
  // ONE customer-facing entry for every connected location, reading and
  // writing alike. `/storage` is still a live route (existing bookmarks and
  // links keep working) — it is the administrator's advanced storage page,
  // reached from a link on this one rather than from the nav.
  { href: '/data-sources', label: 'Sources & Storage', active: true },
  { href: '/audit', label: 'Audit Log', active: true },
  { href: '/settings/notifications', label: 'Notifications', active: true },
  { href: '/settings', label: 'Settings', active: true },
];
