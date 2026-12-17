import { getWindowsApiSetSchema } from "../../../../../../../../protocol/generated/client.ts";
import {
  ProcId,
  type DaemonInfo,
} from "../../../../../../../../protocol/generated/rpc.ts";
import { peMachineAmd64, peMachineI386 } from "./read-executable.ts";

const schemas = new WeakMap<WebTransport, Promise<Uint8Array | undefined>>();
const schemaWaitMs = 2_500;

export async function daemonApiSetSchema(
  transport: WebTransport,
  info: DaemonInfo | undefined,
  machine: number,
): Promise<Uint8Array | undefined> {
  // The Windows-only RPC is the capability signal. DaemonInfo.os is a
  // display string (for example, "Windows 11 Pro ..."), not a platform ID.
  if (
    (machine !== peMachineAmd64 && machine !== peMachineI386) ||
    !info?.supportedProcIds.includes(ProcId.GetWindowsApiSetSchema)
  )
    return undefined;

  let pending = schemas.get(transport);
  if (!pending) {
    // Share the RPC among launches on this connection, not across machines or
    // authentication lifetimes. A closed tab must not cancel its siblings.
    pending = getWindowsApiSetSchema(transport).then(
      ({ schema }) => {
        if (hasV6SchemaHeader(schema)) return schema;
        schemas.delete(transport);
        return undefined;
      },
      () => {
        schemas.delete(transport);
        return undefined;
      },
    );
    schemas.set(transport, pending);
  }

  // This optional probe must not indefinitely delay the app. Leave one slow
  // request in flight so more launches cannot pile up on the same connection.
  let cancelTimeout: (() => void) | undefined;
  try {
    return await Promise.race([
      pending,
      new Promise<undefined>((resolve) => {
        const timer = setTimeout(resolve, schemaWaitMs);
        cancelTimeout = () => clearTimeout(timer);
      }),
    ]);
  } finally {
    cancelTimeout?.();
  }
}

function hasV6SchemaHeader(schema: Uint8Array): boolean {
  if (schema.byteLength < 28) return false;
  const header = new DataView(schema.buffer, schema.byteOffset, 28);
  // Execute performs full structural validation before it uses the table.
  return (
    header.getUint32(0, true) === 6 &&
    header.getUint32(4, true) === schema.byteLength &&
    header.getUint32(12, true) > 0
  );
}
