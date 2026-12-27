import { bunja } from "bunja";
import {
  createEffect,
  createMemo,
  createRoot,
  createSignal,
  getOwner,
  runWithOwner,
} from "solid-js";
import { callUnary, RpcError } from "../protocol/client.ts";
import {
  DaemonImageKind,
  ProcId,
  getDaemonImageProc,
  setDaemonImageProc,
  subscribeDaemonImageInfoProc,
  type DaemonImage,
  type DaemonImageInfo,
  type SetDaemonImageReq,
} from "../protocol/generated/rpc.ts";
import { machineBunja, machineStoreBunja } from "./machine-store.ts";
import {
  retryAfter,
  subscribeRpc,
  untilAborted,
  type SubscriptionSession,
} from "./rpc-recovery.ts";
import { rpcSessionBunja, type RpcConnection } from "./rpc-session.ts";

export function daemonImageBlob(image: DaemonImage) {
  const types = { svg: "image/svg+xml", png: "image/png", jpeg: "image/jpeg" };
  return new Blob([image.data.slice()], { type: types[image.type] });
}

function denied(error: unknown) {
  return (
    error instanceof RpcError &&
    (error.code === "unauthorized" ||
      error.code === "invalidCredentials" ||
      error.code === "permissionDenied")
  );
}

type Kind = DaemonImageKind.Icon | DaemonImageKind.Photo;

// One revision and one in-flight transfer per kind in this machine's scope.
// A matching URL survives resubscription. Never create a URL for a stale reply.
function imageSlot(kind: Kind, onDenied: () => void) {
  const [url, setUrl] = createSignal<string>();
  const [error, setError] = createSignal<string>();
  let revision: string | undefined;
  let transfer: AbortController | undefined;
  let objectUrl: string | undefined;

  function cancel() {
    transfer?.abort();
    transfer = undefined;
  }
  function select(next?: string) {
    if (revision === next) return;
    cancel();
    revision = next;
    if (objectUrl) URL.revokeObjectURL(objectUrl);
    objectUrl = undefined;
    setUrl(undefined);
    setError(undefined);
  }
  async function load(connection: RpcConnection) {
    if (!revision || transfer || objectUrl || connection.signal.aborted) return;
    const request = { kind, revision };
    const controller = new AbortController();
    transfer = controller;
    const live = AbortSignal.any([controller.signal, connection.signal]);
    setError(undefined);
    try {
      for (let attempt = 0; !live.aborted; attempt++) {
        const signal = AbortSignal.any([live, AbortSignal.timeout(30_000)]);
        try {
          const image = await untilAborted(
            callUnary(
              connection.transport,
              getDaemonImageProc,
              request,
              signal,
            ),
            signal,
          );
          if (
            live.aborted ||
            transfer !== controller ||
            request.revision !== revision
          )
            return;
          if (
            (kind === DaemonImageKind.Photo) !== (image.type === "jpeg") ||
            !image.data.length
          )
            throw new Error("Unexpected image format.");
          objectUrl = URL.createObjectURL(daemonImageBlob(image));
          setUrl(objectUrl);
          return;
        } catch (err) {
          if (live.aborted) return;
          if (denied(err)) return onDenied();
          if (err instanceof RpcError || attempt >= 2) {
            setError(
              err instanceof Error ? err.message : "Could not load the image.",
            );
            return;
          }
          await retryAfter(500 * 2 ** attempt, live).catch(() => {});
        }
      }
    } finally {
      if (transfer === controller) transfer = undefined;
    }
  }
  return { url, error, cancel, select, load };
}

