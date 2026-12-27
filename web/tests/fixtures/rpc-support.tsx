import "@unocss/reset/tailwind.css";
import "../../src/theme.css";
import { root } from "iu";
import { render } from "@solidjs/web";
import { createSignal } from "solid-js";
import { RpcSupportSection } from "../../src/view/workbench/tool/daemon/rpc-support";
import { ProcId, procs } from "../../src/protocol/generated/rpc";
import type { RpcCategoryId } from "../../src/protocol/rpc-support.ts";
function Fixture() {
  const [ids, setIds] = createSignal<number[] | undefined>([
    66,
    66,
    67,
    68,
    5,
    6,
    7,
    8,
    9,
    10,
    11,
    20,
    64,
    999,
    999,
    ProcId.ReadWindowsRegistryValue,
    ProcId.ReadWindowsRegistryValues,
  ]);
  const [category, setCategory] = createSignal<RpcCategoryId>();
  return (
    <main class={root} style={{ padding: "20px", "font-family": "system-ui" }}>
      <button onClick={() => setIds(Object.values(procs).map((p) => p.id))}>
        All supported
      </button>{" "}
      <button onClick={() => setIds([])}>None supported</button>{" "}
      <button onClick={() => setIds(undefined)}>Information unavailable</button>
      {category() ? (
        <button onClick={() => setCategory(undefined)}>
          Back to RPC support
        </button>
      ) : null}
      <RpcSupportSection
        supportedProcIds={ids()}
        categoryId={category()}
        onOpenCategory={(id) => setCategory(id)}
      />
    </main>
  );
}
render(() => <Fixture />, document.getElementById("root")!);
