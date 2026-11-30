import { useBunja } from "bunja/solid";
import {
  createEffect,
  createMemo,
  createSignal,
  onCleanup,
  untrack,
} from "solid-js";

import { getProcessIcons } from "../../../protocol/generated/client.ts";
import { ProcId } from "../../../protocol/generated/rpc.ts";
import { machineStoreBunja } from "../../../state/machine-store.ts";
import { rpcSessionBunja } from "../../../state/rpc-session.ts";
import { style } from "../../../zyzz.config.ts";

const BATCH_SIZE = 32;
const CACHE_LIMIT = 512;
const QUEUE_LIMIT = 256;
const ICON_LIMIT = 32 * 1024;

// A process ID is only meaningful on the machine and connection that
// supplied the corresponding list row.
export function useProcessIcons() {
  const machines = useBunja(machineStoreBunja);
  const session = useBunja(rpcSessionBunja);
  const scope = createMemo(
    () => {
      const machine = machines().selected();
      const rpc = session();
      const info = rpc.daemonInfo();
      if (
        !machine ||
        !machines().selectedIsPaired() ||
        rpc.connection().phase === "offline" ||
        info.phase !== "ready" ||
        !info.daemonInfo.supportedProcIds.includes(ProcId.GetProcessIcons)
      ) {
        return undefined;
      }
      return { id: machine.id, instance: info.daemonInfo.instanceId, rpc };
    },
    {
      equals: (a, b) =>
        a === b ||
        (!!a &&
          !!b &&
          a.id === b.id &&
          a.instance === b.instance &&
          a.rpc === b.rpc),
    },
  );
  type Scope = NonNullable<ReturnType<typeof scope>>;
  type Cache = {
    scope: Scope;
    pending: Set<number>;
    known: Map<number, string | undefined>;
    running: boolean;
    timer?: ReturnType<typeof setTimeout>;
  };
  let active: Cache | undefined;
  let alive = true;
  const [result, setResult] = createSignal<{
    scope: Scope;
    known: ReadonlyMap<number, string | undefined>;
  }>();
  const observerTargets = new WeakMap<Element, { pid: number; scope: Scope }>();
  let observer: IntersectionObserver | undefined;

  function current(cache: Cache) {
    return alive && active === cache && scope() === cache.scope;
  }

  function reset() {
    if (active?.timer !== undefined) clearTimeout(active.timer);
    active = undefined;
  }
  createEffect(scope, (next) => {
    if (active && active.scope !== next) reset();
    // Readers already fence the result by scope. Release the old snapshot
    // outside this effect rather than relaying the connection change.
    queueMicrotask(() => {
      if (!alive) return;
      const selected = scope();
      setResult((value) => (value?.scope === selected ? value : undefined));
    });
  });
  onCleanup(() => {
    alive = false;
    observer?.disconnect();
    reset();
  });

  function get(pid?: number): string | undefined {
    const selected = scope();
    if (!selected || pid === undefined) return undefined;
    const value = result();
    return value?.scope === selected ? value.known.get(pid) : undefined;
  }

  function enqueue(selected: Scope, pids: Iterable<number>) {
    if (!alive || scope() !== selected) return;
    if (!active || active.scope !== selected) {
      reset();
      active = {
        scope: selected,
        pending: new Set(),
        known: new Map(),
        running: false,
      };
    }
    const cache = active;
    for (const pid of pids) {
      if (cache.pending.size >= QUEUE_LIMIT) break;
      if (Number.isSafeInteger(pid) && pid > 0 && !cache.known.has(pid))
        cache.pending.add(pid);
    }
    schedule(cache);
  }

  function schedule(cache: Cache) {
    if (
      !current(cache) ||
      cache.running ||
      !cache.pending.size ||
      cache.timer !== undefined
    )
      return;
    // Allow adjacent viewport notifications to land in the same bounded RPC.
    cache.timer = setTimeout(() => {
      cache.timer = undefined;
      void readIcons(cache);
    }, 12);
  }

  async function readIcons(cache: Cache) {
    if (!current(cache)) return;
    const pids = Array.from(cache.pending).slice(0, BATCH_SIZE);
    if (!pids.length) return;
    cache.running = true;
    try {
      const transport = await cache.scope.rpc.webTransport();
      if (!current(cache)) return;
      const reply = await getProcessIcons(transport, { pids });
      if (!current(cache)) return;
      const allowed = new Set(pids);
      const icons = new Map<number, string>();
      for (const row of reply.icons) {
        if (!allowed.has(row.pid) || icons.has(row.pid)) continue;
        const icon = pngUrl(row.iconPng);
        if (icon) icons.set(row.pid, icon);
      }
      for (const pid of pids) cache.known.set(pid, icons.get(pid));
      while (cache.known.size > CACHE_LIMIT) {
        const oldest = cache.known.keys().next().value;
        if (oldest === undefined) break;
        cache.known.delete(oldest);
      }
      setResult({ scope: cache.scope, known: new Map(cache.known) });
    } catch {
      // Icon lookup is best effort; failures must never hide list rows.
    } finally {
      cache.running = false;
      for (const pid of pids) cache.pending.delete(pid);
      schedule(cache);
    }
  }

  function queue(pids: Iterable<number>) {
    const selected = untrack(scope);
    if (selected) untrack(() => enqueue(selected, pids));
  }

  function observe(element: Element, pid: number, selected: Scope) {
    if (typeof IntersectionObserver === "undefined") {
      untrack(() => enqueue(selected, [pid]));
      return () => {};
    }
    observer ??= new IntersectionObserver((entries) => {
      const groups = new Map<Scope, number[]>();
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        const target = observerTargets.get(entry.target);
        if (!target) continue;
        let pids = groups.get(target.scope);
        if (!pids) groups.set(target.scope, (pids = []));
        pids.push(target.pid);
      }
      for (const [context, pids] of groups) enqueue(context, pids);
    });
    observerTargets.set(element, { pid, scope: selected });
    observer.observe(element);
    return () => {
      observerTargets.delete(element);
      observer?.unobserve(element);
    };
  }

  return { get, queue, observe, scope, supported: () => !!scope() };
}

