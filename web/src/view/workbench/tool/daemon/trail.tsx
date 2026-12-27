import { Breadcrumbs } from "iu";
import { createMemo } from "solid-js";

export interface DaemonPage {
  label: string;
  onClick?: () => void;
}

export function DaemonTrail(props: {
  label: string;
  items: readonly DaemonPage[];
}) {
  // Keep focused ancestors mounted as the selected page changes.
  const items = createMemo((previous: DaemonPage[] | undefined) =>
    props.items.map((page, index) => {
      const old = previous?.[index];
      return old && old.label === page.label && old.onClick === page.onClick
        ? old
        : page;
    }),
  );
  return (
    <Breadcrumbs
      label={props.label}
      items={items()}
      onBack={items().at(-2)?.onClick}
    />
  );
}
