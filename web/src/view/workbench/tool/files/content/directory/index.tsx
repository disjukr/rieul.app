import { style, theme } from "../../../../../../zyzz.config.ts";
import { useContext } from "solid-js";

import type { FsEntry } from "../../../../../../protocol/generated/rpc.ts";
import { displayName } from "../../../../../../state/explorer.ts";
import {
  FilesActionsContext,
  FilesCreateFileContext,
  FilesExplorerContext,
  FilesRenameContext,
  requireFilesActions,
  requireFilesCreateFileState,
  requireFilesExplorer,
  requireFilesRenameState,
} from "../../context.tsx";
import { FileTable } from "./file-table.tsx";

export function DirectoryContent() {
  const actions = requireFilesActions(useContext(FilesActionsContext));
  const createFile = requireFilesCreateFileState(
    useContext(FilesCreateFileContext),
  );
  const explorer = requireFilesExplorer(useContext(FilesExplorerContext));
  const rename = requireFilesRenameState(useContext(FilesRenameContext));
  const rows = () => explorer().visibleRows();
  const selectedEntry = () => explorer().selectedEntry();
  const selectedPath = () => explorer().selectedPath();
  return (
    <div {...styles.directoryContent()} data-files-directory="">
      <FileTable
        rows={rows()}
        selectedPath={selectedPath()}
        onSelect={actions().selectEntry}
        onOpen={actions().openEntry}
        onOpenInNewTab={actions().openEntryInNewTab}
        onContextMenu={actions().openEntryMenu}
        onFolderContextMenu={actions().openFolderMenu}
        createDraftName={createFile().draftName}
        createError={createFile().error}
        createIsCreating={createFile().isCreating}
        createIsEditing={createFile().isEditing}
        onCreateCancel={createFile().cancelCreate}
        onCreateCommit={createFile().commitCreate}
        onCreateDraftChange={createFile().updateDraftName}
        renameDraftName={rename().draftName}
        renamingPath={rename().entryPath}
        renameError={rename().error}
        renameIsSaving={rename().isRenaming}
        onRenameCancel={rename().cancelRename}
        onRenameCommit={rename().commitRename}
        onRenameDraftChange={rename().updateDraftName}
      />
      <DirectoryFooter
        rowCount={rows().length}
        selectedEntry={selectedEntry()}
      />
    </div>
  );
}
export { EntryPropertiesModal } from "./entry-details.tsx";
interface DirectoryFooterProps {
  rowCount: number;
  selectedEntry?: FsEntry;
}
function DirectoryFooter(props: DirectoryFooterProps) {
  return (
    <div {...styles.explorerFooter()}>
      <span {...styles.footerSelection()}>
        {props.selectedEntry
          ? displayName(props.selectedEntry)
          : "No selection"}
      </span>
      <span>{props.rowCount} items</span>
    </div>
  );
}

namespace styles {
  export const directoryContent = style({
    gridTemplateColumns: "minmax(0,1fr)",
    gridTemplateRows: "minmax(0,1fr) auto",
    display: "grid",
    height: "100%",
    minHeight: "0",
    minWidth: "0",
    width: "100%",
    overflow: "hidden",
    backgroundColor: "transparent",
    paddingBottom: "4px",
  });
  export const explorerFooter = style({
    boxSizing: "border-box",
    selectors: {
      "& span": {
        minWidth: "0",
        overflow: "hidden",
        textOverflow: "ellipsis",
        whiteSpace: "nowrap",
      },
    },
    height: "22px",
    minHeight: "22px",
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    paddingLeft: "7px",
    paddingRight: "7px",
    paddingTop: "5px",
    fontSize: "12px",
    color: theme.textTertiary,
    fontWeight: 560,
    lineHeight: 1,
  });
  export const footerSelection = style({
    color: theme.textTertiary,
  });
}
