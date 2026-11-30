import { sessionBody, sign, verify } from "../../src/cluster/trust.ts";
import type { ClusterRecord } from "../../src/cluster/storage.ts";
import { decodeCbor, encodeCbor } from "../../src/protocol/cbor.ts";
import {
  decodeAuthenticateClusterClientReqValue,
  encodeClusterHistoryValue,
  encodeClusterPeerChallengeValue,
  encodeDaemonInfoValue,
  encodeStartPairingResValue,
  ProcId,
  type ClusterHistory,
} from "../../src/protocol/generated/rpc.ts";
import {
  decodeReqResMessageSequence,
  encodeReqResMessageSequence,
  ReqResMessageKind,
  SessionAuthErrorCode,
  type ReqResMessage,
} from "../../src/protocol/wire.ts";
import type { fixture } from "../helpers/cluster-history.ts";

export async function installClusterRecoveryFixture(
  record: ClusterRecord,
  historyFixture: Awaited<ReturnType<typeof fixture>>,
  wrongMemberKey: boolean,
  detachedHistory?: ClusterHistory,
) {
  await new Promise<void>((resolve, reject) => {
    const request = indexedDB.open("rieul.cluster.v1", 1);
    request.onupgradeneeded = () =>
      request.result.createObjectStore("clusters", { keyPath: "id" });
    request.onerror = () => reject(request.error);
    request.onsuccess = () => {
      const db = request.result;
      const tx = db.transaction("clusters", "readwrite");
      tx.objectStore("clusters").put(record);
      tx.oncomplete = () => {
        db.close();
        resolve();
      };
      tx.onabort = () => {
        db.close();
        reject(tx.error);
      };
    };
  });
  const metrics = {
    challenges: 0,
    proofRequests: 0,
    localPairings: 0,
    detachedProofs: 0,
  };
  Object.defineProperty(window, "WebTransport", {
    configurable: true,
    value: class {
      readonly ready = Promise.resolve();
      readonly closed = new Promise(() => {});
      readonly datagrams = {
        maxDatagramSize: 1200,
        readable: new ReadableStream(),
        writable: new WritableStream(),
      };
      readonly nonce = crypto.getRandomValues(new Uint8Array(32));
      readonly connectionId = 9;
      authenticated = false;
      constructor(url: string) {
        if (new URL(url).href !== "https://member.test/rieul/rpc")
          throw new Error("offline fixture");
      }
      close() {}
      async respond(message: ReqResMessage): Promise<ReqResMessage> {
        if (message.kind === ReqResMessageKind.SessionAuthenticate)
          return {
            kind: ReqResMessageKind.SessionAuthError,
            authErrorCode: SessionAuthErrorCode.InvalidCredentials,
            message: "Fixture expired direct credential",
          };
        switch (message.procId) {
          case ProcId.GetClusterPeerChallenge:
            if (detachedHistory)
              throw new Error("The daemon is no longer attached");
          // Fall through to create the same connection-bound server proof.
          case ProcId.GetDetachedClientChallenge:
            if (
              message.procId === ProcId.GetDetachedClientChallenge &&
              !detachedHistory
            )
              throw new Error("No detached credential");
            metrics.challenges++;
            return {
              kind: ReqResMessageKind.ResponseUnaryOk,
              payload: encodeCbor(
                encodeClusterPeerChallengeValue({
                  connectionId: this.connectionId,
                  nonce: this.nonce,
                  serverProof: await sign(
                    wrongMemberKey
                      ? historyFixture.root.private
                      : historyFixture.member.private,
                    [
                      "rieul.cluster.peer-server.v1",
                      record.history!.head.clusterId,
                      historyFixture.member.public,
                      this.connectionId,
                      this.nonce,
                    ],
                  ),
                }),
              ),
            };
          case ProcId.AuthenticateClusterClient:
          case ProcId.AuthenticateDetachedClient: {
            const detached =
              message.procId === ProcId.AuthenticateDetachedClient;
            if (detached) metrics.detachedProofs++;
            else metrics.proofRequests++;
            if (wrongMemberKey)
              throw new Error(
                "Client sent proof without checking the server key",
              );
            const req = decodeAuthenticateClusterClientReqValue(
              decodeCbor(message.payload!),
            );
            await verify(
              historyFixture.client.public,
              sessionBody(req),
              req.signature,
            );
            this.authenticated = true;
            return {
              kind: ReqResMessageKind.ResponseUnaryOk,
              payload: encodeCbor(
                encodeClusterHistoryValue(
                  detached ? detachedHistory! : record.history!,
                ),
              ),
            };
          }
          case ProcId.GetDaemonInfo:
            if (!this.authenticated)
              throw new Error("GetDaemonInfo without cluster authentication");
            return {
              kind: ReqResMessageKind.ResponseUnaryOk,
              payload: encodeCbor(
                encodeDaemonInfoValue({
                  instanceId: "windows-fixture",
                  version: "0.6.32",
                  os: "windows",
                  supportedProcIds: [],
                  startedAtMs: 0,
                  serverTimeMs: 0,
                }),
              ),
            };
          case ProcId.StartPairing:
            if (this.authenticated)
              throw new Error("Expected local pairing on a fresh connection");
            metrics.localPairings++;
            return {
              kind: ReqResMessageKind.ResponseUnaryOk,
              payload: encodeCbor(
                encodeStartPairingResValue({
                  pairingCodeExpiresAtUnix: Math.floor(Date.now() / 1000) + 60,
                }),
              ),
            };
          default:
            throw new Error(`Unexpected procedure ${message.procId}`);
        }
      }
      createBidirectionalStream() {
        let controller!: ReadableStreamDefaultController<Uint8Array>;
        const readable = new ReadableStream<Uint8Array>({
          start(c) {
            controller = c;
          },
        });
        const writable = new WritableStream<Uint8Array>({
          write: async (bytes) => {
            try {
              const [message] = decodeReqResMessageSequence(bytes);
              controller.enqueue(
                encodeReqResMessageSequence([await this.respond(message)]),
              );
              controller.close();
            } catch (error) {
              controller.error(error);
            }
          },
        });
        return { readable, writable };
      }
    },
  });
  return metrics;
}
