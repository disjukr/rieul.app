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
