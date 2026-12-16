"use client";

import { ENGINE_LABELS, type Engine, type EngineSignIn } from "@gond/shared";
import { Check, Copy, ExternalLink } from "lucide-react";
import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Field, FieldDescription, FieldError, FieldGroup, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { copyToClipboard } from "@/components/hq/clipboard";
import { toast } from "@/components/ui/toast";
import { Spinner } from "@/components/ui/spinner";
import { api, del, post } from "@/lib/api";
import { isPhoneShell, useNativeShell } from "@/lib/shell";
import { pollWhileShown } from "@/lib/poll";

const POLL_MS = 2_000;

async function readSignIn(engine: Engine) {
  return (await api<{ signIn: EngineSignIn | null }>(`/api/box/engines/${engine}/sign-in`)).signIn;
}

function PasteCode({ engine, onSent }: { engine: Engine; onSent: (signIn: EngineSignIn) => void }) {
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy || !code.trim()) return;
    setBusy(true);
    setError(null);
    try {
      const { signIn } = await post<{ signIn: EngineSignIn }>(`/api/box/engines/${engine}/sign-in/code`, { code: code.trim() });
      setCode("");
      onSent(signIn);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "The computer wouldn't take that code.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <form onSubmit={submit}>
      <FieldGroup className="gap-3">
        <Field data-invalid={error ? true : undefined}>
          <FieldLabel htmlFor="engine-code">Code from that page</FieldLabel>
          <Input id="engine-code" value={code} onChange={(e) => setCode(e.target.value)} placeholder="Paste it here" autoComplete="off" autoCapitalize="none" spellCheck={false} className="font-mono text-[13px]" aria-invalid={error ? true : undefined} />
          <FieldDescription>Approve there, then paste the code it shows.</FieldDescription>
          {error ? <FieldError>{error}</FieldError> : null}
        </Field>
        <Button type="submit" disabled={busy || !code.trim()}>
          {busy ? <Spinner data-icon="inline-start" /> : null}
          Finish sign-in
        </Button>
      </FieldGroup>
    </form>
  );
}

