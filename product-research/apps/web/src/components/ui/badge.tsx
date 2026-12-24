import * as React from "react";
import { cn } from "@/lib/utils";

export type BadgeVariant =
  | "default"
  | "brand"
  | "success"
  | "warning"
  | "danger"
  | "muted"
  | "synthetic"
  | "outline";

const variantClasses: Record<BadgeVariant, string> = {
  default: "bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900",
  brand:
    "bg-brand-soft text-brand-active border border-brand-border dark:bg-brand-dark dark:text-indigo-200 dark:border-brand/40",
  success:
    "bg-emerald-50 text-emerald-700 border border-emerald-200 dark:bg-emerald-950/50 dark:text-emerald-300 dark:border-emerald-800/60",
  warning:
    "bg-amber-50 text-amber-800 border border-amber-200 dark:bg-amber-950/50 dark:text-amber-300 dark:border-amber-800/60",
  danger:
    "bg-rose-50 text-rose-700 border border-rose-200 dark:bg-rose-950/50 dark:text-rose-300 dark:border-rose-800/60",
  muted:
    "bg-surface-subtle text-muted-foreground border border-border",
  synthetic:
    "bg-fuchsia-50 text-fuchsia-700 border border-fuchsia-200 dark:bg-fuchsia-950/50 dark:text-fuchsia-300 dark:border-fuchsia-800/60",
  outline: "border border-border text-foreground bg-transparent",
};

export interface BadgeProps extends React.HTMLAttributes<HTMLSpanElement> {
  variant?: BadgeVariant;
}

export function Badge({
  className,
  variant = "muted",
  ...props
}: BadgeProps) {
  return (
    <span
      className={cn(
        "inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium leading-4 max-w-full break-words",
        variantClasses[variant],
        className,
      )}
      {...props}
    />
  );
}
