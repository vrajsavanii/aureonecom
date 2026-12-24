export const UNKNOWN_LABEL = "Unknown";

function parseFiniteNumber(value: unknown): number | null {
  if (value === null || value === undefined || value === "") {
    return null;
  }
  if (typeof value === "boolean") {
    return null;
  }
  const num = typeof value === "number" ? value : Number(String(value).trim());
  return Number.isFinite(num) ? num : null;
}

export function formatUnknown(value: unknown): string {
  if (value === null || value === undefined) {
    return UNKNOWN_LABEL;
  }
  const str = String(value).trim();
  return str.length === 0 ? UNKNOWN_LABEL : str;
}

export function formatInr(value: string | number | null | undefined): string {
  const num = parseFiniteNumber(value);
  if (num === null) {
    return UNKNOWN_LABEL;
  }
  const isInt = Math.abs(num - Math.round(num)) < 1e-9;
  const formatted = num.toLocaleString("en-IN", {
    minimumFractionDigits: isInt ? 0 : 2,
    maximumFractionDigits: 2,
  });
  return `₹${formatted}`;
}

export function formatUsd(
  value: string | number | null | undefined,
  maxDecimals = 4,
): string {
  const num = parseFiniteNumber(value);
  if (num === null) {
    return UNKNOWN_LABEL;
  }
  const formatted = num.toLocaleString("en-US", {
    minimumFractionDigits: 2,
    maximumFractionDigits: maxDecimals,
  });
  return `$${formatted}`;
}

export function formatPct(
  value: string | number | null | undefined,
  alreadyPercent = false,
): string {
  const num = parseFiniteNumber(value);
  if (num === null) {
    return UNKNOWN_LABEL;
  }
  const pct = alreadyPercent ? num : num * 100;
  return `${pct.toFixed(1)}%`;
}

export function formatScore(value: string | number | null | undefined): string {
  const num = parseFiniteNumber(value);
  if (num === null) {
    return UNKNOWN_LABEL;
  }
  return Number.isInteger(num) ? String(num) : num.toFixed(1);
}

export function formatSimilarity(value: string | number | null | undefined): string {
  const num = parseFiniteNumber(value);
  if (num === null) {
    return UNKNOWN_LABEL;
  }
  return num.toFixed(3);
}

export function formatCompletenessPct(
  value: string | number | null | undefined,
): number | null {
  const num = parseFiniteNumber(value);
  if (num === null) {
    return null;
  }
  const pct = num <= 1 ? num * 100 : num;
  return Math.max(0, Math.min(100, Math.round(pct)));
}

export function formatCount(value: string | number | null | undefined): string {
  const num = parseFiniteNumber(value);
  if (num === null) {
    return UNKNOWN_LABEL;
  }
  return num.toLocaleString("en-IN");
}

export function formatDateTime(value: string | null | undefined): string {
  if (!value) {
    return UNKNOWN_LABEL;
  }
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    return UNKNOWN_LABEL;
  }
  return date.toLocaleString("en-IN", {
    day: "2-digit",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

export function formatDateOnly(value: string | null | undefined): string {
  if (!value) {
    return UNKNOWN_LABEL;
  }
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    return value;
  }
  return date.toLocaleDateString("en-IN", {
    day: "2-digit",
    month: "short",
    year: "numeric",
  });
}

export function formatDemandLabel(
  demandStatus?: string | null,
  demandText?: string | null,
  demandDisplay?: string | null,
): { label: string; tone: "positive" | "muted" | "unknown" } {
  if (demandText && demandText.trim()) {
    return { label: demandText.trim(), tone: "positive" };
  }
  if (demandStatus === "NOT_SHOWN") {
    return { label: "Not shown (not zero sales)", tone: "muted" };
  }
  if (demandStatus === "NOT_CHECKED") {
    return { label: "Not checked", tone: "unknown" };
  }
  if (demandDisplay && demandDisplay.trim()) {
    if (demandDisplay.toLowerCase().includes("not shown")) {
      return { label: "Not shown (not zero sales)", tone: "muted" };
    }
    return { label: demandDisplay.trim(), tone: "unknown" };
  }
  return { label: UNKNOWN_LABEL, tone: "unknown" };
}

export function safeExternalUrl(value: unknown): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const trimmed = value.trim();
  if (!trimmed) {
    return null;
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === "https:" || parsed.protocol === "http:") {
      return parsed.toString();
    }
    return null;
  } catch {
    return null;
  }
}

export function computeDailyBudgetUsd(
  remainingUsd: string | number | null | undefined,
  now = new Date(),
): { display: string; daysLeft: number } {
  const year = now.getUTCFullYear();
  const month = now.getUTCMonth();
  const daysInMonth = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
  const daysLeft = Math.max(1, daysInMonth - now.getUTCDate() + 1);
  const rem = parseFiniteNumber(remainingUsd);
  if (rem === null) {
    return { display: UNKNOWN_LABEL, daysLeft };
  }
  return { display: formatUsd(rem / daysLeft, 4), daysLeft };
}

export function humanizeKey(key: string): string {
  return key
    .replaceAll("_", " ")
    .replaceAll(".", " · ")
    .replace(/\b\w/g, (c) => c.toUpperCase());
}

export function renderScalarValue(value: unknown): string {
  if (value === null || value === undefined || value === "") {
    return UNKNOWN_LABEL;
  }
  if (typeof value === "boolean") {
    return value ? "Yes" : "No";
  }
  if (typeof value === "number" || typeof value === "string") {
    return String(value);
  }
  try {
    return JSON.stringify(value);
  } catch {
    return UNKNOWN_LABEL;
  }
}
