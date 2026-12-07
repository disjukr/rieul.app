import type { RpcBidiCall } from "./client.ts";
import {
  UdpAddressFamily,
  type UdpAssociationRequest,
  type UdpAssociationResponse,
} from "./generated/rpc.ts";
import {
  DatagramMessageKind,
  encodeDatagramMessage,
  type DatagramMessage,
} from "./wire.ts";

export type UdpPacket = Readonly<{
  peerAddress: string;
  peerPort: number;
  bytes: Uint8Array;
}>;

export interface UdpAssociation {
  readonly maxPayload: number;
  readonly incoming: ReadableStream<UdpPacket>;
  send(packet: UdpPacket): boolean;
  close(): void;
}

type WirePacket = Extract<
  DatagramMessage,
  { kind: DatagramMessageKind.UdpPacket }
>;
type Lease = RpcBidiCall<UdpAssociationRequest, UdpAssociationResponse>;

export function createUdpAssociations(
  writeDatagram: (bytes: Uint8Array) => boolean,
) {
  const lifetime = new AbortController();
  const associations = new Map<number, (packet: UdpPacket) => void>();

  return {
    open,
    receive(packet: WirePacket) {
      associations.get(packet.associationId)?.(packet);
    },
    close() {
      lifetime.abort(new Error("UDP session closed"));
    },
  };

  async function open(
    family: UdpAddressFamily,
    openLease: () => Promise<Lease>,
    signal?: AbortSignal,
  ): Promise<UdpAssociation> {
    const abortSignal = signal
      ? AbortSignal.any([signal, lifetime.signal])
      : lifetime.signal;
    abortSignal.throwIfAborted();
    let lease: Lease | undefined;
    let leaseAborted = false;
    function abortLease(reason?: unknown) {
      if (!lease || leaseAborted) return;
      leaseAborted = true;
      lease.abort(reason);
    }
    let stop: ((error: unknown) => void) | undefined;
    let rejectCanceled!: (reason: unknown) => void;
    const canceled = new Promise<never>((_, reject) => {
      rejectCanceled = reject;
    });
    const onAbort = () => {
      const reason = abortSignal.reason;
      rejectCanceled(reason);
      if (stop) stop(reason);
      else abortLease(reason);
    };
    abortSignal.addEventListener("abort", onAbort, { once: true });
    const opening = Promise.resolve()
      .then(() => {
        abortSignal.throwIfAborted();
        return openLease();
      })
      .then((result) => {
        lease = result;
        if (abortSignal.aborted) abortLease(abortSignal.reason);
        return result;
      });
    let reader: ReadableStreamDefaultReader<UdpAssociationResponse> | undefined;
    try {
      const call = await Promise.race([opening, canceled]);
      abortSignal.throwIfAborted();
      const leaseReader = call.readable.getReader();
      reader = leaseReader;
      const first = await Promise.race([leaseReader.read(), canceled]);
      abortSignal.throwIfAborted();
      if (first.done || first.value.type !== "opened") {
        throw new Error(
          "UDP association ended or returned the wrong mode before opening",
        );
      }
      const { associationId, maxPayload } = first.value;
      if (
        !Number.isSafeInteger(associationId) ||
        associationId <= 0 ||
        associations.has(associationId) ||
        !Number.isSafeInteger(maxPayload) ||
        maxPayload < 0 ||
        maxPayload > 65527
      ) {
        throw new Error("Invalid UDP association");
      }
      let active = true;
      let receive: ReadableStreamDefaultController<UdpPacket>;
      const incoming = new ReadableStream<UdpPacket>(
        {
          start(controller) {
            receive = controller;
          },
          cancel() {
            close(false);
          },
        },
        { highWaterMark: 1 },
      );

      function close(closeReceive = true) {
        if (!deactivate(undefined, closeReceive)) return;
        const writer = call.writable.getWriter();
        void writer
          .close()
          .catch(abortLease)
          .finally(() => writer.releaseLock());
      }

      function deactivate(error?: unknown, closeReceive = true) {
        if (!active) return false;
        active = false;
        associations.delete(associationId);
        if (error !== undefined) receive.error(error);
        else if (closeReceive) receive.close();
        return true;
      }

      stop = (error) => {
        deactivate(error);
        abortLease(error);
      };
      associations.set(associationId, (packet) => {
        if (active && (receive.desiredSize ?? 0) > 0 && validPacket(packet)) {
          const { peerAddress, peerPort, bytes } = packet;
          receive.enqueue({ peerAddress, peerPort, bytes });
        }
      });
      void (async () => {
        try {
          if (!(await leaseReader.read()).done) {
            throw new Error("Unexpected UDP lease response");
          }
          if (deactivate()) abortLease();
        } catch (error) {
          stop?.(error);
        } finally {
          abortSignal.removeEventListener("abort", onAbort);
          leaseReader.releaseLock();
        }
      })();
      return {
        maxPayload,
        incoming,
        send(packet) {
          if (!active || !validPacket(packet)) return false;
          return writeDatagram(
            encodeDatagramMessage({
              ...packet,
              kind: DatagramMessageKind.UdpPacket,
              associationId,
            }),
          );
        },
        close,
      };

      function validPacket(packet: UdpPacket) {
        return (
          packet.bytes.byteLength <= maxPayload &&
          Number.isInteger(packet.peerPort) &&
          packet.peerPort > 0 &&
          packet.peerPort <= 65535 &&
          validAddress(packet.peerAddress, family)
        );
      }
    } catch (error) {
      abortSignal.removeEventListener("abort", onAbort);
      abortLease(error);
      reader?.releaseLock();
      throw error;
    }
  }
}

function validAddress(address: string, family: UdpAddressFamily): boolean {
  if (family === UdpAddressFamily.Ipv4) {
    return (
      /^(?:\d{1,3}\.){3}\d{1,3}$/.test(address) &&
      address
        .split(".")
        .every((octet) => String(+octet) === octet && +octet <= 255)
    );
  }
  if (!/^[0-9a-f:.]+$/i.test(address) || !address.includes(":")) return false;
  return URL.canParse(`http://[${address}]`);
}