export function EngineSignInDialog({ engine, onOpenChange, onDone }: { engine: Engine | null; onOpenChange: (open: boolean) => void; onDone?: () => void }) {
  const shell = useNativeShell();
  const [signIn, setSignIn] = useState<EngineSignIn | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const done = useRef(false);

  const live = useRef(true);

  const start = useCallback(async (which: Engine) => {
    setError(null);
    setSignIn(null);
    setCopied(false);
    try {
      const { signIn: started } = await post<{ signIn: EngineSignIn }>(`/api/box/engines/${which}/sign-in`, {});
      done.current = false;
      live.current = true;
      setSignIn(started);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "The computer couldn't start the sign-in.");
    }
  }, []);

  useEffect(() => {
    if (!engine) return;
    let alive = true;
    done.current = false;
    live.current = true;
    void Promise.resolve()
      .then(() => readSignIn(engine).catch(() => null))
      .then((current) => {
        if (!alive) return;
        if (current && current.state !== "done" && current.state !== "failed") setSignIn(current);
        else void start(engine);
      });
    const stop = pollWhileShown(() => {
      if (!live.current) return;
      void readSignIn(engine)
        .then((current) => {
          if (!alive || !current) return;
          if (current.state === "done" || current.state === "failed") live.current = false;
          setSignIn(current);
        })
        .catch(() => undefined);
    }, POLL_MS);
    return () => {
      alive = false;
      stop();
    };
  }, [engine, start]);

  useEffect(() => {
    if (signIn?.state !== "done" || done.current) return;
    done.current = true;
    onDone?.();
  }, [signIn?.state, onDone]);

  if (!engine) return null;
  const info = ENGINE_LABELS[engine];
  const state = signIn?.state ?? "starting";
  const cancel = () => {
    void del(`/api/box/engines/${engine}/sign-in`).catch(() => undefined);
    onOpenChange(false);
  };

  return (
    <Dialog open onOpenChange={(open) => (open ? onOpenChange(true) : state === "done" || state === "failed" ? onOpenChange(false) : cancel())}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Sign in to {info.name}</DialogTitle>
          <DialogDescription>
            {engine === "codex" ? "Copy the private code and enter it on OpenAI’s sign-in page. This window updates automatically." : isPhoneShell(shell) ? "Opens in your phone's browser. Come back when you're done." : "Opens in your browser. Come back when you're done."}
          </DialogDescription>
        </DialogHeader>

        {error ? (
          <Alert variant="destructive">
            <AlertTitle>The sign-in couldn&apos;t start</AlertTitle>
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        ) : null}

        {!error && (state === "starting" || !signIn) ? (
          <p className="flex items-center gap-2 text-[13.5px] text-muted-foreground">
            <Spinner />
            Asking the computer for a sign-in link…
          </p>
        ) : null}

        {signIn && (state === "waiting" || state === "finishing") ? (
          <div className="flex flex-col gap-4">
            {signIn.deviceCode ? (
              <>
                <div className="flex items-center justify-center gap-2">
                  <code className="select-all rounded-lg border bg-muted px-3 py-1.5 font-mono text-[20px] font-semibold tracking-[0.15em]">{signIn.deviceCode}</code>
                  <Button variant="ghost" size="icon" aria-label={copied ? "Code copied" : "Copy the code"} onClick={() => void copyToClipboard(signIn.deviceCode!).then((ok) => {
                    setCopied(ok);
                    if (!ok) toast.add({ type: "error", title: "Select the code to copy it." });
                  })}>
                    {copied ? <Check className="text-mint" /> : <Copy />}
                  </Button>
                </div>
              </>
            ) : null}
            {signIn.url ? (
              <Button size="lg" className="w-full max-sm:h-12" render={<a href={signIn.url} target="_blank" rel="noreferrer noopener" />} nativeButton={false}>
                <ExternalLink data-icon="inline-start" />
                {signIn.deviceCode ? "Continue to OpenAI" : `Open ${info.signInAt}`}
              </Button>
            ) : null}
            {state === "finishing" ? (
              <p className="flex items-center gap-2 text-[13.5px] text-muted-foreground">
                <Spinner />
                Checking the sign-in…
              </p>
            ) : signIn.needsCode ? (
              <PasteCode engine={engine} onSent={setSignIn} />
            ) : (
              <p className="text-[13.5px] text-muted-foreground">{signIn.deviceCode ? "If prompted, enable device code login in ChatGPT’s security settings." : "This page finishes on its own."}</p>
            )}
          </div>
        ) : null}

        {signIn && state === "done" ? (
          <p className="flex items-start gap-2 text-[13.5px]">
            <Check className="mt-0.5 size-4 shrink-0 text-tone-ok" aria-hidden="true" />
            Signed in to {info.name}.
          </p>
        ) : null}

        {signIn && state === "failed" ? (
          <Alert variant="destructive">
            <AlertTitle>That didn&apos;t finish</AlertTitle>
            <AlertDescription>
              {signIn.error ?? "The sign-in ended early."}
            </AlertDescription>
          </Alert>
        ) : null}

        {engine !== "codex" || error || state === "failed" ? (
          <p className="text-[12px] text-muted-foreground">
            The sign-in stays in your account on the computer. You can also run <code className="rounded bg-muted px-1 font-mono text-[11.5px]">{info.signIn}</code> in a terminal there.
          </p>
        ) : null}
        <DialogFooter>
          {state === "done" ? (
            <Button onClick={() => onOpenChange(false)}>Done</Button>
          ) : state === "failed" || error ? (
            <>
              <Button variant="outline" onClick={() => onOpenChange(false)}>
                Close
              </Button>
              <Button onClick={() => void start(engine)}>Try again</Button>
            </>
          ) : (
            <Button variant="outline" onClick={cancel}>
              Cancel the sign-in
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
