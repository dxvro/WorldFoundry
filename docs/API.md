# WorldFoundry: API reference

> **WorldFoundry is not an official product of any game publisher.** The disclaimer of each game is in [TRADEMARKS.md](../TRADEMARKS.md).
> NOT AN OFFICIAL MINECRAFT PRODUCT. NOT APPROVED BY OR ASSOCIATED WITH MOJANG OR MICROSOFT.

A machine-readable description of every route is served at `GET /api/openapi.json` (OpenAPI 3.1, login required like the rest of the API). It is built from the routes the running version registers, with path parameters and the request bodies of the main write routes; answers and errors are described here.

Errors always have the form `{ "error": { "code", "message", "details?" } }`. `POST` requests without a body are also allowed with `Content-Type: application/json`. JSON responses of 2 KB or more outside `/api/auth` are gzip-compressed when the request accepts `gzip`.

Login, host and origin checks are described in [CONFIGURATION.md](CONFIGURATION.md#security). Behavior of creating, installing and starting servers and of Java handling is described in [USAGE.md](USAGE.md).

**Contents**

- [System and loaders](#system-and-loaders)
- [Usage](#usage)
- [Servers](#servers)
  - [Settings files](#settings-files)
  - [Settings files of mods](#settings-files-of-mods)
  - [Players](#players)
- [Changing the Minecraft version](#changing-the-minecraft-version)
- [Modpacks](#modpacks)
- [Mod management](#mod-management)
  - [Mods from Steam Workshop, ficsit.app and Thunderstore](#mods-from-steam-workshop-ficsitapp-and-thunderstore)
  - [Enabling and disabling mods](#enabling-and-disabling-mods)
  - [Update backups](#update-backups)
- [World backups](#world-backups)
  - [Backup copies](#backup-copies)
- [Importing and exporting worlds](#importing-and-exporting-worlds)
- [Installation log](#installation-log)
- [Autostart](#autostart)
- [Restart after a crash](#restart-after-a-crash)
- [What is wrong?](#what-is-wrong)
- [Planned restarts](#planned-restarts)
- [Stop when empty](#stop-when-empty)
- [Notifications](#notifications)
- [Discord bot](#discord-bot)
- [Authentication](#authentication)
  - [Signed-in browsers](#signed-in-browsers)
  - [Two-step login](#two-step-login)
  - [Accounts and roles](#accounts-and-roles)
  - [Invitations](#invitations)
  - [Activity](#activity)
- [WebSockets](#websockets)

## System and loaders

- `GET /api/java/runtimes` (list, `?rescan=true`), `POST /api/java/runtimes/:major/install` (waits until finished, idempotent), `DELETE /api/java/runtimes/:major`: Java runtimes installed by WorldFoundry
- `GET /api/health`: status and database (`ok`) when unauthenticated; with a guest login additionally `joinHost` (configured `publicAddress` host, or `null` when unset); with an owner or operator login additionally `version`, `uptimeSeconds`, `lanUrls` and `joinHost` (configured `publicAddress` host, else first LAN host, else `null`)
- `GET /api/system/network` (addresses: `lan`, `virtual`, `hostnameUrl`; `active`, `settings`, `defaults`, `pending`, `restartRequired`, `warnings`), `PUT /api/system/network` with `{ bindHost?, port?, allowedHosts?, publicAddress? }` (`null` = value of the configuration file; errors `422 NETWORK_ADDRESS_UNKNOWN | NETWORK_PORT_IN_USE | NETWORK_PORT_DENIED | NETWORK_HOST_INVALID | NETWORK_PUBLIC_INVALID`), `POST /api/system/restart` with `{ "confirm": true }` (`422` without), answers `202` and ends WorldFoundry with exit code 75
- `GET /api/system/update`, `POST /api/system/update/check | apply | cancel | dismiss`, `PATCH /api/system/update/settings`: self-update, see [Updates](UPDATES.md#api)
- `GET /api/system?rescan`: memory, CPU count, platform, Java installations, and `resourceLimits: { available, reason }` (whether per-server limits work here; `reason`: `platform`, `no-cgroup-v2`, `not-delegated`, `controllers-missing`)
- `GET /api/system/disk`: `totalBytes` and `freeBytes` of the volume that holds the data folder (`null` when the platform cannot tell), and `backups` as `{ serverId, bytes, count }` per server, largest first
- `PUT /api/system/sandbox` with `{ enabled }` → `{ sandbox: { enabled, available, reason, signals } }`: the general setting for [isolating game servers](CONFIGURATION.md#isolating-game-servers) (owner only; on by default only in a new installation where it is available); `GET /api/system` has the same object. `reason`: `platform`, `perl-missing`, `kernel`; `signals` tells whether the kernel also keeps a server from ending processes outside.
- `GET /api/system/tailscale` (owner): the [connection for friends](CONFIGURATION.md#friends-outside-the-home-network): `{ status, version, dnsName, urls, operatorUser, port, setup: { command }, publicLink: { on, url, missing, approvalUrl } }`. `status` is `missing`, `stopped`, `signed-out`, `needs-approval`, `off`, `starting` or `running`; `missing` lists what the owner's login lacks for the public link (`password`, `two-step`). `setup.command` is the command that installs Tailscale and connects this machine (Linux, installed with `install.sh`), otherwise `null`; the API cannot do that itself.
- `PUT /api/system/tailscale/public-link` (owner) with `{ enabled }` → the same object. `approvalUrl` is set (and `on` is `false`) when Tailscale first wants the owner's permission on that page. Errors: `409 PUBLIC_LINK_NEEDS_LOGIN | TAILSCALE_NOT_RUNNING | TAILSCALE_OUTDATED | PUBLIC_LINK_ADDRESS | PUBLIC_LINK_PORTS_TAKEN | TAILSCALE_OPERATOR` (`details.command` allows the change), `502 TAILSCALE_FAILED`. After a failed switch-off WorldFoundry still refuses visitors and tries again every minute.
- `GET /api/games` → `{ games }`: the games WorldFoundry knows, with their facts (name, ports, mod sources, license, disclaimer); the same for every user
- `GET /api/loaders`: available loaders
- `GET /api/loaders/:loader/mc-versions?snapshots=true`: Minecraft versions of the loader
- `GET /api/loaders/:loader/versions?mcVersion=`: loader versions (with `stable` and `recommended`)

## Usage

- `GET /api/system/usage`: the load of the machine and of every running server, sampled every 5 seconds and kept for 10 minutes. `host`: cores, CPU model, load average (null on Windows), uptime, total memory, the disk of the data folder and the memory of WorldFoundry itself. `samples`: `{ at, cpuPercent, memoryUsedBytes }` of the machine (CPU is the busy share of all cores). `servers`: per server `{ serverId, samples: [{ at, cpuPercent, rssBytes }] }`, CPU in percent of the whole machine. A stopped server keeps its history until it is older than the window.
- `GET /api/system/usage/history?range=day|week|month`: the stored history (table `usage_history`, one row per minute and server, kept 30 days, also across restarts). `day` has points of 5 minutes, `week` of 1 hour, `month` of 6 hours; every point is `{ at, cpuAvg, cpuMax, memoryBytes, players }` (players: the most online at once), with `null` where nothing was measured. The answer has `host` (the machine) and `servers` (`{ serverId, points }`). The points of `host` also have `diskFreeBytes` and `diskTotalBytes`: the disk of the data folder (as in `GET /api/system/disk`; server or backup folders on other disks are not part of it) at the end of the point, not its average. `diskFullInDays` is in about how many days that disk is full at the present rate (1 to 59), worked out from the growth per day of the last 5 days (at least 3) whatever the `range` is; one single large installation or deletion does not count. It is `null` with less than 3 days of data, when fewer than 3 of these days can be compared with the day before (the machine was off), when the use does not grow on at least 3 of them, when it is further away, or when the use grew more than twice as fast over the last 15 days. Rises that come less often, such as a weekly backup, are not predicted; nothing is notified from it. Like the live usage, only for accounts that see every server.
- `GET /api/system/storage`: disk space of the volume holding `SERVERS_DIR` (`disk`: `{ totalBytes, freeBytes }` or `null`), whether backups live on the same volume (`backupsOnSameDisk`), `measuredAt`, and per server `{ serverId, filesBytes, backupsBytes }` (`filesBytes` is `null` if the folder could not be read, `0` if missing). Folder sizes are cached for 5 minutes; backup sums and disk space are always fresh. Only for accounts that see every server.

## Servers

- `GET /api/servers`, `GET /api/servers/:id`: servers with runtime status (`status`: state, PID, players, CPU in percent of the whole machine, memory)
- `POST /api/servers` with `{ name, loader, mcVersion, loaderVersion?, port?, minRamMb?, maxRamMb?, eulaAccepted? }`, or with `{ name, modpack: { projectId, versionId }, port?, minRamMb?, maxRamMb?, eulaAccepted? }` for a [Modrinth modpack](#modpacks)
- `PATCH /api/servers/:id` with `{ name, minRamMb, maxRamMb, javaPath, useAikarFlags, extraJvmArgs, eulaAccepted, autoStart, restartOnCrash, restartSchedule, idleStopMinutes, memoryLimitMb, cpuLimitPercent, sandbox }` (all optional; the response contains `restartRequired`). `memoryLimitMb` (256 or more) and `cpuLimitPercent` (10 or more, 100 = one core) are hard limits of the server process on Linux (cgroup v2, see [Configuration](CONFIGURATION.md)), owner only (`403 OWNER_ONLY_LIMITS`); `null` removes a limit. They apply at the next start and at once to a running server. A Minecraft limit below `maxRamMb` gives `422 MEMORY_LIMIT_BELOW_HEAP`. `idleStopMinutes` (5 to 1440, `null` = off) stops an empty server cleanly; setting a value on a server whose player count cannot be determined gives `422 IDLE_STOP_UNSUPPORTED`. `sandbox` (`true`, `false` or `null` for the general setting) decides whether the server runs isolated from its next start on; owner only (`403 OWNER_ONLY_SANDBOX`).
- `DELETE /api/servers/:id?confirm=true`: not while the server is running or being installed; removes only `<SERVERS_DIR>/<UUID>` (if a folder cannot be deleted because a program keeps creating files in it or the system refuses the deletion: `409 DELETE_KEEPS_FILLING` or `409 DELETE_REFUSED`)
- `POST /api/servers/:id/install | start | stop | restart | kill`: `start` answers immediately even if the Java version is missing (state `preparing`)
- `POST /api/servers/:id/command` with `{ command }` (at most 1024 characters, no line breaks)
- `GET /api/servers/:id/console/history?limit=`: last console lines (buffer: 2000 lines)
- `GET /api/servers/:id/logs`: log files and crash reports in the server folder, newest first, at most 500: `{ files: [{ id, name, kind: "log" | "crash", sizeBytes, modifiedAt, compressed }] }`. `id` is opaque and valid while the file is listed. Links are never followed. Like the console, for the owner and the operators of the server.
- `GET /api/servers/:id/logs/:logId?tailKb=`: `{ file, text, truncated }` with the last `tailKb` KB (1 to 2048, default 256), starting at a whole line. Packed logs (`.gz`) are unpacked; more than 256 MB of unpacked text gives `413 LOG_FILE_TOO_LARGE`, a damaged archive `422 LOG_FILE_DAMAGED`, a file that is gone `404 LOG_FILE_NOT_FOUND`. The passwords WorldFoundry knows for this server are replaced by `***`.
- `GET /api/servers/:id/logs/:logId/download`: the unchanged file as an attachment; it can contain passwords.
- `GET /api/servers/:id/icon`, `PUT /api/servers/:id/icon` (body: the PNG itself, `Content-Type: image/png`, exactly 64 × 64 pixels, at most 256 KB), `DELETE /api/servers/:id/icon`: `server-icon.png`, the picture in the Minecraft server list. Minecraft reads it at start, so `PUT` and `DELETE` answer `restartRequired: true` while the server runs. The web interface cuts any picture to a square and scales it to 64 × 64 before the upload.
- `GET /api/servers/:id/update` answers `{ update: { supported, version, updatedAt, canCheck, latest } }`: the installed program of a game from Steam (`version` is the build id) or of Terraria; with `?check=true` `latest` is the newest version where it can be asked cheaply (`canCheck`, Terraria; for a server with tModLoader both are versions of tModLoader such as `2026.10.3.1`). `POST /api/servers/:id/update` with `{ backup: true }` updates it in its folder in the background with the events of an installation (`202`). Refused with `409`: `SERVER_RUNNING`, `INSTALL_IN_PROGRESS`, `SERVER_NOT_INSTALLED`, `UPDATE_NOT_SUPPORTED` (Minecraft), `BACKUP_IN_PROGRESS` (also while one is restored), `SERVER_BUSY`. After a failure with a complete old program the server stays `installed` and `installError` says why; otherwise it is `failed` and `POST …/install` tries again
- `GET /api/servers/:id/clone/preview` answers `{ preview: { totalBytes, worldBytes, freeBytes } }`. `POST /api/servers/:id/clone` with `{ name, world? }` (`world` defaults to `true`) creates a second server from this one in the background (`202 { job }`); `GET /api/servers/:id/clone/job` answers `{ job: { serverId, cloneId, cloneName, status: "running" | "done" | "failed", copiedBytes, totalBytes, warnings, warningRefs, error, errorRef } }` or `{ job: null }`. Owner only, for every game. The new server has `installState: "installing"` until its last file is in place; after a failure or a restart of WorldFoundry in between, it is removed again. Files, settings, passwords, limits and the mod list are taken over; every port is a free one; automatic start, planned restarts, the stop when empty and planned backups are off. Left out: logs, crash reports, temporary folders, the Proton environment, and links that lead out of the server folder (`warnings`). Refused with `409`: `SERVER_RUNNING`, `SERVER_NOT_INSTALLED`, `INSTALL_IN_PROGRESS`, `BACKUP_IN_PROGRESS`, `SERVER_BUSY`, `CLONE_IN_PROGRESS`
- `GET /api/servers/:id/version/preview?mcVersion=`, `POST /api/servers/:id/version` with `{ mcVersion, loaderVersion?, mode: "in-place" | "copy", name? }`, `GET /api/servers/:id/version/job`: moving a Minecraft server to another version, see [Changing the Minecraft version](#changing-the-minecraft-version)
- `GET /api/servers/:id/properties`, `PATCH /api/servers/:id/properties`: `server.properties` (port, game mode, difficulty, whitelist, player count, view distance, online mode, MOTD). Comments, order and unknown entries remain unchanged; after writing, the port is also updated in the database.
- `PUT /api/servers/:id/properties/entries` with `{ set?: { key: value }, remove?: [key] }`: any entry of `server.properties`, as text. The answer adds `restartRequired`, `levelNameChanged` (another world is loaded at the next start) and `liveOverwriteRisk` (the running server may write the file again). `server-port` cannot be removed (`422 PROPERTY_NOT_REMOVABLE`). `GET /api/properties/catalog` answers `{ catalog }`, the known entries with type, category and default.

### Settings files

The text files with the settings of a game, for all games except Minecraft:

- `GET /api/servers/:id/config-files` → `{ files: [{ key, label, description, path, format, exists, sizeBytes }] }`
- `GET /api/servers/:id/config-files/:key` → `{ file, text }`
- `PUT /api/servers/:id/config-files/:key` with `{ text }` (the file at most 1 MB) replaces the file, only while the server is stopped (`409 SERVER_RUNNING`). Other errors: `404 CONFIG_FILE_NOT_FOUND`, `413 CONFIG_FILE_TOO_LARGE`, `422 CONFIG_FILE_INVALID`.

### Settings files of mods

The files in which mods keep their settings. Most mods write them at the first start of the server. [USAGE.md](USAGE.md#settings-of-mods) lists the folders per game.

- `GET /api/servers/:id/mod-configs` → `{ files, truncated }` with `files: [{ path, name, mod, format, sizeBytes, modifiedAt, gameSections }]`. `path` is relative to the server folder and names the file in the other two routes; `mod` is the mod it belongs to, or `null` when that cannot be told; `format` is `ini`, `toml`, `json`, `yaml`, `properties`, `forge` (Forge up to Minecraft 1.12), `lua` or `text`. `gameSections` names the sections that belong to the game itself: compared without case with the section path joined by `.`, `""` is the top level and `*` at the end matches any rest. The list has at most 500 files, those in the upper folders first. `truncated` says that there may be more: the search also ends after a few seconds, and in folders with very many entries or links. Without settings files the list is empty. ARK, ARK: Survival Ascended and Project Zomboid keep the settings of mods in files of the game, so these are listed also without mods as soon as they exist.
- `GET /api/servers/:id/mod-configs/file?path=…` → `{ file, text, version }`. `version` stands for the content on the disk.
- `PUT /api/servers/:id/mod-configs/file` with `{ path, text, version }` → `{ file, text, version }` replaces the text of a file that exists, only while the server is stopped (`409 SERVER_RUNNING`). `version` is the one the text was read with: when the file has changed since, the answer is `409 CONFIG_FILE_CHANGED`. The byte order mark and the encoding stay, also those of a file that is neither UTF-8 nor UTF-16: it is read and saved as Windows-1252, and a new character that this encoding does not have is refused (`422 CONFIG_FILE_CHARACTER`).

Errors: `404 CONFIG_FILE_NOT_FOUND` (also for every path that is not a settings file of a mod), `413 CONFIG_FILE_TOO_LARGE` (over 1 MB), `422 CONFIG_FILE_INVALID` (not a text file, or a text that cannot be saved), `422 CONFIG_FILE_DAMAGED` (the file holds something that saving it as text would change), `409 CONFIG_FILE_REFUSED` (the system does not let WorldFoundry read or write the file, for example for a missing permission), `409 SERVER_FILE_OUTSIDE` (a link that leads out of the server folder).

### Players

Minecraft. Every answer is the whole view: who is online, the whitelist, operators and bans, and `mode`: `live` (the server is online, changes go through console commands) or `file` (the files are edited):

- `GET /api/servers/:id/players`
- `POST /api/servers/:id/players/whitelist` with `{ name }`, `DELETE …/players/whitelist/:name`, `POST …/players/whitelist-enabled` with `{ enabled }`
- `POST /api/servers/:id/players/ops` with `{ name, level? (1 to 4), bypassesPlayerLimit? }`, `DELETE …/players/ops/:name`
- `POST /api/servers/:id/players/banned-players` with `{ name, reason? }`, `DELETE …/players/banned-players/:name`
- `POST /api/servers/:id/players/banned-ips` with `{ ip, reason? }`, `DELETE …/players/banned-ips/:ip`

All other games:

- `GET /api/servers/:id/game-players` → `{ online, count, actions: [{ id, label, confirm }], running }`. `actions` are those the game has, such as kick, ban and unban; it is empty for Satisfactory, Valheim and V Rising.
- `POST /api/servers/:id/game-players/:action` with `{ name }` → `{ sent }`, the command that was sent. Errors: `404 PLAYER_ACTION_NOT_FOUND`, `422 PLAYER_NAME_INVALID`, `409 SERVER_NOT_RUNNING`.

## Changing the Minecraft version

Only for Minecraft servers that were not created from a modpack (`409 VERSION_CHANGE_MODPACK`; modpack servers are updated through [Modpacks](#modpacks)) and only while the server is stopped (`409 SERVER_RUNNING`).

- `GET /version/preview?mcVersion=` answers `{ preview: { mcVersion, loader, loaderVersion, currentMcVersion, worldVersion, worldOrder, mods, modrinthAvailable } }`. `worldVersion` is the version that last saved the world (from `level.dat`), `worldOrder` compares it with the target: `older`, `same`, `newer` (a downgrade) or `unknown`. `mods` lists every installed mod with `status`: `ok` (the installed file supports the version), `update` (Modrinth has a version of it, `newVersionNumber`), `missing` (Modrinth has none), `dependent` (needs a missing mod, named in `requires`), `unknown` (not from Modrinth).
- `POST /version` checks the request and answers `202 { job }`; the work runs in the background. A world saved by a newer version than the target is refused with `409 VERSION_DOWNGRADE`, the version the server already runs with `409 VERSION_UNCHANGED`.
  - `mode: "in-place"`: a safety backup of the world and the configuration (`kind: "safety"`), then the server row gets the new version and the installation runs again.
  - `mode: "copy"` (owner only; `403 ACCOUNT_FORBIDDEN` for other accounts): a new server (`name`, default `<name> (<version>)`) on its own port, with everything of the old server folder except the files of the installed version (`libraries`, `versions`, `.fabric`, `logs`, `crash-reports`, `cache`, the start files and jars in the folder itself, `run.sh`, `run.bat`, `user_jvm_args.txt`, `mods_backup`, `plugins_backup`) and the rebuildable caches in the world. `server-port` in `server.properties` becomes the new port, `query.port` and `rcon.port` move with it. The old server stays as it is.
  - In both modes the mods are then adapted to the new version: mods with a version for it are updated (with a backup in `mods_backup/`), the others are disabled together with every mod that needs them. Files not from Modrinth stay as they are. The result lists both in `result.mods: { updated, disabled: [{ name, reason: "incompatible" | "dependent", requires }] }`.
- `GET /version/job` answers `{ job: { serverId, mode, status: "running" | "done" | "failed", phase: "backup" | "copy" | "mods" | "install", result, error, errorRef } }` or `{ job: null }`; `result.serverId` is the server that is being installed (the copy, or the server itself). Jobs live in memory until the next restart.

## Modpacks

A Minecraft server can be created from a modpack on Modrinth (the `.mrpack` format):

- `GET /api/modpacks/search?query=&offset=&limit=`: modpacks with a server side (without a query: the most downloaded)
- `GET /api/modpacks/:projectId/versions`: the versions with their loaders and Minecraft versions; `supported: false` for versions WorldFoundry cannot run (Quilt)
- `POST /api/servers` with `modpack: { projectId, versionId }`: downloads the pack (SHA-512 and size checked) and reads `modrinth.index.json`. Loader, Minecraft version and loader version come from the pack. The answer is `201` as usual; the installation installs the loader first, then every file the server needs (files marked `env.server: "unsupported"` are skipped, each one checked against its SHA-512 and size, downloads only from `cdn.modrinth.com`, `github.com`, `raw.githubusercontent.com` and `gitlab.com`), then copies `overrides/` and `server-overrides/` over the server folder. Paths that would leave the server folder are refused. Afterwards the mods are scanned, so the mod list knows them as Modrinth projects (updates, dependencies).
- `server.modpack` in every server answer: `{ projectId, versionId, title, versionNumber, iconUrl }`, or `null`.
- Updating a modpack server (only while stopped, not installing/backing up, same permissions as in-place version change):
  - `GET /api/servers/:serverId/modpack/versions`: `{ modpack, installedVersionId, versions, hasNewer, latestVersion }`
  - `POST /api/servers/:serverId/modpack/preview` with `{ versionId }`: `{ preview }` with loader/Minecraft change, world downgrade check (`worldVersion`, `worldOrder`), `modsAdded`, `modsUpdated`, `modsRemoved`, `modsSkippedRemovedByUser`, file counts, `keptUserFiles` and `rebuiltManifest`
  - `POST /api/servers/:serverId/modpack/update` with `{ versionId }`: checks world compatibility (`409 VERSION_DOWNGRADE`) and starts a background three-way update (`202 { job }`), staging and verifying all downloads in `.modpack/` before creating a safety backup (world + configuration + `mods_backup/`), applying changes (keeping user-modified configs and writing `<name>.new`, preserving disabled/removed mods, never overwriting/removing worlds, `server.properties`, `eula.txt`, `ops.json`, `whitelist.json`, `banned-*.json`), reinstalling the loader if Minecraft/loader changed, scanning mods, and rolling back on error. Servers without `.worldfoundry/modpack-manifest.json` rebuild the old manifest from the previous `.mrpack`.
  - `GET /api/servers/:serverId/modpack/job`: `{ job: { serverId, status, phase, progress, result, error, errorRef, rolledBack } }` or `{ job: null }`
  - Errors: `409 SERVER_NOT_MODPACK`, `409 MODPACK_UPDATE_IN_PROGRESS`, `409 MODPACK_VERSION_UNCHANGED`, `500 MODPACK_UPDATE_ABORTED`, `409 VERSION_DOWNGRADE`, `409 SERVER_RUNNING`, `422 MODPACK_VERSION_MISMATCH`, `422 MODPACK_LOADER_UNSUPPORTED`, `422 ARCHIVE_UNSAFE`.

Players need the same pack in their launcher, for example the Modrinth App.

## Mod management

Per server under `/api/servers/:serverId`; Fabric, Forge and NeoForge use `mods/`, Paper uses `plugins/`, Vanilla is rejected with `409 MODS_NOT_SUPPORTED`:

- `GET /mods`: installed mods
- `GET /mods/search?query&categories&limit&offset&index`: Modrinth search, fixed to the Minecraft version, loader and server-side mods
- `POST /mods` with `{ projectId, versionId? }`: installs including all required dependencies (all or nothing)
- `DELETE /mods/:modId?force=true`: removes a mod; without `force`, error `MOD_REQUIRED_BY_OTHERS` if other mods need it
- `POST /mods/scan`: compares the folder (SHA-512) with the database and recognizes manual files through Modrinth
- `POST /mods/updates/check` and `POST /mods/updates/apply` with `{ projectIds? }`: check for updates and apply them safely (backup in `mods_backup/` or `plugins_backup/`)
- `GET /mods/update-log?limit`: update log
- `GET /api/modrinth/categories`: Modrinth categories
- `PATCH /mods/:modId` with `{ enabled, force? }`: switches a mod or plugin on or off (see below)
- `GET /mods/backups`: backups that updates left behind (size, associated mod, what would be cleaned up), `POST /mods/backups/cleanup` cleans up

WorldFoundry searches for mod updates of every installed Minecraft server with mods every `MOD_UPDATE_CHECK_HOURS` hours (default 6, first round two minutes after the start; `0` turns it off), after every server start and with every check on the Mods page. The last answer is part of the server (`modUpdates: { count, projects, checkedAt }` or `null`), the event `mods.updates` reports each search, the interface shows servers with updates in the notification bell, and a webhook gets `modUpdates` once per new list of updates.

CurseForge (Minecraft) needs the user's own free API key; WorldFoundry ships none. The key is write-only and stays in the database of this computer:

- `GET /api/system/curseforge` → `{ configured }`; `PUT /api/system/curseforge` with `{ apiKey }` checks the key with CurseForge before it is saved (`422 CURSEFORGE_KEY_INVALID` when CurseForge refuses it, `422 CURSEFORGE_KEY_MALFORMED` when it cannot be a key; spaces and invisible characters from copying are dropped); `DELETE /api/system/curseforge` removes it
- `GET /servers/:serverId/curseforge/search?query&offset` → `{ hits: [{ id, name, summary, author, downloads, iconUrl, websiteUrl, downloadable, installed }], total, offset, limit }`, fixed to the Minecraft version and loader like the Modrinth search
- `POST /servers/:serverId/curseforge/install` with `{ modId, fileId? }` installs the newest matching file and its required dependencies (`201`, `{ installed }`); projects whose authors allow downloads only on the website give `409 CURSEFORGE_DOWNLOAD_BLOCKED` (`downloadable: false` in the search). Without a key: `409 CURSEFORGE_NOT_CONFIGURED`; other errors: `CURSEFORGE_NOT_FOUND`, `503 CURSEFORGE_RATE_LIMITED`, `422 CURSEFORGE_TOO_MANY`. Installed CurseForge projects carry the project id `cf:<id>`.

Game settings of ARK: Survival Ascended, Valheim, 7 Days to Die, Palworld, Terraria, V Rising and Astroneer (world, password, player limit, map, mod ids …) change with `PATCH /servers/:serverId/game-settings` and a partial object of the fields the game allows; only while the server is stopped (`409 SERVER_RUNNING`), unknown fields give `400`. The change applies on the next start. `battleye: true` (ARK: Survival Ascended) is accepted only when WorldFoundry runs on Windows, otherwise `422 BATTLEYE_WINDOWS_ONLY`. `crossplay` (ARK: Survival Ascended, default `true`) works on every platform; `false` passes `-ServerPlatform=PC` at start so only Steam players can join. Astroneer has `maxPlayers` (1 to 8), `password`, `ownerName` (Steam name; empty: the first player who joins becomes the owner), `publicIp` (public IPv4 address; `''`: found out through `api.ipify.org` at every start) and `encryption` (network encryption, on by default).

**Claiming and the player password of a Satisfactory server** go through the HTTPS API of the running game, on `127.0.0.1` and the port of the server. Passwords have 1 to 64 characters, no control characters, and are taken exactly as sent. The admin password is only passed on to the game: it is not stored, logged or returned. The player password is stored as `password` in `gameSettings` once the game has accepted it.

- `GET /api/servers/:serverId/satisfactory/access` → `{ online, claimed, hasPassword, passwordKnown }`. All but `online` are `null` while the server is not online; `passwordKnown` says whether the stored player password is the one that is set (`null` without a password).
- `POST /api/servers/:serverId/satisfactory/claim` with `{ adminPassword, password? }` (admin password from 8 characters) claims the server under its name in WorldFoundry; without `password` a stored player password is removed → `{ access, passwordError }`. `passwordError` is `{ code, message }` when the server is claimed but its player password could not be set, otherwise `null`.
- `PUT /api/servers/:serverId/satisfactory/password` with `{ adminPassword, password }` sets the player password, or removes it with `password: null` → the same answer as `access`.
- `POST /api/servers/:serverId/satisfactory/password/check` with `{ password }` stores a player password that was set in the game, if it is the right one → the same answer as `access`. Until then the number of players is unknown.

Errors: `409 SATISFACTORY_NOT_ONLINE | SATISFACTORY_NOT_CLAIMED | SATISFACTORY_ALREADY_CLAIMED | SATISFACTORY_PASSWORD_IN_USE` (it is the admin password), `422 SATISFACTORY_ADMIN_PASSWORD_WRONG | SATISFACTORY_PASSWORD_WRONG`, `502 SATISFACTORY_REFUSED`, `504 SATISFACTORY_NO_ANSWER` (a change may have been made anyway) and, for `access`, `504 SATISFACTORY_STATE_UNKNOWN`, `409 GAME_FEATURE_UNSUPPORTED` for other games.

`program` (Terraria, `vanilla` or `tmodloader`, default `vanilla`, also for `POST /servers`) chooses the server program. A change sets `installState` to `pending`: the server starts only after `POST /servers/:serverId/install`. If the program that is still installed is chosen again before that, the server is `installed` at once. `tmodloader` is refused with `422 TMODLOADER_PLATFORM_UNSUPPORTED` on anything but x64 Windows and Linux, and with `409 TMODLOADER_ICU_MISSING` on Linux without the library ICU. Backups, exports and the reset cover the worlds of the chosen program (`worlds` or `worlds-tmodloader`); restoring a backup or importing an export of the other one gives `409 TERRARIA_OTHER_PROGRAM` with `details.found` and `details.current`.

Mods of a Terraria server with tModLoader, from the Steam Workshop. Changes only while the server is stopped (`409 SERVER_RUNNING`), one at a time per server (`409 SERVER_BUSY`), and with `409 TMODLOADER_REQUIRED` on a server with the official program or `409 TMODLOADER_NOT_INSTALLED` before the installation:

- `GET /servers/:serverId/terraria-mods` → `{ tmodloader, version, programUpdated, mods: [{ name, displayName, version, side, workshopId, enabled, updatedAt, incomplete?, neededBy }], own: [{ file, name, version, enabled }], task }`. `name` is the internal name; `side` is `both`, `client`, `server` or `nosync`; `own` are files WorldFoundry did not install; `programUpdated` is `true` when a mod was chosen for another monthly release of tModLoader. `task` is `null` or `{ step: "check" | "download" | "install", names }` while a change runs.
- `POST /servers/:serverId/terraria-mods` with `{ item }` (Workshop id or link) installs the mod and what it needs, and answers when that is done: `201`, `{ mods: [{ name, displayName, version }], unchecked }`. `unchecked` names mods whose required items could not be read from the Workshop page, although everything they cannot load without is there. Nothing changes on an error: `422 WORKSHOP_ID_INVALID | TMOD_WRONG_APP | TMOD_NO_VERSION | TMOD_INVALID | TMOD_TOO_MANY`, `422 TMOD_REFERENCE_MISSING` (`params.missing`), `422 TMOD_REFERENCE_VERSION`, `404 WORKSHOP_NOT_FOUND`, `409 MOD_ALREADY_INSTALLED | TMOD_NAME_TAKEN | TMOD_FILE_NOT_OURS`, `502 TMOD_DOWNLOAD_FAILED`.
- `GET /servers/:serverId/terraria-mods/updates` → `{ updates, gone }`: the names of the mods with an update, and of those that are no longer on the Workshop.
- `POST /servers/:serverId/terraria-mods/update` with `{ name? }` updates one mod, or without a name all that have an update; answers like the installation.
- `PATCH /servers/:serverId/terraria-mods/:name` with `{ enabled }` → `{ changed }`; switching on also switches on what the mod needs. `DELETE /servers/:serverId/terraria-mods/:name` → `{ removed }`. `409 MOD_REQUIRED_BY_OTHERS` while other mods need it.

Mods the user uploads as a file (not from a mod store), only while the server is stopped. For Minecraft, Project Zomboid, Satisfactory, ARK: Survival Evolved, 7 Days to Die and Palworld; the other games answer `supported: false`. Archives can be `.zip`, `.tar.gz` or `.tgz`:

- `GET /servers/:serverId/custom-mods` → `{ supported, accept, mods: [{ id, name, location, sizeBytes, active }] }` (Minecraft lists them with the other mods instead).
- `POST /servers/:serverId/custom-mods?fileName=<name>` with the raw file as the body. Minecraft: a `.jar` into `mods/` or `plugins/`, then registered by the scan (`source: "manual"`). Project Zomboid: a `.zip` with mod folders (`mod.info`, or `42/mod.info` for Build 42) into `data/mods`, added to `Mods=`. Satisfactory: a `.zip` with a plugin folder (`<Name>.uplugin`) into `FactoryGame/Mods/<Name>` (refused if ficsit.app manages that name). ARK: a `.zip` with `<id>.mod` and the folder `<id>` into `ShooterGame/Content/Mods`, added to `ActiveMods`; uploaded ARK mods never trigger `-automanagedmods`. 7 Days to Die: a `.zip` with mod folders (`ModInfo.xml`) into `Mods`. Palworld: a `.zip` with `.pak` files into `Pal/Content/Paks/~mods`. Saving the Workshop lists keeps uploaded mods active. Errors: `422 CUSTOM_MOD_INVALID`, `409 MOD_ALREADY_INSTALLED`, `409 MODS_NOT_SUPPORTED` (Vanilla), `409 SERVER_RUNNING`.
- `DELETE /servers/:serverId/custom-mods/:modId` removes the files and the entry in `Mods=` / `ActiveMods`.

Installing, updating, deleting and enabling/disabling mods are locked while the server is running (`409 SERVER_RUNNING`). Start, installation, deletion and mod changes of a server share one lock and never run at the same time.

### Mods from Steam Workshop, ficsit.app and Thunderstore

Changes only while the server is stopped (`409 SERVER_RUNNING`).

**Steam Workshop** (Project Zomboid and ARK: Survival Evolved; for Terraria see above). WorldFoundry only writes the lists into the settings of the game, and the server downloads the mods itself. An item is `{ id, found, title, previewUrl, sizeBytes, updatedAt, modIds, mapFolders, forZomboid, appId }`:

- `GET /api/workshop/lookup?q=` (Project Zomboid) and `GET /api/ark/workshop/lookup?q=` (ARK) → `{ item }`; `q` is the id or the link. Errors: `422 WORKSHOP_ID_INVALID | WORKSHOP_WRONG_GAME`, `404 WORKSHOP_NOT_FOUND`.
- `GET /api/servers/:serverId/workshop` → `{ items, mods, maps, detailsError }`; `PUT` with `{ items, mods, maps }`, three complete lists of texts in their order (Workshop ids, mod ids, map folders).
- `GET /api/servers/:serverId/ark-mods` → `{ mods, detailsError }`; `PUT` with `{ mods }`, the complete list of ids in load order.

**ficsit.app** (Satisfactory):

- `GET /api/servers/:serverId/ficsit/mods` → `{ mods: [{ reference, name, version, dependency, requires }], gameBuild }`
- `GET /api/servers/:serverId/ficsit/search?query&offset` → `{ hits: [{ reference, name, summary, logo, downloads, installed }], total, offset, limit }`
- `POST /api/servers/:serverId/ficsit/mods` with `{ reference }` installs the mod and what it needs (`201`, `{ installed }`); `DELETE …/ficsit/mods/:reference` → `{ removed }`. Errors: `404 FICSIT_MOD_NOT_FOUND | MOD_NOT_FOUND`, `409 FICSIT_CONFLICT | MOD_ALREADY_INSTALLED | MOD_REQUIRED_BY_OTHERS`, `422 FICSIT_MOD_INVALID | FICSIT_TOO_MANY | NO_COMPATIBLE_VERSION`, `502 DOWNLOAD_HASH_MISMATCH`.

**Thunderstore** (Valheim and V Rising):

- `GET /api/servers/:serverId/thunderstore/mods` → `{ mods: [{ fullName, name, version, dependency, requires, paths, incomplete? }], bepinex }`
- `GET /api/servers/:serverId/thunderstore/search?query&ordering&offset` → `{ hits: [{ fullName, name, owner, summary, icon, downloads, serverSide, clientSide, installed }], total, offset, limit }`; `ordering` is `most-downloaded` by default
- `POST /api/servers/:serverId/thunderstore/mods` with `{ fullName }` installs the mod, what it needs and the BepInEx loader (`201`, `{ installed }`); `DELETE …/thunderstore/mods/:fullName` → `{ removed }`. Errors: `404 THUNDERSTORE_PACKAGE_NOT_FOUND | MOD_NOT_FOUND`, `409 MOD_ALREADY_INSTALLED | MOD_REQUIRED_BY_OTHERS`, `422 THUNDERSTORE_NOT_A_MOD | THUNDERSTORE_PACKAGE_INVALID | THUNDERSTORE_TOO_MANY | THUNDERSTORE_WRONG_LOADER | NO_COMPATIBLE_VERSION`, `502 DOWNLOAD_INVALID_FILE`.

### Enabling and disabling mods

A disabled mod is named `<name>.jar.disabled` in the same folder; loaders ignore it. In the database the name stays without `.disabled` and the column `enabled` (default `true`) holds the state. The scan recognizes `.jar.disabled` through the hash as the same mod: files renamed by hand toggle the state (`toggled` in the scan report), renaming and replacing work as before. If `a.jar` and `a.jar.disabled` lie side by side, the active file wins and the other is ignored with a warning; no duplicates arise and no entries are lost.

- Disabling a mod that active other mods need: `409 MOD_REQUIRED_BY_OTHERS` with the dependents, unless `force` is used. Disabled dependents do not count.
- Enabling a mod with disabled required dependencies: enables them recursively as well and reports them in `dependencies` and `warnings`; `409 MOD_INCOMPATIBLE` if it collides with an active mod (nothing is changed).
- Installing a mod whose dependency exists in a disabled state enables it again (`reenabled`, note in `warnings`). Incompatibilities count only between active mods. An already present but disabled mod results in `409 MOD_DISABLED` when installing.
- Updates also work for disabled mods: the new file stays `.jar.disabled`, backup and undo preserve the state. Deleting removes both spellings. On any error everything is reset (files and database). Locked files result in `409 FILE_LOCKED`.

### Update backups

After every update, only the newest `MOD_BACKUP_KEEP` (default 3) files per mod remain in `mods_backup/` or `plugins_backup/`; the one just created is never deleted. Files that are not assigned to an update are left untouched. The interface shows the size and "Clean up".

## World backups

Per server under `/api/servers/:serverId`:

- `GET /backups`: list with kind (`manual`, `auto`, `safety`), status (`running`, `ok`, `failed`), size, schedule, free disk space and `whileRunning` (`pause`, `save` or `restart`: how a running server is backed up, see below)
- `POST /backups` with `{ includeConfig?, restart?, note? }`: starts a backup and answers immediately with `202`; the result arrives through the event `backup.changed`. `note` is optional (control characters removed, trimmed, 1 to 200 characters, empty = none). For a running server of a game whose `whileRunning` is `restart`, `restart: true` is required (otherwise `409 BACKUP_NEEDS_STOP`)
- `PATCH /backups/:backupId` with `{ note: string | null }`: updates or clears the note of an existing backup (same validation and permissions as creating a backup; replaces any generated note reference)
- `GET /backups/:backupId/download`: the archive (with login if `AUTH_TOKEN` is set; the file name never comes from the request)
- `POST /backups/:backupId/restore`: only while the server is stopped (`409 SERVER_RUNNING`)
- `POST /backups/:backupId/verify`: checks a finished backup in the background, `202 { backup }`, see below. `409 BACKUP_NOT_READY`, `404 BACKUP_FILE_MISSING`, `507 DISK_FULL` (nothing is started), `409 BACKUP_CHECK_IN_PROGRESS`
- `DELETE /backups/:backupId`, `PATCH /backups/schedule` with any of `{ mode ("off", "hours", "times"), intervalHours (1 to 720), times (["HH:MM", …], 1 to 24 entries), everyDays (1 to 30), timeZone (IANA name, for example "Europe/Berlin"), keepLast (1 to 100), includeConfig }`. Without `mode`, `intervalHours` alone switches to `hours` (or `off` with `null`) and `times`/`everyDays` switch to `times`. The answer and `GET /backups` return the full schedule including `nextRunAt` (ISO time of the next automatic backup, or null).
- `DELETE /api/servers/:id?confirm=true&backups=delete|keep`: if the server has backups, `backups` must be given (otherwise `409 BACKUPS_DECISION_REQUIRED`); `keep` leaves the archives in the folder together with a `server.json`

The archives are stored as `.tar.gz` in `<DATA_DIR>/backups/<server ID>/`. What is backed up is the world from `level-name` in `server.properties` (default `world`) with `<name>_nether` and `<name>_the_end`, without `session.lock`; symlinks are skipped. A file that becomes a link to outside of the server folder during the backup is left out or ends the backup with an error, and is never read. Caches that mods rebuild on their own are left out as well: the folders `lss-lod` and `vss-lod` (LOD Server Support) and `DistantHorizons.sqlite` with its `-wal`, `-shm` and `-journal` files. A restore replaces the whole world folder, so the mod builds its cache again. With `includeConfig`, `server.properties`, `ops.json`, `whitelist.json`, `banned-players.json`, `banned-ips.json`, `bukkit.yml`, `spigot.yml`, `paper.yml`, `commands.yml`, `permissions.yml`, `help.yml` and the folders `config` and `defaultconfigs` are added. The archive contains `worldfoundry-backup.json`.

- **Running server:** `save-off`, then `save-all flush`, then waiting for the real confirmation in the console (the texts of Vanilla, Paper, Forge and older versions are recognized, such as "Automatic saving is now disabled", "Saved the game"/"Saved the world", also inside `[Server: ...]`; chat lines trigger nothing; time limits 30 s, 5 min and 30 s), a copy of the world files into `.backup-stage-<id>` in the folder of all servers, where the running server cannot change it (a clone on file systems that support it, such as Btrfs or XFS, else a plain copy), and **always** `save-on` afterwards, also on errors and timeouts. The archive is compressed from that copy after `save-on`, so saving is paused only for the copy; the copy is removed afterwards and at the next start. Without free space for the copy and the archive together, the archive is written while saving is paused, as before. Files other than region files are read into memory right after the flush. A backup never blocks or ends the server; if it is stopped meanwhile, the incomplete backup is discarded. If a very old server does not know `flush`, a plain `save-all` follows.
- **Running server of another game with a save command** (`whileRunning: "save"`: ARK, ARK: Survival Ascended, Palworld, 7 Days to Die, Terraria, Project Zomboid, Astroneer): the save command of the game (`SaveWorld`, `save`, `saveworld`, `DSSaveGame`) goes through its console channel (stdin, RCON, telnet, REST or the console port of Astroneer), then WorldFoundry waits until the save files have not changed for 5 seconds (at most 3 minutes) and copies them. If a file changed during the copy (an autosave), the save and the copy are repeated, at most three times; then the backup fails with `BACKUP_WORLD_BUSY`. A save command the server does not take ends in `BACKUP_SAVE_COMMAND_FAILED`.
- **Running server of a game without a save command** (`whileRunning: "restart"`: Satisfactory, Valheim, V Rising): the server is stopped (it saves while stopping), backed up and started again, also when the backup failed. A manual backup needs `restart: true`; a scheduled one restarts by itself, but waits while players are online, at most 3 hours past its time.
- **Stopped server:** plain archive under the server lock.
- **Restoring:** first unpacks into a folder inside the server folder (zip-slip protection, size limit, contents must match the description), then creates a safety backup of the current state (if that fails, the restore aborts) and swaps the folders last; on an error everything is reset, the old world is preserved.
- **Schedule and retention:** every N hours, or at set times of day (one or several, every day or every N days, in the given time zone, so 03:00 stays 03:00 across daylight saving time); also while the server is running, and a stopped server with an unchanged world is skipped. The schedule is stored in the database and survives restarts; a time missed while the application was not running is made up once after the start. After an automatic backup, only older **automatic** ones beyond `keepLast` are deleted, broken ones (see the check below) first and then the oldest (while scheduled backups are checked, the newest one found fine stays until a newer one is fine, so there can be one more than `keepLast`), never hand-made and safety backups. Lowering `keepLast` deletes the extra automatic backups at once. When the disk has no room for the next automatic backup, the automatic backups that would be pruned after it anyway (all beyond `keepLast - 1`, in the same order, the newest one found fine last) are deleted before it starts; with `keepLast: 1` the old backup is thus replaced instead of the new one failing.
- A failed backup is logged, stored as a record with an error text, reported as an event and shown in the server console. Free disk space is checked before writing (a `507 DISK_FULL` message in the record). Interrupted backups are marked as failed at start, partial files are deleted.
- **Checking a backup:** the archive is read to its end (with the checksum of the gzip file) and unpacked with the code and limits of a restore into a folder of its own, `<DATA_DIR>/tmp/backup-checks/`, never into the server folder. Its description has to pass the rules of a restore, every world and configuration item it names has to be there, and the size has to match the recorded one (within 1 MiB). Minecraft's `level.dat` (or `level.dat_old`) has to be readable, and the SQLite saves of ARK: Survival Ascended and Project Zomboid have to begin like one. The folder is deleted afterwards, also after an error or, at the next start, a crash. The archive and the server are not changed, and the lock of the server is not taken.
  - Each backup carries `check`: `progress` (`waiting`, `running` or `null`), `state` (`null` not checked, `ok`, `broken`, `failed`), `at`, `error` and `errorRef`. `broken` means that the archive itself is at fault. `failed` means that the check could not be made (no space, no permission, ended early); it never replaces an earlier `ok` or `broken`. Changes arrive as `backup.changed`. Backups made by versions without this check and ones brought back from the backup target are not checked.
  - Scheduled backups are checked by themselves while `GET`/`PUT /api/system/backup-check` `{ automatic }` is on (owner only, the default).
  - One check runs at a time, slowed down to about half of a core or disk, and only while no backup is made or restored. When one begins, or an import, export, copy or version change looks at the free space, the check gives way and starts again afterwards; after giving way five times in a row it ends as `failed`. Deleting, pruning or restoring the backup ends its check first, and `verify` answers `409 SERVER_BUSY` until that is done; the archive is never deleted while it is read.
  - A broken backup is written to the server console and the activity list (`backup.broken`), sent as the event `backup.broken` and as the notification `backupBroken`.

### Backup copies

Owner only. Every finished backup can be copied to a second place: a folder (second disk or mounted NAS share) or an rclone remote. See [CONFIGURATION.md](CONFIGURATION.md#backup-copies-nas-or-cloud).
- `GET /api/system/backup-target`: the target (`null` when off), `status` (`reachable`, `error`), `rclone` (version of the installed rclone or `null`), counts of copies (`copied`, `pending`, `failed`), `lastCopy` and the daily database backup (`lastAt`, `lastError`, `lastCopied`, `directory`, `files`)
- `PUT /api/system/backup-target` with `{ kind ("directory" or "rclone"), target, keepLast (1 to 365, default 14), database (default true) }`: a folder must exist and is marked with a file `.worldfoundry-backups`; a copy is only written while that marker is there, so nothing lands below an unmounted share. Backups made before are copied afterwards.
- `DELETE /api/system/backup-target`: no more copies; the copies already made stay
- `POST /api/system/backup-target/sync`: copies all backups without a copy again (answer `{ queued }`)
- `GET /api/system/backup-target/copies` (`?serverId=` for one server) answers `{ servers: [{ id, name, game, exists, archives: [{ name, createdAt, kind, sizeBytes, local }] }], databases: [{ name, createdAt, sizeBytes, localFile }] }`. Only files with names WorldFoundry writes are listed; `name` and `game` of a deleted server come from an index on the target and may be `null`
- `POST /api/system/backup-target/copies/fetch` with `{ serverId, name, targetServerId? }` brings an archive into the backups of its server, or of `targetServerId` (same game) when the original is gone: `202 { job }`. `POST …/copies/database` with `{ name }` puts a database copy next to the daily ones without using it. `GET …/copies/jobs` lists the running and last finished jobs (`status` `running`, `done`, `failed`; `phase` `download`, `check`; `backupId`, `localFile`, `error`). Errors: `409 BACKUP_TARGET_NONE`, `409 BACKUP_TARGET_UNAVAILABLE`, `409 BACKUP_COPY_PRESENT`, `409 BACKUP_FETCH_IN_PROGRESS` (one per server), `404 BACKUP_COPY_MISSING`, `422 BACKUP_OTHER_GAME`, `507 DISK_FULL`
- `POST /api/system/database-backup`: saves the database of WorldFoundry now (also done once a day) into `<DATA_DIR>/backups/_worldfoundry`, the newest 7 stay; with `database: true` it is copied to the target as well

Each backup in `GET /backups` carries `offsiteState` (`null`, `pending`, `copied`, `failed`), `offsiteError` and `offsiteAt`. In the target, only the newest `keepLast` copies per server are kept; other files there are never touched.

## Importing and exporting worlds

An existing world (with or without mods) can be brought in and out as an archive. In the interface: "New server" → "Minecraft server from an existing world" (`/new/world`) as well as, on a server's page under "Backups", the sections "Export world" and "Replace world" (only while the server is stopped); each backup can additionally be exported as a world archive.

**Export** (per server, paths below `/api`):

- `POST /servers/:serverId/exports` with `{ format: "zip"|"tar.gz", mods: "none"|"manifest"|"jars", includeConfig }` starts the export (`202`, `{ export }`). `GET /exports/:exportId` shows `status` (`running`, `ready`, `failed`), `GET /exports/:exportId/download` delivers the file as a stream with `Content-Length`, `DELETE /exports/:exportId` cleans up (each checks that the caller still has access to the export's server, `403 SERVER_FORBIDDEN` otherwise). Finished exports stay for about 30 minutes in `<DATA_DIR>/tmp/exports`.
- `POST /servers/:serverId/backups/:backupId/export` with `{ format }` exports a backup as a world archive.
- The archive contains the world (`level-name`, `_nether`, `_the_end`) and `worldfoundry-export.json` (format, app version, Minecraft version, loader and loader version, mods with name, file name, SHA-1/SHA-512, Modrinth project/version, active/disabled, side, export time); with `includeConfig` the configuration files, with `mods: "jars"` the jar files in `mods/` or `plugins/`. If the server is running, as with backups `save-off`, `save-all flush`, archiving, always `save-on` applies. The archive is first written to `<DATA_DIR>/tmp` (free disk space is checked); this way the server's saving does not depend on the download speed.

**Import:**

- `POST /imports[?serverId=<id>]`: The upload is the raw request body (`Content-Type: application/octet-stream`, not multipart), is written to disk in chunks and is limited by `IMPORT_MAX_MB` (default 262144, i.e. 256 GB; `413 IMPORT_TOO_LARGE`). There is no time limit for the request, so archives of 50 GB and more work; the free disk space is checked up front for the upload and the unpacked world (`507 DISK_FULL`, with `neededMb` and `freeMb` in the params; see [World import and disk space](CONFIGURATION.md#world-import-and-disk-space)). With `serverId` it is meant for replacing the world of that stopped server. Answers `202`; the check runs in the background, `GET /imports/:importId` returns `status` (`analyzing`, `staged`, `applying`, `done`, `failed`) and the analysis. Also `GET /imports/limits` and `DELETE /imports/:importId`.
- `.zip` and `.tar.gz` are accepted: a WorldFoundry export, a single-player world (`level.dat` in the root folder or one level deeper, also with `DIM-1`/`DIM1`) or a whole server folder with `server.properties`, world and `mods/`. Rejected are zip-slip, symlinks, too many entries, too much unpacked data, a conspicuous ratio of unpacked to packed size (`ARCHIVE_UNSAFE`, `ARCHIVE_TOO_LARGE`, `ARCHIVE_BOMB`) and Bedrock worlds. Intermediate states are in `<DATA_DIR>/tmp/imports` and are deleted after errors, cancellation, timeout (2 hours) and at start.
- Analysis: `level.dat` is read with a custom NBT reader (`Version.Name`, `DataVersion`, name, game mode, hardcore, Forge mod list from `FML`/`fml`, `ServerBrands`). If the version name is missing, the version is estimated from the `DataVersion`; with neither ("older than 1.9"), the version must be chosen yourself. Mods are recognized from `fabric.mod.json`, `quilt.mod.json`, `META-INF/mods.toml`, `neoforge.mods.toml`, `mcmod.info`, `plugin.yml` and the manifest. Loader, loader version (the recommended one) and Minecraft version are suggested.
- `POST /imports/:importId/review` with `{ loader, mcVersion }` returns hints about the chosen target (a world newer than the server blocks with `WORLD_NEWER`; an older world, mods without a matching loader, a switch between Fabric/Forge and others need a confirmation) and the mod comparison: jar files are recognized on Modrinth through their SHA-512 (then they are updatable), mods without a file are found through project ID, slug or search; `not-found` means missing.
- `POST /imports/:importId/create-server` with `{ server: <as POST /servers>, importConfig, selection: { jars, install }, acknowledged }` creates the server (EULA as given, free port), puts the world in place, places the chosen jar files (the scan makes them manageable as manual mods and links them to Modrinth through the hash) and installs chosen Modrinth mods including dependencies after the server installation.
- `POST /servers/:serverId/world/replace` with `{ importId, acknowledged }` only while the server is stopped: safety backup, then swapping the folders; on an error everything is reset.

All games except Minecraft use the same export routes (`mods` is ignored); the server must be stopped. The archive holds the folders of the game's backup layout and `worldfoundry-game-export.json` (`game`, `levelName`, `worlds`, `configItems`).

- `POST /servers/:serverId/game-world/import?fileName=<name>` with the raw file as the body (`application/octet-stream`), only while the server is stopped. Accepted: a WorldFoundry export or backup of the same game (Zomboid profile names are renamed to this server's profile), or the game's own format anywhere in a `.zip`/`.tar.gz`: a Zomboid save folder (`map_ver.bin`, plus `db/<name>.db` next to `Saves/`), Satisfactory `.sav` files (also a single `.sav` without an archive), an ARK `SavedArks` folder, a map folder of ARK: Survival Ascended with `<Map>_WP.ark`, a Valheim world (`<name>.fwl` with `<name>.db`), a 7 Days to Die save folder with `main.ttw`, a Palworld world folder with `Level.sav`, a Terraria `.wld` file (also without an archive), a V Rising save folder with `AutoSave_<n>` folders, Astroneer `.savegame` files (also a single one without an archive). The world becomes a manual backup (note "Imported from …") and is restored like one, with a safety backup of the current world first. Answer: `{ backup, safety, warnings, warningRefs, imported: { worlds, configItems } }`. Errors: `422 IMPORT_NO_WORLD`, `422 IMPORT_WRONG_GAME`, `422 BACKUP_INVALID` (the description in the file is damaged or names an invalid world), `409 SERVER_RUNNING`, `409 BACKUP_IN_PROGRESS`. Once the upload is received and unpacked, and until the world is in place, starting the server and everything else that `reset-world` shuts out are refused with `409 SERVER_BUSY` (a restore while the import itself restores with `409 BACKUP_IN_PROGRESS`, a second import with `409 IMPORT_IN_PROGRESS`); other changes, such as saving a settings file or deleting a backup, wait until the import is done.
- Dimensions: Vanilla, Fabric, Forge and NeoForge store Nether and End in the world folder (`DIM-1`, `DIM1`), Paper next to it (`<name>_nether/DIM-1`, `<name>_the_end/DIM1`). On import, the data is rearranged into the format of the target server; the single-player save from `level.dat` is taken over as `playerdata/<UUID>.dat`.

**Reset** (every game):

- `POST /servers/:serverId/reset-world` with `{ backup: true | false }` (required, no default) removes the world of a stopped server; the game creates a new one at the next start (in Satisfactory, a new game has to be created in the Server Manager). Answer: `{ safety }`, the safety backup made first, or `null` with `backup: false`. If the backup fails, nothing is removed. The world is what a clone without the world leaves out, so settings, mods, ports, passwords and backups stay (also `serveradmin.xml` and a map named in the settings of 7 Days to Die, and `data/Server` of Project Zomboid). Errors with `409`: `SERVER_RUNNING`, `SERVER_NOT_INSTALLED`, `WORLD_RESET_NO_WORLD`, `WORLD_RESET_IN_PROGRESS`, `BACKUP_IN_PROGRESS`, `INSTALL_IN_PROGRESS`, `SERVER_BUSY`, `WORLD_RESET_SHARED` (the world lies outside the server folder or behind a link, such as Satisfactory on Windows). While a reset runs, starting, installing, updating, copying, deleting and exporting the server, backups, restores, imports and version changes are refused with `409 WORLD_RESET_IN_PROGRESS`; a due scheduled backup waits for a later pass. Other changes, such as settings, wait until the reset is done.
- The world is first moved into `.reset-old-<id>` in the server folder by renames; if one fails, everything is moved back. Only when all of it is there, the folder becomes `.reset-done-<id>` and is deleted. After a crash, the next start of WorldFoundry puts the world back from `.reset-old-<id>` and deletes `.reset-done-<id>`. If something new lies in the place of the old world, the folder stays and the log names it.

## Installation log

`GET /api/servers/:id/install-log?tail=500` (1 to 5000) returns `{ lines: [{ seq, time, text }], totalLines, truncated }` from `install.log` (the file is read only if it is a regular file; control characters are removed). `seq` is the line number in the file and is also in every `install.log` event; this is how the interface merges file and live lines without duplicates and gaps.

## Autostart

`PATCH /api/servers/:id` with `{ autoStart: true }`. After the application starts (after the recovery of interrupted installations and backups), these servers are started one after another and without blocking the web server, in the order of creation, only with an accepted EULA and a finished installation. If Java is missing, it is installed first, before the next server follows. An error is logged and shown as the status (`crashed` with a message) of the affected server; the others start anyway. Starting WorldFoundry together with the computer is handled by the Windows service or the systemd service of the installation packages.

## Restart after a crash

`PATCH /api/servers/:id` with `{ restartOnCrash: true | false }` (on by default). A server that exits unexpectedly is started again after 10, 30 and 60 seconds; when it crashes a fourth time within 30 minutes it stays down. Each step is a console line and the event `server.crash-restart` (`attempt` 1 to `max`, or `null` when it gave up; `delaySeconds`). `POST /api/servers/:id/stop` while a restart is pending cancels it. A server that could not be started at all (a missing Java runtime, a port in use) is not restarted.

## What is wrong?

After a crash or a start that failed, `status.diagnosis` says why; the event `server.crashed` carries the same object. It is `null` or absent without a problem, stays until the server is online again, and is known again after a restart of WorldFoundry.

```json
{
  "at": 1766400000000,
  "startedAt": 1766399900000,
  "exitCode": 1,
  "signal": null,
  "phase": "start",
  "causes": [{ "code": "port-in-use", "params": { "port": 25565 }, "confidence": "sure", "action": { "code": "change-port", "target": null } }]
}
```

- `startedAt` is `null` when no process was created. `phase` is `running` when the server had been online.
- `causes` holds at most three entries, best first. An empty list means that the reason was not recognised. `confidence` is `sure` or `likely`.
- `code`, `params` and `action.code` are fixed codes for the interface to word, never finished text (the lists are in `packages/backend/src/diagnosis/types.ts`). `action.target` is the id of a mod or `null`. An action only names a place in the interface; it changes nothing.
- `params` can hold names of mods and files from the log. They are shortened and hold no control characters, paths or addresses, but they are untrusted text.

The rules look only at what the server itself printed in this run (the last 500 lines) and at the crash report it names. A guest does not get the diagnosis.

## Planned restarts

`PATCH /api/servers/:id` with `{ restartSchedule: { times: ["04:00", "16:00"], timeZone: "Europe/Berlin", warnMinutes: 5 } }` or `{ restartSchedule: null }` (off). A server that is online at one of the times is restarted; a server that is stopped stays stopped, and a time missed while WorldFoundry was not running is not caught up. `warnMinutes` (0 to 60) before the restart and once more one minute before, the players are told in the game (Minecraft and Terraria `say`, both ARK games `ServerChat`, Palworld `broadcast`, 7 Days to Die `say`, Project Zomboid `servermsg`, V Rising `announce`; Valheim, Satisfactory and Astroneer have no such command, so only the console shows it). The server answers `restartSchedule` and `nextRestartAt`.

## Stop when empty

`PATCH /api/servers/:id` with `{ idleStopMinutes: 30 }` (5 to 1440) or `{ idleStopMinutes: null }` (off by default). Once the server has been online with a known player count of zero for that many minutes without interruption, WorldFoundry writes a console line and stops it cleanly (same as `POST /api/servers/:id/stop`, so `restartOnCrash` does not start it again and planned restarts skip it while offline). For console-counted games (Minecraft `list`, Project Zomboid `players`, Terraria `playing`), WorldFoundry asks the server to confirm the count once the idle time is reached; if players are online or the server does not give a recognised answer, the server stays up and is checked again after another full idle period. The clock starts when the server becomes online, resets whenever a player joins or the player count is unknown (including failed polling such as RCON being down), and waits while a backup, a planned restart countdown or an import of the server is running. Changes apply at once on a running server. `idleStopAvailable` on the server tells whether the game and its settings can report the player count; setting `idleStopMinutes` when it is `false` (for example Valheim with crossplay enabled) fails with `422 IDLE_STOP_UNSUPPORTED`.

## Notifications

Owner only. Up to 10 webhook targets (Discord, ntfy or plain JSON), each with its own event selection, optional server restriction, bounded in-memory delivery queue (100 messages per target, oldest dropped) and retry backoff.

- `GET /api/system/notifications` → `{ targets: [{ id, name, format, urlHost, urlHint, enabled, events, servers, lastResult }] }`. The full webhook address is never returned, only its host and a masked hint. An existing single-webhook setting is migrated on read without loss (preserving its address and events, with new optional events off).
- `POST /api/system/notifications/targets` with `{ name, format? ("discord", "ntfy", "json"), url (http(s)), enabled?, events?, servers? (list of server ids or null = all) }` → `201 { target }` (`409 NOTIFY_TARGET_LIMIT` once 10 targets exist).
- `PATCH /api/system/notifications/targets/:targetId` with any of `{ name, format, url, enabled, events, servers }` → `{ target }` (`404 NOTIFY_TARGET_NOT_FOUND`). Omitting `url` keeps the stored address. Disabling a target drops its pending queue. Deleting a server removes its id from restricted lists without turning a restriction into `null` (all servers).
- `DELETE /api/system/notifications/targets/:targetId` → `204` (`404 NOTIFY_TARGET_NOT_FOUND`), dropping its queue.
- `POST /api/system/notifications/targets/:targetId/test` sends one test message immediately and updates `lastResult` (`404 NOTIFY_TARGET_NOT_FOUND`, `502 NOTIFY_FAILED` with the reason, never the URL).

Events: `crash`, `crashGaveUp`, `backupFailed`, `backupCopyFailed`, `backupBroken` (a check found a broken backup), `diskLow` (less than 5 % or 5 GB free, once per crossing), `loginBlocked` (five failed sign-ins), `update` (new release or failed update), `modUpdates` (once per new list), plus optional activity events (off by default and for migrated targets): `serverStarted`, `serverStopped` (stops by a person, schedule or idle stop; not during application shutdown), `playerJoined`, `playerLeft`. Player joins and leaves on one server within 30 seconds are bundled into one message, with untrusted names sanitized and escaped for Discord (`allowed_mentions: { parse: [] }`). A `crash` message has a second line with the most likely cause when one was recognised. Alert events for the same server are sent at most once a minute; server restrictions filter server-scoped events.

Deliveries forbid redirects (`redirect: "error"`) and time out after 10 seconds. Network errors, timeouts, `429` and `5xx` responses are retried at most 3 more times (after 10 s, 1 min, 5 min, respecting `Retry-After` up to 10 min); other `4xx` responses are not retried. `lastResult` reports `{ at, ok, error }` for the last attempt without the URL. Addresses are stored encrypted in the database and never written to logs.

## Discord bot

Owner only. Set-up and rights are described in [Configuration](CONFIGURATION.md#discord-bot).

- `GET /api/system/discord` → `{ discord: { tokenSet, tokenHint, applicationId, guildId, enabled, announceStarts, people, inviteUrl, state } }`. The token is never returned, `tokenHint` holds its last four characters. `state` is `{ phase, botName, problem, retryAt }`: `phase` is `off`, `connecting`, `connected` or `error`; `problem` is `token`, `application`, `endpoint`, `intents`, `guild`, `unreachable`, `rateLimited`, `gateway`, `secret` or `null`; `retryAt` is the time of the next attempt, or `null` when none is planned.
- `PATCH /api/system/discord` with any of `{ token, applicationId, guildId, enabled, announceStarts, people }` → `{ discord }`. Ids are strings of digits. `people` replaces the whole list (at most 50, each user once): `[{ userId, name, access ("view", "start", "manage"), servers (list of server ids) }]`; ids of servers that do not exist are left out. `422 DISCORD_INCOMPLETE` when the bot is switched on without a token, application id or guild id. A change of the people applies to the next command. Switching the bot off closes the connection and tries to remove its commands from the Discord server; switching it on registers them again.
- `DELETE /api/system/discord` deletes the token and the people, closes the connection and tries to remove the commands from the Discord server → `{ discord }`.
- `POST /api/system/discord/test` asks Discord about token, application and Discord server → `{ result: { ok, botName, problem } }` (`422 DISCORD_INCOMPLETE`). A bot that is switched on but not connected connects again after a test without a problem.

Starts, stops and restarts by the bot are in the [activity log](#activity) with the `actorKind` `discord`, `actorName` `Discord: name (user id)` and the action of the matching route.

## Authentication

`GET /api/auth/status` (`authRequired`, `authenticated`, `credential` = `none | token | password`, `role` = `owner | operator | guest | null`, `name` = the account name or `null`, `servers` = the server ids an account may use or `null` for all), `POST /api/auth/login` with `{ "token": "…" }` (also `{ "password": "…" }`; with `{ "username": "…", "password": "…" }` for an account of a friend, `401 INVALID_LOGIN` for a wrong name or password alike; `429 TOO_MANY_ATTEMPTS` with `Retry-After` after too many failures of the address or, from the internet, of the account, see [Security](CONFIGURATION.md#security); wrong `Authorization: Bearer` tokens have a limit of their own with the same answer on every route that needs a login), `POST /api/auth/logout` (ends this session), `POST /api/auth/logout-all` (ends every session; the bearer token stays valid), `GET /api/auth/guest` and `PUT /api/auth/guest` with `{ password: string | null }` (the guest password; `409 GUEST_NEEDS_LOGIN`, `422 PASSWORD_TOO_WEAK | GUEST_PASSWORD_SAME`, `429 TOO_MANY_ATTEMPTS` after 30 passwords for guests and accounts within 15 minutes), `GET /api/guest/servers` (what a guest sees; a guest may otherwise only call `POST /api/servers/:id/start|stop|restart`, anything else is `403 GUEST_FORBIDDEN`), `POST /api/auth/password` with `{ currentPassword?, newPassword }` (`403 CURRENT_PASSWORD_WRONG`, `422 PASSWORD_TOO_WEAK | PASSWORD_UNCHANGED`, `429`). Details: [CONFIGURATION.md](CONFIGURATION.md#web-interface-password).

### Signed-in browsers

Owner only. `GET /api/auth/sessions` lists every browser signed in now: `{ sessions: [{ id, kind (owner, guest, member), role, name, createdAt, lastSeenAt, userAgent, ip, current }] }`, newest activity first; `current` marks the browser that asks. The `id` is a SHA-256 of the cookie, not the cookie itself. `DELETE /api/auth/sessions/:id` signs out that one browser (`204`, `404 SESSION_NOT_FOUND`), its open sockets close and it has to sign in again. The bearer token for scripts has no session and does not show up.

### Two-step login

The owner can add a second step to the web login: a six-digit code of an authenticator app (TOTP, RFC 6238: SHA-1, 30 seconds). `GET /api/auth/totp` (`{ enabled, available }`), `POST /api/auth/totp/setup` with `{ currentPassword }` answers `{ secret, uri }` (base32 key and `otpauth://` link; valid for 15 minutes), `POST /api/auth/totp/enable` with `{ code }` switches it on (both answer `409 TOTP_ALREADY_ENABLED` while it is already on), `POST /api/auth/totp/disable` with `{ currentPassword, code }` switches it off. While it is on, `POST /api/auth/login` of the owner needs `code` as well: without it the answer is `401 TOTP_REQUIRED` (the password was right), a wrong or already used code is `401 TOTP_INVALID` and counts as a failed sign-in. Each code works once. The access token in the `Authorization: Bearer` header (scripts) is not affected. `worldfoundry reset-password` on the machine also switches two-step login off.

### Accounts and roles

The owner (password or `AUTH_TOKEN`) may do everything. Accounts of friends have the role `operator` (everything under `/api/servers/:id/…` except deleting the server, cloning it or copying it via a version change, uploading custom mods and changing Java/JVM options, memory/CPU limits or the isolation, plus what the pages need to read) or `guest` (like the guest password), and either every server (`servers: null`) or a list of server ids. A request to a server outside the list is `403 SERVER_FORBIDDEN`, anything else the role does not allow is `403 ACCOUNT_FORBIDDEN` (`GUEST_FORBIDDEN` for guests). `GET /api/servers`, `GET /api/guest/servers`, `/api/events`, `GET /api/system/disk` (`backups`), `GET /api/system` (`managedJava[].inUseBy`), `GET /api/java/runtimes` (`managed[].inUseBy`) and `/api/exports/:exportId` only expose servers the account may see. The OpenAPI description names the roles of every route in `x-worldfoundry-roles`.

Owner only: `GET /api/auth/users` (list of `{ id, name, role, servers, createdAt, lastLoginAt }`), `POST /api/auth/users` with `{ name, password, role, servers? }` (`201`; `409 ACCOUNTS_NEED_LOGIN` without a login, `409 USER_NAME_TAKEN`, `422 PASSWORD_TOO_WEAK | ACCOUNT_PASSWORD_SAME`; `429 TOO_MANY_ATTEMPTS` after 30 passwords for guests and accounts within 15 minutes), `PATCH /api/auth/users/:userId` with any of these fields (a new password, role or server list applies to the open sessions at once; a new password ends them), `DELETE /api/auth/users/:userId` (`204`, `404 USER_NOT_FOUND`; the account's sessions end). An account changes its own password with `POST /api/auth/me/password` and `{ currentPassword, newPassword }`; the answer carries the new session cookie and the other sessions of the account end. Deleting a server removes it from every list.

`POST /api/auth/users/:userId/logout` signs an account out everywhere (`{ ended }`, the number of browsers; `404 USER_NOT_FOUND`).

### Invitations

Owner only: `GET /api/auth/invites` (open invitations, newest first: `[{ id, name, role, servers, createdAt, expiresAt }]`), `POST /api/auth/invites` with `{ name, role, servers?, hours? }` (`hours` 1–720, default 72) answers `201 { invite, token }`; the link is `<address>/invite#<token>`, and the token appears in no other answer. `409 ACCOUNTS_NEED_LOGIN | USER_NAME_TAKEN | INVITE_EXISTS | INVITE_LIMIT` (at most 50 open ones). `DELETE /api/auth/invites/:inviteId` takes one back (`204`, `404 INVITE_NOT_FOUND`).

Without a login: `POST /api/auth/invites/check` with `{ token }` → `{ name, role, expiresAt }`, and `POST /api/auth/invites/accept` with `{ token, password }`, which creates the account, uses the invitation up and answers like a login, with the session cookie. Both answer `404 INVITE_INVALID` for a token that is unknown, used, expired or taken back; a refused password (`422 PASSWORD_TOO_WEAK`) leaves the invitation valid. After 10 such `404` answers within 5 minutes an address gets `429 TOO_MANY_ATTEMPTS`.

### Activity

`GET /api/activity?serverId=&before=&limit=` (newest first, `limit` 1–200, default 50): `{ entries: [{ id, at, actorKind, actorName, action, serverId, detail }], nextBefore }`. `actorKind` is `owner`, `guest` (the shared guest password), `member` (an account, `actorName` is its name), `discord` (somebody using the [Discord bot](#discord-bot)) or `anonymous` (a failed sign-in, `detail` holds the address and the name tried). `action` is `login`, `login.failed`, `password.changed`, `guest-password.set | removed`, `account.created | changed | deleted`, `sessions.ended`, `console.command` (sent over the console socket, `detail.command`) or `METHOD /route/pattern` for every other successful change made through the API. Operators see only entries that belong to servers they may see (never global entries without a server, such as sign-ins, account changes or system settings); guests have no access. Entries are kept for 90 days.

## WebSockets

Both endpoints send JSON messages. Slow clients (more than 1 MiB of unsent data) are disconnected.

- `ws://<host>/api/servers/:id/console?history=1000`: on connect `{type:"status",status}` and `{type:"history",lines}`, afterwards `{type:"line",line}` and `{type:"status",status}`. The client sends `{type:"command",command,id?}` and receives `{type:"ack",id?}` or `{type:"error",code,message,id?}`; `{type:"ping"}` is also answered. Errors and invalid JSON do not close the connection. A line has `seq`, `time`, `stream` (`stdout`, `stderr`, `system`, `input`) and `text`.
- `ws://<host>/api/events`: first `{type:"snapshot",servers}`, afterwards `server.status`, `server.metrics`, `server.crashed`, `server.changed`, `install.state`, `install.progress`, `install.log` (with `seq` and `time`), `java.install` (`major`, `state`, `phase`, `percent`, `message`), `backup.changed`, `backup.broken` and `mods.updates`. The state `preparing` arrives as `server.status`. The self-update additionally sends `update.state`.
