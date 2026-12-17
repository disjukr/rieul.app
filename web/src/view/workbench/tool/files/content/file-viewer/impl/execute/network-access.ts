import type { ExecuteNetwork } from "@disjukr/execute";
import { RpcError } from "../../../../../../../../protocol/client.ts";
import { ProcId } from "../../../../../../../../protocol/generated/rpc.ts";
import {
  connectTcp,
  openUdp,
  resolveAddresses,
} from "../../../../../../../../protocol/socket-streams.ts";

export function daemonNetwork(
  transport: WebTransport,
  viewer: AbortSignal,
  supported: readonly number[] = [],
): ExecuteNetwork | undefined {
  const dns = supported.includes(ProcId.ResolveHost);
  const tcp = supported.includes(ProcId.SocketProxy);
  const udp = supported.includes(ProcId.AssociateUdpSocket);
  if (!dns && !tcp && !udp) return;

  function lifetime(enabled: boolean, signal: AbortSignal) {
    if (!enabled)
      throw new RpcError("unsupported", "Network operation unavailable");
    return AbortSignal.any([viewer, signal]);
  }

  return {
    async resolve(host, { family, signal }) {
      return resolveAddresses(transport, host, family, lifetime(dns, signal));
    },
    async connectTcp(peer, signal) {
      return connectTcp(transport, peer, lifetime(tcp, signal));
    },
    async openUdp(family, signal) {
      return openUdp(transport, family, lifetime(udp, signal));
    },
  };
}
