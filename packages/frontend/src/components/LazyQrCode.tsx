import { useEffect, useState, type ComponentType, type ReactNode } from 'react';
import { ErrorBoundary } from './ErrorBoundary';
import { LoadingBlock } from './ui';

type QrCodeComponent = ComponentType<{ value: string; label: string; className?: string }>;
export type QrLoader = () => Promise<QrCodeComponent>;

// Loaded on demand so uqr stays out of the start page bundle.
export const loadQrCode: QrLoader = () => import('./QrCode').then((module) => module.QrCode);

interface LazyQrCodeProps {
  value: string;
  // what the code is for (its accessible name), and what to show while it loads or when it cannot be shown
  label: string;
  loading: string;
  unavailable: string;
  load?: QrLoader;
}

export function LazyQrCode({ value, label, loading, unavailable, load = loadQrCode }: LazyQrCodeProps): ReactNode {
  const [Qr, setQr] = useState<QrCodeComponent | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let active = true;
    setFailed(false);
    void load().then(
      (Loaded) => {
        if (active) setQr(() => Loaded);
      },
      () => {
        if (active) setFailed(true);
      },
    );
    return () => {
      active = false;
    };
  }, [load]);

  if (failed) return <p className="hint">{unavailable}</p>;
  if (Qr === null) return <LoadingBlock label={loading} className="py-2" />;
  return (
    <ErrorBoundary resetKey={value} fallback={() => <p className="hint">{unavailable}</p>}>
      <Qr value={value} label={label} />
    </ErrorBoundary>
  );
}
