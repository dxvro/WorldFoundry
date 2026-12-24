# WorldFoundry: Configuration, network and security

> **WorldFoundry is not an official product of any game publisher.** The disclaimer of each game is in [TRADEMARKS.md](../TRADEMARKS.md).
> NOT AN OFFICIAL MINECRAFT PRODUCT. NOT APPROVED BY OR ASSOCIATED WITH MOJANG OR MICROSOFT.

> **Security notice:** The API can start processes and run console commands. There is always a sign-in: the first start without `AUTH_TOKEN` creates a password (see [Password](#web-interface-password)). Even so, run it only in trusted networks and never expose it to the internet.

**Contents**

- [Configuration](#configuration)
  - [World import and disk space](#world-import-and-disk-space)
  - [Backups on another disk](#backups-on-another-disk)
  - [Checking backups](#checking-backups)
  - [Backup copies (NAS or cloud)](#backup-copies-nas-or-cloud)
  - [Running without the project folder](#running-without-the-project-folder)
- [Access on the home network](#access-on-the-home-network)
- [Ports and network](#ports-and-network)
- [Web interface password](#web-interface-password)
- [Guest access](#guest-access)
- [Accounts for friends](#accounts-for-friends)
  - [Invitation links](#invitation-links)
- [Access from outside the home network](#access-from-outside-the-home-network)
- [Friends outside the home network](#friends-outside-the-home-network)
- [Discord bot](#discord-bot)
- [HTTPS with a reverse proxy](#https-with-a-reverse-proxy)
- [Security](#security)
- [Memory and CPU limits per server](#memory-and-cpu-limits-per-server)
- [Isolating game servers](#isolating-game-servers)

Installation steps are in [INSTALL.md](INSTALL.md) (its section 8 lists the same variables for the installed packages), the interface is described in [USAGE.md](USAGE.md).

## Configuration

Optional, through environment variables or a configuration file (template: `.env.example`). Real environment variables take precedence over the file. The file is called `.env` in the project root by default and can be placed anywhere with the environment variable `CONFIG_FILE`. If you name `CONFIG_FILE`, the file must exist (otherwise start aborts with a message), and relative paths in the file then apply relative to it; without `CONFIG_FILE`, a missing file is normal.

| Variable               | Default                          | Meaning                                                                                   |
| ---------------------- | -------------------------------- | ----------------------------------------------------------------------------------------- |
| `HOST`                 | `0.0.0.0`                        | Address the server binds to. A setting under **System > Network & access** takes precedence (see [Access on the home network](#access-on-the-home-network)) |
| `PORT`                 | `3000`                           | HTTP port, can also be changed in the web interface                                       |
| `CONFIG_FILE`          | `<project>/.env`                 | Path of the configuration file (only as a real environment variable, not inside the file itself) |
| `DATA_DIR`             | `<project>/data`                 | Database, Java runtimes (`runtimes/`) and backups (`backups/`)                            |
| `SERVERS_DIR`          | `<project>/servers`              | Folder of the game server instances (`<SERVERS_DIR>/<server ID>/`)                        |
| `BACKUP_DIR`           | `<DATA_DIR>/backups`             | Folder of the world backups, for example a second disk or a mounted NAS share (`<BACKUP_DIR>/<server ID>/`). Existing backups are not moved: move the folder yourself while WorldFoundry is stopped. |
| `LOG_LEVEL`            | `info`                           | `fatal`, `error`, `warn`, `info`, `debug`, `trace`, `silent`                              |
| `MODRINTH_USER_AGENT`  | `WorldFoundry/<version>`        | User agent for Modrinth and loader requests (do not enter personal data)                  |
| `AUTH_TOKEN`           | (empty = a password is created)  | Access token, at least 8 characters, better 16 or more (the log warns otherwise). Enables the login for the whole API. At the same time the first password of the web interface and the machine access (`Authorization: Bearer`) for scripts and the update service, see [Password](#web-interface-password) |
| `RCLONE_PATH`          | (empty = `rclone` from `PATH`)   | The rclone program for [backup copies](#backup-copies-nas-or-cloud) to cloud storage. The remotes come from rclone's configuration of the account WorldFoundry runs under |
| `TAILSCALE_PATH`       | (empty = `tailscale` from `PATH`) | The tailscale program for [connecting friends](#friends-outside-the-home-network). On Windows the folder of its installer is searched as well |
| `STEAMCMD_PATH`        | (empty = download into data)     | Existing SteamCMD for the games that are installed from Steam. Without it SteamCMD is downloaded from Valve into `<DATA_DIR>/steamcmd` |
| `ALLOWED_ORIGINS`      | (empty)                          | Comma-separated additional origins (the Vite dev proxy needs no entry)                    |
| `TRUST_PROXY`          | (empty)                          | Comma-separated addresses of reverse proxies (IPs, CIDR ranges, or `loopback`) whose `X-Forwarded-For` and `X-Forwarded-Proto` are believed; see [HTTPS](#https-with-a-reverse-proxy) |
| `HSTS`                 | `false`                          | `true` tells browsers that came over HTTPS to use only HTTPS for this host name, on **every** port, for 180 days; read [HTTPS](#https-with-a-reverse-proxy) first |
| `ALLOWED_HOSTS`        | (empty)                          | Comma-separated additional host names without port, e.g. `craft.example.lan` (see [Security](#security)). More can be added in the web interface |
| `FRONTEND_DIR`         | `<code>/../frontend/dist`        | Folder with the built web interface                                                       |
| `JAVA_AUTO_INSTALL`    | `true`                           | Install a missing Java version automatically (`true`/`false`, also `1`/`0`, `yes`/`no`, `on`/`off`)  |
| `MOD_BACKUP_KEEP`      | `3`                              | Backups per mod in `mods_backup/` or `plugins_backup/` that remain after updates (1 to 100) |
| `MOD_UPDATE_CHECK_HOURS` | `6`                            | Hours between two automatic searches for mod updates (0 to 168; `0`: only after a server start) |
| `RESOURCE_LIMITS`      | `true`                           | Memory and CPU limits per server (Linux, see below; `false` switches them off)            |
| `UPDATE_CHECK`         | `true`                           | Look for new releases (`false` switches off checking and updating completely, see [Updates](UPDATES.md)) |
| `UPDATE_REPO`          | `dxvro/WorldFoundry`            | GitHub repository (`owner/name`) whose releases are checked                               |
| `UPDATE_CHANNEL`       | `stable`                         | `stable` or `prerelease` (then also pre-release versions such as `1.0.0-rc.1`)            |
| `UPDATE_COUNTDOWN_SECONDS` | `60`                         | Countdown before the servers are stopped for an update (0 to 600)                         |
| `IMPORT_MAX_MB`        | `262144`                         | Largest archive file allowed for a world import, in MB (16 to 1048576; the default is 256 GB); unpacked, at most four times that is allowed. The real limit is the free disk space: an import needs room for the upload, the unpacked world and, when replacing a world, the safety backup (see [World import and disk space](#world-import-and-disk-space)) |
| `STOP_TIMEOUT_SECONDS` | `120`                            | Wait time after `stop` before a server is killed (5 to 3600); do not choose it too tight for large worlds, otherwise data can be lost while saving |

Development only (Vite): `FRONTEND_PORT` (default 5173), `FRONTEND_HOST` (default `localhost`) and `BACKEND_PORT` (default `PORT`, otherwise 3000). See [DEVELOPMENT.md](DEVELOPMENT.md).

The folders `data/` and `servers/` are created at start and are not part of the repository.

### World import and disk space

A world of 50 GB or more can be imported, exported and backed up. The default `IMPORT_MAX_MB` of 262144 (256 GB) only keeps absurd uploads out. What really limits an import is the free disk space and the time. The space is checked before anything large is written, and the error `DISK_FULL` names the amount needed and the amount free:

- **Upload:** needs about twice the archive size in the `tmp` folder of the data directory (the archive and, for a while, the unpacked world next to it). The check uses the size the browser announces, so a disk that is too small is reported before the first byte arrives.
- **Unpacking:** for a ZIP the exact unpacked size is read from the archive first and checked against the free space (plus 128 MB). For a `.tar.gz` the size inside is unknown; at least twice the archive size is checked, and a disk that fills up during unpacking is still reported as `DISK_FULL`. The unpacked size may be at most four times `IMPORT_MAX_MB`, and a ZIP that unpacks to more than 200 times its own size is refused as a zip bomb. Archives and entries above 4 GiB are supported (ZIP64; tar sizes above 8 GiB).
- **Replacing a world:** needs room for the safety backup of the old world (Minecraft region files hardly compress, so assume about 90 percent of its size) and, if the server folder is on another drive than the data directory, a full copy of the new world. A 50 GB world can therefore need roughly three times its size (150 GB) on one drive: the staged new world, the old world until the swap, and the safety backup.
- **Export and backup:** are written to a temporary file first; about 90 percent of the world size must be free.
- **Checking a backup:** needs room for the unpacked world plus 64 MB in the `tmp` folder of the data directory, and gives it back afterwards. Without that room the check is not made.
- **Time:** the upload is a single request without a time limit. At 100 Mbit/s a 50 GB archive takes about 70 to 80 minutes, at 1 Gbit/s about 7 to 9 minutes, plus a few minutes for unpacking (the speed of the disk decides). Keep the browser tab open until the check has finished. A backup or export of 50 GB takes a quarter of an hour or more because of the compression.

### Backups on another disk

`BACKUP_DIR` puts the world backups on another drive, which protects them from a failure of the main disk. The folder must be writable by the account WorldFoundry runs under. With the Linux service, which may only write to its own folders, allow it once:

```sh
sudo systemctl edit worldfoundry
# add:
# [Service]
# ReadWritePaths=/mnt/backup/worldfoundry
sudo systemctl restart worldfoundry
```

The free space shown on the backups page is the free space of that folder. Existing backups are not moved automatically: stop WorldFoundry, move the contents of the old folder (`<DATA_DIR>/backups`) to the new one, then start it again.

### Checking backups

After every scheduled backup, WorldFoundry unpacks it once into a folder of its own and looks whether it could be restored, so that a broken backup is noticed before it is needed. The switch is **System > Backups and notifications > Check scheduled backups** (on by default, for all servers). Any backup can also be checked with **Check** on the Backups page of the server. The backup and the world of the server are not changed, and one check runs at a time, after all backups and restores.

A backup is only called broken when the archive itself is at fault; if there is no room for the check, it says so instead. A broken backup is reported as a notification (which can be switched off per target), and among the automatic backups the broken ones are deleted first. While scheduled backups are checked, the newest automatic backup that was found fine also stays until a newer one is fine; for that time there can be one more than the number to keep. Only when the disk has no room for the next backup is it deleted before that, as the last one. What exactly is checked: [API.md](API.md#world-backups).

### Backup copies (NAS or cloud)

**System > Backups and notifications > Backup copies** copies every finished backup to a second place, so a failed disk or a stolen computer does not take the backups with it:

- **A folder**: a second disk or a mounted NAS share, for example `/mnt/nas/worldfoundry` or `\\nas\worldfoundry` (mapped to a drive letter or as a UNC path) on Windows. The folder must exist. When it is set up, WorldFoundry writes a marker file (`.worldfoundry-backups`) into it and copies only while the marker is there: a share that is not mounted leaves an empty mount point, and nothing is written onto the local disk below it. On Linux allow the folder for the service like `BACKUP_DIR` above (`ReadWritePaths=`).
- **rclone**: any storage [rclone](https://rclone.org/) knows (S3, Backblaze B2, Google Drive, SFTP, a WebDAV NAS, …). Set the remote up once with `rclone config` as the account WorldFoundry runs under (Linux service: `sudo -u worldfoundry rclone config`), then enter `remote:folder`.

Copies are made one after the other in the background right after each backup; a failed copy is shown at the backup and is tried again with **Copy missing backups** or at the next start. In the target every server has a folder named after its ID, and only the newest *n* copies there are kept (files WorldFoundry did not write are never touched). Deleting a backup or a server in WorldFoundry does not delete its copies. A small file `.worldfoundry-servers.json` in the target notes the name and game of every server, so the copies can be told apart later.

**Bringing a copy back:** open the Backups page of the server and choose **From the backup target**, or **Browse copies** under System > Backups and notifications for all servers, including deleted ones. WorldFoundry downloads the archive, checks it like a restore does and adds it to the backups of the server; from there it is restored as usual, with a safety backup first. The copies of a deleted server go into another server of the same game. A backup brought back counts as a manual one, so the schedule does not delete it again. After the loss of a computer: install WorldFoundry, create a server of the same game, set up the same backup target (copies already there stay, only each server's newest *n* are kept) and bring the copies back.

Copies of the database are listed there as well. Bringing one back only puts the file into `<BACKUP_DIR>/_worldfoundry/` as `fetched-worldfoundry-….db`; the database in use stays as it is until you replace it with the steps below.

The database of WorldFoundry itself (servers, settings, accounts, activity) is saved once a day as a consistent SQLite copy into `<BACKUP_DIR>/_worldfoundry/` (the last 7 days) and, when enabled, also to the target into `_worldfoundry/`. Before the copy is kept or uploaded, game passwords stored in the server settings (join, admin, RCON and Telnet passwords) are encrypted inside the copy while the live database stays unchanged. To go back to such a copy: stop WorldFoundry, replace `<DATA_DIR>/worldfoundry.db` with the copy (and delete `worldfoundry.db-wal` and `worldfoundry.db-shm` next to it), keep the same `<DATA_DIR>/secret.key` in place, and start WorldFoundry again — it decrypts the game passwords at start-up before any server starts.

Secrets in the database (the CurseForge API key, the webhook address of the notifications, the token of the Discord bot, the key of two-step login, and the game passwords inside the daily database copies) are encrypted with the key file `<DATA_DIR>/secret.key`, which WorldFoundry creates on first use (readable only by the service account). It is deliberately **not** part of the database copies, so a copy on a NAS or in the cloud holds no usable secret. Keep your own copy of `secret.key` in a safe place if you want to go back to a copy on another computer or after a disk loss; without the same `secret.key`, the CurseForge key, the webhook address, the token of the Discord bot and any game passwords have to be set again (WorldFoundry logs a warning for each affected server and still starts, using a derived stand-in password until new settings are saved or the original `secret.key` is put back), and two-step login stays on with no code fitting until `worldfoundry reset-password` switches it off.

### Running without the project folder

The application does not require a repository. Migrations (`drizzle/`) live in the code folder and are found relative to it, and the web interface by default as `<backend>/../frontend/dist`, both independent of the working directory. If the code does not run from a checkout (`<project>/packages/backend`), data and servers are by default stored in a user folder (Windows `%LOCALAPPDATA%\WorldFoundry`, macOS `~/Library/Application Support/WorldFoundry`, Linux `$XDG_DATA_HOME/worldfoundry` or `~/.local/share/worldfoundry`). `DATA_DIR`, `SERVERS_DIR`, `FRONTEND_DIR` and `CONFIG_FILE` each override that completely; a `.env` in the project is not needed. At start, the log states which configuration file and which folders are used. The ready-made installation packages (Windows service, Linux systemd) use exactly this mechanism with `CONFIG_FILE`; see [INSTALL.md](INSTALL.md).

## Access on the home network

At start, WorldFoundry names the addresses in the log, for example:

```
Web interface available at: http://192.168.178.20:3000 (Host name: http://MYPC:3000; VPN/virtual: http://172.28.16.1:3000 [vEthernet (WSL (Hyper-V firewall))])
```


The same addresses are shown under **System > Network & access**, at the end of the installation (Windows installer, `install.sh`), in `credentials.txt` (credentials file) and in `GET /api/health` (`lanUrls`, only when logged in). Only IPv4 addresses of real network adapters are shown, private ranges (192.168/16, 10/8, 172.16/12) first, without loopback and without link-local addresses (169.254/16). Adapters of WSL, Hyper-V, Docker, VirtualBox, VMware, Tailscale, ZeroTier, WireGuard and other VPNs appear separately as "VPN/virtual", so that the address for the devices on the home network comes first. If WorldFoundry binds to a single address, only that one is named; for `127.0.0.1`, only "this computer".

**Settings in the web interface** (System > Network & access, stored in the database, taking precedence over `HOST`, `PORT` and `ALLOWED_HOSTS` of the configuration file, which remains as a fallback):

| Setting | Meaning |
| --- | --- |
| Listen on | all network adapters (`0.0.0.0`), one of the detected addresses of this computer, or `127.0.0.1` (this computer only). An address that does not belong to the computer is rejected. |
| Web port | 1 to 65535; must be free (a real bind test like when starting a game server) and must not belong to a game server. The port WorldFoundry is currently listening on does not count as occupied. |
| Other allowed host names | e.g. `minecraft.fritz.box`; extends the host check (see [Security](#security)) in addition to `ALLOWED_HOSTS`. |
| Public address (optional) | optional, shown to everyone as the address (`minecraft.fritz.box:3000` or a full `http://` address); its host name is allowed automatically. |

Changes apply only after a restart. **Restart now** first shows the new address, stops all running game servers with the normal stop logic (the world is saved), remembers which ones were running, ends WorldFoundry with exit code 75 and starts the servers again after the restart. The browser switches to the new address by itself as soon as it answers. Who starts WorldFoundry again afterwards?

| Installation | Restart after exit code 75 |
| --- | --- |
| Linux (systemd) | automatic: `Restart=on-failure` (and `RestartForceExitStatus=75`), after about 5 seconds |
| Windows service (WinSW) | automatic: recovery action "Restart" (`onfailure`), after 10 to 60 seconds |
| Portable ZIP | `start-portable.cmd` restarts itself on code 75 |
| Source (`npm start`, `npm run dev`) | start again by hand; the interface points this out |

**Safety net against lock-out:** If the saved address does not exist at start (adapter disconnected, address changed by the router), WorldFoundry listens on `0.0.0.0` instead, writes a warning to the log and shows it as a notice on the system page. If the saved port is in use, WorldFoundry takes the port from the configuration file. Only if that one is also in use does start abort with the usual message. The address actually used is stored in `<DATA_DIR>/network.json`; the installer and the update service check there whether the application answers.

**Fixed address:** So that the computer's IP address does not change, assign a fixed address in the router (DHCP reservation). FRITZ!Box: **Home Network > Network**, edit the device in the list and enable **"Always assign this network device the same IPv4 address"**. Alternatively, use a name such as `minecraft.fritz.box` in the router and enter it in the interface under "Other allowed host names".

**Firewall:** If other devices cannot reach the page, the firewall is probably blocking the web port. On Windows (administrator PowerShell, adjust the port if needed):

```
New-NetFirewallRule -DisplayName "WorldFoundry" -Direction Inbound -Protocol TCP -LocalPort 3000 -Action Allow -Profile Private
```

On Linux with ufw `sudo ufw allow 3000/tcp`, with firewalld `sudo firewall-cmd --permanent --add-port=3000/tcp && sudo firewall-cmd --reload`. If the web port is changed in the interface, the rule must be created for the new port; the rule of the Windows installer ("WorldFoundry - Web") is aligned to the current port by the installer on a repeated run (also during an update). For the game servers themselves, their own ports must also be opened (Minecraft 25565 TCP; the ports of the other games are shown on the server page).

If the port is already in use at start (and no fallback is possible), start aborts with a message. In that case change `PORT` in the `.env`.

## Ports and network

| Port                      | Purpose                                         | Who must reach it                 |
| ------------------------- | ----------------------------------------------- | --------------------------------- |
| TCP 3000 (`PORT`)         | Web interface and API                           | Devices on the LAN that should manage servers |
| TCP 25565 (per server)    | Minecraft server; further servers need further ports (default of the installation: 25565-25575) | Players |
| Ports of the other games  | See the table in [INSTALL.md](INSTALL.md#12-network-and-ports); each server page shows its own | Players |

- **LAN access:** By default WorldFoundry listens on `0.0.0.0` and is therefore reachable in the whole network as soon as the firewall allows the port. The address is `http://<computer name>:3000` or `http://<IP address>:3000`; at start the reachable addresses are named in the log. If the interface should be reachable under a name of your own, enter the name in `ALLOWED_HOSTS` of the configuration file (see [Security](#security)). Local only: `HOST=127.0.0.1` (or "This computer only" in the web interface). Details and settings: [Access on the home network](#access-on-the-home-network).
- **VM:** The VM needs a network bridge (bridged) or port forwards of the hypervisor for TCP 3000 and the ports of the game servers; in the default "NAT" mode it cannot be reached from outside.
- **Players from the internet:** Forward only the ports of the game servers (e.g. TCP 25565 for Minecraft) on the router to the computer, never those for RCON, telnet, a REST API or the console of Astroneer. **Never expose the web port 3000 to the internet:** the interface is unencrypted (HTTP) and can start programs. Anyone who wants to use it from outside should use a VPN.
- The login by token or password is the only protective layer, so do not pass it on. If you suspect it has leaked, change the password (System > Password), change the token in the configuration file (at least 8 characters) and restart the service.

## Web interface password

`AUTH_TOKEN` enables a login. The token from the configuration (generated randomly by the installer) is the **first password**. Under **System > Password** you can set your own (at least 10 characters, strength indicator):

- **Stored** is only a scrypt hash (N=2^15, r=8, p=1, random salt per password, compared with `timingSafeEqual`) in the database (`app_settings`), never the password itself.
- **Applies to the login in the browser.** Once a password is set, only it opens the web interface, no longer the token.
- **The token (`AUTH_TOKEN`) remains the machine access** for scripts and the API (`Authorization: Bearer <token>`), also for the update service (health check) and the CI tests. A password change does not touch it; it changes only in the configuration file. The password itself is not a bearer token.
- **Changing** requires the current password (before the first change, the token); wrong entries count like wrong logins (5 in 5 minutes, then `429`, per IP address), and from the internet at most 30 in 15 minutes from all addresses together (see [Security](#security)). Afterwards **all other sessions are invalid** (the session value follows the password) and open WebSockets are disconnected; the browser that made the change gets a new cookie and stays logged in.
- **Without `AUTH_TOKEN` and without a password**, the first start creates a random password. It is printed once on the console (not into the log) and written to `initial-password.txt` in the data folder, readable only by the owner of that folder. Sign in with it and set your own under **System > Password**; the file is deleted as soon as another password is set.
- **Forgotten?** Only on the computer itself, never over the network: Linux `sudo worldfoundry reset-password`, Windows Start menu **Reset Password** (asks for administrator rights), in general `node app/backend/dist/cli.js reset-password` with the rights of the service. The command writes a new random password to the database and displays it (`--password-stdin` reads your own from standard input). The running service does not need to be stopped for this: it re-reads the hash at every login and at least once per second, so all old sessions end immediately.

## Guest access

Friends can get a second password under **System > Friends > Guest access** (or an account of their own, see [Accounts for friends](#accounts-for-friends)). Someone who signs in with it sees only a list of the servers with their state, the number of players and the address, and can start, stop and restart them. Every other part of the API answers `403 GUEST_FORBIDDEN`: no settings, files, console, backups, mods or passwords. Guest access needs a login of the owner (a token or a password); a new guest password signs out every guest, and **Turn guest access off** makes the guest password stop working. To reach WorldFoundry from outside the home network, see [Friends outside the home network](#friends-outside-the-home-network).

## Accounts for friends

Instead of one shared guest password, every friend can get an account of their own under **System > Friends**: a name, a password and a role. They sign in with their name and password (the name field of the sign-in page stays empty for the owner and the guest password).

- **Operator**: manages servers: console, settings, server properties, mods, backups, players, worlds, in-place version changes. Operators cannot create (or copy) or delete servers, change the network, notifications, CurseForge key or updates of WorldFoundry, see or change accounts, or sign other people out. The **System** page becomes an **Account** page with their own password and the activity of their servers.
- **Guest**: like the guest password (start, stop and restart), but with a name of its own.

Give the operator role only to people you trust with the server's files: mods and plugins from Modrinth, CurseForge and the other stores run as programs inside the game server. The Java program of a server, its extra JVM options, memory and CPU limits, isolation and mod files of one's own (uploads) stay with the owner, because they decide what runs on this computer and how much of it a server may use (`403 OWNER_ONLY_SETTING`, `OWNER_ONLY_LIMITS`, `OWNER_ONLY_SANDBOX` or `ACCOUNT_FORBIDDEN`).

Each account sees either every server (also ones created later) or only the servers ticked in its list; other servers do not show up anywhere for it, and requests to them answer `403 SERVER_FORBIDDEN`. A changed role or server list applies at once; a new password, and deleting the account, sign it out everywhere. Accounts need a login of the owner, like guest access. Every account can change its own password after signing in.

The **Activity** section on the System page lists who signed in (and failed sign-ins with the address and the name tried) and every change made through the web interface or the API, with the account that made it, for 90 days. Operators see only entries that belong to their servers on their Account page (never global entries such as sign-ins, account changes or system settings), even when they have access to every server.

### Invitation links

**System > Friends > Invite a friend** makes a link (with a QR code). You choose the name, the role, the servers and how long the link works (1 to 30 days); your friend opens it, chooses a password of their own and is signed in. Nobody but them knows the password.

- After 10 wrong links within 5 minutes, the IP address has to wait (`429 TOO_MANY_ATTEMPTS`); signing in is not affected.
- A link works once. It is shown only when it is made: WorldFoundry stores a SHA-256 of it, not the link. Whoever has the link gets the account, so send it to your friend only. Open invitations are listed and can be taken back.
- The secret part stands behind the `#` of the address, so it reaches no log of a server or proxy on the way.
- The link starts with the address your friend uses. WorldFoundry offers those it knows: the public link, the Tailscale name, your public address (**System > Network and access**) or the address in the home network. A link with a home network address does not work from elsewhere.

## Access from outside the home network

Pick one of these, from the safest to the most open. In every case: set your own password first, give each friend an account (see [Accounts for friends](#accounts-for-friends)) instead of sharing yours, switch on **two-step login** under System (a code of an authenticator app after your password), and never forward the web port of WorldFoundry (3000) in the router.

1. **A VPN into the home network (recommended).** With [Tailscale](https://tailscale.com/) (free for personal use) or a WireGuard server (many routers, such as a FRITZ!Box, have one built in), friends join your private network and open WorldFoundry under its LAN or Tailscale address, as if they were at home. Nothing is open to the internet; the VPN does the encryption. **System > Friends** guides you through it with Tailscale, see [the next section](#friends-outside-the-home-network).
2. **HTTPS through a reverse proxy.** WorldFoundry stays on the home network and a proxy such as Caddy answers on port 443 with a certificate; only 443 (and 80 for the certificate) is forwarded in the router. Anyone on the internet can reach the sign-in page, which is protected by the password rules, the limits of wrong sign-ins (5 per 5 minutes and address, 30 per 15 minutes and account from all addresses together) and of wrong access tokens, and the activity log of failed sign-ins. See the next section.
3. **A tunnel** (for example Cloudflare Tunnel) works like the reverse proxy without opening a port in the router; set `TRUST_PROXY` to the address the tunnel connects from (usually `loopback`) and the public name in `ALLOWED_HOSTS`.

Game ports (Minecraft 25565 and so on) are separate: forward them in the router for the games friends should join, or let them join over the VPN too. Astroneer is an exception: its players always use the [public address](USAGE.md#astroneer), so its port has to be forwarded.

## Friends outside the home network

**System > Friends** connects friends with [Tailscale](https://tailscale.com/) in one of two ways. Tailscale has to run on this machine for both.

**On Linux, installed with `install.sh`,** one command in a terminal on this machine does it. **System > Friends** shows it with a button to copy it:

```bash
sudo worldfoundry setup-tailscale
```

It installs Tailscale with the official script `https://tailscale.com/install.sh` if it is missing, starts its service and connects the machine. It shows a link, which you open on any device to sign in with your Tailscale account, and waits until you are done (Ctrl+C ends it and withdraws the link). At the end it shows the machine, the account and the network: check that they are yours, otherwise run `sudo tailscale logout` and start again. The web interface then notices the connection by itself. On a machine that is signed in already, the command changes nothing. Tailscale adds its own package source, so the updates of the system keep it current. Uninstalling WorldFoundry leaves Tailscale installed.

The web interface cannot connect the machine itself, on purpose. Up to version 0.14.0 it could, and so could everything else that runs as the user `worldfoundry`: a harmful mod was able to start the setup at any time and join the machine to the Tailscale network of somebody else, who then reached all its ports. That is no longer possible. Only `sudo` starts the setup, and a request for it, also one from an older version, is dropped. A machine that is connected already stays connected after the update.

One risk remains, only **while a sign-in is open**: Tailscale shows its link to every user of this machine (`tailscale status --json`), and whoever opens it first decides which network the machine joins. A machine whose sign-in has expired can open such a link by itself, without the command. A harmful mod could be faster than you. [Isolation](#isolating-game-servers) does not prevent that, because it does not block the socket of the Tailscale service. Therefore:

- Stop servers with mods you do not trust before you run the command, and compare the account it shows at the end.
- If you end the command before signing in, it restarts the Tailscale service, which forgets the link, and says so if that did not work. On a machine that was signed in before, for example with an expired sign-in, it leaves the service alone and tells you when a link is still open. After `kill -9` or a power cut nothing is withdrawn: `sudo systemctl restart tailscaled` does it then.
- The same applies to `sudo tailscale up` by hand, which leaves the link open when you end it.

WorldFoundry itself stays without rights. For the [public link](#public-link-web-interface-only) there is a small helper (`worldfoundry-tailscale.service`, root), which takes exactly two requests: switch a Funnel port (443, 8443 or 10000) on for a port of this machine, and switch it off. Everything that runs as the user `worldfoundry`, also a harmful mod, can still send these two. On a machine that is connected to Tailscale, and once Funnel is allowed in your Tailscale network, a mod could therefore put any local port of this machine on the internet, not only that of WorldFoundry, or take your public link back. It cannot start a sign-in, change another setting of Tailscale or run a command. A server that runs [isolated](#isolating-game-servers) cannot send requests, because it has no access to the folder for them; servers without isolation can. If you do not need the public link, you can switch the helper off: `sudo systemctl disable --now worldfoundry-tailscale.path` (an update switches it on again).

**Everywhere else** (Windows, portable, from source), install it once by hand. On Linux:

```bash
curl -fsSL https://tailscale.com/install.sh | sh
sudo tailscale up
```

### Share the machine (web interface and games)

1. Open [Machines](https://login.tailscale.com/admin/machines) in Tailscale, choose **Share** in the menu of the machine and send your friend the link. They accept it with a Tailscale account of their own and install Tailscale on their device.
2. Send them an [invitation link](#invitation-links) with the Tailscale address. WorldFoundry accepts its own Tailscale name without an entry in `ALLOWED_HOSTS`.
3. In a game they connect to the Tailscale name or address of the machine (`100.x.y.z`) and the port of the server. This does not apply to Astroneer, which is joined through its [public address](USAGE.md#astroneer).

A shared machine is reachable on **all** its ports, SSH included, unless the access rules of your Tailscale network say otherwise. Limit friends to what they need under **Access controls**: the default rule allows everything to everyone, so narrow it to your own people and add one for shared friends, with the port of WorldFoundry and those of your game servers:

```
"grants": [
  { "src": ["autogroup:member"], "dst": ["*"], "ip": ["*"] },
  { "src": ["autogroup:shared"], "dst": ["*"], "ip": ["tcp:3000", "tcp:25565"] }
]
```

### Public link (web interface only)

The public link ([Tailscale Funnel](https://tailscale.com/kb/1223/funnel)) makes WorldFoundry reachable for everyone at `https://<machine>.<network>.ts.net`, with a certificate and without an open port in the router. Friends need no program and no Tailscale account. It does not carry game traffic. It is off by default.

- It needs your own password **and** two-step login. If either goes away later, WorldFoundry refuses visitors from the internet at once and takes the link back within a minute.
- It needs Tailscale 1.74 or newer, and WorldFoundry must listen on all addresses or on `127.0.0.1`.
- With `install.sh`, the helper above switches the link, and nothing has to be allowed by hand. Without it, on Linux, WorldFoundry may change Tailscale only after `sudo tailscale set --operator=<account of WorldFoundry>`. Avoid this where the helper exists: an operator may change **every** setting of Tailscale, also switch on remote access over SSH, and mods run under the same account as WorldFoundry. `sudo tailscale set --operator=` takes the right back.
- Tailscale asks once for your permission in the browser; the web interface shows the link.
- While it is on, WorldFoundry takes the address of a visitor and HTTPS from Tailscale on the same machine, without `TRUST_PROXY`. The limit of wrong sign-ins therefore counts per visitor. Other programs on this machine could claim an address the same way.
- The access token (`AUTH_TOKEN`) is not accepted as `Authorization: Bearer` over Tailscale Funnel, also not through a Funnel you set up yourself. Without any login, WorldFoundry answers no visitor from there.
- Accounts of friends have a password only, no two-step login. Give the operator role with care, and switch the link off when nobody needs it.
- Forwardings you made with `tailscale serve` or `tailscale funnel` yourself stay untouched; WorldFoundry takes the first free port of 443, 8443 and 10000.

## Discord bot

Friends can look at, start and stop servers with commands in Discord. The bot is off until you set it up, and it is your own: you create it in your Discord account, and only your WorldFoundry uses it.

**Set-up** (**System > Integrations > Discord bot**):

1. Create an application in the [Discord Developer Portal](https://discord.com/developers/applications) and copy the **application ID** from its page General Information. Leave the field "Interactions Endpoint URL" there empty.
2. On its page Bot, choose **Reset Token** and copy the token. The bot needs none of the privileged intents.
3. In Discord, switch on **User Settings > Advanced > Developer Mode**, right-click your Discord server and choose **Copy Server ID**.
4. Enter the three values in WorldFoundry and save them.
5. Open the invite link WorldFoundry shows and choose your Discord server. The bot joins without any permission.
6. Add the people who may use it: right-click a person in Discord and choose **Copy User ID**, give them a name, choose their servers and what they may do (only see, see and start, or see, start, stop and restart).
7. Switch the bot on. **Test** says what is wrong if it does not connect.

| Command | What it does |
| --- | --- |
| `/servers` | Lists the servers of this person with their state and number of players |
| `/status server` | State, number of players and running time of one server |
| `/start server` | Starts a server |
| `/stop server`, `/restart server` | Stops or restarts a server |

Good to know:

- **Nobody is allowed by default.** People who are not on the list, commands on another Discord server or in a direct message, unknown servers and missing rights all get the same short refusal, and the suggestions stay empty. The commands themselves are visible to everybody on your Discord server.
- People are recognised by their user ID, never by a name. A right you take away is gone for the next command. Whoever takes over the Discord account of a friend has the friend's rights, so give each person only what they need.
- Only the person who asked sees the answer. If you switch on **Say in the channel when somebody starts a server**, everybody in the channel reads the name of the server and who started it.
- The activity log shows who started, stopped or restarted a server through the bot, with your name for the person and their Discord user ID. Operators who may use that server can read it as well.
- When you switch the bot off or remove it, its commands disappear from the Discord server, if Discord can be reached at that moment. While only WorldFoundry is not running, they stay visible and Discord answers that the application did not respond.
- The bot cannot create, change or delete servers, use the console, read settings or see addresses and passwords. It cannot read messages.
- Each person can send 10 commands a minute, and start, stop or restart 6 times in 5 minutes. Only one of these actions runs per server at a time.
- WorldFoundry only opens outgoing connections, to `discord.com` and `*.discord.gg` (port 443). No port has to be opened. If Discord cannot be reached, the servers and the web interface are not affected, and the bot connects again later.
- The token is stored encrypted and never shown again. **Remove bot** deletes it together with the list of people. If the token ever gets into the wrong hands, choose Reset Token in the Developer Portal: the old one is then worthless.

## HTTPS with a reverse proxy

WorldFoundry itself speaks plain HTTP. On the home network that is usually fine; for access from outside (friends, the phone on mobile data) put a reverse proxy with HTTPS in front of it, and never forward the web port itself in the router. A short example with [Caddy](https://caddyserver.com/) on the same machine, which gets a certificate by itself:

```
worldfoundry.example.org {
	reverse_proxy 127.0.0.1:3000
}
```

and in the configuration of WorldFoundry:

```
HOST=127.0.0.1
TRUST_PROXY=loopback
ALLOWED_HOSTS=worldfoundry.example.org
```

- `HOST=127.0.0.1` makes WorldFoundry reachable only through the proxy. Keep `0.0.0.0` if the LAN should still reach it directly.
- `TRUST_PROXY` names the proxy. Only then does WorldFoundry believe its `X-Forwarded-For` (the client address for the login limit) and `X-Forwarded-Proto`; a browser that came in over HTTPS gets a session cookie with `Secure`, so it is never sent over plain HTTP. Without `TRUST_PROXY` these headers are ignored, so nobody can fake them.
- `HSTS=true` makes browsers refuse plain HTTP for this name for 180 days (`Strict-Transport-Security`, without subdomains). It is off by default because it covers every port of the name: if you also open `http://<same name>:3000`, that stops working, and only waiting or clearing the browser's data undoes it. This is usual with Tailscale, where the public link and port 3000 share one name. Switch it on only for a name that is used with HTTPS alone.
- `ALLOWED_HOSTS` lets the public name through the host check. The WebSockets of the console go through the same proxy; Caddy passes them on without extra settings (nginx needs `proxy_set_header Upgrade $http_upgrade;` and `proxy_set_header Connection "upgrade";`).
- Set a password (**System > Password**) before the interface is reachable from outside. The game ports are forwarded separately, as each game needs.

## Security

- **Host check (DNS rebinding):** Every request, also `GET` and WebSocket setup, needs a `Host` header with an IP address (IPv4/IPv6), `localhost`, `*.localhost`, the computer name (case-insensitive, also with `.local`, `.lan`, `.home`, `.home.arpa` or `.fritz.box`), the name of this machine in Tailscale, or an entry from `ALLOWED_HOSTS`. Otherwise the API answers `403 HOST_FORBIDDEN`, likewise for a missing `Host`. This prevents a web page with redirected DNS resolution from reaching the API in the browser of a LAN user. The Vite dev proxy over `localhost` is allowed. Anyone who reaches the interface under a name of their own enters it in `ALLOWED_HOSTS`.
- **Origin check:** For all requests except `GET`/`HEAD` and for every WebSocket setup, an existing `Origin` header must match the `Host` of the request, otherwise `403 ORIGIN_FORBIDDEN`. This prevents a foreign web page from controlling the server in the browser of a LAN user. Requests without `Origin` (curl, scripts) are allowed.
- **Login (optional):** With `AUTH_TOKEN`, every route except `GET /api/health`, `GET /api/auth/status`, `POST /api/auth/login`, `POST /api/auth/logout` and the two routes behind an [invitation link](#invitation-links) requires a login through `Authorization: Bearer <token>` or through an HttpOnly/SameSite=Strict cookie. `POST /api/auth/login` with `{ "token": "..." }` opens a session and sets its cookie (a random value; the database keeps only its SHA-256). A session ends after 30 days without use, 90 days after the sign-in in any case, with `POST /api/auth/logout` (for good, also for a copy of the cookie), with `POST /api/auth/logout-all` (every browser; **System > Password > Sign out on all devices**) and with every change of the password or the token. WebSockets use the same cookie or the bearer header. The token is compared in constant time. If a password is set in the web interface, it applies instead of the token for `POST /api/auth/login` (hash: scrypt, see [Password](#web-interface-password)); the bearer access with the token remains. After 5 wrong logins within 5 minutes, the IP address is blocked with `429 TOO_MANY_ATTEMPTS`; for guesses from many addresses see the next point. Without HTTPS the token is transmitted unencrypted on the LAN; the login protects against random access, not against eavesdroppers on the network. For HTTPS see [HTTPS with a reverse proxy](#https-with-a-reverse-proxy). Without a login, `/api/health` returns only `status` and `database`.
- **Limit per account:** After 30 wrong logins for one account within 15 minutes, from all addresses together, logins to it from the internet get `429 TOO_MANY_ATTEMPTS` until the 15 minutes are over, also with the right password. The owner and the guest password share one limit, each account of a friend has its own, and names without an account are answered alike. A wrong code of the two-step login counts too. It never applies to this computer, the home network and Tailscale (private, link-local and `100.64.0.0/10` addresses), nor to an address from where the account signed in and still is (for the login without a name: from where the owner did, not a guest). Strangers can therefore not lock you out as long as you open WorldFoundry under its address in the home network or over Tailscale. A device at home that reaches it under a public address, for example a public IPv6 address, counts as from the internet. Whoever comes through a public link always counts as from the internet. Behind a reverse proxy it needs `TRUST_PROXY`; without it every visitor seems to come from the proxy, and only the limit per address applies. Confirming the current password while signed in has a limit of its own with the same numbers. Setting the password of a guest or a friend tells whether it is the owner's, so that is possible 30 times in 15 minutes, for everybody.
- **Limit of wrong access tokens:** After 5 wrong tokens (`Authorization: Bearer`) within 5 minutes, also in the WebSocket setup, the address gets `429 TOO_MANY_ATTEMPTS`, and until the time is over its right token is not accepted either; routes that need no login answer as if none was sent. The activity log gets one entry and the notification for blocked sign-ins is sent once. This limit is separate from the one of the sign-in: a script with an old token does not keep you from signing in with the password, and browsers that are signed in are not affected. Programs on the computer of WorldFoundry itself are never refused. Requests through a reverse proxy on it that is missing in `TRUST_PROXY` share one limit, recognised by headers such as `X-Forwarded-For`; a proxy that sends none of them looks like a program on this computer and has no limit, so set `TRUST_PROXY` and let the proxy send the header. Use a long random token: at the start, the log warns about one with fewer than 16 characters.
- **Headers:** Every answer carries `Permissions-Policy` (no camera, microphone, location, payment, USB and others), `Cross-Origin-Opener-Policy: same-origin` and `Cross-Origin-Resource-Policy: same-origin`, so other web pages cannot embed files of WorldFoundry or reach its window. `Strict-Transport-Security` is sent only with `HSTS=true`.
- The Java path of a server must point to a file named `java` or `java.exe` and answer `-version` (`422 JAVA_INVALID`), but it is executed. Whoever signs in as the owner can therefore start programs; operators cannot change the Java path, the JVM options, memory/CPU limits, isolation or upload mod files of their own.

## Memory and CPU limits per server

On Linux each server can get a hard memory limit and a CPU limit (Settings of the server, owner only). WorldFoundry uses cgroup v2 for this: the systemd service of the Linux package hands its control group to WorldFoundry (`Delegate=cpu memory`), WorldFoundry moves itself into the child group `app` and puts every running server with limits into its own group `server-<id>` with `memory.max`, `memory.swap.max` and `cpu.max`. A server that reaches its memory limit is ended by the kernel; the console then says so.

The limits do not work on Windows and macOS, on systems without cgroup v2, and when WorldFoundry is started by hand instead of as the service; the settings show why, and servers then run without limits. An installation older than 0.6.0 gets the new service file with the next update or a new run of `install.sh`.

## Isolating game servers

All game servers run as the same system user as WorldFoundry. Without isolation, a harmful mod or plugin can therefore read what WorldFoundry can read: the database, `secret.key`, the configuration, the backups and the other servers. **System > Network and access > Isolate game servers** (Linux, owner only) puts every server into a sandbox of the Linux kernel (Landlock). It needs no root rights and no separate system users, and applies to each server at its next start.

It is on by default in a new installation where the requirements below are met. If they are not met at the first start, the log says so, and later starts try again until there is a server. An installation that already has a database, also one restored from a backup, keeps its state: an update never switches it on. Switched off, it stays off.

An isolated server sees:

- its own folder, where it may change everything;
- the files of the operating system (`/usr`, `/etc`, `/proc`, `/sys`, ...) for reading, without the configuration of WorldFoundry;
- the programs it needs for reading: its Java, the Steam client library, Proton. Games that run through Proton (ARK: Survival Ascended, V Rising, Astroneer) also get the folder of their own Wine socket in `/tmp/.wine-<user>`.

For Steam games WorldFoundry also makes the empty folder `/tmp/dumps`, without which Steam ends the game. An isolated server cannot write there, so Steam saves no crash dumps.

Its home and temporary folder is `.sandbox/` in the server folder. Links that lead out of the server folder stop working, for example a `world` that lies on another disk.

WorldFoundry itself does not follow a link that leads out of the server folder, with or without isolation, and names the file or folder instead:

- Settings, player lists, mods, mod backups and logs behind such a link are neither shown nor changed.
- A world is not backed up, exported or restored when a folder above it (such as `data`) is such a link. A single world folder that is a link still works for the game without isolation, but it is not part of a backup.
- A game is not started when its program lies behind such a link.
- A game is neither installed nor updated when the folder its program goes into (for most games `server/`), or anything in it, leads out of the server folder: SteamCMD and the installers would overwrite files elsewhere, for example those of another server. The folder with the worlds of ARK and Palworld (`Saved/SavedArks`, `Saved/SaveGames`) may still be a link.

**Servers on another disk:** move the whole folder of all servers there and set `SERVERS_DIR`, or put a link in its place. That folder and the folder of a single server may be links, and links that stay inside the server folder work as well.

Limits of these checks:

- SteamCMD and the installers of the mod loaders open their files themselves. The folder is checked right before and right after they run; a link made in between is followed, and only reported afterwards. The server is stopped during that time.
- On Linux this also holds when a running server exchanges a file or folder for a link while WorldFoundry works on it, for example during a backup: the content of files elsewhere is neither read nor changed. Only a list made at that moment, such as the sizes for the disk usage, may count them. On Windows and macOS a gap of a few system calls remains for single files, and a longer one while a folder is deleted.
- Without isolation, a server runs with the same rights as WorldFoundry and needs no link to read or change files elsewhere. Only isolation prevents that.

What it does not protect from:

- The network stays open, including the web interface of WorldFoundry on this computer. Set a password.
- Sockets of system services that every user may open stay reachable, for example that of [Tailscale](#friends-outside-the-home-network).
- The server can still destroy or change its own world and settings. Backups help against that.
- The command line of other processes stays visible (`/proc/<pid>/cmdline`). Some games get passwords that way.
- Linux before 6.12 does not keep an isolated server from ending other processes of the same user.
- It does not limit memory or CPU, see above.

Requirements: Linux 5.19 or later with Landlock (Ubuntu 24.04, Debian 12 and later have it), an x86-64 or ARM64 processor and `/usr/bin/perl`, which is part of Debian and Ubuntu. Windows and macOS have no isolation. Where it is switched on but not possible, servers start without it, and the console says so.

If a server does not start isolated, choose **Never isolated** under **Isolation** in its settings (section with the restarts and limits). The other way round, **Always isolated** isolates a single server.
