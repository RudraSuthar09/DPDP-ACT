import { redirect } from 'next/navigation';

/** The registers are now part of their modules; the old index opens the dashboard. */
export default function RegistersIndex() {
  redirect('/dashboard');
}
