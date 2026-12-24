"use client";

import * as React from "react";
import {
  AlertTriangle,
  ExternalLink,
  PauseCircle,
  PlayCircle,
  RefreshCw,
  Save,
  ShieldAlert,
} from "lucide-react";
import { ApiError, apiFetch } from "@/lib/api";
import type { SettingsResponse } from "@/lib/types";
import {
  computeDailyBudgetUsd,
  formatDateOnly,
  formatUsd,
  safeExternalUrl,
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
import { Input, Label } from "@/components/ui/input";
import { InlineAlert } from "@/components/ui/alert";
import { Progress } from "@/components/ui/progress";
import { LoadingState } from "@/components/radar-badges";

export default function SettingsPage() {
  const [data, setData] = React.useState<SettingsResponse | null>(null);
  const [loading, setLoading] = React.useState(true);
  const [error, setError] = React.useState<string | null>(null);
  const [saving, setSaving] = React.useState(false);
  const [togglingPause, setTogglingPause] = React.useState(false);
  const [feedback, setFeedback] = React.useState<{
    tone: "success" | "danger";
    text: string;
  } | null>(null);

  const [minMarginPct, setMinMarginPct] = React.useState("");
  const [minNetInr, setMinNetInr] = React.useState("");
  const [maxUnitCostInr, setMaxUnitCostInr] = React.useState("");
  const [reevalMinScore, setReevalMinScore] = React.useState("");
  const [reevalDays, setReevalDays] = React.useState("");
  const [reevalPriceMovePct, setReevalPriceMovePct] = React.useState("");
  const [monthlyCreditUsd, setMonthlyCreditUsd] = React.useState("");
  const [alertThresholdPct, setAlertThresholdPct] = React.useState("");

  const syncForm = React.useCallback((res: SettingsResponse) => {
    setMinMarginPct(
      res.thresholds.min_margin_pct !== null &&
        res.thresholds.min_margin_pct !== undefined
        ? String(res.thresholds.min_margin_pct)
        : "",
    );
    setMinNetInr(
      res.thresholds.min_net_inr !== null &&
        res.thresholds.min_net_inr !== undefined
        ? String(res.thresholds.min_net_inr)
        : "",
    );
    setMaxUnitCostInr(
      res.thresholds.max_unit_cost_inr !== null &&
        res.thresholds.max_unit_cost_inr !== undefined
        ? String(res.thresholds.max_unit_cost_inr)
        : "",
    );
    setReevalMinScore(
      res.thresholds.reeval_min_score !== null &&
        res.thresholds.reeval_min_score !== undefined
        ? String(res.thresholds.reeval_min_score)
        : "",
    );
    setReevalDays(
      res.thresholds.reeval_days !== null &&
        res.thresholds.reeval_days !== undefined
        ? String(res.thresholds.reeval_days)
        : "",
    );
    setReevalPriceMovePct(
      res.thresholds.reeval_price_move_pct !== null &&
        res.thresholds.reeval_price_move_pct !== undefined
        ? String(res.thresholds.reeval_price_move_pct)
        : "",
    );
    const creditLimit =
      res.budget.monthly_credit_usd ?? res.budget.monthly_limit_usd;
    setMonthlyCreditUsd(
      creditLimit !== null && creditLimit !== undefined
        ? String(creditLimit)
        : "",
    );
    setAlertThresholdPct(
      res.budget.alert_threshold_pct !== null &&
        res.budget.alert_threshold_pct !== undefined
        ? String(res.budget.alert_threshold_pct)
        : "",
    );
  }, []);

  const load = React.useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await apiFetch<SettingsResponse>("/settings");
      setData(res);
      syncForm(res);
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) return;
      setError(err instanceof Error ? err.message : "Failed to load settings");
    } finally {
      setLoading(false);
    }
  }, [syncForm]);

  React.useEffect(() => {
    void load();
  }, [load]);

  async function handleTogglePause() {
    if (!data) return;
    setTogglingPause(true);
    setFeedback(null);
    try {
      const res = await apiFetch<SettingsResponse>("/settings", {
        method: "PATCH",
        body: JSON.stringify({ paused: !data.paused }),
      });
      setData(res);
      syncForm(res);
      setFeedback({
        tone: "success",
        text: res.paused ? "Pipeline paused." : "Pipeline resumed.",
      });
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) return;
      setFeedback({
        tone: "danger",
        text: err instanceof Error ? err.message : "Failed to toggle pause",
      });
    } finally {
      setTogglingPause(false);
    }
  }

  async function handleSave(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setSaving(true);
    setFeedback(null);

    const payload: Record<string, string | number> = {};
    if (minMarginPct.trim()) payload.min_margin_pct = minMarginPct.trim();
    if (minNetInr.trim()) payload.min_net_inr = minNetInr.trim();
    if (maxUnitCostInr.trim()) payload.max_unit_cost_inr = maxUnitCostInr.trim();
    if (reevalMinScore.trim()) payload.reeval_min_score = reevalMinScore.trim();
    if (reevalDays.trim()) {
      const daysNum = Number(reevalDays.trim());
      if (!Number.isInteger(daysNum) || daysNum < 1 || daysNum > 365) {
        setFeedback({
          tone: "danger",
          text: "Re-evaluation days must be a whole number between 1 and 365.",
        });
        setSaving(false);
        return;
      }
      payload.reeval_days = daysNum;
    }
    if (reevalPriceMovePct.trim()) {
      payload.reeval_price_move_pct = reevalPriceMovePct.trim();
    }
    if (monthlyCreditUsd.trim()) {
      payload.monthly_credit_usd = monthlyCreditUsd.trim();
    }
    if (alertThresholdPct.trim()) {
      payload.alert_threshold_pct = alertThresholdPct.trim();
    }

    try {
      const res = await apiFetch<SettingsResponse>("/settings", {
        method: "PATCH",
        body: JSON.stringify(payload),
      });
      setData(res);
      syncForm(res);
      setFeedback({ tone: "success", text: "Settings saved." });
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) return;
      setFeedback({
        tone: "danger",
        text: err instanceof Error ? err.message : "Could not save settings",
      });
    } finally {
      setSaving(false);
    }
  }

  if (loading && !data) {
    return <LoadingState label="Loading settings…" />;
  }

  if (error && !data) {
    return (
      <InlineAlert tone="danger" title="Could not load settings">
        {error}
      </InlineAlert>
    );
  }

  if (!data) return null;

  const rc = data.rate_card;
  const isRateCardStale = Boolean(rc.is_stale || !rc.effective_date);
  const rcSourceHref = safeExternalUrl(rc.source_url);
  const usedPct =
    data.budget.used_pct === null || data.budget.used_pct === undefined
      ? null
      : Math.round(data.budget.used_pct * 100);
  const dailyBudget = computeDailyBudgetUsd(data.budget.remaining_usd);

  return (
    <div className="space-y-4 sm:space-y-6">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h1 className="text-xl sm:text-2xl font-bold tracking-tight text-foreground">
            Settings
          </h1>
          <p className="mt-1 text-xs sm:text-sm text-muted-foreground break-words">
            Rate card status, profit gates, scraping budget, and pipeline pause control. Storage: {data.storage}.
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

      {feedback ? (
        <InlineAlert tone={feedback.tone}>{feedback.text}</InlineAlert>
      ) : null}

      {/* Pipeline Pause / Resume Control */}
      <Card>
        <CardHeader>
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="min-w-0">
              <CardTitle className="flex items-center gap-2">
                {data.paused ? (
                  <PauseCircle className="h-4 w-4 text-amber-500" aria-hidden="true" />
                ) : (
                  <PlayCircle className="h-4 w-4 text-emerald-600" aria-hidden="true" />
                )}
                Pipeline Control
              </CardTitle>
              <CardDescription>
                Pause stops new research jobs immediately without deleting queue items or history.
              </CardDescription>
            </div>
            <Badge variant={data.paused ? "warning" : "success"}>
              {data.paused ? "Paused" : "Running"}
            </Badge>
          </div>
        </CardHeader>
        <CardContent>
          <Button
            variant={data.paused ? "success" : "warning"}
            onClick={handleTogglePause}
            disabled={togglingPause}
          >
            {data.paused ? (
              <PlayCircle className="h-4 w-4" aria-hidden="true" />
            ) : (
              <PauseCircle className="h-4 w-4" aria-hidden="true" />
            )}
            {togglingPause
              ? "Updating…"
              : data.paused
                ? "Resume Pipeline"
                : "Pause Pipeline"}
          </Button>
        </CardContent>
      </Card>

      {/* Rate Card Status */}
      <Card>
        <CardHeader>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="min-w-0">
              <CardTitle className="flex items-center gap-2">
                <ShieldAlert className="h-4 w-4 text-brand shrink-0" aria-hidden="true" />
                Rate Card Status
              </CardTitle>
              <CardDescription>
                File: <span className="font-mono">{rc.path}</span> · Never inferred by LLM.
              </CardDescription>
            </div>
            <div className="flex flex-wrap gap-1.5">
              <Badge variant={rc.loaded ? "success" : "danger"}>
                {rc.loaded ? "Loaded" : "Missing file"}
              </Badge>
              {isRateCardStale ? (
                <Badge variant="warning">
                  <AlertTriangle className="h-3 w-3 shrink-0" aria-hidden="true" />
                  {rc.effective_date ? "Stale" : "Undated / Stale"}
                </Badge>
              ) : (
                <Badge variant="success">Fresh</Badge>
              )}
            </div>
          </div>
        </CardHeader>
        <CardContent className="space-y-3">
          {rc.warning || rc.staleness_warning ? (
            <InlineAlert tone="warning" title="Rate card warning">
              {rc.warning ?? rc.staleness_warning}
            </InlineAlert>
          ) : isRateCardStale ? (
            <InlineAlert
              tone="warning"
              title="Rate card is stale or undated"
            >
              {rc.effective_date
                ? `Effective date ${rc.effective_date} is older than ${rc.max_age_days} days. Copy the latest Seller Central rate card and update effective_date.`
                : "effective_date is missing. Undated rate cards are treated as stale until verified against Seller Central."}
            </InlineAlert>
          ) : null}

          <dl className="grid grid-cols-1 gap-2 sm:grid-cols-3 text-xs">
            <div className="rounded-xl border border-border bg-surface-muted/60 p-3">
              <dt className="text-muted-foreground">Effective date</dt>
              <dd className="mt-1 font-semibold text-foreground">
                {formatDateOnly(rc.effective_date)}
              </dd>
            </div>
            <div className="rounded-xl border border-border bg-surface-muted/60 p-3">
              <dt className="text-muted-foreground">Age / Max age</dt>
              <dd className="mt-1 font-semibold tabular-nums text-foreground">
                {rc.age_days !== null && rc.age_days !== undefined
                  ? `${rc.age_days} / ${rc.max_age_days} days`
                  : `${UNKNOWN_LABEL} / ${rc.max_age_days} days`}
              </dd>
            </div>
            <div className="rounded-xl border border-border bg-surface-muted/60 p-3 min-w-0">
              <dt className="text-muted-foreground">Source URL</dt>
              <dd className="mt-1 font-semibold text-foreground break-all">
                {rcSourceHref ? (
                  <a
                    href={rcSourceHref}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center gap-1 text-brand hover:underline"
                  >
                    Open source
                    <ExternalLink className="h-3 w-3 shrink-0" aria-hidden="true" />
                  </a>
                ) : (
                  UNKNOWN_LABEL
                )}
              </dd>
            </div>
          </dl>

          <div className="space-y-1.5">
            <p className="text-xs font-semibold text-foreground">
              Missing required fields ({rc.missing_fields.length})
            </p>
            {rc.missing_fields.length === 0 ? (
              <p className="text-xs text-emerald-700 dark:text-emerald-300">
                All required rate card fields are populated.
              </p>
            ) : (
              <div className="flex flex-wrap gap-1.5">
                {rc.missing_fields.map((field) => (
                  <Badge key={field} variant="danger" className="font-mono">
                    {field}
                  </Badge>
                ))}
              </div>
            )}
          </div>
        </CardContent>
      </Card>

      {/* Budget Summary */}
      <Card>
        <CardHeader>
          <CardTitle>Monthly Credit &amp; Daily Budget</CardTitle>
          <CardDescription>
            daily_budget = (monthly_credit − spent) / days_left ({dailyBudget.daysLeft} UTC day(s) left this month)
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-3">
          <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-4 text-xs">
            <div className="rounded-xl bg-surface-muted border border-border/60 p-3">
              <p className="text-muted-foreground">Monthly limit</p>
              <p className="mt-1 text-base font-bold tabular-nums">
                {formatUsd(
                  data.budget.monthly_limit_usd ?? data.budget.monthly_credit_usd,
                  2,
                )}
              </p>
            </div>
            <div className="rounded-xl bg-surface-muted border border-border/60 p-3">
              <p className="text-muted-foreground">Spent</p>
              <p className="mt-1 text-base font-bold tabular-nums">
                {formatUsd(data.budget.spent_usd, 4)}
              </p>
            </div>
            <div className="rounded-xl bg-surface-muted border border-border/60 p-3">
              <p className="text-muted-foreground">Remaining</p>
              <p className="mt-1 text-base font-bold tabular-nums">
                {formatUsd(data.budget.remaining_usd, 2)}
              </p>
            </div>
            <div className="rounded-xl bg-brand-soft/60 dark:bg-brand-dark/60 border border-brand-border/70 p-3">
              <p className="text-muted-foreground">Est. daily budget</p>
              <p className="mt-1 text-base font-bold tabular-nums text-brand-active dark:text-indigo-200">
                {dailyBudget.display}
              </p>
            </div>
          </div>
          <Progress
            value={usedPct}
            tone={
              usedPct !== null && usedPct >= 80
                ? "danger"
                : usedPct !== null && usedPct >= 60
                  ? "warning"
                  : "brand"
            }
            label="Budget consumption"
          />
        </CardContent>
      </Card>

      {/* Thresholds & Budget Editor */}
      <Card>
        <CardHeader>
          <CardTitle>Thresholds &amp; Budget Guard</CardTitle>
          <CardDescription>
            Changes are persisted via PATCH /api/product-research/settings.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <form onSubmit={handleSave} className="space-y-4">
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
              <div className="space-y-1.5">
                <Label htmlFor="st-margin">Min Margin (fraction, e.g. 0.20)</Label>
                <Input
                  id="st-margin"
                  inputMode="decimal"
                  placeholder="Unknown"
                  value={minMarginPct}
                  onChange={(e) => setMinMarginPct(e.target.value)}
                />
              </div>

              <div className="space-y-1.5">
                <Label htmlFor="st-net">Min Net Profit (INR)</Label>
                <Input
                  id="st-net"
                  inputMode="decimal"
                  placeholder="Unknown"
                  value={minNetInr}
                  onChange={(e) => setMinNetInr(e.target.value)}
                />
              </div>

              <div className="space-y-1.5">
                <Label htmlFor="st-max-cost">Max Unit Cost (INR)</Label>
                <Input
                  id="st-max-cost"
                  inputMode="decimal"
                  placeholder="Unknown"
                  value={maxUnitCostInr}
                  onChange={(e) => setMaxUnitCostInr(e.target.value)}
                />
              </div>

              <div className="space-y-1.5">
                <Label htmlFor="st-reeval-score">Re-eval Min Score</Label>
                <Input
                  id="st-reeval-score"
                  inputMode="decimal"
                  placeholder="Unknown"
                  value={reevalMinScore}
                  onChange={(e) => setReevalMinScore(e.target.value)}
                />
              </div>

              <div className="space-y-1.5">
                <Label htmlFor="st-reeval-days">Re-eval Age (days)</Label>
                <Input
                  id="st-reeval-days"
                  type="number"
                  min={1}
                  max={365}
                  placeholder="Unknown"
                  value={reevalDays}
                  onChange={(e) => setReevalDays(e.target.value)}
                />
              </div>

              <div className="space-y-1.5">
                <Label htmlFor="st-reeval-move">Re-eval Price Move (fraction)</Label>
                <Input
                  id="st-reeval-move"
                  inputMode="decimal"
                  placeholder="Unknown"
                  value={reevalPriceMovePct}
                  onChange={(e) => setReevalPriceMovePct(e.target.value)}
                />
              </div>

              <div className="space-y-1.5">
                <Label htmlFor="st-credit">Monthly Credit Limit (USD)</Label>
                <Input
                  id="st-credit"
                  inputMode="decimal"
                  placeholder="5.00"
                  value={monthlyCreditUsd}
                  onChange={(e) => setMonthlyCreditUsd(e.target.value)}
                />
              </div>

              <div className="space-y-1.5">
                <Label htmlFor="st-alert-pct">Credit Alert Threshold (0–1)</Label>
                <Input
                  id="st-alert-pct"
                  inputMode="decimal"
                  placeholder="0.80"
                  value={alertThresholdPct}
                  onChange={(e) => setAlertThresholdPct(e.target.value)}
                />
              </div>
            </div>

            <div className="flex justify-end">
              <Button type="submit" disabled={saving}>
                <Save className="h-4 w-4" aria-hidden="true" />
                {saving ? "Saving…" : "Save Settings"}
              </Button>
            </div>
          </form>
        </CardContent>
      </Card>
    </div>
  );
}
