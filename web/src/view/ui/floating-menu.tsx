import { className as joinClassName } from "../class-name.ts";
import { cx } from "zyzz";

import { style, variants, theme } from "../../zyzz.config.ts";
import { Portal, type JSX } from "@solidjs/web";
import type { Props } from "zyzz";
import { createEffect, omit, type Accessor } from "solid-js";
const menuVariants = variants({
  base: {
    display: "grid",
    gap: "2px",
    borderWidth: "1px",
    borderColor: theme.borderLight,
    borderRadius: theme.radiusSm,
    backgroundColor: theme.bgPrimary,
    padding: "0",
    boxShadow:
      "0 0 rgb(0 0 0 / 0), 0 0 rgb(0 0 0 / 0), var(--rieul-shadow-menu)",
    outline: "2px solid transparent",
    outlineOffset: "2px",
  },
});
const menuPositionerVariants = variants({
  base: {
    zIndex: 30,
  },
  variants: {
    strategy: {
      absolute: {
        position: "absolute",
      },
      fixed: {
        position: "fixed",
      },
    },
  },
  defaultVariants: {
    strategy: "fixed",
  },
});
const menuItemVariants = variants({
  base: {
    font: "inherit",
    height: "2rem",
    minHeight: "2rem",
    width: "100%",
    display: "inline-flex",
    cursor: "pointer",
    selectors: {
      "&[data-disabled]": {
        cursor: "not-allowed",
        opacity: 0.48,
      },
      "&[data-highlighted]": {
        backgroundColor: theme.bgMenuHover,
      },
    },
    WebkitAppearance: "none",
    appearance: "none",
    alignItems: "center",
    justifyContent: "flex-start",
    gap: "7px",
    borderWidth: "0px",
    borderRadius: "0",
    backgroundColor: "transparent",
    paddingLeft: "8px",
    paddingRight: "8px",
    textAlign: "left",
    outline: "2px solid transparent",
    outlineOffset: "2px",
  },
  variants: {
    tone: {
      danger: {
        selectors: {
          "&[data-highlighted]": {
            backgroundColor: theme.dangerSoftHover,
            color: theme.dangerHover,
          },
        },
        color: theme.danger,
      },
      neutral: {
        color: theme.textPrimary,
      },
    },
  },
  defaultVariants: {
    tone: "neutral",
  },
});
const viewportMargin = 8;
const menuBorderSize = 2;
const menuPaddingBlock = 0;
const menuItemGap = 2;
export const floatingMenuItemHeightPx = 24;

export interface FloatingMenuPosition {
  left: number;
  top: number;
  maxHeight?: number;
}

export interface FloatingMenuProps {
  "aria-label"?: string;
  align?: "start" | "center" | "end";
  anchorRef?: { current: Element | null };
  children: JSX.Element;
  className?: string;
  menuRef?: { current: HTMLDivElement | null };
  position?: FloatingMenuPosition;
  role?: JSX.HTMLAttributes<HTMLDivElement>["role"];
  strategy?: "absolute" | "fixed";
  style?: JSX.CSSProperties;
  onRestoreFocus?: (previous: HTMLElement) => void;
  onMouseDown?: (event: MouseEvent & { currentTarget: HTMLDivElement }) => void;
}

export interface FloatingMenuItemProps
  extends Omit<JSX.ButtonHTMLAttributes<HTMLButtonElement>, "className">,
    Omit<
      Props.Variants<typeof menuItemVariants>,
      "className" | "style" | "vars"
    > {
  className?: string;
  type?: "button";
}

export interface FloatingMenuSize {
  itemCount: number;
  width: number;
}

