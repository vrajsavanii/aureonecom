"use client";

import * as React from "react";
import {
  Activity,
  AlertCircle,
  HeartPulse,
  PauseCircle,
  RefreshCw,
  ShieldCheck,
  Wallet,
} from "lucide-react";
import { ApiError, apiFetch } from "@/lib/api";
import type { SystemResponse } from "@/lib/types";
import {
  formatCount,
  formatDateTime,
  formatUsd,
  humanizeKey,
  UNKNOWN_LABEL,
} from "@/lib/format";
import { Button } from "@/components/ui/button";
import { Badge, type BadgeVariant } from "@/components/ui/badge";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { InlineAlert } from "@/components/ui/alert";
import { Progress } from "@/components/ui/progress";
import { AlertsBanner, LoadingState } from "@/components/radar-badges";

function circuitBreakerStateLabel(
  cb: SystemResponse["circuit_breaker"],
): { label: "OPEN" | "HALF_OPEN" | "CLOSED" | "Unknown"; variant: BadgeVariant } {
  const raw = String(cb?.state ?? "").trim().toUpperCase();
  if (raw === "OPEN" || cb?.open === true) {
    return { label: "OPEN", variant: "danger" };
  }
  if (raw === "HALF_OPEN" || raw === "HALF-OPEN") {
    return { label: "HALF_OPEN", variant: "warning" };
  }
  if (raw === "CLOSED" || cb?.open === false) {
    return { label: "CLOSED", variant: "success" };
  }
  return { label: "Unknown", variant: "outline" };
}

