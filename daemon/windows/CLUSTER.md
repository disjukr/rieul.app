# Windows cluster enrollment

Windows uses the same opt-in cluster RPCs, signed history and peer authentication
as macOS. Pair with both machines and use **Join cluster** from the Windows
daemon's cluster panel, selecting the existing cluster. Starting or upgrading
the Windows service does not generate a cluster identity or enroll the machine.

The LocalSystem service keeps its cluster database below the Windows system
profile in a per-daemon-profile directory. An interactive development daemon
uses a separate directory alongside its configuration. Both create that
directory with a protected, inheritable DACL before SQLite can create the
database or journals; only SYSTEM, built-in Administrators and (for an
interactive daemon) the running account are granted access. Unsafe existing
storage is rejected, not rewritten or silently adopted. Do not copy the
database between hosts: it includes the node's private key.

Verify with the installed service before production admission: an ordinary
interactive token must not be able to read or replace the database or its
sidecars, and LocalSystem must repeatedly reopen the same public identity.
Then verify that the Windows member and current primary report the same
signed head and that the paired browser can reach both machines.
