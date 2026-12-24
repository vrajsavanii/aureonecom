import { FlaskConical } from "lucide-react";
import type { AlertItem } from "@/lib/types";
import {
  formatCompletenessPct,
  formatDemandLabel,
  humanizeKey,
  UNKNOWN_LABEL,
} from "@/lib/format";
import { Badge, type BadgeVariant } from "@/components/ui/badge";
import { InlineAlert } from "@/components/ui/alert";
import { Progress } from "@/components/ui/progress";

export function SyntheticBadge() {
  return (
    <Badge variant="synthetic" className="shrink-0">
      <FlaskConical className="h-3 w-3 shrink-0" aria-hidden="true" />
      Synthetic Demo
    </Badge>
  );
}

export function DemandBadge({
  demandStatus,
  demandText,
  demandDisplay,
}: {
  demandStatus?: string | null;
  demandText?: string | null;
  demandDisplay?: string | null;
}) {
  const { label, tone } = formatDemandLabel(demandStatus, demandText, demandDisplay);
  const variant: BadgeVariant =
    tone === "positive" ? "success" : tone === "muted" ? "muted" : "outline";
  return <Badge variant={variant}>{label}</Badge>;
}

export function FlagBadge({ flag }: { flag: string }) {
  if (flag === "synthetic_demo") {
    return <SyntheticBadge />;
  }
  const variant: BadgeVariant =
    flag === "ip_review" || flag === "compliance_review"
      ? "warning"
      : flag.includes("error") || flag.includes("reject")
        ? "danger"
        : "muted";
  return <Badge variant={variant}>{humanizeKey(flag)}</Badge>;
}

export function DecisionBadge({ decision }: { decision?: string | null }) {
  if (!decision) {
    return null;
  }
  const variant: BadgeVariant =
    decision === "approve"
      ? "success"
      : decision === "reject"
        ? "danger"
        : decision === "watch"
          ? "warning"
          : "brand";
  return <Badge variant={variant}>{humanizeKey(decision)}</Badge>;
}

export function VerdictBadge({ verdict }: { verdict?: string | null }) {
  const normalized = (verdict ?? "").toLowerCase();
  if (!normalized) {
    return <Badge variant="outline">{UNKNOWN_LABEL}</Badge>;
  }
  const variant: BadgeVariant =
    normalized === "exact"
      ? "success"
      : normalized === "similar"
        ? "brand"
        : normalized === "unsure"
          ? "warning"
          : "muted";
  const label =
    normalized === "unsure"
      ? "Unsure (not recommended)"
      : humanizeKey(normalized);
  return <Badge variant={variant}>{label}</Badge>;
}

export function CompletenessBar({
  value,
  compact = false,
}: {
  value: number | null | undefined;
  compact?: boolean;
}) {
  const pct = formatCompletenessPct(value);
  return (
    <div className={compact ? "min-w-[84px] space-y-1" : "space-y-1"}>
      <div className="flex items-center justify-between gap-2 text-[11px]">
        <span className="text-muted-foreground">Data completeness</span>
        <span className="font-medium tabular-nums text-foreground">
          {pct === null ? UNKNOWN_LABEL : `${pct}%`}
        </span>
      </div>
      <Progress
        value={pct}
        tone={
          pct === null
            ? "brand"
            : pct >= 80
              ? "success"
              : pct >= 50
                ? "warning"
                : "danger"
        }
        label="Data completeness"
      />
    </div>
  );
}

export function AlertsBanner({ alerts }: { alerts: AlertItem[] }) {
  if (!alerts || alerts.length === 0) {
    return null;
  }
  return (
    <div className="space-y-2">
      {alerts.map((alert, idx) => {
        const sev = String(alert.severity ?? "warning").toLowerCase();
        const tone =
          sev === "critical" || sev === "error"
            ? "danger"
            : sev === "info"
              ? "info"
              : "warning";
        const title =
          typeof alert.title === "string" && alert.title.trim()
            ? alert.title
            : typeof alert.code === "string" && alert.code.trim()
              ? humanizeKey(alert.code)
              : typeof alert.kind === "string" && alert.kind.trim()
                ? humanizeKey(alert.kind)
                : "Active Alert";
        const message =
          typeof alert.message === "string" && alert.message.trim()
            ? alert.message
            : "Check the System page for details.";
        return (
          <InlineAlert key={`${title}-${idx}`} tone={tone} title={title}>
            {message}
          </InlineAlert>
        );
      })}
    </div>
  );
}

export function LoadingState({ label = "Loading data…" }: { label?: string }) {
  return (
    <div className="space-y-3" aria-busy="true" aria-label={label}>
      <div className="h-8 w-48 animate-pulse rounded-lg bg-surface-subtle" />
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-3">
        {Array.from({ length: 6 }).map((_, i) => (
          <div
            key={i}
            className="h-24 animate-pulse rounded-2xl border border-border bg-surface"
          />
        ))}
      </div>
      <div className="h-44 animate-pulse rounded-2xl border border-border bg-surface" />
    </div>
  );
}
