# Daemon icons and photos

[The image RPCs](../schemas/rpc/daemon-images.bdl) let authenticated clients
read, edit and follow the artwork of one machine. An image edit only affects
that daemon’s configuration profile.

## What a client shows

Every daemon ships a small SVG in its binary. Each platform build can choose
its own artwork. The daemon serves a custom SVG or PNG when one exists and
its built-in SVG otherwise. Both use exactly the same read operation.
Clients never parse the OS description or select artwork by platform.

A daemon can also have one photo. The machine list and tabs use the icon.
A visible Daemon overview or appearance editor requests the photo. Without a
photo, the overview shows a compact header. Clearing one image leaves the
other alone. Clearing the icon reveals the built-in artwork of the currently
installed daemon.

The two settings belong to one daemon configuration and survive restarts.
All authorized clients receive the same artwork. Cluster membership, peer
discovery, daemon identity, endpoint and display name are unaffected. Do
not migrate or upload browser-local artwork.

### Automatic colors for built-in icons

The macOS daemon embeds an apple silhouette and the Windows daemon embeds
four square panes. Each built-in SVG has a single-color silhouette on a
transparent background. When `iconIsBuiltIn` is true, the client uses the
image's alpha channel to tint the icon. Custom SVG and PNG icons retain
their original colors.

- Assign a distinct color to each paired machine using a built-in icon in
  this browser. Use the same hue in the machine list, tabs and overview.
  Omit the color picker and stripe. Keep the connection indicator separate.
- Remember assignments by stable local pairing ID across renames, reordering,
  tab closure, disconnections and daemon restarts. Reserve existing colors
  before assigning new ones, regardless of connection order.
- Free the color when a machine switches to custom artwork or is removed.
  On restoring a built-in icon, reuse its previous color if still free.
  Otherwise pick an unused color and leave the other machines alone.
  Only an observed change of icon source changes its color reservation.
- Start with a high-contrast palette and extend it as needed. Keep machine
  names available in tab tooltips and accessible labels. This browser-local
  choice needs no RPC or YAML field.

## Daemon settings and storage

**Daemon → Overview** shows the icon, name and endpoint in a wide header.
The photo fills the header and opens at its original aspect ratio on click.
A machine without a photo has an **Add photo** button. The Daemon version row
keeps the update controls and confirmation.

**Edit** and the machine menu’s **Edit appearance** open the same editor.
The editor stages name, icon and photo changes locally. Cancel discards
previews. Save writes the changed icon, photo and name in that order. Each
operation commits independently. A later failure leaves earlier changes in
place and tells the user which fields were saved. Undo discards an individual
image draft, including one that conflicts with a newer remote revision.

### Display name

The optional top-level `name` in `rieul.yaml` is the shared display name.

```yaml
name: Studio Mac
listenAddr: 0.0.0.0:9012
```

The existing `SetDaemonName` and authenticated `DaemonInfo.daemonName` carry
the name. The editor refreshes daemon info after saving. Other clients learn
the new name when they next fetch daemon info. A browser alias stays local.

[Configuration edits](../../daemon/core/src/config/appearance.rs) trim the
name and limit it to 80 characters without control characters. Clearing it
removes the key and restores the hostname fallback. The daemon edits only
the selected key, checks for intervening changes and atomically replaces
the file. It preserves unrelated keys and comments. On startup it imports
a valid legacy `rieul.yaml.name` once and retires that file. An existing
YAML name takes precedence, even when explicitly blank.

### Images

Store user uploads in `daemon-images.sqlite3` beside the configuration. One row
per configuration profile and kind holds the format, revision and image
bytes as a BLOB. There are at most two rows per profile. There are no
image paths or encoded images in YAML. The built-in SVG stays in the
daemon binary.

- Use the existing `profile_id_for_config_path` to isolate profiles sharing
  a database directory. The key is path-derived. A deliberate move to a
  different configuration path requires rebinding the data. Backing up
  only the YAML does not back up images. Use a consistent SQLite backup
  when moving the database.
- The [image table](../../daemon/host/src/daemon_images/schema.sql) uses
  an independent schema. An older binary ignores this database on rollback.
  Edits leave the scheduler and agent database and its schema unchanged.
  Profiles without uploads start with the built-in icon and no photo.
- Compare the revision and upsert or delete the selected row in one
  transaction. Publish the resulting snapshot in commit order. A change
  requires neither a daemon restart nor a connection reload.
- Compute the revision from the kind, format, source (built-in or custom)
  and final served bytes. A digest of these unambiguous fields allows the
  same content from the same source to reuse its revision.
- Treat a malformed stored override as unavailable. Keep the daemon usable,
  report the problem locally and serve the fallback until corrected.
  A transient database error must not erase an override or report a
  successful replacement.

## Authenticated procedures

Use one metadata subscription per authenticated machine, shared by its
tabs. The existing `GetDaemonInfo` advertises supported procedures. It carries
no image state or bytes. All three operations require the same authenticated
access as `SetDaemonName`.

| ID  | Procedure                  | Result                                      |
| --- | -------------------------- | ------------------------------------------- |
| 137 | `SubscribeDaemonImageInfo` | Stream of full icon and photo metadata      |
| 138 | `GetDaemonImage`           | Current bytes for a kind and revision       |
| 139 | `SetDaemonImage`           | Acknowledgement after replacing or clearing |

