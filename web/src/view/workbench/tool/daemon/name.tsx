import { createSignal } from "solid-js";
import { useBunja } from "bunja/solid";
import { setDaemonName } from "../../../../protocol/generated/client.ts";
import { rpcSessionBunja } from "../../../../state/rpc-session.ts";
import { inferMachineNameFromUrl } from "../../../../state/machines.ts";
import { Pencil } from "../../../../solid/icons.tsx";
import { style } from "../../../../zyzz.config.ts";
import { Button } from "../../../ui/button.tsx";
import { IconButton } from "../../../ui/icon-button.tsx";
import { TextField } from "../../../ui/field.tsx";
import { PropertyListItem, PropertyValue } from "../../../ui/property-list.tsx";

export function DaemonNameRow(props: {
  name?: string;
  endpoint?: string;
  editable: boolean;
}) {
  const session = useBunja(rpcSessionBunja);
  const [editing, setEditing] = createSignal(false);
  const [value, setValue] = createSignal("");
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal<string>();
  const fallback = () =>
    inferMachineNameFromUrl(props.endpoint ?? "") || "Unnamed daemon";

  async function save() {
    if (!props.editable || busy()) return;
    const rpc = session();
    setBusy(true);
    setError(undefined);
    try {
      const transport = await rpc.webTransport();
      if (session() !== rpc) return;
      await setDaemonName(transport, { name: value().trim() });
      if (session() !== rpc) return;
      await rpc.refreshDaemonInfo();
      setEditing(false);
    } catch (err) {
      setError(
        err instanceof Error ? err.message : "Could not save the daemon name.",
      );
    } finally {
      setBusy(false);
    }
  }

  return (
    <PropertyListItem label="Daemon name">
      {editing() && props.editable ? (
        <form
          {...styles.form()}
          onSubmit={(event) => {
            event.preventDefault();
            void save();
          }}
        >
          <TextField
            label="Display name"
            value={value()}
            placeholder={fallback()}
            disabled={busy()}
            error={error()}
            ref={(input) =>
              queueMicrotask(() => input.isConnected && input.focus())
            }
            onInput={(event) => setValue(event.currentTarget.value)}
          />
          <small>Leave blank to use the name from the endpoint.</small>
          <div {...styles.actions()}>
            <Button
              size="sm"
              disabled={busy()}
              onClick={() => setEditing(false)}
            >
              Cancel
            </Button>
            <Button size="sm" type="submit" disabled={busy()}>
              Save
            </Button>
          </div>
        </form>
      ) : (
        <div {...styles.actions()}>
          <PropertyValue>{props.name || fallback()}</PropertyValue>
          {props.editable ? (
            <IconButton
              aria-label="Edit daemon name"
              title="Edit daemon name"
              onClick={() => {
                setValue(props.name ?? "");
                setError(undefined);
                setEditing(true);
              }}
            >
              <Pencil size={14} aria-hidden="true" />
            </IconButton>
          ) : null}
        </div>
      )}
    </PropertyListItem>
  );
}

namespace styles {
  export const form = style({ display: "grid", gap: "6px", minWidth: 0 });
  export const actions = style({
    display: "flex",
    alignItems: "center",
    flexWrap: "wrap",
    gap: "4px",
  });
}
