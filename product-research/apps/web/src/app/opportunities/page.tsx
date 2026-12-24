"use client";

import * as React from "react";
import Link from "next/link";
import {
  ArrowRight,
  ExternalLink,
  Filter,
  RefreshCw,
  Search,
} from "lucide-react";
import { ApiError, apiFetch } from "@/lib/api";
import type { OpportunitiesResponse, OpportunityItem } from "@/lib/types";
import {
  formatCount,
  formatInr,
  formatPct,
  formatScore,
  humanizeKey,
  safeExternalUrl,
  UNKNOWN_LABEL,
} from "@/lib/format";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent } from "@/components/ui/card";
import { Input, Label, Select } from "@/components/ui/input";
import { InlineAlert } from "@/components/ui/alert";
import { EmptyState } from "@/components/ui/empty-state";
import {
  CompletenessBar,
  DecisionBadge,
  DemandBadge,
  FlagBadge,
  LoadingState,
  SyntheticBadge,
} from "@/components/radar-badges";

export default function OpportunitiesPage() {
  const [items, setItems] = React.useState<OpportunityItem[]>([]);
  const [total, setTotal] = React.useState(0);
  const [demoMode, setDemoMode] = React.useState(false);
  const [scoringVersion, setScoringVersion] = React.useState<string | null>(null);
  const [loading, setLoading] = React.useState(true);
  const [error, setError] = React.useState<string | null>(null);

  const [search, setSearch] = React.useState("");
  const [minScore, setMinScore] = React.useState("");
  const [decision, setDecision] = React.useState("");
  const [statusFilter, setStatusFilter] = React.useState("");
  const [flag, setFlag] = React.useState("");
  const [sort, setSort] = React.useState("score_desc");

  const load = React.useCallback(async () => {
    setLoading(true);
    setError(null);
    const params = new URLSearchParams();
    if (search.trim()) params.set("search", search.trim());
    if (minScore.trim()) params.set("min_score", minScore.trim());
    if (decision) params.set("decision", decision);
    if (statusFilter) params.set("status", statusFilter);
    if (flag) params.set("flag", flag);
    if (sort) params.set("sort", sort);
    params.set("limit", "100");

    try {
      const res = await apiFetch<OpportunitiesResponse>(
        `/opportunities?${params.toString()}`,
      );
      setItems(res.items ?? []);
      setTotal(res.total ?? 0);
      setDemoMode(Boolean(res.demo_mode));
      setScoringVersion(res.scoring_version ?? null);
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) return;
      setError(
        err instanceof Error ? err.message : "Failed to load opportunities",
      );
    } finally {
      setLoading(false);
    }
  }, [search, minScore, decision, statusFilter, flag, sort]);

  React.useEffect(() => {
    const timer = window.setTimeout(() => {
      void load();
    }, 150);
    return () => window.clearTimeout(timer);
  }, [load]);

  function resetFilters() {
    setSearch("");
    setMinScore("");
    setDecision("");
    setStatusFilter("");
    setFlag("");
    setSort("score_desc");
  }

  return (
    <div className="space-y-4 sm:space-y-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <h1 className="text-xl sm:text-2xl font-bold tracking-tight text-foreground">
              Opportunities
            </h1>
            <Badge variant="brand" className="tabular-nums">
              {formatCount(total)}
            </Badge>
            {demoMode ? <SyntheticBadge /> : null}
          </div>
          <p className="mt-1 text-xs sm:text-sm text-muted-foreground break-words">
            Ranked by score ({scoringVersion ?? UNKNOWN_LABEL}). Score is a ranking aid, not a sales forecast. Missing values show Unknown.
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

      {/* Filters */}
      <Card>
        <CardContent className="p-3.5 sm:p-4 space-y-3">
          <div className="flex items-center justify-between gap-2">
            <p className="inline-flex items-center gap-1.5 text-xs font-semibold text-foreground">
              <Filter className="h-3.5 w-3.5 text-brand" aria-hidden="true" />
              Filters
            </p>
            <button
              type="button"
              onClick={resetFilters}
              className="text-xs font-medium text-brand hover:underline"
            >
              Reset
            </button>
          </div>
          <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2 lg:grid-cols-6">
            <div className="space-y-1 sm:col-span-2">
              <Label htmlFor="opp-search">Search title</Label>
              <div className="relative">
                <Search
                  className="pointer-events-none absolute left-2.5 top-2.5 h-4 w-4 text-muted-foreground"
                  aria-hidden="true"
                />
                <Input
                  id="opp-search"
                  className="pl-8"
                  placeholder="Steel organizer, bottle…"
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                />
              </div>
            </div>

            <div className="space-y-1">
              <Label htmlFor="opp-min-score">Min score</Label>
              <Input
                id="opp-min-score"
                type="number"
                min={0}
                max={100}
                step={1}
                placeholder="0–100"
                value={minScore}
                onChange={(e) => setMinScore(e.target.value)}
              />
            </div>

            <div className="space-y-1">
              <Label htmlFor="opp-decision">Decision</Label>
              <Select
                id="opp-decision"
                value={decision}
                onChange={(e) => setDecision(e.target.value)}
              >
                <option value="">All decisions</option>
                <option value="approve">Approve</option>
                <option value="watch">Watch</option>
                <option value="reject">Reject</option>
                <option value="re_research">Re-research</option>
              </Select>
            </div>

            <div className="space-y-1">
              <Label htmlFor="opp-status">Verdict / Status</Label>
              <Select
                id="opp-status"
                value={statusFilter}
                onChange={(e) => setStatusFilter(e.target.value)}
              >
                <option value="">All statuses</option>
                <option value="qualified">Qualified</option>
                <option value="new">New</option>
                <option value="approve">Approved</option>
                <option value="watch">Watch</option>
                <option value="reject">Rejected</option>
              </Select>
            </div>

            <div className="space-y-1">
              <Label htmlFor="opp-flag">Compliance / Flag</Label>
              <Select
                id="opp-flag"
                value={flag}
                onChange={(e) => setFlag(e.target.value)}
              >
                <option value="">All flags</option>
                <option value="ip_review">IP review</option>
                <option value="compliance_review">Compliance review</option>
                <option value="synthetic_demo">Synthetic demo</option>
              </Select>
            </div>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2 pt-1 border-t border-border/70">
            <span className="text-[11px] text-muted-foreground">
              Showing {items.length} of {formatCount(total)} records
            </span>
            <div className="flex items-center gap-2">
              <Label htmlFor="opp-sort" className="whitespace-nowrap">
                Sort by
              </Label>
              <Select
                id="opp-sort"
                value={sort}
                onChange={(e) => setSort(e.target.value)}
                className="w-auto min-w-[140px]"
              >
                <option value="score_desc">Highest score</option>
                <option value="net_desc">Highest net profit</option>
                <option value="margin_desc">Highest margin</option>
                <option value="newest">Newest</option>
              </Select>
            </div>
          </div>
        </CardContent>
      </Card>

      {error ? (
        <InlineAlert tone="danger" title="Failed to load opportunities">
          {error}
        </InlineAlert>
      ) : null}

      {loading && items.length === 0 ? (
        <LoadingState label="Loading opportunities…" />
      ) : items.length === 0 ? (
        <EmptyState
          title="No matching opportunities"
          description="Try clearing filters or wait for the pipeline to finish researching new supplier posts."
          action={
            <Button variant="outline" size="sm" onClick={resetFilters}>
              Clear filters
            </Button>
          }
        />
      ) : (
        <>
          {/* Mobile / Tablet Stacked Cards (zero horizontal overflow at 380px) */}
          <div className="grid grid-cols-1 gap-3 lg:hidden">
            {items.map((item) => {
              const amazonHref = safeExternalUrl(item.amazon_url);
              return (
                <Card key={item.id}>
                  <CardContent className="p-4 space-y-3">
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0 flex-1 space-y-1">
                        <Link
                          href={`/products/${encodeURIComponent(item.id)}`}
                          className="block break-words text-sm font-semibold text-foreground hover:text-brand"
                        >
                          {item.title}
                        </Link>
                        <div className="flex flex-wrap items-center gap-1.5">
                          <Badge variant="outline">{humanizeKey(item.status)}</Badge>
                          <DecisionBadge decision={item.latest_decision} />
                          {item.synthetic ? <SyntheticBadge /> : null}
                        </div>
                      </div>
                      <Badge variant="brand" className="shrink-0 tabular-nums">
                        {formatScore(item.score)}
                      </Badge>
                    </div>

                    <div className="grid grid-cols-2 gap-2 rounded-xl bg-surface-muted p-2.5 text-xs tabular-nums">
                      <div>
                        <p className="text-[10px] text-muted-foreground">Cost</p>
                        <p className="font-semibold text-foreground">
                          {formatInr(item.cost_inr)}
                        </p>
                      </div>
                      <div>
                        <p className="text-[10px] text-muted-foreground">
                          Market{item.price_basis ? ` (${item.price_basis})` : ""}
                        </p>
                        <p className="font-semibold text-foreground">
                          {formatInr(item.market_price_inr)}
                        </p>
                      </div>
                      <div>
                        <p className="text-[10px] text-muted-foreground">Net profit</p>
                        <p className="font-semibold text-foreground">
                          {formatInr(item.net_profit_inr)}
                        </p>
                      </div>
                      <div>
                        <p className="text-[10px] text-muted-foreground">Margin / ROI</p>
                        <p className="font-semibold text-foreground">
                          {formatPct(item.margin_pct)} / {formatPct(item.roi_pct)}
                        </p>
                      </div>
                    </div>

                    <div className="space-y-1.5">
                      <DemandBadge
                        demandStatus={item.demand_status}
                        demandText={item.demand_text}
                        demandDisplay={item.demand_display}
                      />
                      <p className="text-[11px] text-muted-foreground tabular-nums">
                        Close matches:{" "}
                        <span className="text-foreground font-medium">
                          {formatCount(item.close_matches)}
                        </span>
                        {" · "}
                        Median reviews:{" "}
                        <span className="text-foreground font-medium">
                          {formatCount(item.median_reviews)}
                        </span>
                      </p>
                    </div>

                    <CompletenessBar value={item.data_completeness} />

                    {item.flags.length > 0 ? (
                      <div className="flex flex-wrap gap-1.5">
                        {item.flags.map((f) => (
                          <FlagBadge key={f} flag={f} />
                        ))}
                      </div>
                    ) : null}

                    <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-border/70">
                      {amazonHref ? (
                        <a
                          href={amazonHref}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="inline-flex items-center gap-1 text-xs font-medium text-brand hover:underline"
                        >
                          Amazon.in
                          <ExternalLink className="h-3 w-3" aria-hidden="true" />
                        </a>
                      ) : (
                        <span className="text-xs text-muted-foreground">
                          Amazon link: {UNKNOWN_LABEL}
                        </span>
                      )}
                      <Link href={`/products/${encodeURIComponent(item.id)}`}>
                        <Button variant="secondary" size="sm">
                          Inspect
                          <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
                        </Button>
                      </Link>
                    </div>
                  </CardContent>
                </Card>
              );
            })}
          </div>

          {/* Desktop Table */}
          <Card className="hidden lg:block overflow-hidden">
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead className="border-b border-border bg-surface-muted/70 text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
                  <tr>
                    <th className="px-4 py-3">Product</th>
                    <th className="px-3 py-3 text-right">Score</th>
                    <th className="px-3 py-3 text-right">Cost</th>
                    <th className="px-3 py-3 text-right">Market</th>
                    <th className="px-3 py-3 text-right">Net / Margin</th>
                    <th className="px-3 py-3">Demand</th>
                    <th className="px-3 py-3 min-w-[140px]">Completeness</th>
                    <th className="px-3 py-3">Flags / Status</th>
                    <th className="px-4 py-3 text-right">Links</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border">
                  {items.map((item) => {
                    const amazonHref = safeExternalUrl(item.amazon_url);
                    return (
                      <tr
                        key={item.id}
                        className="hover:bg-surface-muted/50 transition-colors"
                      >
                        <td className="px-4 py-3 max-w-[260px]">
                          <Link
                            href={`/products/${encodeURIComponent(item.id)}`}
                            className="font-semibold text-sm text-foreground hover:text-brand break-words"
                          >
                            {item.title}
                          </Link>
                          <div className="mt-1 flex flex-wrap gap-1">
                            {item.synthetic ? <SyntheticBadge /> : null}
                            <DecisionBadge decision={item.latest_decision} />
                          </div>
                        </td>
                        <td className="px-3 py-3 text-right tabular-nums">
                          <Badge variant="brand">{formatScore(item.score)}</Badge>
                        </td>
                        <td className="px-3 py-3 text-right tabular-nums font-medium">
                          {formatInr(item.cost_inr)}
                        </td>
                        <td className="px-3 py-3 text-right tabular-nums">
                          <p className="font-medium">
                            {formatInr(item.market_price_inr)}
                          </p>
                          <p className="text-[10px] text-muted-foreground">
                            {item.price_basis ?? UNKNOWN_LABEL}
                          </p>
                        </td>
                        <td className="px-3 py-3 text-right tabular-nums">
                          <p className="font-semibold text-foreground">
                            {formatInr(item.net_profit_inr)}
                          </p>
                          <p className="text-[10px] text-muted-foreground">
                            {formatPct(item.margin_pct)} · ROI {formatPct(item.roi_pct)}
                          </p>
                        </td>
                        <td className="px-3 py-3 max-w-[180px]">
                          <DemandBadge
                            demandStatus={item.demand_status}
                            demandText={item.demand_text}
                            demandDisplay={item.demand_display}
                          />
                        </td>
                        <td className="px-3 py-3">
                          <CompletenessBar value={item.data_completeness} compact />
                        </td>
                        <td className="px-3 py-3">
                          <div className="flex flex-wrap gap-1">
                            <Badge variant="outline">
                              {humanizeKey(item.status)}
                            </Badge>
                            {item.flags.map((f) => (
                              <FlagBadge key={f} flag={f} />
                            ))}
                          </div>
                        </td>
                        <td className="px-4 py-3 text-right whitespace-nowrap">
                          <div className="inline-flex items-center gap-2">
                            {amazonHref ? (
                              <a
                                href={amazonHref}
                                target="_blank"
                                rel="noopener noreferrer"
                                className="inline-flex items-center gap-1 text-brand hover:underline"
                                title="Open on Amazon.in"
                              >
                                AMZ
                                <ExternalLink className="h-3 w-3" aria-hidden="true" />
                              </a>
                            ) : (
                              <span className="text-muted-foreground">
                                {UNKNOWN_LABEL}
                              </span>
                            )}
                            <Link href={`/products/${encodeURIComponent(item.id)}`}>
                              <Button variant="secondary" size="sm">
                                Open
                              </Button>
                            </Link>
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </Card>
        </>
      )}
    </div>
  );
}
