"use client";

import * as React from "react";
import Link from "next/link";
import { useParams } from "next/navigation";
import {
  ArrowLeft,
  Calculator,
  CheckCircle2,
  ExternalLink,
  Eye,
  History,
  MessageSquareText,
  RefreshCw,
  RotateCcw,
  XCircle,
} from "lucide-react";
import { ApiError, apiFetch } from "@/lib/api";
import type {
  DecisionResponse,
  DecisionValue,
  ProductDetailResponse,
} from "@/lib/types";
import {
  formatCount,
  formatDateTime,
  formatInr,
  formatPct,
  formatScore,
  formatSimilarity,
  humanizeKey,
  renderScalarValue,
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
import { Label, Textarea } from "@/components/ui/input";
import { InlineAlert } from "@/components/ui/alert";
import { EmptyState } from "@/components/ui/empty-state";
import {
  CompletenessBar,
  DecisionBadge,
  DemandBadge,
  FlagBadge,
  LoadingState,
  SyntheticBadge,
  VerdictBadge,
} from "@/components/radar-badges";

export default function ProductDetailPage() {
  const params = useParams<{ id: string }>();
  const productId = typeof params?.id === "string" ? params.id : "";

  const [data, setData] = React.useState<ProductDetailResponse | null>(null);
  const [loading, setLoading] = React.useState(true);
  const [error, setError] = React.useState<string | null>(null);
  const [note, setNote] = React.useState("");
  const [submitting, setSubmitting] = React.useState<DecisionValue | null>(null);
  const [feedback, setFeedback] = React.useState<{
    tone: "success" | "danger";
    title: string;
    message: string;
  } | null>(null);

  const load = React.useCallback(async () => {
    if (!productId) return;
    setLoading(true);
    setError(null);
    try {
      const res = await apiFetch<ProductDetailResponse>(
        `/products/${encodeURIComponent(productId)}`,
      );
      setData(res);
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) return;
      setError(err instanceof Error ? err.message : "Failed to load product");
    } finally {
      setLoading(false);
    }
  }, [productId]);

  React.useEffect(() => {
    void load();
  }, [load]);

  async function submitDecision(decision: DecisionValue) {
    setSubmitting(decision);
    setFeedback(null);
    try {
      const res = await apiFetch<DecisionResponse>(
        `/products/${encodeURIComponent(productId)}/decision`,
        {
          method: "POST",
          body: JSON.stringify({
            decision,
            note: note.trim() ? note.trim() : null,
          }),
        },
      );
      setFeedback({
        tone: "success",
        title: `Decision recorded: ${humanizeKey(res.decision)}`,
        message:
          res.queued_job_id !== null
            ? `Queued re-research job #${res.queued_job_id}.`
            : `Saved at ${formatDateTime(res.recorded_at)}.`,
      });
      setNote("");
      await load();
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) return;
      setFeedback({
        tone: "danger",
        title: "Action failed",
        message:
          err instanceof Error ? err.message : "Could not record decision.",
      });
    } finally {
      setSubmitting(null);
    }
  }

  if (loading && !data) {
    return <LoadingState label="Loading product details…" />;
  }

  if (error && !data) {
    return (
      <div className="space-y-3">
        <Link
          href="/opportunities"
          className="inline-flex items-center gap-1.5 text-xs font-medium text-brand hover:underline"
        >
          <ArrowLeft className="h-3.5 w-3.5" aria-hidden="true" />
          Back to Opportunities
        </Link>
        <InlineAlert tone="danger" title="Could not load product">
          {error}
        </InlineAlert>
      </div>
    );
  }

  if (!data) return null;

  const { product } = data;
  const estimateInputs = Object.entries(data.estimate?.inputs ?? {});
  const estimateOutputs = Object.entries(data.estimate?.outputs ?? {});
  const rawMissing = [
    ...(Array.isArray(data.estimate?.missing_fields)
      ? data.estimate.missing_fields
      : []),
    ...(Array.isArray(data.estimate?.outputs?.missing_fields)
      ? (data.estimate.outputs?.missing_fields as unknown[])
      : []),
  ]
    .map((m) => String(m).trim())
    .filter(Boolean);
  const missingFields = Array.from(new Set(rawMissing));
  const isIncomplete =
    product.net_profit_inr === null ||
    product.net_profit_inr === undefined ||
    String(data.estimate?.status ?? "").toLowerCase() === "unknown" ||
    missingFields.length > 0;

  return (
    <div className="space-y-4 sm:space-y-6">
      {/* Top breadcrumb */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <Link
          href="/opportunities"
          className="inline-flex items-center gap-1.5 text-xs font-medium text-brand hover:underline"
        >
          <ArrowLeft className="h-3.5 w-3.5" aria-hidden="true" />
          Back to Opportunities
        </Link>
        <Button variant="outline" size="sm" onClick={load} disabled={loading}>
          <RefreshCw
            className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`}
            aria-hidden="true"
          />
          Refresh
        </Button>
      </div>

      {/* Product Summary Card */}
      <Card>
        <CardHeader>
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="min-w-0 flex-1 space-y-2">
              <div className="flex flex-wrap items-center gap-1.5">
                {data.synthetic || product.synthetic ? <SyntheticBadge /> : null}
                <Badge variant="outline">{humanizeKey(product.status)}</Badge>
                <DecisionBadge decision={product.latest_decision} />
                {data.flags.map((f) => (
                  <FlagBadge key={f} flag={f} />
                ))}
              </div>
              <h1 className="text-lg sm:text-2xl font-bold tracking-tight text-foreground break-words">
                {product.title}
              </h1>
              <p className="text-xs text-muted-foreground break-all">
                ID: <span className="font-mono">{product.id}</span> · Created:{" "}
                {formatDateTime(product.created_at)}
              </p>
            </div>
            <div className="flex shrink-0 flex-col items-start sm:items-end gap-1.5">
              <Badge variant="brand" className="text-sm px-3 py-1 tabular-nums">
                Score {formatScore(product.score)}
              </Badge>
              <DemandBadge
                demandStatus={product.demand_status}
                demandText={product.demand_text}
                demandDisplay={product.demand_display}
              />
            </div>
          </div>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-5">
            {[
              { label: "Supplier Cost", val: formatInr(product.cost_inr) },
              {
                label: `Market${product.price_basis ? ` (${product.price_basis})` : ""}`,
                val: formatInr(product.market_price_inr),
              },
              { label: "Net Profit", val: formatInr(product.net_profit_inr) },
              { label: "Margin", val: formatPct(product.margin_pct) },
              { label: "ROI", val: formatPct(product.roi_pct) },
            ].map(({ label, val }) => (
              <div
                key={label}
                className="rounded-xl bg-surface-muted border border-border/60 p-3 min-w-0"
              >
                <p className="text-[11px] text-muted-foreground truncate">
                  {label}
                </p>
                <p className="mt-1 text-base font-bold tabular-nums text-foreground break-words">
                  {val}
                </p>
              </div>
            ))}
          </div>

          <CompletenessBar value={product.data_completeness} />
        </CardContent>
      </Card>

      {/* Owner Decision Actions */}
      <Card>
        <CardHeader>
          <CardTitle>Owner Decision</CardTitle>
          <CardDescription>
            Record your sourcing decision or queue a fresh research run.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-3">
          {feedback ? (
            <InlineAlert tone={feedback.tone} title={feedback.title}>
              {feedback.message}
            </InlineAlert>
          ) : null}

          <div className="space-y-1.5">
            <Label htmlFor="decision-note">Optional note</Label>
            <Textarea
              id="decision-note"
              placeholder="e.g. Confirm MOQ and packaging weight with supplier…"
              value={note}
              onChange={(e) => setNote(e.target.value)}
              maxLength={500}
              disabled={submitting !== null}
            />
          </div>

          <div className="grid grid-cols-2 gap-2 sm:flex sm:flex-wrap">
            <Button
              variant="success"
              onClick={() => submitDecision("approve")}
              disabled={submitting !== null}
            >
              <CheckCircle2 className="h-4 w-4" aria-hidden="true" />
              {submitting === "approve" ? "Saving…" : "Approve"}
            </Button>
            <Button
              variant="danger"
              onClick={() => submitDecision("reject")}
              disabled={submitting !== null}
            >
              <XCircle className="h-4 w-4" aria-hidden="true" />
              {submitting === "reject" ? "Saving…" : "Reject"}
            </Button>
            <Button
              variant="warning"
              onClick={() => submitDecision("watch")}
              disabled={submitting !== null}
            >
              <Eye className="h-4 w-4" aria-hidden="true" />
              {submitting === "watch" ? "Saving…" : "Watch"}
            </Button>
            <Button
              variant="primary"
              onClick={() => submitDecision("re_research")}
              disabled={submitting !== null}
            >
              <RotateCcw className="h-4 w-4" aria-hidden="true" />
              {submitting === "re_research" ? "Queueing…" : "Re-research"}
            </Button>
          </div>
        </CardContent>
      </Card>

      {/* Supplier Posts (STRICT plain text — React text nodes only) */}
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <MessageSquareText
              className="h-4 w-4 text-brand shrink-0"
              aria-hidden="true"
            />
            Supplier Posts
          </CardTitle>
          <CardDescription>
            Untrusted external content rendered strictly as plain text.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-3">
          {data.supplier_posts.length === 0 ? (
            <EmptyState
              title="No supplier posts linked"
              description="No source Telegram messages are attached to this product yet."
            />
          ) : (
            data.supplier_posts.map((post, idx) => (
              <div
                key={`${post.channel_name ?? "ch"}-${post.message_id ?? idx}-${idx}`}
                className="rounded-xl border border-border bg-surface-muted/70 p-3.5 space-y-1.5 min-w-0"
              >
                <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-muted-foreground">
                  <span className="font-semibold text-foreground break-words">
                    {post.channel_name ?? UNKNOWN_LABEL}
                    {post.message_id !== null && post.message_id !== undefined
                      ? ` · #${String(post.message_id)}`
                      : ""}
                  </span>
                  <span>{formatDateTime(post.posted_at)}</span>
                </div>
                <p className="whitespace-pre-wrap break-words font-mono text-xs leading-relaxed text-foreground">
                  {post.text ?? UNKNOWN_LABEL}
                </p>
              </div>
            ))
          )}
        </CardContent>
      </Card>

      {/* Price History & Fee/Profit Breakdown */}
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <History className="h-4 w-4 text-brand shrink-0" aria-hidden="true" />
              Price History
            </CardTitle>
            <CardDescription>
              Permanent history of observed supplier prices.
            </CardDescription>
          </CardHeader>
          <CardContent>
            {data.price_history.length === 0 ? (
              <p className="text-xs text-muted-foreground">
                No price observations recorded yet.
              </p>
            ) : (
              <ul className="divide-y divide-border">
                {data.price_history.map((entry, idx) => (
                  <li
                    key={`${entry.observed_at ?? "obs"}-${idx}`}
                    className="flex items-center justify-between gap-2 py-2.5 text-xs sm:text-sm"
                  >
                    <div className="min-w-0">
                      <p className="font-semibold tabular-nums text-foreground">
                        {formatInr(entry.price)}
                      </p>
                      <p className="text-[11px] text-muted-foreground">
                        Unit: {entry.unit ?? UNKNOWN_LABEL}
                      </p>
                    </div>
                    <span className="shrink-0 text-[11px] text-muted-foreground text-right">
                      {formatDateTime(entry.observed_at)}
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <Calculator
                className="h-4 w-4 text-brand shrink-0"
                aria-hidden="true"
              />
              Fee &amp; Profit Calculation
            </CardTitle>
            <CardDescription>
              Status:{" "}
              <span className="font-medium text-foreground">
                {humanizeKey(String(data.estimate?.status ?? UNKNOWN_LABEL))}
              </span>
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-3">
            {isIncomplete ? (
              <InlineAlert
                tone="warning"
                title="Incomplete calculation — Unknown values preserved"
              >
                {missingFields.length > 0 ? (
                  <div className="space-y-1">
                    <p>Missing required fields:</p>
                    <div className="flex flex-wrap gap-1 pt-0.5">
                      {missingFields.map((field) => (
                        <Badge key={field} variant="warning">
                          {field}
                        </Badge>
                      ))}
                    </div>
                  </div>
                ) : (
                  "One or more fee, GST, shipping, or market price inputs are null. Profit is shown as Unknown rather than guessed."
                )}
              </InlineAlert>
            ) : null}

            <div className="space-y-2">
              <p className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
                Inputs
              </p>
              {estimateInputs.length === 0 ? (
                <p className="text-xs text-muted-foreground">{UNKNOWN_LABEL}</p>
              ) : (
                <dl className="divide-y divide-border/70 rounded-xl border border-border bg-surface-muted/50 px-3">
                  {estimateInputs.map(([key, val]) => (
                    <div
                      key={key}
                      className="flex items-start justify-between gap-3 py-2 text-xs"
                    >
                      <dt className="text-muted-foreground break-words">
                        {humanizeKey(key)}
                      </dt>
                      <dd className="text-right font-mono font-medium text-foreground break-all">
                        {renderScalarValue(val)}
                      </dd>
                    </div>
                  ))}
                </dl>
              )}
            </div>

            <div className="space-y-2">
              <p className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
                Outputs
              </p>
              {estimateOutputs.length === 0 ? (
                <p className="text-xs text-muted-foreground">{UNKNOWN_LABEL}</p>
              ) : (
                <dl className="divide-y divide-border/70 rounded-xl border border-border bg-surface-muted/50 px-3">
                  {estimateOutputs.map(([key, val]) => (
                    <div
                      key={key}
                      className="flex items-start justify-between gap-3 py-2 text-xs"
                    >
                      <dt className="text-muted-foreground break-words">
                        {humanizeKey(key)}
                      </dt>
                      <dd className="text-right font-mono font-medium text-foreground break-all">
                        {renderScalarValue(val)}
                      </dd>
                    </div>
                  ))}
                </dl>
              )}
            </div>
          </CardContent>
        </Card>
      </div>

      {/* Candidate Amazon.in Matches */}
      <Card>
        <CardHeader>
          <CardTitle>Candidate Amazon.in Matches</CardTitle>
          <CardDescription>
            A match is market evidence only, not permission to sell on a listing. Unsure matches are never recommended.
          </CardDescription>
        </CardHeader>
        <CardContent>
          {data.matches.length === 0 ? (
            <EmptyState
              title="No candidate matches recorded"
              description="Amazon.in candidate matches will appear here after scraping and embedding comparison finish."
            />
          ) : (
            <div className="space-y-3">
              {data.matches.map((match) => {
                const listing = match.listing ?? {};
                const href = safeExternalUrl(listing.url);
                return (
                  <div
                    key={match.asin}
                    className="rounded-xl border border-border bg-surface-muted/50 p-3.5 space-y-2 min-w-0"
                  >
                    <div className="flex flex-wrap items-start justify-between gap-2">
                      <div className="min-w-0 flex-1 space-y-1">
                        <p className="text-sm font-semibold text-foreground break-words">
                          {listing.title ?? UNKNOWN_LABEL}
                        </p>
                        <p className="text-[11px] font-mono text-muted-foreground break-all">
                          ASIN: {match.asin}
                          {listing.provider ? ` · ${listing.provider}` : ""}
                        </p>
                      </div>
                      <VerdictBadge verdict={match.verdict} />
                    </div>

                    <div className="grid grid-cols-2 gap-2 sm:grid-cols-5 text-xs tabular-nums">
                      <div>
                        <span className="text-muted-foreground block text-[10px]">
                          Price
                        </span>
                        <span className="font-medium">
                          {formatInr(listing.price)}
                        </span>
                      </div>
                      <div>
                        <span className="text-muted-foreground block text-[10px]">
                          Image sim
                        </span>
                        <span className="font-medium">
                          {formatSimilarity(match.image_sim)}
                        </span>
                      </div>
                      <div>
                        <span className="text-muted-foreground block text-[10px]">
                          Text sim
                        </span>
                        <span className="font-medium">
                          {formatSimilarity(match.text_sim)}
                        </span>
                      </div>
                      <div>
                        <span className="text-muted-foreground block text-[10px]">
                          Reviews
                        </span>
                        <span className="font-medium">
                          {formatCount(listing.review_count)}
                        </span>
                      </div>
                      <div>
                        <span className="text-muted-foreground block text-[10px]">
                          Demand badge
                        </span>
                        <span className="font-medium">
                          {listing.badge_text ?? UNKNOWN_LABEL}
                        </span>
                      </div>
                    </div>

                    {href ? (
                      <a
                        href={href}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="inline-flex items-center gap-1 text-xs font-medium text-brand hover:underline"
                      >
                        View on Amazon.in
                        <ExternalLink className="h-3 w-3" aria-hidden="true" />
                      </a>
                    ) : null}
                  </div>
                );
              })}
            </div>
          )}
        </CardContent>
      </Card>

      {/* Research Runs & Decision History */}
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <Card>
          <CardHeader>
            <CardTitle>Research Runs</CardTitle>
            <CardDescription>
              Historical scraping &amp; scoring executions.
            </CardDescription>
          </CardHeader>
          <CardContent>
            {data.research_runs.length === 0 ? (
              <p className="text-xs text-muted-foreground">
                No research runs recorded yet.
              </p>
            ) : (
              <ul className="divide-y divide-border">
                {data.research_runs.map((run, idx) => (
                  <li
                    key={`${run.id ?? "run"}-${idx}`}
                    className="flex flex-wrap items-center justify-between gap-2 py-2.5 text-xs"
                  >
                    <div className="min-w-0">
                      <p className="font-medium text-foreground break-words">
                        {run.trigger ? humanizeKey(run.trigger) : UNKNOWN_LABEL}
                      </p>
                      <p className="text-[11px] font-mono text-muted-foreground break-all">
                        {run.id ?? UNKNOWN_LABEL} · v{run.scoring_version ?? UNKNOWN_LABEL}
                      </p>
                    </div>
                    <div className="flex flex-col items-end gap-1">
                      <Badge variant="outline">
                        {run.status ? humanizeKey(run.status) : UNKNOWN_LABEL}
                      </Badge>
                      <span className="text-[10px] text-muted-foreground">
                        {formatDateTime(run.created_at)}
                      </span>
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle>Decision History</CardTitle>
            <CardDescription>Audit log of owner actions.</CardDescription>
          </CardHeader>
          <CardContent>
            {data.decisions.length === 0 ? (
              <p className="text-xs text-muted-foreground">
                No decisions recorded yet.
              </p>
            ) : (
              <ul className="divide-y divide-border">
                {data.decisions.map((item, idx) => (
                  <li
                    key={`${item.created_at ?? "dec"}-${idx}`}
                    className="space-y-1 py-2.5 text-xs"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <DecisionBadge decision={item.decision} />
                      <span className="text-[11px] text-muted-foreground">
                        {formatDateTime(item.created_at)}
                      </span>
                    </div>
                    {item.note ? (
                      <p className="whitespace-pre-wrap break-words text-muted-foreground">
                        {item.note}
                      </p>
                    ) : null}
                  </li>
                ))}
              </ul>
            )}
          </CardContent>
        </Card>
      </div>
    </div>
  );
}
