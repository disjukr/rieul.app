import { listApps } from "../../../../protocol/generated/client.ts";
import type { AppsList } from "../../../../protocol/generated/rpc.ts";

interface CatalogRequest {
  result: Promise<AppsList>;
  supersededBy?: CatalogRequest;
  redirect: (replacement: Promise<AppsList>) => void;
}

const requests = new WeakMap<WebTransport, Map<string, CatalogRequest>>();

export function requestAppsCatalog(
  transport: WebTransport,
  scope: string,
  afterMutation = false,
): Promise<AppsList> {
  let scoped = requests.get(transport);
  if (!scoped) requests.set(transport, (scoped = new Map()));
  const pending = scoped.get(scope);
  if (pending && !afterMutation) return pending.result;

  let redirect!: CatalogRequest["redirect"];
  const replacement = new Promise<AppsList>((resolve) => {
    redirect = resolve;
  });
  const entry: CatalogRequest = {
    redirect,
    result: Promise.race([listApps(transport), replacement])
      .then(
        (value) => entry.supersededBy?.result ?? value,
        (error: unknown) => {
          if (entry.supersededBy) return entry.supersededBy.result;
          throw error;
        },
      )
      .finally(() => {
        if (scoped.get(scope) === entry) scoped.delete(scope);
      }),
  };
  // Redirect waiters immediately; a stale RPC need not finish first.
  if (pending) {
    pending.supersededBy = entry;
    pending.redirect(entry.result);
  }
  scoped.set(scope, entry);
  return entry.result;
}
