// Processes can map the same DLL or resource and also read it through
// ordinary file handles. Only retain immutable bytes in this viewer after
// a readable-open probe establishes support for revision checks.
type Probe = { size?: number; readRevision?: string };
type Entry = {
  transport: WebTransport;
  revision: string;
  size: number;
  file?: Blob;
};

export function fileSnapshots(
  signal: AbortSignal,
  probe: (transport: WebTransport, path: string) => Promise<Probe | undefined>,
  capacity = 384 * 1024 * 1024,
) {
  const entries = new Map<string, Entry>();
  let used = 0;
  signal.addEventListener(
    "abort",
    () => {
      entries.clear();
      used = 0;
    },
    { once: true },
  );

  function forget(key: string) {
    used -= entries.get(key)?.file?.size ?? 0;
    entries.delete(key);
  }

  function keep(key: string, entry: Entry) {
    forget(key);
    used += entry.file?.size ?? 0;
    entries.set(key, entry);
    while (used > capacity || entries.size > 16)
      forget(entries.keys().next().value!);
  }

  function observe(transport: WebTransport, path: string, info?: Probe) {
    const key = path.toLowerCase();
    const previous = entries.get(key);
    const size = info?.size;
    const revision = info?.readRevision;
    if (
      signal.aborted ||
      !revision ||
      !size ||
      size < 1024 * 1024 ||
      size > capacity
    ) {
      forget(key);
      return;
    }
    if (
      previous?.transport === transport &&
      previous.revision === revision &&
      previous.size === size
    )
      return;
    keep(key, { transport, size, revision });
  }

  // Check both access and identity for every reuse, including each range.
  // A write, rename or a new transport can retire an entry during the RPC.
  async function current(path: string, entry: Entry) {
    const key = path.toLowerCase();
    const info = await probe(entry.transport, path);
    signal.throwIfAborted();
    if (entries.get(key) !== entry) return false;
    if (info?.readRevision === entry.revision && info.size === entry.size)
      return true;
    forget(key);
    return false;
  }

  function find(transport: WebTransport, path: string) {
    const key = path.toLowerCase();
    const entry = entries.get(key);
    if (entry?.transport === transport) return entry;
    if (entry) forget(key);
  }

  return {
    observe,
    forget,
    async read(
      transport: WebTransport,
      path: string,
      download: () => Promise<Blob>,
    ) {
      const entry = find(transport, path);
      if (!entry) return download();
      if (entry.file?.size === entry.size) {
        if (await current(path, entry)) return entry.file;
        return download();
      }
      // The version before and after the download must agree.
      const file = await download();
      if (file.size === entry.size && (await current(path, entry)))
        keep(path.toLowerCase(), { ...entry, file });
      return file;
    },
    async range(
      transport: WebTransport,
      path: string,
      offset: number,
      count: number,
      download: () => Promise<ArrayBuffer | undefined>,
    ) {
      const entry = find(transport, path);
      if (!entry) return download();
      if (entry.file?.size === entry.size) {
        if (!(await current(path, entry))) return download();
        const bytes = await entry.file
          .slice(offset, offset + count)
          .arrayBuffer();
        signal.throwIfAborted();
        return bytes;
      }

      // PE images can first arrive as sequential large ranges. Collect
      // contiguous prefixes only, without reading past the caller's request.
      // Snapshot bytes before Execute transfers (and detaches) the buffer.
      const bytes = await download();
      signal.throwIfAborted();
      const key = path.toLowerCase();
      if (!bytes || !bytes.byteLength || entries.get(key) !== entry)
        return bytes;
      const end = offset + bytes.byteLength;
      if (
        end <= entry.size &&
        (end === entry.size || bytes.byteLength >= 1024 * 1024) &&
        (offset === 0 || entry.file?.size === offset)
      ) {
        const file = new Blob(
          offset && entry.file ? [entry.file, bytes] : [bytes],
        );
        // Only complete, revalidated snapshots are ever served.
        if (end < entry.size || (await current(path, entry)))
          keep(key, { ...entry, file });
      }
      return bytes;
    },
  };
}