export function FloatingMenu(props: FloatingMenuProps) {
  let popup!: HTMLDivElement;
  const itemSelector = () =>
    props.role === "dialog"
      ? "button:not(:disabled)"
      : "[role=menuitem]:not(:disabled)";
  createEffect(
    () => true,
    () => {
      const previous = document.activeElement;
      if (props.menuRef) props.menuRef.current = popup;
      (popup.querySelector<HTMLElement>(itemSelector()) ?? popup).focus({
        preventScroll: true,
      });
      return () => {
        if (
          previous instanceof HTMLElement &&
          (document.activeElement === document.body ||
            popup.contains(document.activeElement))
        ) {
          if (props.onRestoreFocus) props.onRestoreFocus(previous);
          else if (previous.isConnected) previous.focus();
        }
      };
    },
  );
  createEffect(
    () => ({
      position: props.position,
      anchor: props.anchorRef,
      align: props.align,
      strategy: props.strategy,
    }),
    ({ position, anchor, align, strategy }) => {
      function updatePosition() {
        const viewportWidth = globalThis.innerWidth;
        const viewportHeight = globalThis.innerHeight;
        popup.style.maxWidth = `${Math.max(0, viewportWidth - viewportMargin * 2)}px`;
        popup.style.maxHeight = `${Math.max(0, Math.min(position?.maxHeight ?? Infinity, viewportHeight - viewportMargin * 2))}px`;
        popup.style.overflowY = "auto";
        const width = popup.offsetWidth;
        const height = popup.offsetHeight;
        const rect = anchor?.current?.getBoundingClientRect();
        let left =
          position?.left ??
          (rect
            ? align === "end"
              ? rect.right - width
              : align === "center"
                ? rect.left + (rect.width - width) / 2
                : rect.left
            : viewportMargin);
        let top = position?.top ?? rect?.bottom ?? viewportMargin;
        if (
          !position &&
          rect &&
          top + height > viewportHeight - viewportMargin &&
          rect.top - height >= viewportMargin
        )
          top = rect.top - height;
        left = clampViewportPosition(left, width, viewportWidth);
        top = clampViewportPosition(top, height, viewportHeight);
        popup.style.left = `${left + (strategy === "absolute" ? globalThis.scrollX : 0)}px`;
        popup.style.top = `${top + (strategy === "absolute" ? globalThis.scrollY : 0)}px`;
      }
      updatePosition();
      const observer = new ResizeObserver(updatePosition);
      observer.observe(popup);
      globalThis.addEventListener("resize", updatePosition);
      globalThis.addEventListener("scroll", updatePosition, true);
      return () => {
        observer.disconnect();
        globalThis.removeEventListener("resize", updatePosition);
        globalThis.removeEventListener("scroll", updatePosition, true);
      };
    },
  );
  function keydown(event: KeyboardEvent) {
    const items = [
      ...popup.querySelectorAll<HTMLButtonElement>(itemSelector()),
    ];
    const index = items.indexOf(document.activeElement as HTMLButtonElement);
    if (event.key === "Tab" && props.role === "dialog") {
      const destination = index + (event.shiftKey ? -1 : 1);
      if (destination >= 0 && destination < items.length)
        event.stopPropagation();
      return;
    }
    let next = -1;
    if (event.key === "ArrowDown") next = (index + 1) % items.length;
    if (event.key === "ArrowUp")
      next = (index - 1 + items.length) % items.length;
    if (event.key === "Home") next = 0;
    if (event.key === "End") next = items.length - 1;
    if (event.key.length === 1 && !event.ctrlKey && !event.metaKey)
      next =
        Array.from(
          { length: items.length },
          (_, offset) => (index + offset + 1) % items.length,
        ).find((i) =>
          items[i].textContent
            ?.trim()
            .toLowerCase()
            .startsWith(event.key.toLowerCase()),
        ) ?? -1;

    if (next >= 0) {
      event.preventDefault();
      items[next]?.focus();
    }
  }
  return (
    <Portal>
      <div
        ref={popup}
        role={props.role ?? "menu"}
        aria-label={props["aria-label"]}
        tabindex={-1}
        {...cx(
          menuVariants(),
          menuPositionerVariants({
            strategy: props.strategy,
            className: joinClassName(props.className ?? ""),
          }),
        )}
        style={{
          position: props.strategy ?? "fixed",
          ...props.style,
        }}
        onClick={(event) => event.stopPropagation()}
        onKeyDown={keydown}
        onMouseDown={(event) => {
          event.stopPropagation();
          props.onMouseDown?.(event);
        }}
      >
        {props.children}
      </div>
    </Portal>
  );
}
export function FloatingMenuItem(props: FloatingMenuItemProps) {
  const rest = omit(props, "className", "tone", "type");
  return (
    <button
      {...rest}
      type="button"
      role={props.role ?? "menuitem"}
      tabindex={-1}
      {...menuItemVariants({
        tone: props.tone,
        className: joinClassName(
          styles.button().class ?? "",
          props.className ?? "",
        ),
      })}
    />
  );
}