export function ProcessIcon(props: {
  icons: ReturnType<typeof useProcessIcons>;
  pid?: number;
}) {
  const [element, setElement] = createSignal<HTMLSpanElement>();
  createEffect(
    createMemo(() => [element(), props.pid, props.icons.scope()] as const, {
      equals: (a, b) => a.every((value, index) => value === b[index]),
    }),
    ([node, pid, scope]) =>
      node && pid !== undefined && scope
        ? props.icons.observe(node, pid, scope)
        : undefined,
  );
  const src = () => props.icons.get(props.pid);
  // Keep the span intersectable while its lazily loaded image is absent,
  // without adding padding or disturbing the old row layout.
  return (
    <span
      ref={(node) => {
        setElement(node);
      }}
      {...(src() ? styles.present() : styles.marker())}
      aria-hidden="true"
    >
      {src() ? <img src={src()} alt="" /> : null}
    </span>
  );
}

function pngUrl(bytes: Uint8Array): string | undefined {
  if (bytes.byteLength < 24 || bytes.byteLength > ICON_LIMIT) return undefined;
  const signature = [137, 80, 78, 71, 13, 10, 26, 10];
  if (signature.some((byte, i) => bytes[i] !== byte)) return undefined;
  const data = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (data.getUint32(8) !== 13 || data.getUint32(12) !== 0x49484452)
    return undefined;
  const width = data.getUint32(16);
  const height = data.getUint32(20);
  if (!width || !height || width > 256 || height > 256) return undefined;
  let binary = "";
  for (let i = 0; i < bytes.length; i += 8192)
    binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return "data:image/png;base64," + btoa(binary);
}

namespace styles {
  export const marker = style({
    display: "inline-block",
    width: "1px",
    height: "1px",
    marginInlineEnd: "-1px",
  });
  export const present = style({
    display: "inline-flex",
    alignItems: "center",
    width: "16px",
    height: "16px",
    marginInlineEnd: "6px",
    verticalAlign: "middle",
    selectors: {
      "& img": { width: "100%", height: "100%", objectFit: "contain" },
    },
  });
}
