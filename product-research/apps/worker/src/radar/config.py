"""Configuration models and loader for AUREON Product Radar."""

from __future__ import annotations

import os
from decimal import Decimal
from pathlib import Path
from typing import Any
from urllib.parse import urlsplit

import yaml
from pydantic import BaseModel, ConfigDict, Field, field_validator
from pydantic_settings import BaseSettings, SettingsConfigDict


def _empty_to_none(value: Any) -> Any:
    if isinstance(value, str) and not value.strip():
        return None
    return value


def _to_decimal(value: Any) -> Any:
    if value is None or isinstance(value, Decimal):
        return value
    if isinstance(value, bool):
        raise ValueError("Boolean is not a valid Decimal value")
    if isinstance(value, str) and not value.strip():
        return None
    return Decimal(str(value))


class BudgetConfig(BaseModel):
    model_config = ConfigDict(extra="forbid")

    monthly_credit_usd: Decimal = Decimal("5.00")
    alert_threshold_pct: Decimal = Decimal("0.80")
    max_search_limit: int = Field(default=20, ge=1, le=100)
    max_queries_per_product: int = Field(default=2, ge=1, le=5)
    max_detail_candidates: int = Field(default=5, ge=1, le=20)
    max_unit_cost_inr: Decimal | None = None

    @field_validator("monthly_credit_usd", "alert_threshold_pct", "max_unit_cost_inr", mode="before")
    @classmethod
    def _parse_decimals(cls, value: Any) -> Any:
        return _to_decimal(value)


class CacheConfig(BaseModel):
    model_config = ConfigDict(extra="forbid")

    query_ttl_days: int = Field(default=7, ge=1)
    detail_ttl_days: int = Field(default=14, ge=1)


class DedupConfig(BaseModel):
    model_config = ConfigDict(extra="forbid")

    phash_max_distance: int = Field(default=6, ge=0, le=64)
    img_dup_cosine: Decimal = Decimal("0.95")
    txt_dup_cosine: Decimal = Decimal("0.92")
    min_layers_auto_merge: int = Field(default=2, ge=1, le=4)

    @field_validator("img_dup_cosine", "txt_dup_cosine", mode="before")
    @classmethod
    def _parse_decimals(cls, value: Any) -> Any:
        return _to_decimal(value)


class MatchConfig(BaseModel):
    model_config = ConfigDict(extra="forbid")

    exact_img_cosine: Decimal = Decimal("0.90")
    exact_txt_cosine: Decimal = Decimal("0.85")
    similar_img_cosine: Decimal = Decimal("0.80")

    @field_validator("exact_img_cosine", "exact_txt_cosine", "similar_img_cosine", mode="before")
    @classmethod
    def _parse_decimals(cls, value: Any) -> Any:
        return _to_decimal(value)


class ReevalConfig(BaseModel):
    model_config = ConfigDict(extra="forbid")

    min_age_days: int = Field(default=30, ge=1)
    min_score: Decimal = Decimal("60")
    min_price_move_pct: Decimal = Decimal("0.10")

    @field_validator("min_score", "min_price_move_pct", mode="before")
    @classmethod
    def _parse_decimals(cls, value: Any) -> Any:
        return _to_decimal(value)


class GatesConfig(BaseModel):
    model_config = ConfigDict(extra="forbid")

    min_margin_pct: Decimal = Decimal("0.20")
    min_net_inr: Decimal = Decimal("60")

    @field_validator("min_margin_pct", "min_net_inr", mode="before")
    @classmethod
    def _parse_decimals(cls, value: Any) -> Any:
        return _to_decimal(value)


class DemandBand(BaseModel):
    model_config = ConfigDict(extra="forbid")

    min_bought: int = Field(ge=0)
    points: int = Field(ge=0, le=35)


class CompetitionCutoffs(BaseModel):
    model_config = ConfigDict(extra="forbid")

    median_reviews_max_points: int = 10
    median_reviews_low_max: int = 100
    median_reviews_medium_max: int = 500
    median_reviews_high_max: int = 1500
    close_matches_max_points: int = 8
    close_matches_few_max: int = 3
    close_matches_moderate_max: int = 7
    close_matches_crowded_max: int = 12
    strong_brands_max_points: int = 7
    strong_brands_few_max: int = 1
    strong_brands_moderate_max: int = 3


