"use client";

import * as React from "react";
import { Lock, Radar } from "lucide-react";
import { ApiError, apiFetch } from "@/lib/api";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Input, Label } from "@/components/ui/input";
import { InlineAlert } from "@/components/ui/alert";

export default function LoginPage() {
  const [password, setPassword] = React.useState("");
  const [submitting, setSubmitting] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);

  async function handleSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError(null);
    if (!password.trim()) {
      setError("Enter the owner dashboard password.");
      return;
    }

    setSubmitting(true);
    try {
      await apiFetch("/auth/login", {
        method: "POST",
        body: JSON.stringify({ password }),
        skipAuthRedirect: true,
      });
      window.location.assign("/product-research");
    } catch (err) {
      if (err instanceof ApiError) {
        if (err.status === 401) {
          setError("Invalid password. Please verify and try again.");
        } else if (err.status === 503) {
          setError(
            "Dashboard authentication is not configured (503). Set PRODUCT_RADAR_AUTH_PASSWORD on the API service.",
          );
        } else {
          setError(err.message);
        }
      } else {
        setError("Unable to reach the Product Radar API. Check that it is running.");
      }
      setSubmitting(false);
    }
  }

  return (
    <div className="flex min-h-screen w-full items-center justify-center px-3 py-8 sm:px-6">
      <div className="w-full max-w-sm space-y-5">
        <div className="flex flex-col items-center text-center">
          <div className="mb-3 flex h-12 w-12 items-center justify-center rounded-2xl bg-brand text-white shadow-soft">
            <Radar className="h-6 w-6" aria-hidden="true" />
          </div>
          <h1 className="text-xl font-bold tracking-tight text-foreground">
            AUREON Product Radar
          </h1>
          <p className="mt-1 text-xs text-muted-foreground">
            Single-owner dashboard · Fail-closed authentication
          </p>
        </div>

        <Card className="shadow-soft">
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <Lock className="h-4 w-4 text-brand shrink-0" aria-hidden="true" />
              Owner Sign In
            </CardTitle>
            <CardDescription>
              Enter your configured Product Radar access password to continue.
            </CardDescription>
          </CardHeader>
          <CardContent>
            <form onSubmit={handleSubmit} className="space-y-4">
              {error ? (
                <InlineAlert tone="danger" title="Sign-in failed">
                  {error}
                </InlineAlert>
              ) : null}

              <div className="space-y-1.5">
                <Label htmlFor="radar-password">Password</Label>
                <Input
                  id="radar-password"
                  name="password"
                  type="password"
                  autoComplete="current-password"
                  placeholder="Enter owner password"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  disabled={submitting}
                  autoFocus
                  required
                />
              </div>

              <Button
                type="submit"
                className="w-full"
                size="lg"
                disabled={submitting}
              >
                {submitting ? "Signing in…" : "Sign in to Radar"}
              </Button>
            </form>
          </CardContent>
        </Card>

        <p className="text-center text-[11px] text-muted-foreground">
          Read-only supplier monitoring · Missing values display as Unknown
        </p>
      </div>
    </div>
  );
}
