# Windows desktop updates

The MSI-installed Rieul service checks for stable desktop releases on startup
and every six hours. It prepares a newer, verified MSI and schedules installation
when the daemon can drain its clients and background work. A failed check is
retried after 15 minutes.

The Windows tray exposes status, Check for Updates, Install Update, Force Install
Update, and Restart Daemon. An ordinary install or restart waits for active work
to finish. Force Install requires a local confirmation and can interrupt
terminals, commands, agent work, and connected clients. The paired web client can
check or request an ordinary installation through the shared update RPCs.

Updates use the installed LocalSystem service after the initial MSI setup.
The service accepts local control from the installed GUI in the active Windows
session. The GUI checks that the named pipe belongs to the registered Rieul
service. Both peers use bounded typed frames and the protocol accepts fixed
operations without paths or commands.

## Release configuration

Set the Actions variable `RIEUL_WINDOWS_UPDATE_PUBLIC_KEY` to the 32-byte Ed25519
public key in hex. Set the Actions secret `RIEUL_WINDOWS_UPDATE_PRIVATE_KEY`
to the matching Ed25519 private key in PEM format. The release build compiles the
public key into the service and the stable release job signs the exact MSI
version, size, and SHA-256. Release assets are
`rieul-windows-desktop.msi`, `rieul-windows-update.json`, and
`rieul-windows-update.sig`. Unsigned development packages can be installed with
the MSI and can request a service restart through the tray.

The service fetches assets from the project's fixed GitHub release location
over HTTPS and stages files in a protected Program Files directory. It verifies
the detached signature and artifact digest before requesting a drain. The worker
verifies both again after the old service stops, runs Windows Installer, starts
the service, and opens the user helper and tray in the active login. Failures
are reported on the next service start or polling cycle. Windows Installer
handles package rollback and may schedule file cleanup for the next reboot.

For changes to the updater itself, test the exact MSI in a disposable Windows VM
with a separate signing key. Exercise a normal update, an active-work deferral,
a locally confirmed force install, a tampered asset, installer failure, and
reconnection after restart.
