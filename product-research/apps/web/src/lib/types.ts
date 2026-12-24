export type DecisionValue = "approve" | "reject" | "watch" | "re_research";

export interface AlertItem {
  code?: string;
  kind?: string;
  severity?: "info" | "warning" | "critical" | string;
  title?: string;
  message?: string;
  created_at?: string | null;
  [key: string]: unknown;
}

export interface CreditSummary {
  monthly_limit_usd: string | null;
  spent_usd: string | null;
  remaining_usd: string | null;
  used_pct: number | null;
  warning_80pct: boolean;
  alert_threshold_pct?: string | null;
  monthly_credit_usd?: string | null;
}

export interface OpportunityItem {
  id: string;
  title: string;
  status: string;
  score: number | null;
  score_display?: string;
  data_completeness: number | null;
  cost_inr: string | number | null;
  cost_display?: string;
  market_price_inr: string | number | null;
  market_price_display?: string;
  price_basis?: string | null;
  net_profit_inr: string | number | null;
  net_profit_display?: string;
  margin_pct: string | number | null;
  margin_pct_display?: string;
  roi_pct: string | number | null;
  roi_pct_display?: string;
  demand_status?: "SHOWN" | "NOT_SHOWN" | "NOT_CHECKED" | string | null;
  demand_text?: string | null;
  demand_display?: string;
  asin?: string | null;
  amazon_url?: string | null;
  scraped_at?: string | null;
  close_matches?: number | null;
  close_matches_display?: string;
  median_reviews?: number | null;
  median_reviews_display?: string;
  flags: string[];
  latest_decision?: DecisionValue | string | null;
  created_at?: string | null;
  synthetic?: boolean;
}

export interface OverviewResponse {
  storage: string;
  demo_mode: boolean;
  paused: boolean;
  kpis: {
    new_count: number;
    duplicate_count: number;
    scraped_count: number;
    waiting_count: number;
    held_count: number;
    qualified_count: number;
    approved_count: number;
    total_products: number;
  };
  top_opportunities: OpportunityItem[];
  credit: CreditSummary;
  waiting_count: number;
  active_alerts: AlertItem[];
  last_report_date: string | null;
  last_heartbeat_at: string | null;
  rate_card_missing_count: number;
  rate_card_stale: boolean;
}

export interface OpportunitiesResponse {
  items: OpportunityItem[];
  total: number;
  limit: number;
  offset: number;
  demo_mode: boolean;
  scoring_version: string;
}

export interface SupplierPost {
  channel_name?: string | null;
  message_id?: number | string | null;
  posted_at?: string | null;
  text?: string | null;
}

export interface PriceHistoryEntry {
  price: string | number | null;
  unit?: string | null;
  observed_at?: string | null;
}

export interface MatchCandidate {
  asin: string;
  verdict?: "exact" | "similar" | "unsure" | "different" | string | null;
  image_sim?: number | string | null;
  text_sim?: number | string | null;
  listing?: {
    title?: string | null;
    price?: string | number | null;
    currency?: string | null;
    rating?: number | string | null;
    review_count?: number | null;
    bought_past_month_min?: number | null;
    badge_text?: string | null;
    url?: string | null;
    provider?: string | null;
    scraped_at?: string | null;
    [key: string]: unknown;
  } | null;
  detail?: Record<string, unknown> | null;
}

export interface EstimateBreakdown {
  status?: string | null;
  missing_fields?: string[] | null;
  inputs?: Record<string, unknown> | null;
  outputs?: Record<string, unknown> | null;
}

export interface ResearchRunItem {
  id?: string | null;
  trigger?: string | null;
  status?: string | null;
  scoring_version?: string | null;
  created_at?: string | null;
}

export interface DecisionHistoryItem {
  decision: string;
  note?: string | null;
  created_at?: string | null;
}

export interface ProductDetailResponse {
  product: OpportunityItem & {
    attributes?: Record<string, unknown>;
  };
  supplier_posts: SupplierPost[];
  price_history: PriceHistoryEntry[];
  matches: MatchCandidate[];
  estimate: EstimateBreakdown;
  research_runs: ResearchRunItem[];
  decisions: DecisionHistoryItem[];
  flags: string[];
  synthetic: boolean;
}

export interface DecisionResponse {
  ok: boolean;
  product_id: string;
  decision: DecisionValue;
  queued_job_id: number | null;
  recorded_at: string;
}

export interface HeldItem {
  id: string;
  product_id?: string | null;
  reason: string;
  channel_name?: string | null;
  message_id?: number | string | null;
  text?: string | null;
  posted_at?: string | null;
  price_candidates?: Array<string | number>;
  synthetic?: boolean;
}

export interface HeldResponse {
  items: HeldItem[];
  counts: {
    unclear_price: number;
    missing_price: number;
    possible_duplicate: number;
    unknown_profit?: number;
    total: number;
  };
}

export interface ChannelItem {
  id: string;
  tg_chat_id: number;
  name: string | null;
  active: boolean;
  consent_note: string | null;
  last_message_id: number;
  updated_at: string | null;
  synthetic?: boolean;
}

export interface ChannelsResponse {
  items: ChannelItem[];
}

export interface RateCardStatus {
  loaded: boolean;
  path: string;
  effective_date: string | null;
  source_url: string | null;
  is_stale: boolean;
  age_days: number | null;
  max_age_days: number;
  missing_fields: string[];
  warning?: string | null;
  staleness_warning?: string | null;
  values?: Record<string, unknown>;
}

export interface SettingsThresholds {
  min_margin_pct: string | number | null;
  min_net_inr: string | number | null;
  max_unit_cost_inr: string | number | null;
  reeval_min_score: string | number | null;
  reeval_days: number | null;
  reeval_price_move_pct: string | number | null;
}

export interface SettingsResponse {
  storage: string;
  paused: boolean;
  thresholds: SettingsThresholds;
  budget: CreditSummary;
  rate_card: RateCardStatus;
}

export interface SystemErrorItem {
  job_id?: number | null;
  at?: string | null;
  source?: string | null;
  message?: string | null;
}

export interface SpendLedgerEntry {
  provider?: string | null;
  kind?: string | null;
  status?: string | null;
  cost_usd?: string | number | null;
  external_run_id?: string | null;
  created_at?: string | null;
}

export interface CircuitBreakerState {
  state?: string | null;
  open?: boolean;
  consecutive_failures?: number | null;
  threshold?: number | null;
  provider?: string | null;
  last_error?: string | null;
  opened_at?: string | null;
}

export interface SystemResponse {
  storage: string;
  paused: boolean;
  jobs_by_status: Record<string, number>;
  recent_errors: SystemErrorItem[];
  spend_ledger: CreditSummary & {
    entries: SpendLedgerEntry[];
  };
  circuit_breaker: CircuitBreakerState;
  heartbeat: {
    last_heartbeat_at: string | null;
    last_ingest_at: string | null;
  };
  alerts: AlertItem[];
}
