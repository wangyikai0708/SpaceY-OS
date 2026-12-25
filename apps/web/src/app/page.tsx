import { redirect } from 'next/navigation';
import { getSessionFromRequest, isAdminRole } from '@/lib/server/auth';

export const dynamic = 'force-dynamic';

export default async function HomePage() {
  const session = await getSessionFromRequest();
  if (!session) {
    redirect('/login');
  }
  if (session.status === 'mfa_pending') {
    redirect(session.user.mfa_enabled ? '/login/mfa' : '/login/mfa?enroll=1');
  }
  if (isAdminRole(session.user.role)) {
    redirect('/admin/overview');
  }
  redirect('/mail');
}
