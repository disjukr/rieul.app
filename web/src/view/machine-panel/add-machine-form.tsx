import { style, theme } from "../../zyzz.config.ts";
import { Plus } from "../../solid/icons.tsx";
import { Button, Input } from "iu";

interface AddMachineFormProps {
  inDialog?: boolean;
  baseUrl: string;
  error: string;
  adding?: boolean;
  machineName: string;
  machineNameInputRef: { current: HTMLInputElement | null };
  showCancel: boolean;
  onBaseUrlChange: (value: string) => void;
  onCancel: () => void;
  onMachineNameChange: (value: string) => void;
  onSubmit: (event: SubmitEvent & { currentTarget: HTMLFormElement }) => void;
}

export function AddMachineForm(componentProps: AddMachineFormProps) {
  return (
    <form
      {...styles.machineModalForm()}
      data-dialog={componentProps.inDialog || undefined}
      onSubmit={(event) => componentProps.onSubmit(event)}
    >
      <Input
        label="Name"
        ref={(el) => {
          componentProps.machineNameInputRef.current = el;
        }}
        value={componentProps.machineName}
        disabled={componentProps.adding}
        onInput={(event) =>
          componentProps.onMachineNameChange(event.target.value)
        }
        placeholder="Local daemon"
        aria-label="Machine name"
      />

      <Input
        label="URL"
        value={componentProps.baseUrl}
        disabled={componentProps.adding}
        onInput={(event) => componentProps.onBaseUrlChange(event.target.value)}
        placeholder="https://host:9012"
        aria-label="Machine URL"
      />

      {componentProps.error ? (
        <div {...styles.fieldError()}>{componentProps.error}</div>
      ) : null}
      <div {...styles.modalActions()}>
        {componentProps.showCancel ? (
          <Button onClick={() => componentProps.onCancel()}>Cancel</Button>
        ) : null}
        <Button
          type="submit"
          disabled={componentProps.adding}
          variant="primary"
        >
          <Plus size={16} />
          {componentProps.adding ? "Checking access…" : "Continue"}
        </Button>
      </div>
    </form>
  );
}

namespace styles {
  export const machineModalForm = style({
    display: "grid",
    gap: "12px",
    selectors: { "&:not([data-dialog])": { padding: "18px" } },
  });
  export const fieldError = style({
    borderRadius: theme.radiusLg,
    backgroundColor: theme.dangerSoft,
    paddingLeft: "10px",
    paddingRight: "10px",
    paddingTop: "8px",
    paddingBottom: "8px",
    fontSize: "13px",
    color: theme.danger,
  });
  export const modalActions = style({
    marginTop: "4px",
    display: "flex",
    justifyContent: "flex-end",
    gap: "0.5rem",
  });
}
