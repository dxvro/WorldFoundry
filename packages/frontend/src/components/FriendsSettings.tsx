import type { ReactNode } from 'react';
import { tailscaleApi } from '../lib/endpoints';
import { useQuery } from '../lib/useQuery';
import { AccountsSection } from './AccountSettings';
import { GuestSection } from './GuestSettings';
import { InvitesSection } from './InviteSettings';
import { TailscaleSection } from './TailscaleSettings';

// System > Friends: inviting friends, their accounts, and how they reach this machine
// active: whether its tab is the visible one; it stays built while another one is open
export function FriendsSettings({ active }: { active: boolean }): ReactNode {
  const tailscale = useQuery((signal) => tailscaleApi.state(signal), []);
  return (
    <>
      <InvitesSection tailscale={tailscale.data} />
      <AccountsSection />
      <TailscaleSection query={tailscale} active={active} />
      <GuestSection />
    </>
  );
}
