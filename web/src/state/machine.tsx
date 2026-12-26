import { createContext, createMemo, type ParentProps } from "solid-js";
import { bindScope, useBunja } from "bunja/solid";
import { machineStoreBunja } from "./machine-store.ts";
import { MachineBaseUrlScope, MachineIdScope } from "./machine-scopes.ts";

export { MachineBaseUrlScope, MachineIdScope } from "./machine-scopes.ts";
export const MachineIdContext = createContext<
  string | undefined | (() => string | undefined)
>(() => undefined);
export const MachineBaseUrlContext = createContext<
  string | undefined | (() => string | undefined)
>(() => undefined);
bindScope(MachineIdScope, MachineIdContext);
bindScope(MachineBaseUrlScope, MachineBaseUrlContext);

// Scope consumers by identity and endpoint only. Renaming, reordering, or
// expanding a machine must not replace a running tool or its RPC connection.
export function MachineProvider(
  props: ParentProps<{ id: string | undefined }>,
) {
  const machines = useBunja(machineStoreBunja);
  const id = createMemo(() => props.id);
  const baseUrl = createMemo(
    () =>
      machines()
        .machines()
        .find((machine) => machine.id === id())?.baseUrl,
  );
  return (
    <MachineIdContext value={id}>
      <MachineBaseUrlContext value={baseUrl}>
        {props.children}
      </MachineBaseUrlContext>
    </MachineIdContext>
  );
}
