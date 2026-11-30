import { listApps } from "../../../../protocol/generated/client.ts";
import type { AppsList } from "../../../../protocol/generated/rpc.ts";

interface CatalogRequest {
  result: Promise<AppsList>;
  supersededBy?: CatalogRequest;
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

  const entry: CatalogRequest = {
    result: listApps(transport)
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
  // A response started before a successful mutation must not replace newer data.
  if (pending) pending.supersededBy = entry;
  scoped.set(scope, entry);
  return entry.result;
}
