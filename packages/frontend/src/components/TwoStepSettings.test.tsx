import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../i18n';
import { mockApi } from '../test/mockApi';
import { qrPath } from './QrCode';
import type { QrLoader } from './LazyQrCode';
import { TwoStepSection } from './TwoStepSettings';

const SECRET = 'JBSWY3DPEHPK3PXP';
const URI = `otpauth://totp/WorldFoundry:owner?secret=${SECRET}&issuer=WorldFoundry`;

function setupApi() {
  let enabled = false;
  return mockApi({
    'GET /api/auth/totp': () => ({ body: { enabled, available: true } }),
    'POST /api/auth/totp/setup': () => ({ body: { secret: SECRET, uri: URI } }),
    'POST /api/auth/totp/enable': () => {
      enabled = true;
      return { body: { enabled: true, available: true } };
    },
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('qrPath', () => {
  it('merges adjacent dark modules into one SVG path', () => {
    expect(
      qrPath([
        [false, true, true],
        [true, false, true],
      ]),
    ).toBe('M1 0h2v1h-2zM0 1h1v1h-1zM2 1h1v1h-1z');
  });
});

describe('TwoStepSection QR code', () => {
  it('renders a black-on-white single-path SVG QR code above the link and manual key', async () => {
    const api = setupApi();
    const user = userEvent.setup();
    render(
      <I18nProvider>
        <TwoStepSection />
      </I18nProvider>,
    );

    await user.click(await screen.findByRole('button', { name: 'Set up two-step login' }));
    await user.type(screen.getByLabelText('Current password'), 'correct-password');
    await user.click(screen.getByRole('button', { name: 'Continue' }));

    const qr = await screen.findByRole('img', { name: 'QR code for the authenticator app' });
    expect(qr.tagName.toLowerCase()).toBe('svg');
    const paths = qr.querySelectorAll('path');
    expect(paths).toHaveLength(1);
    expect(paths[0]).toHaveAttribute('fill', '#000000');
    expect(paths[0]?.getAttribute('d')).toMatch(/^M\d+ \d+h\d+v1h-\d+z/);
    expect(qr.querySelector('rect')).toHaveAttribute('fill', '#ffffff');

    const link = screen.getByRole('link', { name: 'Open in the authenticator app' });
    expect(link).toHaveAttribute('href', URI);
    const secretText = screen.getByText('JBSW Y3DP EHPK 3PXP');
    expect(qr.compareDocumentPosition(link) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(qr.compareDocumentPosition(secretText) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    await user.type(screen.getByLabelText('Code'), '123456');
    await user.click(screen.getByRole('button', { name: 'Switch on' }));
    expect(await screen.findByText('Two-step login is on. From now on the sign-in asks for a code.')).toBeInTheDocument();
    expect(api.callsTo('POST /api/auth/totp/enable')).toHaveLength(1);
  });

  it('keeps the rest of the setup working when loading the QR code fails', async () => {
    const api = setupApi();
    const failingLoader: QrLoader = () => Promise.reject(new Error('chunk unavailable'));
    const user = userEvent.setup();
    render(
      <I18nProvider>
        <TwoStepSection loadQr={failingLoader} />
      </I18nProvider>,
    );

    await user.click(await screen.findByRole('button', { name: 'Set up two-step login' }));
    await user.type(screen.getByLabelText('Current password'), 'correct-password');
    await user.click(screen.getByRole('button', { name: 'Continue' }));

    expect(await screen.findByText(/The QR code could not be loaded/)).toBeInTheDocument();
    expect(screen.queryByRole('img', { name: 'QR code for the authenticator app' })).not.toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Open in the authenticator app' })).toHaveAttribute('href', URI);
    expect(screen.getByText('JBSW Y3DP EHPK 3PXP')).toBeInTheDocument();

    await user.type(screen.getByLabelText('Code'), '654321');
    await user.click(screen.getByRole('button', { name: 'Switch on' }));
    await waitFor(() => expect(api.callsTo('POST /api/auth/totp/enable')).toHaveLength(1));
    expect(await screen.findByText('Two-step login is on. From now on the sign-in asks for a code.')).toBeInTheDocument();
  });
});
