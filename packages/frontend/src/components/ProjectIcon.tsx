import { Package } from 'lucide-react';
import { useState, type ReactNode } from 'react';

// Only https images are rendered; anything else is ignored and the fallback tile shows instead.
export function safeIconUrl(value: string | null): string | null {
  if (value === null) return null;
  try {
    return new URL(value).protocol === 'https:' ? value : null;
  } catch {
    return null;
  }
}

export function ProjectIcon({ url, title }: { url: string | null; title: string }): ReactNode {
  const [failed, setFailed] = useState(false);
  const safe = safeIconUrl(url);
  // the letter tile sits behind the image, so a slow or broken icon never leaves an empty box
  return (
    <span className="relative grid size-12 shrink-0 place-items-center overflow-hidden rounded-lg bg-raised text-lg font-semibold text-dim">
      <span aria-hidden>{Array.from(title.trim())[0]?.toUpperCase() ?? <Package className="size-5" />}</span>
      {safe === null || failed ? null : (
        <img src={safe} alt="" width={48} height={48} loading="lazy" referrerPolicy="no-referrer" onError={() => setFailed(true)} className="absolute inset-0 size-full object-cover" />
      )}
    </span>
  );
}