## Read and write rules

- **Subscribe** sends a complete current snapshot immediately and another
  after each committed change. Slow subscribers may skip intermediate
  snapshots. Absence of `photoRevision` in a snapshot means no photo.
  Reconnecting starts with a fresh snapshot. Stream loss affects only this
  subscription. Machine readiness and other tools never wait for it.
- **Revisions** are opaque, nonempty strings of at most 128 UTF-8 bytes.
  Compare them for equality only, within the same daemon and image kind.
  They stay valid across ordinary reconnects and restarts. A change in
  served bytes or icon source changes the corresponding revision, including
  a built-in artwork update while the default is active. A hidden built-in
  update leaves a custom icon's revision alone.
- **Get** returns the exact bytes for the requested current revision.
  A replaced or removed revision yields `Conflict`. No historical images
  are served. Discard a late response if its machine, session, kind or
  revision no longer matches. Fetch only what the current snapshot and
  visible views still need.
- **Set** compares `expectedRevision` with the selected kind atomically
  at commit. Omission means “expect no image”, valid only for an absent
  photo. Icons always require a revision. Different kinds never conflict.
  A stale expectation yields `Conflict` and leaves the current image intact.
  A matching clear of an already built-in icon or absent photo is a no-op.
  Only an explicit `Clear` removes an upload. Reject `Unspecified` on both
  reads and writes. The generated decoders default an omitted kind to the
  first enum item and an omitted change to an empty replacement. Empty
  tokens and empty replacements are invalid.
- **Commit** validates and stores the replacement before acknowledging or
  publishing it. Failures before the atomic change preserve the previous
  bytes and revision. The subscription is authoritative even if the notification
  arrives before the unary acknowledgement. On a lost acknowledgement,
  resubscribe and inspect the current state without replaying the mutation.
- **Cache** the active revisions in memory per authenticated machine and
  kind. Share in-flight reads. Keep the last icon during transient loss.
  Discard obsolete bytes on replacement or clear, and purge private images
  on unpair, revoked access, machine removal or identity change. Use a neutral
  placeholder until an icon is available.

## Image limits

| Kind             | RPC payload for both upload and download                         | Encoded size |
| ---------------- | ---------------------------------------------------------------- | ------------ |
| Icon (preferred) | Static UTF-8 SVG with a finite, positive viewBox                 | Up to 64 KiB |
| Icon (raster)    | Static square PNG up to 128 × 128 px, alpha allowed              | Up to 96 KiB |
| Photo            | Single JPEG, longest edge at most 1600 px, original aspect ratio | Up to 1 MiB  |

Keep SVG as vectors throughout storage and delivery. Parse a bounded static
subset and serialize a fresh SVG from allowed geometry, transforms, fills,
strokes and local gradients. Limit nesting, node count and path complexity.
Reject scripts, event handlers, animation, DTDs, external entities, embedded
documents or images, external references and external styles. Do not fetch
resources while parsing. The web client displays the result as an image
via a Blob URL and never inserts uploaded markup into the page.

The client applies raster orientation and preserves aspect ratio. It centers
a PNG icon in a transparent square. It accepts JPEG, PNG and WebP photos,
shrinks the long edge if needed and encodes them as JPEG. The RPCs carry raw
CBOR byte strings. The daemon bounds input, checks the actual format
against both the union tag and the requested kind, checks dimensions before
full decode, validates the image and strips metadata including GPS before
storing it. Apply the same bounds to the stored result. Never accept a remote
URL or native path. Use `Invalid` for malformed or wrong-format images,
`TooLarge` for size limits and `Failed` for storage failures.
Authentication failures use the existing wire error path.

## Acceptance examples

| Scenario                                | Expected behavior                                                                                |
| --------------------------------------- | ------------------------------------------------------------------------------------------------ |
| New daemon with no uploads              | First snapshot has a built-in icon revision and no photo. The list reads only the icon.          |
| Two machines have the same default icon | Each retains a distinct color across the list and tabs, including after reconnecting.            |
| A previous color is already taken       | Restoring the default icon picks a free color without changing any other machine.                |
| Two tabs open the same overview         | Both use the same subscription and a single photo read per revision.                             |
| Another client changes the photo        | The list downloads nothing. A visible overview reads only the new photo.                         |
| Two clients replace the same icon       | Only the first matching write commits. The second client sees a conflict and the new snapshot.   |
| Icon reset after a daemon update        | The current binary's artwork appears. The photo stays unchanged.                                 |
| SVG replaced with PNG and then reset    | Restart after either change serves the correct format. No previous override can reappear.        |
| SVG with an external resource or script | Reject the replacement. Keep serving the previous image and revision.                            |
| Two configurations in one directory     | Changing one profile's icon leaves the other profile’s icon and both YAML files untouched.       |
| Missing target or empty image bytes     | The request cannot change or remove either image.                                                |
| Connection drops during a photo upload  | Reconnect observes the old or new complete photo. No partial content or automatic second upload. |
| One of two machines disconnects         | The other machine retains its subscription and cached artwork.                                   |
| Unauthenticated client                  | Public daemon info reveals no image state. All three image operations are denied.                |
