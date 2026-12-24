"use client";

import * as React from "react";
import { Plus, Radio, RefreshCw } from "lucide-react";
import { ApiError, apiFetch } from "@/lib/api";
import type { ChannelItem, ChannelsResponse } from "@/lib/types";
import { formatCount, formatDateTime, UNKNOWN_LABEL } from "@/lib/format";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Input, Label, Textarea } from "@/components/ui/input";
import { InlineAlert } from "@/components/ui/alert";
import { EmptyState } from "@/components/ui/empty-state";
import { LoadingState, SyntheticBadge } from "@/components/radar-badges";

export default function ChannelsPage() {
  const [channels, setChannels] = React.useState<ChannelItem[]>([]);
  const [loading, setLoading] = React.useState(true);
  const [error, setError] = React.useState<string | null>(null);
  const [togglingId, setTogglingId] = React.useState<string | null>(null);

  const [tgChatId, setTgChatId] = React.useState("");
  const [name, setName] = React.useState("");
  const [consentNote, setConsentNote] = React.useState("");
  const [active, setActive] = React.useState(true);
  const [submitting, setSubmitting] = React.useState(false);
  const [formMsg, setFormMsg] = React.useState<{
    tone: "success" | "danger";
    text: string;
  } | null>(null);

  const load = React.useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await apiFetch<ChannelsResponse>("/channels");
      setChannels(res.items ?? []);
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) return;
      setError(err instanceof Error ? err.message : "Failed to load channels");
    } finally {
      setLoading(false);
    }
  }, []);

  React.useEffect(() => {
    void load();
  }, [load]);

  async function handleCreate(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setFormMsg(null);
    const trimmedId = tgChatId.trim();
    if (!/^-?\d+$/.test(trimmedId)) {
      setFormMsg({
        tone: "danger",
        text: "Telegram chat ID must be an integer (for channels, usually negative like -1001234567890).",
      });
      return;
    }
    const parsedId = Number(trimmedId);
    if (!Number.isSafeInteger(parsedId)) {
      setFormMsg({
        tone: "danger",
        text: "Telegram chat ID is outside JavaScript safe integer range.",
      });
      return;
    }

    setSubmitting(true);
    try {
      await apiFetch<ChannelItem>("/channels", {
        method: "POST",
        body: JSON.stringify({
          tg_chat_id: parsedId,
          name: name.trim() || null,
          active,
          consent_note: consentNote.trim() || null,
        }),
      });
      setTgChatId("");
      setName("");
      setConsentNote("");
      setActive(true);
      setFormMsg({ tone: "success", text: "Channel added to allow-list." });
      await load();
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) return;
      setFormMsg({
        tone: "danger",
        text:
          err instanceof Error ? err.message : "Could not create channel.",
      });
    } finally {
      setSubmitting(false);
    }
  }

  async function handleToggleActive(channel: ChannelItem) {
    setTogglingId(channel.id);
    setError(null);
    try {
      const updated = await apiFetch<ChannelItem>(
        `/channels/${encodeURIComponent(channel.id)}`,
        {
          method: "PATCH",
          body: JSON.stringify({ active: !channel.active }),
        },
      );
      setChannels((prev) =>
        prev.map((c) => (c.id === updated.id ? updated : c)),
      );
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) return;
      setError(
        err instanceof Error ? err.message : "Failed to update channel status",
      );
    } finally {
      setTogglingId(null);
    }
  }

  return (
    <div className="space-y-4 sm:space-y-6">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h1 className="text-xl sm:text-2xl font-bold tracking-tight text-foreground">
            Allow-listed Channels
          </h1>
          <p className="mt-1 text-xs sm:text-sm text-muted-foreground break-words">
            Read-only Telegram ingestion reads only channels explicitly listed here. Record supplier permission where possible.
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

      {/* Add Channel Form */}
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <Plus className="h-4 w-4 text-brand shrink-0" aria-hidden="true" />
            Add Supplier Channel
          </CardTitle>
          <CardDescription>
            Never joins groups automatically, sends messages, scrapes members, or marks as read.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <form onSubmit={handleCreate} className="space-y-3">
            {formMsg ? (
              <InlineAlert tone={formMsg.tone}>{formMsg.text}</InlineAlert>
            ) : null}

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="space-y-1.5">
                <Label htmlFor="ch-tg-id">Telegram Chat ID *</Label>
                <Input
                  id="ch-tg-id"
                  inputMode="numeric"
                  placeholder="-1001234567890"
                  value={tgChatId}
                  onChange={(e) => setTgChatId(e.target.value)}
                  disabled={submitting}
                  required
                />
              </div>

              <div className="space-y-1.5">
                <Label htmlFor="ch-name">Channel Name</Label>
                <Input
                  id="ch-name"
                  placeholder="Surat Wholesale Hub"
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  maxLength={200}
                  disabled={submitting}
                />
              </div>
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="ch-consent">Consent Note</Label>
              <Textarea
                id="ch-consent"
                placeholder="Supplier OK recorded on <date> / pending confirmation"
                value={consentNote}
                onChange={(e) => setConsentNote(e.target.value)}
                maxLength={500}
                disabled={submitting}
              />
            </div>

            <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
              <label className="inline-flex items-center gap-2 text-xs font-medium text-foreground cursor-pointer">
                <input
                  type="checkbox"
                  checked={active}
                  onChange={(e) => setActive(e.target.checked)}
                  className="h-4 w-4 rounded border-border accent-brand"
                />
                Active on creation
              </label>
              <Button type="submit" disabled={submitting}>
                <Plus className="h-4 w-4" aria-hidden="true" />
                {submitting ? "Adding…" : "Add Channel"}
              </Button>
            </div>
          </form>
        </CardContent>
      </Card>

      {error ? (
        <InlineAlert tone="danger" title="Channel error">
          {error}
        </InlineAlert>
      ) : null}

      {/* Channels List */}
      {loading && channels.length === 0 ? (
        <LoadingState label="Loading channels…" />
      ) : channels.length === 0 ? (
        <EmptyState
          title="No allow-listed channels yet"
          description="Add a Telegram supplier channel ID above to start monitoring posts once the worker runs."
        />
      ) : (
        <div className="grid grid-cols-1 gap-3">
          {channels.map((ch) => (
            <Card key={ch.id}>
              <CardContent className="p-4 flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
                <div className="min-w-0 flex-1 space-y-1.5">
                  <div className="flex flex-wrap items-center gap-2">
                    <Radio
                      className="h-4 w-4 shrink-0 text-brand"
                      aria-hidden="true"
                    />
                    <span className="text-sm font-semibold text-foreground break-words">
                      {ch.name ?? UNKNOWN_LABEL}
                    </span>
                    <Badge variant={ch.active ? "success" : "muted"}>
                      {ch.active ? "Active" : "Inactive"}
                    </Badge>
                    {ch.synthetic ? <SyntheticBadge /> : null}
                  </div>
                  <p className="text-xs font-mono text-muted-foreground break-all">
                    Chat ID: {String(ch.tg_chat_id)} · Last msg:{" "}
                    {formatCount(ch.last_message_id)}
                  </p>
                  <p className="text-xs text-muted-foreground break-words">
                    Consent: {ch.consent_note ?? UNKNOWN_LABEL}
                  </p>
                  <p className="text-[11px] text-muted-foreground">
                    Updated: {formatDateTime(ch.updated_at)}
                  </p>
                </div>
                <div className="flex shrink-0 items-center gap-2">
                  <Button
                    variant={ch.active ? "outline" : "primary"}
                    size="sm"
                    onClick={() => handleToggleActive(ch)}
                    disabled={togglingId === ch.id}
                    aria-pressed={ch.active}
                  >
                    {togglingId === ch.id
                      ? "Updating…"
                      : ch.active
                        ? "Pause Channel"
                        : "Activate"}
                  </Button>
                </div>
              </CardContent>
            </Card>
          ))}
        </div>
      )}
    </div>
  );
}
