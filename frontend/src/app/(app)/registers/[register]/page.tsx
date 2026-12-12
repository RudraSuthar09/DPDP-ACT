'use client';

import { useParams } from 'next/navigation';
import { isRegisterKey } from '@dpdp/shared';
import { RegisterPage } from '../../../../components/RegisterPage';

/** /registers/<key> — any of the seven registers, read from the local vault. */
export default function RegisterRoute() {
  const params = useParams<{ register: string }>();
  const key = params?.register ?? '';
  if (!isRegisterKey(key)) {
    return <div className="notice">Unknown register.</div>;
  }
  return <RegisterPage key={key} registerKey={key} />;
}
