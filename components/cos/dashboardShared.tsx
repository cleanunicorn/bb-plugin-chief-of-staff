import { useEffect, useState } from "react";
import type { ReactNode } from "react";
import type { PluginRpcResult } from "@get-bb/plugin-sdk/app";
import { rpcContract } from "../../rpcContract";
import { Icon } from "@/components/ui/icon";
import { STATUS } from "@/components/cos/viz";
import { QueueIllustration } from "./taskVisuals";

type Contract = typeof rpcContract;
export type RosterEntry = PluginRpcResult<Contract["cos_roster"]>["entries"][number];

export function useNow(intervalMs = 30_000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(t);
  }, [intervalMs]);
  return now;
}

export function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function ErrorLine({ error }: { error: { message: string } | string | null }) {
  if (!error) return null;
  return (
    <p className="flex items-start gap-2 rounded-lg border border-border bg-background px-3 py-2 text-sm text-foreground">
      <Icon name="CircleX" fallback="Circle" className="mt-0.5 size-4 shrink-0" style={{ color: STATUS.critical }} aria-hidden />
      {typeof error === "string" ? error : error.message}
    </p>
  );
}

type QueryError = { message: string } | string | null | undefined;

/** One line per distinct message, so two queries failing the same way do not repeat it. */
export function QueryErrors({ errors }: { errors: readonly QueryError[] }) {
  const messages = new Set<string>();
  for (const e of errors) {
    const message = typeof e === "string" ? e : e?.message;
    if (message) messages.add(message);
  }
  return <>{Array.from(messages, (message) => <ErrorLine key={message} error={message} />)}</>;
}

export function Empty({ icon, title, children, illustration = false }: { icon: string; title: string; children?: ReactNode; illustration?: boolean }) {
  return (
    <div className="flex flex-col items-center gap-1.5 rounded-lg border border-dashed border-border px-4 py-8 text-center">
      {illustration ? <QueueIllustration /> : <Icon name={icon} fallback="Circle" className="size-6 text-muted-foreground" aria-hidden />}
      <p className="text-sm font-medium text-foreground">{title}</p>
      {children ? <p className="max-w-md text-xs text-muted-foreground">{children}</p> : null}
    </div>
  );
}