class ScoringConfig(BaseModel):
    model_config = ConfigDict(extra="forbid")

    margin_zero_pct: Decimal = Decimal("0.20")
    margin_full_pct: Decimal = Decimal("0.45")
    margin_max_points: int = 30
    demand_max_points: int = 35
    demand_bands: list[DemandBand] = Field(default_factory=list)
    competition_max_points: int = 25
    competition_cutoffs: CompetitionCutoffs = Field(default_factory=CompetitionCutoffs)
    data_quality_max_points: int = 10

    @field_validator("margin_zero_pct", "margin_full_pct", mode="before")
    @classmethod
    def _parse_decimals(cls, value: Any) -> Any:
        return _to_decimal(value)


class QueueConfig(BaseModel):
    model_config = ConfigDict(extra="forbid")

    poll_interval_seconds: float = Field(default=2.0, gt=0)
    stale_lock_seconds: int = Field(default=300, ge=1)
    max_attempts: int = Field(default=5, ge=1)
    base_backoff_seconds: int = Field(default=30, ge=1)
    max_backoff_seconds: int = Field(default=3600, ge=1)
    heartbeat_interval_minutes: int = Field(default=15, ge=1)
    credit_check_interval_minutes: int = Field(default=60, ge=1)
    reeval_sweep_hour_ist: int = Field(default=3, ge=0, le=23)


class ProviderConfig(BaseModel):
    model_config = ConfigDict(extra="forbid")

    primary_actor: str = "alfalfa/amazon-product-scraper"
    fallback_actor: str = "zaiqltd/amazon-india-scraper"
    circuit_breaker_failures: int = Field(default=3, ge=1)


class TelegramConfig(BaseModel):
    model_config = ConfigDict(extra="forbid")

    album_debounce_seconds: float = Field(default=2.0, ge=0)
    top_n_report: int = Field(default=5, ge=1, le=20)


class YamlDefaults(BaseModel):
    model_config = ConfigDict(extra="forbid")

    scoring_version: str = "v1.0"
    timezone: str = "Asia/Kolkata"
    report_hour_ist: int = Field(default=9, ge=0, le=23)
    report_minute_ist: int = Field(default=0, ge=0, le=59)
    budget: BudgetConfig = Field(default_factory=BudgetConfig)
    cache: CacheConfig = Field(default_factory=CacheConfig)
    dedup: DedupConfig = Field(default_factory=DedupConfig)
    match: MatchConfig = Field(default_factory=MatchConfig)
    reeval: ReevalConfig = Field(default_factory=ReevalConfig)
    gates: GatesConfig = Field(default_factory=GatesConfig)
    scoring: ScoringConfig = Field(default_factory=ScoringConfig)
    rate_card_max_age_days: int = Field(default=90, ge=1)
    queue: QueueConfig = Field(default_factory=QueueConfig)
    provider: ProviderConfig = Field(default_factory=ProviderConfig)
    telegram: TelegramConfig = Field(default_factory=TelegramConfig)
    compliance_keywords: list[str] = Field(default_factory=list)
    ip_review_keywords: list[str] = Field(default_factory=list)
    blocked_categories: list[str] = Field(default_factory=list)


SECRET_FIELD_NAMES: tuple[str, ...] = (
    "database_url",
    "supabase_service_role_key",
    "tg_api_hash",
    "tg_bot_token",
    "apify_token",
    "gemini_api_key",
    "owner_email",
    "product_radar_auth_password",
    "product_radar_session_secret",
)


def default_yaml_path() -> Path:
    """Locate product-research/config/settings.default.yaml safely."""
    env_override = os.getenv("RADAR_CONFIG_PATH")
    if env_override:
        return Path(env_override)
    # src/radar/config.py -> apps/worker/src/radar -> product-research
    return Path(__file__).resolve().parents[4] / "config" / "settings.default.yaml"


def load_yaml_defaults(path: Path | None = None) -> YamlDefaults:
    """Load YAML threshold defaults; raise clearly if the file is invalid."""
    target = path or default_yaml_path()
    if not target.exists():
        raise FileNotFoundError(f"Default settings YAML not found: {target}")
    raw = yaml.safe_load(target.read_text(encoding="utf-8")) or {}
    if not isinstance(raw, dict):
        raise ValueError(f"Expected mapping in YAML config: {target}")
    return YamlDefaults.model_validate(raw)


