import { useBunja } from "bunja/solid";
import { rpcSessionBunja } from "../../../state/rpc-session.ts";
import { workbenchTabBunja } from "../../../state/workbench.ts";
import { ExecuteViewer } from "./files/content/file-viewer/impl/execute/index.tsx";

export default function ExecuteTool(props: {
  path: string;
  args?: readonly string[];
  cwd?: string;
  packageFullName?: string;
  packageSearchPaths?: readonly string[];
}) {
  const session = useBunja(rpcSessionBunja);
  const tab = useBunja(workbenchTabBunja);
  const name = () => props.path.split(/[\\/]/).at(-1) || "app.exe";
  return (
    <ExecuteViewer
      focused={tab().focused()}
      path={props.path}
      name={name()}
      args={props.args}
      cwd={props.cwd}
      packageFullName={props.packageFullName}
      packageSearchPaths={props.packageSearchPaths}
      transport={session().webTransport}
    />
  );
}