export default function SystemPage() {
  const [data, setData] = React.useState<SystemResponse | null>(null);
  const [loading, setLoading] = React.useState(true);
  const [error, setError] = React.useState<string | null>(null);

  const load = React.useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await apiFetch<SystemResponse>("/system");
      setData(res);
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) return;
      setError(
        err instanceof Error ? err.message : "Failed to load system status",
      );
    } finally {
      setLoading(false);
    }
  }, []);

  React.useEffect(() => {
    void load();
  }, [load]);

  if (loading && !data) {
    return <LoadingState label="Loading system health…" />;
  }

  if (error && !data) {
    return (
      <InlineAlert tone="danger" title="Could not load system status">
        {error}
      </InlineAlert>
    );
  }

  if (!data) return null;

  const cbBadge = circuitBreakerStateLabel(data.circuit_breaker);
  const usedPct =
    data.spend_ledger.used_pct === null ||
    data.spend_ledger.used_pct === undefined
      ? null
      : Math.round(data.spend_ledger.used_pct * 100);
  const jobStatuses = Object.entries(data.jobs_by_status ?? {});

  return (
    <div className="space-y-4 sm:space-y-6">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <h1 className="text-xl sm:text-2xl font-bold tracking-tight text-foreground">
              System Health
            </h1>
            <Badge variant="outline">Storage: {data.storage}</Badge>
            {data.paused ? (
              <Badge variant="warning">
                <PauseCircle className="h-3 w-3 shrink-0" aria-hidden="true" />
                Paused
              </Badge>
            ) : null}
          </div>
          <p className="mt-1 text-xs sm:text-sm text-muted-foreground break-words">
            Queue counts, redacted errors, spend ledger, circuit breaker, heartbeat, and active alerts.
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

      {/* Active Alerts */}
      <AlertsBanner alerts={data.alerts} />

      {/* Heartbeat + Circuit Breaker */}
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <HeartPulse className="h-4 w-4 text-brand shrink-0" aria-hidden="true" />
              Heartbeat Status
            </CardTitle>
            <CardDescription>
              Worker liveness and Telegram ingestion freshness.
            </CardDescription>
          </CardHeader>
          <CardContent className="grid grid-cols-1 gap-2.5 sm:grid-cols-2 text-xs">
            <div className="rounded-xl border border-border bg-surface-muted/60 p-3">
              <p className="text-muted-foreground">Last heartbeat</p>
              <p className="mt-1 font-semibold text-foreground break-words">
                {formatDateTime(data.heartbeat?.last_heartbeat_at)}
              </p>
            </div>
            <div className="rounded-xl border border-border bg-surface-muted/60 p-3">
              <p className="text-muted-foreground">Last Telegram ingest</p>
              <p className="mt-1 font-semibold text-foreground break-words">
                {formatDateTime(data.heartbeat?.last_ingest_at)}
              </p>
            </div>
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <CardTitle className="flex items-center gap-2">
                <ShieldCheck
                  className="h-4 w-4 text-brand shrink-0"
                  aria-hidden="true"
                />
                Circuit Breaker
              </CardTitle>
              <Badge variant={cbBadge.variant} className="font-mono">
                {cbBadge.label}
              </Badge>
            </div>
            <CardDescription>
              Opens after consecutive scraper failures so errors never look like zero competition.
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-2 text-xs">
            <div className="grid grid-cols-2 gap-2">
              <div className="rounded-xl border border-border bg-surface-muted/60 p-2.5">
                <p className="text-muted-foreground">Failures</p>
                <p className="mt-0.5 font-semibold tabular-nums">
                  {formatCount(data.circuit_breaker?.consecutive_failures)} /{" "}
                  {formatCount(data.circuit_breaker?.threshold)}
                </p>
              </div>
              <div className="rounded-xl border border-border bg-surface-muted/60 p-2.5 min-w-0">
                <p className="text-muted-foreground">Opened at</p>
                <p className="mt-0.5 font-semibold break-words">
                  {formatDateTime(data.circuit_breaker?.opened_at)}
                </p>
              </div>
            </div>
            <p className="text-muted-foreground break-words">
              Provider:{" "}
              <span className="font-mono text-foreground">
                {data.circuit_breaker?.provider ?? UNKNOWN_LABEL}
              </span>
            </p>
            {data.circuit_breaker?.last_error ? (
              <p className="rounded-lg border border-rose-200 bg-rose-50 dark:border-rose-900 dark:bg-rose-950/40 p-2 font-mono text-[11px] text-rose-800 dark:text-rose-200 break-words">
                {data.circuit_breaker.last_error}
              </p>
            ) : null}
          </CardContent>
        </Card>
      </div>

      {/* Jobs by Status */}
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <Activity className="h-4 w-4 text-brand shrink-0" aria-hidden="true" />
            Jobs by Status
          </CardTitle>
          <CardDescription>
            Postgres FOR UPDATE SKIP LOCKED job queue counts.
          </CardDescription>
        </CardHeader>
        <CardContent>
          {jobStatuses.length === 0 ? (
            <p className="text-xs text-muted-foreground">{UNKNOWN_LABEL}</p>
          ) : (
            <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-5">
              {jobStatuses.map(([statusKey, count]) => {
                const isDead = statusKey === "dead" && count > 0;
                const isFailed = statusKey === "failed" && count > 0;
                return (
                  <div
                    key={statusKey}
                    className={`rounded-xl border p-3 ${
                      isDead
                        ? "border-rose-300 bg-rose-50/70 dark:border-rose-800 dark:bg-rose-950/30"
                        : isFailed
                          ? "border-amber-300 bg-amber-50/70 dark:border-amber-800 dark:bg-amber-950/30"
                          : "border-border bg-surface-muted/60"
                    }`}
                  >
                    <p className="text-[11px] font-medium text-muted-foreground">
                      {humanizeKey(statusKey)}
                    </p>
                    <p className="mt-1 text-xl font-bold tabular-nums text-foreground">
                      {formatCount(count)}
                    </p>
                  </div>
                );
              })}
            </div>
          )}
        </CardContent>
      </Card>

      {/* Spend Ledger */}
      <Card>
        <CardHeader>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <CardTitle className="flex items-center gap-2">
                <Wallet className="h-4 w-4 text-brand shrink-0" aria-hidden="true" />
                Spend Ledger
              </CardTitle>
              <CardDescription>
                Spent {formatUsd(data.spend_ledger.spent_usd, 4)} of{" "}
                {formatUsd(data.spend_ledger.monthly_limit_usd, 2)} · Remaining{" "}
                {formatUsd(data.spend_ledger.remaining_usd, 2)}
              </CardDescription>
            </div>
            <Badge
              variant={data.spend_ledger.warning_80pct ? "danger" : "brand"}
            >
              {usedPct === null ? UNKNOWN_LABEL : `${usedPct}% used`}
            </Badge>
          </div>
        </CardHeader>
        <CardContent className="space-y-3">
          <Progress
            value={usedPct}
            tone={
              usedPct !== null && usedPct >= 80
                ? "danger"
                : usedPct !== null && usedPct >= 60
                  ? "warning"
                  : "brand"
            }
            label="Spend ledger usage"
          />

          {data.spend_ledger.entries.length === 0 ? (
            <p className="text-xs text-muted-foreground">
              No scrape run charges recorded yet.
            </p>
          ) : (
            <>
              {/* Mobile Cards */}
              <div className="space-y-2 md:hidden">
                {data.spend_ledger.entries.map((entry, idx) => (
                  <div
                    key={`${entry.external_run_id ?? "spend"}-${idx}`}
                    className="rounded-xl border border-border bg-surface-muted/50 p-3 text-xs space-y-1"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-mono font-semibold text-foreground break-all">
                        {entry.provider ?? UNKNOWN_LABEL}
                      </span>
                      <span className="font-bold tabular-nums shrink-0">
                        {formatUsd(entry.cost_usd, 6)}
                      </span>
                    </div>
                    <p className="text-muted-foreground">
                      {entry.kind ?? UNKNOWN_LABEL} ·{" "}
                      {entry.status ?? UNKNOWN_LABEL}
                    </p>
                    <p className="text-[11px] text-muted-foreground break-all">
                      Run: {entry.external_run_id ?? UNKNOWN_LABEL} ·{" "}
                      {formatDateTime(entry.created_at)}
                    </p>
                  </div>
                ))}
              </div>

              {/* Desktop Table */}
              <div className="hidden md:block overflow-x-auto rounded-xl border border-border">
                <table className="w-full text-left text-xs">
                  <thead className="border-b border-border bg-surface-muted/70 text-[11px] font-semibold uppercase text-muted-foreground">
                    <tr>
                      <th className="px-3 py-2.5">Provider</th>
                      <th className="px-3 py-2.5">Kind</th>
                      <th className="px-3 py-2.5">Status</th>
                      <th className="px-3 py-2.5 text-right">Cost (USD)</th>
                      <th className="px-3 py-2.5">Run ID</th>
                      <th className="px-3 py-2.5">Time</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-border">
                    {data.spend_ledger.entries.map((entry, idx) => (
                      <tr key={`${entry.external_run_id ?? "spend"}-${idx}`}>
                        <td className="px-3 py-2 font-mono break-all">
                          {entry.provider ?? UNKNOWN_LABEL}
                        </td>
                        <td className="px-3 py-2">
                          {entry.kind ?? UNKNOWN_LABEL}
                        </td>
                        <td className="px-3 py-2">
                          <Badge variant="outline">
                            {entry.status ?? UNKNOWN_LABEL}
                          </Badge>
                        </td>
                        <td className="px-3 py-2 text-right font-mono tabular-nums">
                          {formatUsd(entry.cost_usd, 6)}
                        </td>
                        <td className="px-3 py-2 font-mono break-all">
                          {entry.external_run_id ?? UNKNOWN_LABEL}
                        </td>
                        <td className="px-3 py-2 whitespace-nowrap text-muted-foreground">
                          {formatDateTime(entry.created_at)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </>
          )}
        </CardContent>
      </Card>

      {/* Redacted Recent Errors */}
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <AlertCircle
              className="h-4 w-4 text-rose-500 shrink-0"
              aria-hidden="true"
            />
            Recent Errors (Redacted)
          </CardTitle>
          <CardDescription>
            Tokens and session secrets are redacted server-side and rendered as plain text.
          </CardDescription>
        </CardHeader>
        <CardContent>
          {data.recent_errors.length === 0 ? (
            <p className="text-xs text-muted-foreground">
              No recent errors recorded.
            </p>
          ) : (
            <ul className="space-y-2">
              {data.recent_errors.map((err, idx) => (
                <li
                  key={`${err.job_id ?? "err"}-${idx}`}
                  className="rounded-xl border border-rose-200 bg-rose-50/60 dark:border-rose-900/70 dark:bg-rose-950/30 p-3 text-xs space-y-1 min-w-0"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="font-semibold text-rose-800 dark:text-rose-200 break-words">
                      {err.source ?? UNKNOWN_LABEL}
                      {err.job_id !== null && err.job_id !== undefined
                        ? ` · Job #${err.job_id}`
                        : ""}
                    </span>
                    <span className="text-[11px] text-rose-700/80 dark:text-rose-300/80">
                      {formatDateTime(err.at)}
                    </span>
                  </div>
                  <p className="whitespace-pre-wrap break-words font-mono text-[11px] text-foreground">
                    {err.message ?? UNKNOWN_LABEL}
                  </p>
                </li>
              ))}
            </ul>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
