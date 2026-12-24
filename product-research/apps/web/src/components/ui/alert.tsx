import * as React from "react";
import { AlertTriangle, CheckCircle2, Info, XCircle } from "lucide-react";
import { cn } from "@/lib/utils";

type AlertTone = "info" | "warning" | "danger" | "success";

const toneStyles: Record<AlertTone, string> = {
  info: "border-brand-border bg-brand-soft text-slate-900 dark:bg-brand-dark/70 dark:border-brand/40 dark:text-slate-100",
  warning:
    "border-amber-200 bg-amber-50 text-amber-950 dark:border-amber-800/60 dark:bg-amber-950/40 dark:text-amber-100",
  danger:
    "border-rose-200 bg-rose-50 text-rose-950 dark:border-rose-800/60 dark:bg-rose-950/40 dark:text-rose-100",
  success:
    "border-emerald-200 bg-emerald-50 text-emerald-950 dark:border-emerald-800/60 dark:bg-emerald-950/40 dark:text-emerald-100",
};

const toneIcon = {
  info: Info,
  warning: AlertTriangle,
  danger: XCircle,
  success: CheckCircle2,
};

export function InlineAlert({
  tone = "info",
  title,
  children,
  className,
}: {
  tone?: AlertTone;
  title?: string;
  children?: React.ReactNode;
  className?: string;
}) {
  const Icon = toneIcon[tone];
  return (
    <div
      role="status"
      className={cn(
        "flex items-start gap-2.5 rounded-xl border p-3 text-xs sm:text-sm min-w-0",
        toneStyles[tone],
        className,
      )}
    >
      <Icon className="h-4 w-4 shrink-0 mt-0.5 opacity-85" aria-hidden="true" />
      <div className="min-w-0 flex-1 space-y-0.5 break-words">
        {title ? <p className="font-semibold">{title}</p> : null}
        {children ? <div className="opacity-90 break-words">{children}</div> : null}
      </div>
    </div>
  );
}
