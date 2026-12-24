"use client";

import * as React from "react";
import Link from "next/link";
import {
  Activity,
  ArrowRight,
  Clock,
  Copy,
  Inbox,
  PauseCircle,
  Radio,
  RefreshCw,
  Search,
  Settings,
  Sparkles,
  TrendingUp,
  Wallet,
} from "lucide-react";
import { apiFetch, ApiError } from "@/lib/api";
import type { OverviewResponse } from "@/lib/types";
import {
  formatCount,
  formatDateOnly,
  formatDateTime,
  formatInr,
  formatPct,
  formatScore,
  formatUsd,
  UNKNOWN_LABEL,
} from "@/lib/format";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { InlineAlert } from "@/components/ui/alert";
import { Progress } from "@/components/ui/progress";
import { EmptyState } from "@/components/ui/empty-state";
import {
  AlertsBanner,
  DemandBadge,
  LoadingState,
  SyntheticBadge,
} from "@/components/radar-badges";

export default function OverviewPage() {
  const [data, setData] = React.useState<OverviewResponse | null>(null);
  const [loading, setLoading] = React.useState(true);
  const [error, setError] = React.useState<string | null>(null);

  const load = React.useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await apiFetch<OverviewResponse>("/overview");
      setData(res);
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) return;
      setError(err instanceof Error ? err.message : "Failed to load overview");
    } finally {
      setLoading(false);
    }
  }, []);

  React.useEffect(() => {
    void load();
  }, [load]);

  if (loading && !data) {
    return <LoadingState label="Loading overview…" />;
  }

  if (error && !data) {
    return (
      <InlineAlert tone="danger" title="Could not load overview">
        <p>{error}</p>
        <Button size="sm" variant="outline" onClick={load} className="mt-2">
          Retry
        </Button>
      </InlineAlert>
    );
  }

  if (!data) return null;

  const usedPctNumeric =
    data.credit.used_pct === null || data.credit.used_pct === undefined
      ? null
      : Math.round(data.credit.used_pct * 100);

  const kpis = [
    {
      label: "New",
      value: formatCount(data.kpis.new_count),
      icon: Sparkles,
      hint: "Fresh posts",
    },
    {
      label: "Duplicates",
      value: formatCount(data.kpis.duplicate_count),
      icon: Copy,
      hint: "Deduped pre-scrape",
    },
    {
      label: "Scraped",
      value: formatCount(data.kpis.scraped_count),
      icon: Search,
      hint: "Runs succeeded",
    },
    {
      label: "Waiting",
      value: formatCount(data.kpis.waiting_count),
      icon: Clock,
      hint: "Queued jobs",
    },
    {
      label: "Credit left",
      value: formatUsd(data.credit.remaining_usd, 2),
      icon: Wallet,
      hint: `of ${formatUsd(data.credit.monthly_limit_usd, 2)}`,
    },
    {
      label: "Opportunities",
      value: formatCount(data.kpis.qualified_count),
      icon: TrendingUp,
      hint: `${formatCount(data.kpis.approved_count)} approved`,
    },
  ];

  const quickLinks = [
    { href: "/opportunities", label: "Opportunities", icon: TrendingUp },
    { href: "/held", label: `Held (${formatCount(data.kpis.held_count)})`, icon: Inbox },
    { href: "/channels", label: "Channels", icon: Radio },
    { href: "/settings", label: "Settings", icon: Settings },
    { href: "/system", label: "System", icon: Activity },
  ];

  return (
    <div className="space-y-4 sm:space-y-6">
      {/* Header */}
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <h1 className="text-xl sm:text-2xl font-bold tracking-tight text-foreground">
              Overview
            </h1>
            {data.paused ? (
              <Badge variant="warning">
                <PauseCircle className="h-3 w-3 shrink-0" aria-hidden="true" />
                Pipeline Paused
              </Badge>
            ) : (
              <Badge variant="success">Active</Badge>
            )}
            {data.demo_mode ? <SyntheticBadge /> : null}
          </div>
          <p className="mt-1 text-xs sm:text-sm text-muted-foreground break-words">
            Storage: <span className="font-medium text-foreground">{data.storage}</span>
            {" · "}
            Last report:{" "}
            <span className="font-medium text-foreground">
              {formatDateOnly(data.last_report_date)}
            </span>
            {" · "}
            Heartbeat:{" "}
            <span className="font-medium text-foreground">
              {formatDateTime(data.last_heartbeat_at)}
            </span>
          </p>
        </div>
        <Button
          variant="outline"
          size="sm"
          onClick={load}
          disabled={loading}
          aria-label="Refresh overview"
        >
          <RefreshCw
            className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`}
            aria-hidden="true"
          />
          Refresh
        </Button>
      </div>

      {/* Banners */}
      {data.demo_mode ? (
        <InlineAlert tone="info" title="Synthetic Demo Mode Enabled">
          Placeholder rows shown below are marked Synthetic Demo and are not live supplier or Amazon.in market data.
        </InlineAlert>
      ) : null}

      {data.rate_card_stale || data.rate_card_missing_count > 0 ? (
        <InlineAlert tone="warning" title="Rate card attention needed">
          <div className="flex flex-wrap items-center gap-2">
            <span>
              {data.rate_card_stale ? "Rate card is stale or undated." : null}{" "}
              {data.rate_card_missing_count > 0
                ? `${data.rate_card_missing_count} required field(s) missing — incomplete fees produce Unknown profit.`
                : null}
            </span>
            <Link
              href="/settings"
              className="font-semibold text-brand-active underline underline-offset-2 dark:text-indigo-200"
            >
              Review in Settings
            </Link>
          </div>
        </InlineAlert>
      ) : null}

      <AlertsBanner alerts={data.active_alerts} />

      {/* KPI Grid */}
      <section aria-label="Key metrics" className="grid grid-cols-2 gap-2.5 sm:grid-cols-3 lg:grid-cols-6 sm:gap-3">
        {kpis.map(({ label, value, icon: Icon, hint }) => (
          <Card key={label} className="overflow-hidden">
            <CardContent className="p-3.5 sm:p-4">
              <div className="flex items-center justify-between gap-2">
                <span className="truncate text-[11px] font-medium text-muted-foreground">
                  {label}
                </span>
                <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-lg bg-brand-soft text-brand dark:bg-brand-dark">
                  <Icon className="h-3.5 w-3.5" aria-hidden="true" />
                </span>
              </div>
              <p className="mt-2 truncate text-lg sm:text-xl font-bold tabular-nums text-foreground">
                {value}
              </p>
              <p className="mt-0.5 truncate text-[11px] text-muted-foreground">
                {hint}
              </p>
            </CardContent>
          </Card>
        ))}
      </section>

      {/* Budget Progress */}
      <Card>
        <CardHeader className="pb-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <CardTitle>Monthly Scraping Budget</CardTitle>
              <CardDescription>
                Spent {formatUsd(data.credit.spent_usd, 4)} of{" "}
                {formatUsd(data.credit.monthly_limit_usd, 2)} · Remaining{" "}
                {formatUsd(data.credit.remaining_usd, 2)}
              </CardDescription>
            </div>
            <Badge variant={data.credit.warning_80pct ? "danger" : "brand"}>
              {usedPctNumeric === null ? UNKNOWN_LABEL : `${usedPctNumeric}% used`}
            </Badge>
          </div>
        </CardHeader>
        <CardContent className="space-y-2">
          <Progress
            value={usedPctNumeric}
            tone={
              usedPctNumeric !== null && usedPctNumeric >= 80
                ? "danger"
                : usedPctNumeric !== null && usedPctNumeric >= 60
                  ? "warning"
                  : "brand"
            }
            label="Monthly scraping budget used"
          />
          <p className="text-[11px] text-muted-foreground">
            Jobs wait in priority order when credit runs out. Fallback scraper is only used when primary fails.
          </p>
        </CardContent>
      </Card>

      {/* Top 5 Opportunities */}
      <Card>
        <CardHeader>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <CardTitle>Top 5 Opportunities</CardTitle>
              <CardDescription>
                Score is a ranking aid, not a sales forecast. Missing fields show Unknown.
              </CardDescription>
            </div>
            <Link href="/opportunities">
              <Button variant="secondary" size="sm">
                View all
                <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
              </Button>
            </Link>
          </div>
        </CardHeader>
        <CardContent>
          {data.top_opportunities.length === 0 ? (
            <EmptyState
              title="No qualifying opportunities yet"
              description="Once supplier posts are extracted, matched against Amazon.in, and pass your profit gates, the top 5 will appear here."
              action={
                <Link href="/opportunities">
                  <Button variant="outline" size="sm">
                    Open Opportunities
                  </Button>
                </Link>
              }
            />
          ) : (
            <div className="divide-y divide-border">
              {data.top_opportunities.slice(0, 5).map((item, idx) => (
                <Link
                  key={item.id}
                  href={`/products/${encodeURIComponent(item.id)}`}
                  className="flex flex-col gap-2 py-3 transition-colors hover:bg-surface-muted/60 rounded-xl px-2 -mx-2 sm:flex-row sm:items-center sm:justify-between"
                >
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-md bg-brand-soft text-[11px] font-bold text-brand-active dark:bg-brand-dark dark:text-indigo-200 tabular-nums">
                        {idx + 1}
                      </span>
                      <span className="min-w-0 break-words text-sm font-semibold text-foreground">
                        {item.title}
                      </span>
                      {item.synthetic ? <SyntheticBadge /> : null}
                    </div>
                    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground tabular-nums">
                      <span>Cost: {formatInr(item.cost_inr)}</span>
                      <span>
                        Market: {formatInr(item.market_price_inr)}
                        {item.price_basis ? ` (${item.price_basis})` : ""}
                      </span>
                      <span>
                        Net: {formatInr(item.net_profit_inr)} (
                        {formatPct(item.margin_pct)})
                      </span>
                    </div>
                    <div className="flex flex-wrap items-center gap-1.5">
                      <DemandBadge
                        demandStatus={item.demand_status}
                        demandText={item.demand_text}
                        demandDisplay={item.demand_display}
                      />
                    </div>
                  </div>
                  <div className="flex shrink-0 items-center justify-between gap-3 sm:flex-col sm:items-end sm:gap-1">
                    <Badge variant="brand" className="tabular-nums">
                      Score {formatScore(item.score)}
                    </Badge>
                    <span className="text-[11px] text-brand font-medium inline-flex items-center gap-1">
                      Details
                      <ArrowRight className="h-3 w-3" aria-hidden="true" />
                    </span>
                  </div>
                </Link>
              ))}
            </div>
          )}
        </CardContent>
      </Card>

      {/* Quick Links */}
      <section aria-label="Quick links" className="grid grid-cols-2 gap-2.5 sm:grid-cols-5">
        {quickLinks.map(({ href, label, icon: Icon }) => (
          <Link
            key={href}
            href={href}
            className="flex min-w-0 items-center gap-2 rounded-xl border border-border bg-surface px-3 py-3 text-xs sm:text-sm font-medium text-foreground shadow-card transition-colors hover:border-brand hover:bg-brand-soft/40 dark:hover:bg-brand-dark/40"
          >
            <Icon className="h-4 w-4 shrink-0 text-brand" aria-hidden="true" />
            <span className="truncate">{label}</span>
          </Link>
        ))}
      </section>
    </div>
  );
}
