import { redirect } from 'next/navigation';

/** Where each register now lives: inside its own module (records view). */
const MODULE_ROUTE: Record<string, string> = {
  consent: '/consent/register',
  inventory: '/inventory',
  breach: '/breach',
  dpr: '/dprequest',
  grievance: '/grievance',
  processors: '/processors',
  checklist: '/checklist',
};

/** Old /registers/<key> links open the register inside its module. */
export default async function RegisterRedirect({
  params,
}: {
  params: Promise<{ register: string }>;
}) {
  const { register } = await params;
  const target = MODULE_ROUTE[register];
  redirect(target ? (target === '/checklist' ? target : `${target}?view=records`) : '/dashboard');
}
