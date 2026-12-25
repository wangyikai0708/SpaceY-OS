import { redirect } from 'next/navigation';
import { WorkspaceShell } from '@/components/layout/workspace-shell';
import { getSessionFromRequest, loadCurrentUser } from '@/lib/server/auth';

export const dynamic = 'force-dynamic';

export default async function WorkspaceLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  const session = await getSessionFromRequest();
  if (!session) {
    redirect('/login');
  }
  if (session.status === 'mfa_pending') {
    redirect(session.user.mfa_enabled ? '/login/mfa' : '/login/mfa?enroll=1');
  }

  const currentUser = await loadCurrentUser(session);

  return <WorkspaceShell user={currentUser}>{children}</WorkspaceShell>;
}
