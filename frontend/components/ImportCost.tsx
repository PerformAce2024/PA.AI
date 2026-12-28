"use client";

import { useEffect, useState } from "react";
import { errorText, estimateImport, estimateRetry, type ImportEstimate, type EstimateTotals } from "@/lib/api";

export function usd(amount: string) {
  const value = Number(amount);
  return value.toLocaleString("en-US", {
    style: "currency", currency: "USD", minimumFractionDigits: 2,
    maximumFractionDigits: Math.abs(value) < 0.001 ? 6 : 4,
  });
}

export function useEstimate(files: File[], projectId: string, issue: string) {
  const [version, setVersion] = useState(0);
  const [result, setResult] = useState<{
    files: File[]; projectId: string; version: number; estimate?: ImportEstimate; error?: string;
  }>();
  useEffect(() => {
    if (!files.length || !projectId || issue) {
      setResult(undefined);
      return;
    }
    const cancel = new AbortController();
    const timer = window.setTimeout(async () => {
      const key = { files, projectId, version };
      try {
        const estimate = await estimateImport(projectId === "new" ? null : Number(projectId), files, cancel.signal);
        if (!cancel.signal.aborted) setResult({ ...key, estimate });
      } catch (caught) {
        if (!cancel.signal.aborted) setResult({ ...key, error: errorText(caught, "Cost estimate unavailable.") });
      }
    }, 350);
    return () => { window.clearTimeout(timer); cancel.abort(); };
  }, [files, projectId, version, issue]);

  // Never show or approve an earlier draft, even during the debounce interval.
  const current = result?.files === files && result.projectId === projectId && result.version === version ? result : null;
  return { estimate: current?.estimate, error: issue || current?.error, refresh: () => setVersion((n) => n + 1) };
}

function Counts({ item }: { item: EstimateTotals }) {
  return <>{item.input_tokens.toLocaleString()} input tokens · {item.output_tokens.toLocaleString()} output tokens · {item.calls} {item.calls === 1 ? "call" : "calls"}</>;
}

export function CostOverview({ estimate }: { estimate: ImportEstimate }) {
  const { total, model, max_attempts } = estimate;
  return (
    <div className="rounded-2xl border border-[#c1ded3] bg-[#ebf6f0] p-4 text-sm">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="font-semibold">Estimated summary cost · USD</span>
        <strong className="text-2xl tabular-nums text-[var(--teal)]">{usd(total.usd)}</strong>
      </div>
      {total.calls ? (
        <>
          <p className="mt-1">Estimated range {usd(total.low)} – {usd(total.high)} · {model}</p>
          <p className="mt-1 text-[var(--muted)]"><Counts item={total} /></p>
          <p className="mt-2 text-xs text-[var(--muted)]">Before retries. Actual cost may vary.</p>
          <details className="mt-2 text-xs text-[var(--muted)]">
            <summary className="cursor-pointer font-medium">What affects this estimate?</summary>
            <p className="mt-2">Includes instructions, source labels, expected summary length and any merge. Duplicates are free. Actual tokens can vary. This estimate is not a spending cap.</p>
            {max_attempts > 1 && <p className="mt-1">If all {max_attempts} attempts repeat the full work at the high estimate, the total could reach {usd(total.retry_usd)}. Only reported tokens can be tracked.</p>}
          </details>
        </>
      ) : <p>All conversations are duplicates. No new summary is needed.</p>}
    </div>
  );
}

export function FileCost({ item }: { item: ImportEstimate["items"][number] }) {
  return (
    <p className="mt-2 text-sm text-[var(--teal)]">
      <strong>{usd(item.usd)}</strong>
      {item.duplicate ? (item.duplicate === "batch" ? " · Repeated in this import" : " · Already in this project") : (
        <> · <Counts item={item} />{(item.groups ?? 0) > 1 && <> ({item.groups} groups + merge)</>}</>
      )}
    </p>
  );
}

export async function confirmRetry(id: number) {
  const { total, model, quote, max_attempts } = await estimateRetry(id);
  const message = [
    `Approve a new summary with ${model}?`,
    `Estimated cost ${usd(total.usd)} USD · ${total.calls} planned call(s)`,
    `Estimated range ${usd(total.low)} – ${usd(total.high)} before retries.`,
    `With ${max_attempts} full attempts at the high estimate, allow ${usd(total.retry_usd)}. Actual cost may vary.`,
  ].join("\n");
  return window.confirm(message) ? quote : null;
}
