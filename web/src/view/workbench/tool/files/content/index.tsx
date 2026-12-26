import { useBunja } from "bunja/solid";
import type { FsEntry } from "../../../../../protocol/generated/rpc.ts";
import { workbenchTabBunja } from "../../../../../state/workbench.ts";
import { createMemo, useContext } from "solid-js";

import { FilesExplorerContext, requireFilesExplorer } from "../context.tsx";
import { DirectoryContent } from "./directory/index.tsx";
import { FileViewer } from "./file-viewer/index.tsx";
import { FsEntryContext, FsEntryPathContext } from "./file-viewer/state.tsx";
import { TrashContent } from "./trash/index.tsx";
interface FilesContentProps {
  view: "browser" | "trash";
}
export function FilesContent(props: FilesContentProps) {
  const explorer = requireFilesExplorer(useContext(FilesExplorerContext));
  const tab = useBunja(workbenchTabBunja);
  // A new directory snapshot replaces entry objects. Keep the viewer and
  // its editor model for the same version, and never discard an unsaved draft.
  const openedFile = createMemo((previous: FsEntry | undefined) => {
    const next = explorer().openedFile();
    if (
      previous &&
      next &&
      previous.path === next.path &&
      (tab().dirty() ||
        (previous.kind === next.kind &&
          previous.size === next.size &&
          previous.modifiedAtMs === next.modifiedAtMs &&
          previous.readonly === next.readonly))
    )
      return previous;
    return next;
  });
  return (
    <>
      {props.view === "trash" ? (
        <TrashContent />
      ) : openedFile() ? (
        <FsEntryPathContext value={() => openedFile()?.path}>
          <FsEntryContext value={() => openedFile()}>
            <FileViewer />
          </FsEntryContext>
        </FsEntryPathContext>
      ) : (
        <DirectoryContent />
      )}
    </>
  );
}