export function createDaemonImages(
  rpc: SubscriptionSession,
  setIconSource: (builtIn: boolean) => void,
) {
  const [info, setInfo] = createSignal<DaemonImageInfo>();
  const [error, setError] = createSignal<string>();
  const [ready, setReady] = createSignal(false);
  let connection: RpcConnection | undefined;
  let subscription: AbortController | undefined;
  let photoUsers = 0;
  const icon = imageSlot(DaemonImageKind.Icon, revoke);
  const photo = imageSlot(DaemonImageKind.Photo, revoke);

  function stop(purge: boolean) {
    subscription?.abort();
    subscription = undefined;
    connection = undefined;
    icon.cancel();
    // A reconnect can reuse the same revision. Drop cached artwork only
    // when the machine changes, access ends or the server stops supporting it.
    photo.cancel();
    setInfo(undefined);
    setReady(false);
    setError(undefined);
    if (purge) {
      icon.select();
      photo.select();
    }
  }
  function revoke() {
    stop(true);
    setError("Access to this machine has expired.");
  }
  function usePhoto() {
    photoUsers++;
    if (connection) void photo.load(connection);
    return () => {
      if (--photoUsers === 0) photo.cancel();
    };
  }

  async function subscribe(signal: AbortSignal) {
    const session = {
      async waitForConnection(wait: AbortSignal) {
        const current = await rpc.waitForConnection(wait);
        wait.throwIfAborted();
        if (connection !== current) {
          icon.cancel();
          photo.cancel();
          connection = current;
        }
        return current;
      },
    };
    try {
      for await (const next of subscribeRpc(
        session,
        subscribeDaemonImageInfoProc,
        undefined,
        signal,
        () => {
          setReady(false);
          setError("Reconnecting to machine images…");
        },
      )) {
        if (signal.aborted || !connection || connection.signal.aborted) return;
        icon.select(next.iconRevision);
        photo.select(next.photoRevision);
        setIconSource(next.iconIsBuiltIn);
        setInfo(next);
        setReady(true);
        setError(undefined);
        void icon.load(connection);
        if (photoUsers) void photo.load(connection);
      }
    } catch (err) {
      if (signal.aborted) return;
      if (denied(err)) return revoke();
      setReady(false);
      setError(
        err instanceof Error ? err.message : "Machine images unavailable.",
      );
    }
  }
  function refresh() {
    subscription?.abort();
    subscription = new AbortController();
    setReady(false);
    setError(undefined);
    void subscribe(subscription.signal);
  }
  async function save(transport: WebTransport, request: SetDaemonImageReq) {
    const active = connection;
    if (
      !active ||
      active.transport !== transport ||
      !ready() ||
      active.signal.aborted ||
      !subscription
    )
      throw new Error("Wait for the machine to reconnect.");
    // Bind writes to this exact session. Neither a conflict nor a lost
    // acknowledgement can cause a mutation to run on a new connection.
    const signal = AbortSignal.any([
      active.signal,
      subscription.signal,
      AbortSignal.timeout(45_000),
    ]);
    try {
      await untilAborted(
        callUnary(active.transport, setDaemonImageProc, request, signal),
        signal,
      );
    } catch (err) {
      if (
        active !== connection ||
        active.signal.aborted ||
        !(err instanceof RpcError)
      ) {
        if (active === connection && !active.signal.aborted) refresh();
        throw new Error(
          "Save could not be confirmed. Check the current image before trying again.",
        );
      }
      if (denied(err)) revoke();
      else if (err.code === "conflict") refresh();
      throw err;
    }
  }
  return {
    info,
    ready,
    error,
    refresh,
    stop,
    save,
    usePhoto,
    icon: icon.url,
    photo: photo.url,
    iconError: icon.error,
    photoError: photo.error,
  };
}

export const daemonImagesBunja = bunja(() => {
  const rpc = bunja.use(rpcSessionBunja);
  const state = bunja.use(machineBunja);
  const machines = bunja.use(machineStoreBunja);
  const owner = getOwner();
  const [editor, setEditor] = createSignal<"edit" | "addPhoto">();
  const images = createDaemonImages(rpc, (builtIn) => {
    if (state.machineId) machines.setIconSource(state.machineId, builtIn);
  });
  const identity = createMemo(() => {
    const machine = state.machine();
    if (!machine || !state.isPaired()) return;
    return JSON.stringify([
      machine.id,
      machine.baseUrl,
      machine.clientId,
      machine.cluster,
      machine.detached,
    ]);
  });
  const access = createMemo(() => {
    const info = rpc.daemonInfo();
    if (!identity() || (info.phase === "error" && info.needsPairing))
      return "denied";
    if (info.phase !== "ready") return "offline";
    const procs = info.daemonInfo.supportedProcIds;
    return procs.includes(ProcId.SubscribeDaemonImageInfo) &&
      procs.includes(ProcId.GetDaemonImage)
      ? "ready"
      : "unsupported";
  });
  const editable = createMemo(() => {
    const info = rpc.daemonInfo();
    return (
      access() === "ready" &&
      info.phase === "ready" &&
      info.daemonInfo.supportedProcIds.includes(ProcId.SetDaemonImage)
    );
  });
  const canEditName = createMemo(() => {
    const info = rpc.daemonInfo();
    return (
      !!identity() &&
      info.phase === "ready" &&
      info.daemonInfo.supportedProcIds.includes(ProcId.SetDaemonName)
    );
  });
  const canEdit = () => canEditName() || (editable() && images.ready());
  bunja.effect(() => {
    const dispose = runWithOwner(owner, () =>
      createRoot((dispose) => {
        createEffect(
          () => ({ identity: identity(), access: access() }),
          (current, previous) => {
            images.stop(
              current.identity !== previous?.identity ||
                current.access === "denied" ||
                current.access === "unsupported",
            );
            if (
              current.identity !== previous?.identity ||
              current.access === "denied"
            )
              setEditor(undefined);
            if (current.access === "ready") images.refresh();
          },
        );
        return dispose;
      }),
    );
    return () => {
      dispose();
      images.stop(true);
    };
  });
  return { ...images, editable, canEditName, canEdit, editor, setEditor };
});
