import { style, theme } from "../../../../../../zyzz.config.ts";
import { Dialog, root, type PresenceBindings } from "iu";
import type { FsEntry } from "../../../../../../protocol/generated/rpc.ts";
import {
  displayName,
  formatDate,
  formatSize,
  kindLabel,
} from "../../../../../../state/explorer.ts";

import { EntryIcon } from "./entry-icon.tsx";

interface EntryPropertiesModalProps {
  dialog: PresenceBindings;
  entry: FsEntry;
  onClose: () => void;
}
export function EntryPropertiesModal(props: EntryPropertiesModalProps) {
  return (
    <Dialog
      {...props.dialog}
      class={root}
      title="Properties"
      closeLabel="Close properties modal"
      onOpenChange={(open) => {
        if (!open) props.onClose();
      }}
    >
      <div {...styles.entryPropertiesBody()}>
        <EntryDetails entry={props.entry} />
      </div>
    </Dialog>
  );
}
function EntryDetails(props: { entry: FsEntry }) {
  return (
    <div {...styles.details()}>
      <div {...styles.detailsSummary()}>
        <span {...styles.detailsIcon()}>
          <EntryIcon entry={props.entry} />
        </span>
        <div {...styles.summaryText()}>
          <div {...styles.detailsTitle()}>{displayName(props.entry)}</div>
          <div {...styles.detailsMeta()}>{summaryLine(props.entry)}</div>
        </div>
      </div>
      <div {...styles.detailsSectionTitle()}>Info</div>
      <dl {...styles.detailsList()}>
        <DetailRow label="Source" value="Machine" />
        <DetailRow label="Parent" value={parentName(props.entry.path)} />
        <DetailRow label="Kind" value={kindLabel(props.entry.kind)} />
        <DetailRow label="Path" value={props.entry.path} />
        <DetailRow
          label="Modified"
          value={formatDate(props.entry.modifiedAtMs)}
        />
        <DetailRow
          label="Access"
          value={props.entry.readonly ? "Read only" : "Writable"}
        />
      </dl>
    </div>
  );
}
function summaryLine(entry: FsEntry) {
  const parts = [kindLabel(entry.kind)];
  const size = formatSize(entry.size);
  if (size) parts.push(size);
  parts.push(entry.readonly ? "Read only" : "Writable");
  return parts.join(" · ");
}
function parentName(path: string): string {
  const normalized = path.replace(/\/+$/, "");
  const slashIndex = normalized.lastIndexOf("/");
  if (slashIndex <= 0) return "/";
  const parentPath = normalized.slice(0, slashIndex);
  const parentSlashIndex = parentPath.lastIndexOf("/");
  return parentPath.slice(parentSlashIndex + 1) || "/";
}
function DetailRow(props: { label: string; value: string }) {
  return (
    <div>
      <dt>{props.label}</dt>
      <dd title={props.value}>{props.value}</dd>
    </div>
  );
}

namespace styles {
  export const details = style({
    display: "grid",
    alignContent: "flex-start",
    gap: "8px",
  });
  export const detailsSummary = style({
    display: "grid",
    gridTemplateColumns: "34px minmax(0,1fr)",
    minWidth: "0",
    alignItems: "center",
    gap: "9px",
    borderWidth: "1px",
    borderColor: "rgb(255 255 255 / 0.46)",
    borderRadius: "8px",
    backgroundColor: "rgba(248, 248, 249, 0.42)",
    paddingLeft: "7px",
    paddingRight: "7px",
    paddingTop: "7px",
    paddingBottom: "7px",
  });
  export const detailsIcon = style({
    display: "grid",
    selectors: {
      "& svg": {
        height: "17px",
        width: "17px",
      },
    },
    height: "30px",
    width: "30px",
    placeItems: "center",
    borderWidth: "1px",
    borderColor: "rgba(255, 255, 255, 0.58)",
    borderRadius: "7px",
    backgroundColor: "rgba(247, 247, 248, 0.48)",
    color: "rgba(47, 82, 145, 0.78)",
  });
  export const detailsTitle = style({
    maxWidth: "100%",
    minWidth: "0",
    overflow: "hidden",
    textOverflow: "ellipsis",
    whiteSpace: "nowrap",
    fontSize: "14px",
    color: theme.textPrimary,
    fontWeight: 740,
  });
  export const detailsMeta = style({
    maxWidth: "100%",
    minWidth: "0",
    overflow: "hidden",
    textOverflow: "ellipsis",
    whiteSpace: "nowrap",
    fontSize: "12px",
    color: theme.textTertiary,
    fontWeight: 560,
  });
  export const detailsSectionTitle = style({
    paddingLeft: "2px",
    paddingRight: "2px",
    paddingTop: "2px",
    fontSize: "11px",
    color: theme.textTertiary,
    fontWeight: 700,
    lineHeight: 1,
  });
  export const detailsList = style({
    selectors: {
      "& div": {
        display: "grid",
        gridTemplateColumns: "68px minmax(0,1fr)",
        alignItems: "baseline",
        gap: "9px",
        borderBottomWidth: "1px",
        borderBottomColor: "rgba(18, 25, 38, 0.045)",
        paddingTop: "5px",
        paddingBottom: "5px",
      },
      "& dd": {
        margin: "0",
        minWidth: "0",
        overflow: "hidden",
        textOverflow: "ellipsis",
        fontSize: "12.5px",
        color: theme.textSecondary,
        fontWeight: 620,
      },
      "& dt": {
        margin: "0",
        fontSize: "11px",
        color: theme.textTertiary,
        fontWeight: 620,
      },
      "& div:last-child": {
        borderBottomWidth: "0px",
      },
    },
    display: "grid",
    margin: "0",
    gap: "0",
    paddingLeft: "2px",
    paddingRight: "2px",
  });
  export const entryPropertiesBody = style({
    selectors: {
      "& dd": {
        overflowWrap: "anywhere",
        marginLeft: "0",
        marginRight: "0",
        marginBottom: "8px",
        marginTop: "0",
        minWidth: "0",
        fontSize: "14px",
        color: theme.textPrimary,
      },
      "& dl": {
        display: "grid",
        margin: "0",
        gap: "6px",
      },
      "& dt": {
        fontSize: "13px",
        color: theme.textSecondary,
        fontWeight: 700,
      },
    },
  });
  export const summaryText = style({
    display: "grid",
    maxWidth: "100%",
    minWidth: "0",
    gap: "3px",
  });
}
