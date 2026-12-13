import { Component, Suspense, useEffect, useRef, useState, type ReactNode } from 'react';
import { useI18n } from '../i18n';
import {
  isPreloadError,
  reloadAfterPreloadError,
  reloadWhenReachable,
  type PreloadReloadOptions,
  type PreloadRetryOptions,
} from '../lib/preloadError';
import { Button, ErrorNotice, LoadingBlock } from './ui';

function ErrorFallback({
  error,
  title,
  retrying = false,
  onRetry,
}: {
  error: unknown;
  title?: string;
  retrying?: boolean;
  onRetry: () => void;
}): ReactNode {
  const { t } = useI18n();
  return (
    <ErrorNotice
      error={error}
      title={title ?? t.shell.loadFailed}
      action={
        <Button size="sm" loading={retrying} onClick={onRetry}>
          {t.common.retry}
        </Button>
      }
    />
  );
}

interface ErrorBoundaryProps {
  children: ReactNode;
  // changing this clears a caught error (e.g. when navigating to another route or tab)
  resetKey?: string | number;
  title?: string;
  onRetry?: () => void;
  fallback?: (error: unknown, retry: () => void) => ReactNode;
}

interface ErrorBoundaryState {
  hasError: boolean;
  error: unknown;
}

export class ErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  constructor(props: ErrorBoundaryProps) {
    super(props);
    this.state = { hasError: false, error: null };
  }

  static getDerivedStateFromError(error: unknown): ErrorBoundaryState {
    return { hasError: true, error };
  }

  override componentDidUpdate(prevProps: ErrorBoundaryProps): void {
    if (this.state.hasError && prevProps.resetKey !== this.props.resetKey) {
      this.setState({ hasError: false, error: null });
    }
  }

  private readonly retry = (): void => {
    if (this.props.onRetry !== undefined) {
      this.props.onRetry();
      return;
    }
    this.setState({ hasError: false, error: null });
  };

  override render(): ReactNode {
    if (this.state.hasError) {
      if (this.props.fallback !== undefined) return this.props.fallback(this.state.error, this.retry);
      return <ErrorFallback error={this.state.error} {...(this.props.title === undefined ? {} : { title: this.props.title })} onRetry={this.retry} />;
    }
    return this.props.children;
  }
}

export function reloadPage(options?: PreloadRetryOptions): Promise<boolean> {
  return reloadWhenReachable(options);
}

interface LazyErrorFallbackProps {
  error: unknown;
  onRetry?: () => void;
  reloadOptions?: Omit<PreloadReloadOptions, 'signal'>;
}

function LazyErrorFallback({ error, onRetry, reloadOptions }: LazyErrorFallbackProps): ReactNode {
  const [retrying, setRetrying] = useState(false);
  const autoProbeRef = useRef<AbortController | null>(null);
  const retryProbeRef = useRef<AbortController | null>(null);
  const retryingRef = useRef(false);
  const optionsRef = useRef(reloadOptions);

  useEffect(() => {
    optionsRef.current = reloadOptions;
  });

  useEffect(() => {
    if (!isPreloadError(error)) return;
    const controller = new AbortController();
    autoProbeRef.current = controller;
    const options = optionsRef.current;
    const reloadCallOptions: PreloadReloadOptions = {
      ...(options === undefined ? {} : options),
      signal: controller.signal,
    };
    void reloadAfterPreloadError(error, reloadCallOptions).finally(() => {
      if (autoProbeRef.current === controller) autoProbeRef.current = null;
    });
    return () => {
      controller.abort();
      if (autoProbeRef.current === controller) autoProbeRef.current = null;
    };
  }, [error]);

  useEffect(
    () => () => {
      retryProbeRef.current?.abort();
      retryProbeRef.current = null;
      retryingRef.current = false;
    },
    [],
  );

  const handleRetry = (): void => {
    if (onRetry !== undefined) {
      onRetry();
      return;
    }
    if (retryingRef.current) return;
    autoProbeRef.current?.abort();
    retryingRef.current = true;
    setRetrying(true);
    const controller = new AbortController();
    retryProbeRef.current = controller;
    const options = optionsRef.current;
    const retryOptions: PreloadRetryOptions = {
      ...(options?.storage === undefined ? {} : { storage: options.storage }),
      ...(options?.reload === undefined ? {} : { reload: options.reload }),
      ...(options?.fetch === undefined ? {} : { fetch: options.fetch }),
      signal: controller.signal,
    };
    void reloadWhenReachable(retryOptions).finally(() => {
      if (retryProbeRef.current === controller) retryProbeRef.current = null;
      if (!controller.signal.aborted) {
        retryingRef.current = false;
        setRetrying(false);
      }
    });
  };

  return <ErrorFallback error={error} retrying={retrying} onRetry={handleRetry} />;
}

interface LazyBoundaryProps {
  children: ReactNode;
  resetKey?: string | number;
  loadingLabel?: string;
  loadingClassName?: string;
  onRetry?: () => void;
  reloadOptions?: Omit<PreloadReloadOptions, 'signal'>;
}

// Wraps a React.lazy region with an error boundary (reloading only when the server answers) and a LoadingBlock fallback.
export function LazyBoundary({ children, resetKey, loadingLabel, loadingClassName, onRetry, reloadOptions }: LazyBoundaryProps): ReactNode {
  return (
    <ErrorBoundary
      {...(resetKey === undefined ? {} : { resetKey })}
      fallback={(error) => (
        <LazyErrorFallback
          error={error}
          {...(onRetry === undefined ? {} : { onRetry })}
          {...(reloadOptions === undefined ? {} : { reloadOptions })}
        />
      )}
    >
      <Suspense
        fallback={
          <LoadingBlock
            {...(loadingLabel === undefined ? {} : { label: loadingLabel })}
            {...(loadingClassName === undefined ? {} : { className: loadingClassName })}
          />
        }
      >
        {children}
      </Suspense>
    </ErrorBoundary>
  );
}
