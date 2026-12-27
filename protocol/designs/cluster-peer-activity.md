# Cluster peer activity

SubscribeClusterPeerActivity (140) uses the authenticated WebTransport RPC
endpoint. A client supplies the current cluster ID. Only a current cluster
client or an active local pairing can subscribe. Detached clients cannot
subscribe. The server stops delivery when authorization or membership ends.

The initial snapshot lists recent verified contacts with other current members.
Subsequent observations may be coalesced. Sequence numbers increase within the
observing daemon process. They are not journal positions. Compare them only for
the same observer instance, cluster and admission. Age is measured in milliseconds
on the observer's monotonic clock. A missing entry makes no claim about downtime.

Activity is a hint for scheduling a direct connection. It never supplies an
endpoint, authorizes a session, indicates browser reachability, or triggers
command replay. Consumers keep their independent retry timers on stream loss
or when no connected member advertises this RPC. Neither subscription nor
publication initiates probes, opens a listener or writes cluster history.

## Recovery policy

The daemon coalesces verified contacts for the same admission within one
second. It omits observations older than 60 seconds and filters against current
membership on every delivery. The client subscribes only while a cluster member
is recovering. It prefers the connected primary and falls back to a connected
replica advertising the procedure. Rejection disqualifies that observer for its
current session. A silent stream is normal.

A contact must be at most ten seconds old and no older than the outage. The
first qualifying observation can advance a pending retry. A second acceleration
requires both a gap of at least eight seconds between contacts and thirty
seconds since the previous acceleration for that target. This prevents ordinary
two-second history sync from driving a retry loop when the browser alone has
lost connectivity. Receipt during an active handshake never replaces it.

Automatic retry delays are sampled from half to all of the following values
in seconds, repeating the final step.

| Use | Delay ceilings |
| --- | --- |
| Selected tab in any pane or expected update restart | 0.5, 1, 3, 10, 30 |
| Other open tab | 1, 3, 10, 30, 60 |
| No open tab | 3, 10, 30, 60, 180 |

Queued starts are spaced 150 ms apart, independent of handshake completion.
A new hint takes precedence over expected restarts, then visible, background
and unused machines. Waiting one second offsets one priority level. Explicit
retry skips the queue. Disconnect and credential rejection cancel pending work.
