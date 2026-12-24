import { cn } from "@/lib/utils";

interface ProgressProps {
  value: number | null;
  tone?: "brand" | "success" | "warning" | "danger";
  className?: string;
  label?: string;
}

const fillClasses: Record<NonNullable<ProgressProps["tone"]>, string> = {
  brand: "bg-brand",
  success: "bg-emerald-500",
  warning: "bg-amber-500",
  danger: "bg-rose-500",
};

export function Progress({
  value,
  tone = "brand",
  className,
  label,
}: ProgressProps) {
  const clamped =
    value === null || Number.isNaN(value)
      ? 0
      : Math.max(0, Math.min(100, value));
  return (
    <div
      className={cn(
        "h-2 w-full overflow-hidden rounded-full bg-surface-subtle border border-border/60",
        className,
      )}
      role="progressbar"
      aria-label={label ?? "Progress"}
      aria-valuenow={value === null ? undefined : Math.round(clamped)}
      aria-valuemin={0}
      aria-valuemax={100}
    >
      <div
        className={cn("h-full rounded-full transition-all duration-300", fillClasses[tone])}
        style={{ width: `${clamped}%` }}
      />
    </div>
  );
}
