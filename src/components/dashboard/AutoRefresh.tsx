"use client";

import { useEffect, useRef } from "react";
import { useRouter } from "next/navigation";

/**
 * Light polling refresh (fixer round): while any repo row has a queued or
 * running report job, revalidate the RSC every few seconds so "no report
 * yet" flips to the score without a manual reload. Stops as soon as the
 * parent renders with no active jobs (this island is conditionally mounted).
 */
export function AutoRefresh({ intervalMs = 5000 }: { intervalMs?: number }) {
  const router = useRouter();
  const ticks = useRef(0);

  useEffect(() => {
    const id = setInterval(() => {
      ticks.current += 1;
      // Give up polling after ~5 minutes (60 ticks) — the heartbeat covers
      // slower runs; the next navigation or action re-renders anyway.
      if (ticks.current > 60) {
        clearInterval(id);
        return;
      }
      router.refresh();
    }, intervalMs);
    return () => clearInterval(id);
  }, [router, intervalMs]);

  return (
    <p className="flex items-center gap-2 text-xs text-slate-400" role="status">
      <span className="inline-block h-2 w-2 animate-pulse rounded-full bg-blue-500" />
      Report job in progress — this page refreshes automatically…
    </p>
  );
}