export function floatingMenuHeight(itemCount: number): number {
  return (
    menuBorderSize +
    menuPaddingBlock +
    itemCount * floatingMenuItemHeightPx +
    Math.max(0, itemCount - 1) * menuItemGap
  );
}

export function clampFloatingMenuPosition(
  left: number,
  top: number,
  { itemCount, width }: FloatingMenuSize,
): FloatingMenuPosition {
  return {
    left: clampViewportPosition(left, width, globalThis.innerWidth),
    top: clampViewportPosition(
      top,
      floatingMenuHeight(itemCount),
      globalThis.innerHeight,
    ),
  };
}

export function rightAlignedFloatingMenuPosition(
  rect: DOMRect,
  { itemCount, width }: FloatingMenuSize,
  gap = 0,
): FloatingMenuPosition {
  return clampFloatingMenuPosition(rect.right - width, rect.bottom + gap, {
    itemCount,
    width,
  });
}

export function floatingMenuPositionFromRect(
  rect: DOMRect,
  {
    itemCount,
    maxHeight = 360,
    minHeight = 120,
    width,
  }: FloatingMenuSize & { maxHeight?: number; minHeight?: number },
  gap = 0,
): FloatingMenuPosition {
  const estimatedHeight = Math.min(maxHeight, floatingMenuHeight(itemCount));
  const left = clampViewportPosition(
    rect.right - width,
    width,
    globalThis.innerWidth,
  );
  const belowMaxHeight =
    globalThis.innerHeight - rect.bottom - gap - viewportMargin;
  const aboveMaxHeight = rect.top - gap - viewportMargin;
  const openAbove =
    belowMaxHeight < minHeight && aboveMaxHeight > belowMaxHeight;
  const availableHeight = openAbove ? aboveMaxHeight : belowMaxHeight;
  const maxMenuHeight = Math.max(
    Math.min(minHeight, Math.max(0, availableHeight)),
    Math.min(estimatedHeight, availableHeight),
  );
  const top = openAbove
    ? Math.max(viewportMargin, rect.top - gap - maxMenuHeight)
    : rect.bottom + gap;

  return { left, top, maxHeight: maxMenuHeight };
}

export function useFloatingMenuDismiss(
  open: Accessor<boolean>,
  menuRef: { current: HTMLElement | null },
  onClose: () => void,
  options?: { closeOnScroll?: boolean },
) {
  createEffect(open, (isOpen) => {
    if (!isOpen) return;

    function closeOnPointer(event: MouseEvent) {
      const target = event.target;
      if (target instanceof Node && menuRef.current?.contains(target)) return;
      onClose();
    }

    function closeOnEscape(event: KeyboardEvent) {
      if (event.key === "Escape" || event.key === "Tab") onClose();
    }

    function closeOnResize() {
      onClose();
    }

    function closeOnScroll(event: Event) {
      const target = event.target;
      if (target instanceof Node && menuRef.current?.contains(target)) return;
      onClose();
    }

    // Effects can mount before the opening click finishes bubbling.
    const install = globalThis.setTimeout(() => {
      globalThis.addEventListener("click", closeOnPointer);
      globalThis.addEventListener("contextmenu", closeOnPointer);
    }, 0);
    globalThis.addEventListener("keydown", closeOnEscape);
    globalThis.addEventListener("resize", closeOnResize);
    if (options?.closeOnScroll) {
      globalThis.addEventListener("scroll", closeOnScroll, true);
    }
    return () => {
      globalThis.clearTimeout(install);
      globalThis.removeEventListener("click", closeOnPointer);
      globalThis.removeEventListener("contextmenu", closeOnPointer);
      globalThis.removeEventListener("keydown", closeOnEscape);
      globalThis.removeEventListener("resize", closeOnResize);
      if (options?.closeOnScroll) {
        globalThis.removeEventListener("scroll", closeOnScroll, true);
      }
    };
  });
}

function clampViewportPosition(
  value: number,
  size: number,
  viewportSize: number,
): number {
  const max = viewportSize - size - viewportMargin;
  if (max < viewportMargin) return viewportMargin;
  return Math.max(viewportMargin, Math.min(value, max));
}

namespace styles {
  export const button = style({
    selectors: {
      "&:hover": {
        backgroundColor: theme.bgMenuHover,
      },
      "&:focus": {
        backgroundColor: theme.bgMenuHover,
      },
      "&:disabled": {
        opacity: 0.48,
      },
    },
  });
}
