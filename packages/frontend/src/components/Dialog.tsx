import { X } from 'lucide-react';
import { useId, useLayoutEffect, useRef, type ReactNode } from 'react';
import { useI18n } from '../i18n';
import { leavingDialog } from '../lib/motion';
import { Button } from './ui';

interface DialogProps {
  open: boolean;
  title: string;
  onClose: () => void;
  children: ReactNode;
  footer?: ReactNode;
}

// The native <dialog> provides the focus trap, Escape handling and the inert backdrop.
export function Dialog({ open, title, onClose, children, footer }: DialogProps): ReactNode {
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const { t } = useI18n();

  // before the next frame is painted: the picture that fades out (leavingDialog) has a backdrop of its own
  useLayoutEffect(() => {
    const dialog = ref.current;
    if (dialog === null) return;
    if (open && !dialog.open) dialog.showModal();
    if (!open && dialog.open) dialog.close();
  }, [open]);

  return (
    <dialog
      ref={ref}
      aria-labelledby={titleId}
      onCancel={(event) => {
        event.preventDefault();
        onClose();
      }}
      onClick={(event) => {
        if (event.target === ref.current) onClose();
      }}
      className="m-auto w-[min(32rem,calc(100vw-2rem))] max-w-none glass-float rounded-3xl p-0"
    >
      {open ? (
        <div ref={leavingDialog} className="flex max-h-[calc(100dvh-2rem)] flex-col">
          <div className="flex items-start justify-between gap-3 px-6 pt-5 pb-2">
            <h2 id={titleId} className="py-1 text-lg">
              {title}
            </h2>
            <Button variant="ghost" size="sm" iconOnly icon={X} onClick={onClose}>
              {t.common.close}
            </Button>
          </div>
          <div className="space-y-4 overflow-y-auto px-6 pt-2 pb-5">{children}</div>
          {footer === undefined ? null : <div className="flex flex-wrap justify-end gap-2 px-6 pt-1 pb-6">{footer}</div>}
        </div>
      ) : null}
    </dialog>
  );
}
