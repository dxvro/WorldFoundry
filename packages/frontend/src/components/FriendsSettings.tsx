import type { ReactNode } from 'react';
import { tailscaleApi } from '../lib/endpoints';
import { useQuery } from '../lib/useQuery';
import { AccountsSection } from './AccountSettings';
import { GuestSection } from './GuestSettings';
import { InvitesSection } from './InviteSettings';
import { TailscaleSection } from './TailscaleSettings';

// System > Friends: inviting friends, their accounts, and how they reach this machine
export function FriendsSettings(): ReactNode {
  const tailscale = useQuery((signal) => tailscaleApi.state(signal), []);
  return (
    <>
      <InvitesSection tailscale={tailscale.data} />
      <AccountsSection />
      <TailscaleSection query={tailscale} />
      <GuestSection />
    </>
  );
}
