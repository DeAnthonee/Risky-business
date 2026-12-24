import { useState } from 'react';

export function ShareButton({ url, title, label = 'Share' }: { url: string; title: string; label?: string }) {
  const [copied, setCopied] = useState(false);
  const share = async () => {
    const touch = typeof window !== 'undefined' && window.matchMedia?.('(pointer: coarse)').matches;
    if (touch && typeof navigator.share === 'function') {
      try {
        await navigator.share({ title, url });
        return;
      } catch {
      }
    }
    try {
      await navigator.clipboard.writeText(url);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
    }
  };
  return (
    <button className="small" onClick={share} title="Share a link (with a preview of the board)">
      {copied ? 'Link copied!' : `🔗 ${label}`}
    </button>
  );
}
