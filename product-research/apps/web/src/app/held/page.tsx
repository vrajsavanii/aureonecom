"use client";

import * as React from "react";
import Link from "next/link";
import { RefreshCw } from "lucide-react";
import { ApiError, apiFetch } from "@/lib/api";
import type { HeldItem, HeldResponse } from "@/lib/types";
import { formatCount, formatDateTime, humanizeKey, UNKNOWN_LABEL } from "@/lib/format";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent } from "@/components/ui/card";
import { InlineAlert } from "@/components/ui/alert";
import { EmptyState } from "@/components/ui/empty-state";
import { LoadingState, SyntheticBadge } from "@/components/radar-badges";
import { cn } from "@/lib/utils";

type ReasonKey =
  | "all"
  | "unclear_price"
  | "missing_price"
  | "possible_duplicate"
  | "unknown_profit";

const REASON_TABS: Array<{ key: ReasonKey; label: string }> = [
  { key: "all", label: "All" },
  { key: "unclear_price", label: "Unclear price" },
  { key: "missing_price", label: "Missing price" },
  { key: "possible_duplicate", label: "Possible duplicate" },
  { key: "unknown_profit", label: "Unknown profit" },
];

export default function HeldPage() {
  const [data, setData] = React.useState<HeldResponse | null>(null);
  const [activeReason, setActiveReason] = React.useState<ReasonKey>("all");
  const [loading, setLoading] = React.useState(true);
  const [error, setError] = React.useState<string | null>(null);

  const load = React.useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      // Fetch full list so client-side filtering works for all 4 tabs
      // including unknown_profit without triggering a 422 on query enum validation.
      const res = await apiFetch<HeldResponse>("/held");
      setData(res);
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) return;
      setError(err instanceof Error ? err.message : "Failed to load held queue");
    } finally {
      setLoading(false);
    }
  }, []);

  React.useEffect(() => {
    void load();
  }, [load]);

  const allItems: HeldItem[] = data?.items ?? [];
  const computedCounts: Record<ReasonKey, number> = {
    all: data?.counts?.total ?? allItems.length,
    unclear_price:
      data?.counts?.unclear_price ??
      allItems.filter((i) => i.reason === "unclear_price").length,
    missing_price:
      data?.counts?.missing_price ??
      allItems.filter((i) => i.reason === "missing_price").length,
    possible_duplicate:
      data?.counts?.possible_duplicate ??
      allItems.filter((i) => i.reason === "possible_duplicate").length,
    unknown_profit:
      data?.counts?.unknown_profit ??
      allItems.filter((i) => i.reason === "unknown_profit").length,
  };

  const filtered =
    activeReason === "all"
      ? allItems
      : allItems.filter((item) => item.reason === activeReason);

  const grouped = filtered.reduce<Record<string, HeldItem[]>>((acc, item) => {
    const key = item.reason || "other";
    if (!acc[key]) acc[key] = [];
    acc[key].push(item);
    return acc;
  }, {});

  return (
    <div className="space-y-4 sm:space-y-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h1 className="text-xl sm:text-2xl font-bold tracking-tight text-foreground">
            Held Queue
          </h1>
          <p className="mt-1 text-xs sm:text-sm text-muted-foreground break-words">
            Posts paused before guessing — conflicting prices, missing values, possible duplicates, or unknown profit. Excerpts render as plain text.
          </p>
        </div>
        <Button variant="outline" size="sm" onClick={load} disabled={loading}>
          <RefreshCw
            className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`}
            aria-hidden="true"
          />
          Refresh
        </Button>
      </div>

      {/* Reason filter pills (wrapping cleanly at 380px) */}
      <div className="flex flex-wrap gap-1.5" role="tablist" aria-label="Filter held posts">
        {REASON_TABS.map(({ key, label }) => {
          const active = activeReason === key;
          return (
            <button
              key={key}
              type="button"
              role="tab"
              aria-selected={active}
              onClick={() => setActiveReason(key)}
              className={cn(
                "inline-flex items-center gap-1.5 rounded-full border px-3 py-1.5 text-xs font-medium transition-colors",
                active
                  ? "border-brand bg-brand text-white"
                  : "border-border bg-surface text-muted-foreground hover:border-brand/50 hover:text-foreground",
              )}
            >
              <span>{label}</span>
              <span
                className={cn(
                  "rounded-full px-1.5 py-0.5 text-[10px] tabular-nums leading-none",
                  active
                    ? "bg-white/20 text-white"
                    : "bg-surface-subtle text-foreground",
                )}
              >
                {formatCount(computedCounts[key])}
              </span>
            </button>
          );
        })}
      </div>

      {error ? (
        <InlineAlert tone="danger" title="Could not load held posts">
          {error}
        </InlineAlert>
      ) : null}

      {loading && !data ? (
        <LoadingState label="Loading held posts…" />
      ) : filtered.length === 0 ? (
        <EmptyState
          title="No held posts in this view"
          description={
            activeReason === "all"
              ? "Nothing is currently held for manual review."
              : `No posts are currently flagged as ${humanizeKey(activeReason)}.`
          }
        />
      ) : (
        <div className="space-y-5">
          {Object.entries(grouped).map(([reason, items]) => (
            <section key={reason} className="space-y-2.5">
              <div className="flex items-center gap-2">
                <h2 className="text-sm font-semibold text-foreground">
                  {humanizeKey(reason)}
                </h2>
                <Badge variant="warning" className="tabular-nums">
                  {items.length}
                </Badge>
              </div>
              <div className="grid grid-cols-1 gap-3">
                {items.map((item) => (
                  <Card key={item.id}>
                    <CardContent className="p-4 space-y-2.5">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex flex-wrap items-center gap-1.5 min-w-0">
                          <Badge variant="warning">
                            {humanizeKey(item.reason)}
                          </Badge>
                          {item.synthetic ? <SyntheticBadge /> : null}
                          <span className="text-xs font-medium text-foreground break-words">
                            {item.channel_name ?? UNKNOWN_LABEL}
                            {item.message_id !== null && item.message_id !== undefined
                              ? ` · #${String(item.message_id)}`
                              : ""}
                          </span>
                        </div>
                        <span className="text-[11px] text-muted-foreground">
                          {formatDateTime(item.posted_at)}
                        </span>
                      </div>

                      {/* Strict plain-text rendering via React text node */}
                      <p className="rounded-xl border border-border bg-surface-muted/70 p-3 whitespace-pre-wrap break-words font-mono text-xs leading-relaxed text-foreground">
                        {item.text ?? UNKNOWN_LABEL}
                      </p>

                      {item.price_candidates && item.price_candidates.length > 0 ? (
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="text-[11px] text-muted-foreground">
                            Price candidates:
                          </span>
                          {item.price_candidates.map((cand, i) => (
                            <Badge key={`${cand}-${i}`} variant="outline" className="tabular-nums">
                              {String(cand)}
                            </Badge>
                          ))}
                        </div>
                      ) : null}

                      {item.product_id ? (
                        <div>
                          <Link
                            href={`/products/${encodeURIComponent(item.product_id)}`}
                            className="text-xs font-medium text-brand hover:underline"
                          >
                            View linked product →
                          </Link>
                        </div>
                      ) : null}
                    </CardContent>
                  </Card>
                ))}
              </div>
            </section>
          ))}
        </div>
      )}
    </div>
  );
}
