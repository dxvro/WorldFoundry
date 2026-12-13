import { useEffect, type ReactNode } from 'react';
import { useAuth } from '../auth/AuthProvider';
import { ActivitySection } from '../components/ActivityLog';
import { OwnPasswordSection } from '../components/OwnPasswordSection';
import { Section } from '../components/ui';
import { useI18n } from '../i18n';

// What an operator sees instead of the System page: who they are, their password and the activity of their servers
export function AccountPage(): ReactNode {
  const { t } = useI18n();
  const a = t.accounts;
  const { name, role, servers } = useAuth();

  useEffect(() => {
    document.title = a.page.documentTitle;
  }, [a]);

  return (
    <div className="space-y-5">
      <h1 className="text-xl">{a.page.title}</h1>
      <Section title={name ?? a.page.title}>
        <p>{name === null ? a.page.sharedGuest : a.page.signedInAs(name, role === 'guest' ? a.roles.guest : a.roles.operator)}</p>
        <p className="hint mt-1">{servers === null ? a.page.unrestricted : a.page.restricted(servers.length)}</p>
      </Section>
      {name === null ? null : <OwnPasswordSection />}
      <ActivitySection />
    </div>
  );
}