class RadarSettings(BaseSettings):
    """Runtime settings merging environment variables with YAML defaults.

    env_file defaults to None so offline tests never read a host .env implicitly.
    Pass env_file explicitly via load_settings() in deployed processes.
    """

    model_config = SettingsConfigDict(
        env_file=None,
        case_sensitive=False,
        extra="ignore",
        populate_by_name=True,
    )

    database_url: str | None = Field(default=None, alias="DATABASE_URL", repr=False)
    supabase_url: str | None = Field(default=None, alias="SUPABASE_URL")
    supabase_service_role_key: str | None = Field(
        default=None, alias="SUPABASE_SERVICE_ROLE_KEY", repr=False
    )
    tg_api_id: int | None = Field(default=None, alias="TG_API_ID")
    tg_api_hash: str | None = Field(default=None, alias="TG_API_HASH", repr=False)
    tg_session_path: str | None = Field(default=None, alias="TG_SESSION_PATH")
    tg_bot_token: str | None = Field(default=None, alias="TG_BOT_TOKEN", repr=False)
    owner_telegram_id: int | None = Field(default=None, alias="OWNER_TELEGRAM_ID")
    apify_token: str | None = Field(default=None, alias="APIFY_TOKEN", repr=False)
    apify_primary_actor: str = Field(
        default="alfalfa/amazon-product-scraper", alias="APIFY_PRIMARY_ACTOR"
    )
    apify_fallback_actor: str = Field(
        default="zaiqltd/amazon-india-scraper", alias="APIFY_FALLBACK_ACTOR"
    )
    monthly_credit_usd: Decimal = Field(default=Decimal("5"), alias="MONTHLY_CREDIT_USD")
    max_unit_cost: Decimal | None = Field(default=None, alias="MAX_UNIT_COST")
    ollama_host: str | None = Field(default=None, alias="OLLAMA_HOST")
    ollama_text_model: str | None = Field(default=None, alias="OLLAMA_TEXT_MODEL")
    gemini_api_key: str | None = Field(default=None, alias="GEMINI_API_KEY", repr=False)
    owner_email: str | None = Field(default=None, alias="OWNER_EMAIL", repr=False)
    product_radar_port: int = Field(default=4174, alias="PRODUCT_RADAR_PORT")
    product_radar_api_port: int = Field(default=8000, alias="PRODUCT_RADAR_API_PORT")
    product_radar_auth_password: str | None = Field(
        default=None, alias="PRODUCT_RADAR_AUTH_PASSWORD", repr=False
    )
    product_radar_session_secret: str | None = Field(
        default=None, alias="PRODUCT_RADAR_SESSION_SECRET", repr=False
    )
    yaml_defaults: YamlDefaults = Field(default_factory=YamlDefaults)

    @field_validator(
        "database_url",
        "supabase_url",
        "supabase_service_role_key",
        "tg_api_id",
        "tg_api_hash",
        "tg_session_path",
        "tg_bot_token",
        "owner_telegram_id",
        "apify_token",
        "max_unit_cost",
        "ollama_host",
        "ollama_text_model",
        "gemini_api_key",
        "owner_email",
        "product_radar_auth_password",
        "product_radar_session_secret",
        mode="before",
    )
    @classmethod
    def _normalize_empty(cls, value: Any) -> Any:
        return _empty_to_none(value)

    @field_validator("monthly_credit_usd", "max_unit_cost", mode="before")
    @classmethod
    def _parse_money(cls, value: Any) -> Any:
        return _to_decimal(value)

    @field_validator("monthly_credit_usd", mode="after")
    @classmethod
    def _default_credit(cls, value: Decimal) -> Decimal:
        if value < Decimal("0"):
            raise ValueError("MONTHLY_CREDIT_USD cannot be negative")
        return value

    def secret_values(self) -> list[str]:
        """Return non-empty secret strings (including DSN password) for redaction."""
        values: list[str] = []
        for field_name in SECRET_FIELD_NAMES:
            raw = getattr(self, field_name, None)
            if not raw:
                continue
            if field_name == "database_url":
                parsed = urlsplit(raw)
                if parsed.password:
                    values.append(parsed.password)
                values.append(raw)
            else:
                values.append(str(raw))
        return values

    def safe_dict(self) -> dict[str, Any]:
        """Return a logging-safe representation with all secret fields redacted."""
        data = self.model_dump(mode="python")
        for field_name in SECRET_FIELD_NAMES:
            if data.get(field_name):
                data[field_name] = "[REDACTED]"
        return data

    def __repr__(self) -> str:
        safe_actor = self.apify_primary_actor
        return (
            f"RadarSettings(primary_actor={safe_actor!r}, "
            f"monthly_credit_usd={self.monthly_credit_usd!r}, "
            f"scoring_version={self.yaml_defaults.scoring_version!r})"
        )


def load_settings(
    *,
    yaml_path: Path | None = None,
    env_file: Path | str | None = None,
) -> RadarSettings:
    """Load RadarSettings merging YAML defaults with explicit environment settings."""
    yaml_defaults = load_yaml_defaults(yaml_path)
    return RadarSettings(_env_file=env_file, yaml_defaults=yaml_defaults)
