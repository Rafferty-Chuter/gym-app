"use client";

import { useEffect, useState, type FormEvent } from "react";
import PageHeader from "@/components/ui/PageHeader";
import { PrimaryButton, SecondaryButton } from "@/components/physique/ui";
import { ACCOUNTS_ENABLED } from "@/lib/sync/config";
import { supabase } from "@/lib/sync/client";

/**
 * /oauth/consent — where Supabase Auth's OAuth 2.1 server sends the
 * browser when Claude connects (C1), with `authorization_id` in the query.
 * Sign in with the account's email and a code if this browser isn't
 * signed in (existing accounts only), then allow or refuse. Allowing sends
 * the browser back to Claude with a code; Claude then holds a token that
 * reads and writes this account's rows only.
 *
 * Signing in here sends nothing from this device: sync needs its own tick
 * (TR1), which this page never gives.
 */

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const CODE_LENGTH = 6;

type Step =
  | { kind: "loading" }
  | { kind: "email" }
  | { kind: "code"; email: string }
  | { kind: "ask"; client: string | null; returnsTo: string; email: string }
  | { kind: "leaving" }
  | { kind: "error"; message: string };

const FIELD = "h-[48px] w-full rounded-[12px] px-3.5 text-[17px] outline-none placeholder:text-[var(--text-tertiary)]";
const FIELD_STYLE = { background: "var(--surface)", color: "var(--text)", border: "1px solid var(--border)" } as const;

export default function ConsentPage() {
  return (
    <main className="min-h-screen pb-16" style={{ background: "var(--page)", color: "var(--text)" }}>
      <div className="mx-auto flex max-w-md flex-col gap-5 px-5 sm:px-6">
        <PageHeader title="Connect Claude" />
        {ACCOUNTS_ENABLED ? (
          <Consent />
        ) : (
          <p className="text-[15px] leading-snug" style={{ color: "var(--text-secondary)" }}>
            Accounts aren&apos;t switched on, so there is nothing to connect.
          </p>
        )}
      </div>
    </main>
  );
}

