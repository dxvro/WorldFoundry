import { useMemo, type ReactNode } from 'react';
import { encode } from 'uqr';

// Combines dark modules into one SVG path by merging horizontal runs per row.
export function qrPath(data: readonly (readonly boolean[])[]): string {
  const parts: string[] = [];
  for (let y = 0; y < data.length; y++) {
    const row = data[y];
    if (row === undefined) continue;
    let x = 0;
    while (x < row.length) {
      if (row[x] !== true) {
        x++;
        continue;
      }
      const start = x;
      while (x < row.length && row[x] === true) x++;
      parts.push(`M${start} ${y}h${x - start}v1h-${x - start}z`);
    }
  }
  return parts.join('');
}

// Always rendered black on white so phone cameras can scan it reliably in dark mode.
export function QrCode({ value, label, className }: { value: string; label: string; className?: string }): ReactNode {
  const { size, path } = useMemo(() => {
    const { data, size } = encode(value, { ecc: 'M', border: 4 });
    return { size, path: qrPath(data) };
  }, [value]);

  return (
    <svg
      viewBox={`0 0 ${size} ${size}`}
      role="img"
      aria-label={label}
      shapeRendering="crispEdges"
      className={className ?? 'size-48 max-w-full rounded-lg bg-white'}
    >
      <rect width={size} height={size} fill="#ffffff" />
      <path d={path} fill="#000000" />
    </svg>
  );
}
