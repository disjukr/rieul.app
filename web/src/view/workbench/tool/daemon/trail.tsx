import { Breadcrumbs, type Destination } from "iu";
import { createMemo, createEffect } from "solid-js";

export interface DaemonPage {
  label: string;
  onClick?: () => void;
}

// These destinations belong to one dock tab and have no browser route.
export function DaemonTrail(props: {
  label: string;
  items: readonly DaemonPage[];
}) {
  const links = createMemo(() =>
    props.items.map(
      ({ label, onClick }): Destination => ({
        label,
        href: "#",
        disabled: !onClick,
        onClick(event) {
          event.preventDefault();
          onClick?.();
        },
      }),
    ),
  );
  // IU 0.2 has no per-item title. Preserve the full label on narrow panes.
  let trail!: HTMLDivElement;
  createEffect(links, (path) => {
    const current = trail.querySelector<HTMLElement>('[aria-current="page"]');
    if (current) current.title = path[path.length - 1].label;
  });
  return (
    <div
      ref={trail}
      onKeyDown={(event) => {
        if (event.key !== " " || event.defaultPrevented || event.isComposing)
          return;
        const link = event.target;
        if (link instanceof HTMLAnchorElement && link.hasAttribute("href")) {
          event.preventDefault();
          if (!event.repeat) link.click();
        }
      }}
    >
      <Breadcrumbs label={props.label} items={links()} />
    </div>
  );
}