function Consent() {
  const [step, setStep] = useState<Step>({ kind: "loading" });
  const [authorizationId, setAuthorizationId] = useState<string | null>(null);
  const [value, setValue] = useState("");
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function load(id: string) {
    const sb = supabase();
    if (!sb) return;
    const { data, error: e } = await sb.auth.oauth.getAuthorizationDetails(id);
    if (e || !data) {
      setStep({ kind: "error", message: "This sign-in request has expired or was already used. Start again from Claude." });
      return;
    }
    if (!("authorization_id" in data)) {
      // Allowed before: straight back to Claude.
      setStep({ kind: "leaving" });
      window.location.assign(data.redirect_url);
      return;
    }
    // Anyone can register an app with Supabase, so show the name it gave
    // and where it sends you back to; never fill in a name for it.
    setStep({
      kind: "ask",
      client: data.client.name?.trim() || null,
      returnsTo: hostOf(data.redirect_uri),
      email: data.user.email,
    });
  }

  useEffect(() => {
    const id = new URLSearchParams(window.location.search).get("authorization_id");
    const sb = supabase();
    void (async () => {
      if (!id) {
        setStep({ kind: "error", message: "This link is missing its sign-in request. Start again from Claude." });
        return;
      }
      setAuthorizationId(id);
      if (!sb) return;
      const { data } = await sb.auth.getSession();
      if (data.session) await load(id);
      else setStep({ kind: "email" });
    })();
  }, []);

  async function send(email: string) {
    const sb = supabase();
    if (!sb) return;
    setBusy(true);
    setError(null);
    const { error: e } = await sb.auth.signInWithOtp({ email, options: { shouldCreateUser: false } });
    setBusy(false);
    if (e) {
      setError(
        /rate|seconds|too many/i.test(e.message)
          ? "A code was sent a moment ago. Try again in a minute."
          : /signup|not allowed|not found/i.test(e.message)
            ? "No account uses that email. Use the one you sign in to the app with."
            : "Couldn't send a code. Check the email and your connection."
      );
      return;
    }
    setCode("");
    setStep({ kind: "code", email });
  }

  async function verify(email: string, token: string) {
    const sb = supabase();
    if (!sb || !authorizationId) return;
    setBusy(true);
    setError(null);
    const { error: e } = await sb.auth.verifyOtp({ email, token, type: "email" });
    setBusy(false);
    if (e) {
      setError("That code didn't work. Check it, or send a new one.");
      return;
    }
    setStep({ kind: "loading" });
    await load(authorizationId);
  }

  async function decide(allow: boolean) {
    const sb = supabase();
    if (!sb || !authorizationId) return;
    setBusy(true);
    setError(null);
    const { data, error: e } = allow
      ? await sb.auth.oauth.approveAuthorization(authorizationId, { skipBrowserRedirect: true })
      : await sb.auth.oauth.denyAuthorization(authorizationId, { skipBrowserRedirect: true });
    if (e || !data) {
      setBusy(false);
      setError("Couldn't send your answer. Try again.");
      return;
    }
    setStep({ kind: "leaving" });
    window.location.assign(data.redirect_url);
  }

  if (step.kind === "loading" || step.kind === "leaving") {
    return (
      <p className="text-[15px]" style={{ color: "var(--text-secondary)" }} role="status">
        {step.kind === "loading" ? "Checking…" : "Going back to Claude…"}
      </p>
    );
  }

  if (step.kind === "error") {
    return (
      <p className="rounded-[16px] px-4 py-3 text-[15px] leading-snug" style={{ background: "var(--surface)", color: "var(--text)" }} role="alert">
        {step.message}
      </p>
    );
  }

  if (step.kind === "email") {
    const ok = EMAIL_RE.test(value.trim());
    const submit = (e: FormEvent) => {
      e.preventDefault();
      if (ok && !busy) void send(value.trim().toLowerCase());
    };
    return (
      <form onSubmit={submit} className="flex flex-col gap-4">
        <p className="text-[15px] leading-snug" style={{ color: "var(--text-secondary)" }}>
          Sign in with the email you use in the app. We&apos;ll send a 6-digit code.
        </p>
        <input
          type="email"
          inputMode="email"
          autoComplete="email"
          autoCapitalize="none"
          spellCheck={false}
          value={value}
          onChange={(e) => setValue(e.target.value)}
          placeholder="you@example.com"
          aria-label="Email"
          className={FIELD}
          style={FIELD_STYLE}
        />
        {error && <ErrorLine text={error} />}
        <PrimaryButton type="submit" disabled={!ok || busy}>
          {busy ? "Sending…" : "Send code"}
        </PrimaryButton>
      </form>
    );
  }

  if (step.kind === "code") {
    const submit = (e: FormEvent) => {
      e.preventDefault();
      if (code.length === CODE_LENGTH && !busy) void verify(step.email, code);
    };
    return (
      <form onSubmit={submit} className="flex flex-col gap-4">
        <p className="text-[15px] leading-snug" style={{ color: "var(--text-secondary)" }}>
          Enter the code sent to {step.email}.
        </p>
        <input
          type="text"
          inputMode="numeric"
          autoComplete="one-time-code"
          pattern="[0-9]*"
          maxLength={CODE_LENGTH}
          value={code}
          onChange={(e) => {
            const next = e.target.value.replace(/\D/g, "").slice(0, CODE_LENGTH);
            setCode(next);
            setError(null);
            if (next.length === CODE_LENGTH && !busy) void verify(step.email, next);
          }}
          aria-label="6-digit code"
          autoFocus
          className="h-[60px] w-full rounded-[12px] px-3.5 text-center text-[34px] font-semibold tracking-[0.3em] outline-none"
          style={{ ...FIELD_STYLE, fontVariantNumeric: "tabular-nums" }}
        />
        {error && <ErrorLine text={error} />}
        <PrimaryButton type="submit" disabled={code.length !== CODE_LENGTH || busy}>
          {busy ? "Signing in…" : "Sign in"}
        </PrimaryButton>
        <button type="button" disabled={busy} onClick={() => void send(step.email)} className="text-[12px] font-semibold disabled:opacity-50" style={{ color: "var(--text-secondary)" }}>
          Send a new code
        </button>
      </form>
    );
  }

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-col gap-2 rounded-[16px] px-4 py-3.5" style={{ background: "var(--surface)" }}>
        <p className="text-[17px] font-semibold" style={{ color: "var(--text)" }}>
          {step.client ?? "An app with no name"} wants to use your Liftworks account
        </p>
        <p className="text-[12px]" style={{ color: "var(--text-tertiary)" }}>
          Sends you back to {step.returnsTo}. Only allow it if you started this from Claude.
        </p>
        <ul className="flex flex-col gap-1 text-[15px] leading-snug" style={{ color: "var(--text-secondary)" }}>
          <li>Read your weight, food, training, sleep and Apple Health days, and the app&apos;s numbers on them</li>
          <li>Add food to your log and remove entries you ask it to</li>
        </ul>
        <p className="text-[12px]" style={{ color: "var(--text-tertiary)" }}>
          Signed in as {step.email}
        </p>
      </div>
      {error && <ErrorLine text={error} />}
      <PrimaryButton onClick={() => void decide(true)} disabled={busy}>
        {busy ? "Connecting…" : "Allow"}
      </PrimaryButton>
      <div className="flex justify-center">
        <SecondaryButton onClick={() => void decide(false)} disabled={busy}>
          Don&apos;t allow
        </SecondaryButton>
      </div>
      <p className="text-[12px] leading-snug" style={{ color: "var(--text-tertiary)" }}>
        You can disconnect it any time in Claude&apos;s Settings → Connectors.
      </p>
    </div>
  );
}

/** The host an app sends you back to (claude.ai for Claude), or the raw value if it doesn't parse. */
function hostOf(uri: string): string {
  try {
    return new URL(uri).host;
  } catch {
    return uri;
  }
}

function ErrorLine({ text }: { text: string }) {
  return (
    <p className="text-[12px]" style={{ color: "var(--status-attention)" }} role="alert">
      {text}
    </p>
  );
}
