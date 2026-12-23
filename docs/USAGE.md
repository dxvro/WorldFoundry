# WorldFoundry: Using the web interface

> **WorldFoundry is not an official product of any game publisher.** The disclaimer of each game is in [TRADEMARKS.md](../TRADEMARKS.md).
> NOT AN OFFICIAL MINECRAFT PRODUCT. NOT APPROVED BY OR ASSOCIATED WITH MOJANG OR MICROSOFT.

This page describes the web interface and how servers are created, installed and started. Installation of WorldFoundry itself is in [INSTALL.md](INSTALL.md), settings are in [CONFIGURATION.md](CONFIGURATION.md), and the HTTP interface is in [API.md](API.md).

> The web interface is in English.

**Contents**

- [Web interface](#web-interface)
- [Creating, installing and starting servers](#creating-installing-and-starting-servers)
  - [Updating a game server](#updating-a-game-server)
  - [Supported loaders](#supported-loaders)
  - [Java detection](#java-detection)
  - [Automatic Java installation](#automatic-java-installation)
- [Worlds, backups and mods](#worlds-backups-and-mods)

## Web interface

The interface is a dark operations dashboard for phone, tablet and desktop. It offers:

- **Overview** with status, CPU, memory, players, join address with one-click copy (using the configured public address when set, else LAN or browser host), and start/stop/restart/force-stop per server, live through `/api/events`. The status filter, the game filter and the sort order are remembered in the browser, and **Stop all** stops every running server after a question. Global search opens with `Ctrl+K` / `Cmd+K`.
- **Wizard** for new servers: loader, version with a snapshot switch, loader version, port, a memory slider up to the real maximum of the computer, a Java warning and an EULA checkbox that is empty by default. A live installation log and a retry option for failures follow.
- **Mods:** a switch per entry (switched-off entries are dimmed, filter All/Active/Disabled and a search box over name and file name), dialogs for "disable anyway" and a message listing the dependencies that were enabled along with a mod, "Disabled" with "Enable" in the store, and the view "Update backups" with "Clean up".
- **Backups:** a separate area per server with list, create (with an optional note), editing notes, download, [checking](CONFIGURATION.md#checking-backups) whether it can be restored, restore with confirmation, delete and schedule, and [resetting the world](#resetting-the-world); the owner can also bring copies back from the [backup target](CONFIGURATION.md#backup-copies-nas-or-cloud); when a server with backups is deleted, you choose whether to delete or keep them.
- **Java:** progress in the wizard, in the installation area and on the server page, a list of runtimes with their origin in the configuration including "Install Java N" and "Remove"; instead of the dead end "set Java runtime", a start error offers "Install Java N". The warning about missing Java in the wizard now appears only with `JAVA_AUTO_INSTALL=false`.
- **Server page** with the areas Console (history, live lines, command history, filter, copy and download of the shown lines, reconnecting without gaps or duplicates; **Log files** next to it shows the logs and crash reports in the server folder with a search and a download, and after a crash the server page says what is wrong and links to the new crash report), Configuration (`server.properties`, Java, memory, EULA, rename, delete with name confirmation), Mods or Plugins (Paper), and Mod store or Plugin store.
- **What is wrong?** After a crash or a failed start, the server page (Overview and Console) names the cause in plain words, for example too little memory, a port in use, the wrong Java or a missing mod, with a button to the place where it can be solved. The overview lists all servers with a problem. A cause that is not certain is marked "Probably", and a reason that is not recognised is called that. Nothing is changed by itself, and nothing is sent to the internet.
- **Settings files** (all games except Minecraft, which has its own forms): a text editor with a search (Ctrl+F), Ctrl+S to save, the position of the cursor and a question before unsaved changes are lost. For `GameUserSettings.ini` and `Game.ini` of both ARK games there is also a form with explanations, defaults and a search; **Form** and **Text** show the same unsaved changes.
- **System**, in the tabs General and updates, Network and access, Friends (invitation links, accounts and the connection for friends), Backups and notifications, Integrations (CurseForge and the [Discord bot](CONFIGURATION.md#discord-bot)) and Activity (each with its own address, such as `/system/access`), with the version, **Network & access** (addresses on the home network, bind address, port, host names, restart), **Password** and **Two-step login** (QR code, link and key), **Notifications** (up to 10 Discord, ntfy or JSON webhooks with per-target events, optional start/stop and bundled player notifications, server filter, masked addresses, automatic retries, per-target test and last delivery status), the **CurseForge** API key, updates and history.
- **Notice** "Not an official Minecraft product. Not approved by or associated with Mojang or Microsoft." on every page (sidebar or footer, also at 360 px) and on the login page.
- **Login**, as soon as `AUTH_TOKEN` or a password is set; a `401` anywhere leads back to the login.

The interface needs no internet access: fonts are bundled and there are no CDN scripts. The only external images are the icons from Modrinth (`cdn.modrinth.com`); if they are missing, a letter tile is shown. It uses no browser features that are available only over HTTPS or localhost, so it also works over `http://<LAN IP>`. All texts from servers and Modrinth are rendered as text, never as HTML. HTML responses carry `Content-Security-Policy` (own sources only, images additionally from `cdn.modrinth.com`), `X-Frame-Options: DENY` and `X-Content-Type-Options: nosniff`. The host, origin and login checks apply unchanged; the interface itself (HTML, scripts, fonts) can be fetched without logging in, every path below `/api` cannot (see [Security](CONFIGURATION.md#security)).

## Games

**New server** first asks for the game. Every server page has a console and a configuration tab; the other tabs depend on the game.

| Game | Server files | Tabs besides console and configuration | Notes |
| --- | --- | --- | --- |
| Minecraft: Java Edition | Official source of the loader | World settings, Players, Mods, Mod Store (Modrinth, CurseForge with your own API key), Backups | Backups also while the server runs. Move to another Minecraft version, create a copy on it, or update an installed Modrinth modpack with a three-way preview and automatic safety backup (Configuration). Automatic search for mod updates. |
| Project Zomboid | SteamCMD (app 380870) | Settings files, Players, Steam Workshop, Backups | Admin password for the game is created by WorldFoundry. Backups also while the server runs (it saves first). |
| Satisfactory | SteamCMD (app 1690800) | Settings files, Players (count), Mods (ficsit.app), Backups | Claim the server in the game after the first start. Linux keeps each server apart; on Windows saves are shared. |
| ARK: Survival Evolved | SteamCMD (app 376030) | Settings files, Players, Steam Workshop, Backups | Commands, players and the clean stop go through RCON with the admin password WorldFoundry creates. |

For ARK: Survival Ascended, the game settings (Configuration) have a switch for BattlEye, the anti-cheat; it is off by default and works only when WorldFoundry runs on Windows. Its Crossplay tab switches crossplay on (default, all platforms) or off (Steam only, `-ServerPlatform=PC`).

Valheim and V Rising have a Mods tab for Thunderstore: search, install with all dependencies and the BepInEx mod loader, and remove, while the server is stopped. Settings of mods in `server/BepInEx/config` stay on install, update and removal, and the log of BepInEx is among the log files of the server. For Valheim, players need the same mods. Most V Rising mods run on the server only; players need just the ones marked "Players". On the first start with mods, and the first one after a game update, BepInEx prepares V Rising for them: this takes several minutes, needs an internet connection (`unity.bepinex.dev`), and uses much CPU and memory. The server stays on "starting" meanwhile and is not stopped.

Terraria has two server programs, chosen in the create wizard or later, while the server is stopped, in the game settings (Configuration):

- **Terraria (official server)**, the default, from terraria.org.
- **tModLoader**, for mods, from its releases on GitHub. Mods from the Steam Workshop are installed in the Mods tab. It runs on x64 Windows and Linux only. On Linux it needs the library ICU (`sudo apt install libicu-dev` on Debian or Ubuntu).

What to know about tModLoader:

- Every player needs tModLoader too. It is free on Steam for owners of Terraria. Missing mods they get from the server when they join.
- It has an older version of Terraria than the official server, so it cannot open the worlds of that one. Each program therefore has worlds of its own: `worlds` and `worlds-tmodloader`. A change of the program never touches those of the other. Backups, exports and the reset cover the worlds of the chosen program; to restore a backup of the other one, change the program first.
- After a change the server has to be installed again before it starts. Until that has worked the old program stays, and you can go back to it without an installation.
- It needs .NET 8, which Microsoft has not supported since 2026-11-10: there are no security updates for it any more. WorldFoundry installs the last version from Microsoft into the program folder of the server (`server/dotnet`), only for this server. [Isolating the game servers](CONFIGURATION.md#isolating-game-servers) limits what a mod or a flaw can reach.
- If a mod fails to load, tModLoader switches it off and starts without it. The console then shows a warning; the reason is in `server.log` (Console > Log files).
- Settings, mods and tModLoader's own copies of the worlds are in `tmodloader`. The settings of mods (`tmodloader/ModConfigs`) are part of a backup that includes the settings; the mods are not, as they can be installed again. An older WorldFoundry that does not know them yet refuses such a backup. A copy of a server has the mods and their settings.

The Mods tab of a server with tModLoader, while the server is stopped:

- **Mods are programs written by strangers.** They run with the same rights as the server, so install only mods you trust, and [isolate the game servers](CONFIGURATION.md#isolating-game-servers) where that is possible.
- Paste the link or the id of an item of the [Workshop of tModLoader](https://steamcommunity.com/app/1281930/workshop/); there is no search in WorldFoundry yet. SteamCMD downloads it without an account, together with its "Required items". WorldFoundry takes the newest file made for the installed tModLoader or an earlier one.
- What a mod needs stands in its file. If something is missing there that the Workshop page does not name, nothing is installed, and the message names the mod to add first.
- Switch mods on and off, remove them (not while another mod needs them), and check for updates. A failed update keeps the old file. After an update of tModLoader the mods stay; check them for updates, as some may need one.
- A mod marked "Players" does nothing on the server.
- Before every start WorldFoundry writes the mods that are switched on into `tmodloader/Mods/enabled.json`, because tModLoader takes out those that failed to load once.
- `.tmod` files you put into `tmodloader/Mods` yourself are listed, but never changed, replaced or deleted. Whether they are loaded, you decide in `enabled.json`; WorldFoundry keeps your entries.

SteamCMD is downloaded from Valve on first use and always logs in anonymously. On 64-bit Linux it needs 32-bit libraries (`sudo apt install lib32gcc-s1` on Debian or Ubuntu). The sections below describe Minecraft in detail.

## Creating, installing and starting servers

1. `POST /api/servers` creates the record and answers immediately with `201` and `installState: "pending"`. The installation then runs in the background (`installing`, then `installed` or `failed` with `installError`). Progress and log arrive as events through `/api/events` and are stored in `<SERVERS_DIR>/<server ID>/install.log`. A failed installation is restarted with `POST /api/servers/:id/install`. When the program starts, installations that were left hanging are marked as failed ("interrupted").
2. **EULA:** The server starts only if it was explicitly accepted for it (`eulaAccepted: true` on creation or by `PATCH`). The application never accepts by itself. Only then does it write `eula.txt` with `eula=true` at start. If the acceptance is withdrawn, `eula=false` is written. The EULA is at https://aka.ms/MinecraftEULA.
3. **Start** checks in this order: installed, EULA, matching Java version (`422 JAVA_NOT_FOUND` / `JAVA_VERSION_INCOMPATIBLE`), port, port conflict with other running servers, and a real bind test on `0.0.0.0` and `127.0.0.1` (`409 PORT_IN_USE`). The port in `server.properties` is authoritative; the database is adjusted to it. States (`offline`, `starting`, `online`, `stopping`, `crashed`) exist only in memory. After a crash the server is started again automatically, a few times at most, unless this is switched off for it (`restartOnCrash`); a start that failed is not tried again.
4. At start, a mod update check is triggered in the background (not for Vanilla). The result arrives as the event `mods.updates` and never blocks the start.
5. On Linux, a server with a memory or CPU limit (Settings, "Memory and CPU limits", owner only) runs in its own control group; the console names the limits at start, and Usage and the server's Overview tab reflect active limits alongside Java heap maximums. See [Configuration](CONFIGURATION.md#memory-and-cpu-limits-per-server).
6. **Stop when empty** (Settings, "Restarts and limits"): optionally stops a server cleanly once it has been online with zero players for 5 to 1440 minutes. For console-counted games (Minecraft, Project Zomboid, Terraria), WorldFoundry confirms the count with the server itself before stopping; unknown player counts never stop a server, and running backups, planned restart countdowns or imports finish first.

### Updating a game server

When a game gets a patch, players update through Steam and can often no longer join a server with the old version. For all games except Minecraft (which [changes its version](API.md#changing-the-minecraft-version) instead), Settings > **Update the server** brings the installed program to the newest version: stop the server, leave **Create a backup of the world and the settings first** switched on, and start the update. The progress and the log appear at the top of the page, as during the installation.

- Worlds, settings files, ports, passwords and mods stay. They lie outside the program folder `server/` or under names that Steam does not know; SteamCMD only replaces files of the game itself. A file of the game that you changed by hand (for example a start script in `server/`) is replaced. Settings files the interface offers are compared after the update and written back if anything changed them.
- If the backup fails, the update does not start. If the update fails before it changed the program (Steam not reachable, for instance), the server can still be started; if it stopped halfway, **Start the installation again** repairs the installation in the same folder.
- Mods and mod frameworks (BepInEx, SML, ArkApi) stay installed, but may need a version for the new game build.
- The page shows the installed Steam build and when it was updated. WorldFoundry does not ask Steam for news in the background; an update without anything new only checks the files. For Terraria, **Check for an update** compares with terraria.org, or with the releases on GitHub for tModLoader.

### Cloning a server

The "…" menu beside the start button has **Clone server** (owner only, for every game): a second server with the same files, settings, passwords and mods, for example to try out new mods without touching the real world. Stop the server first; it can be started again as soon as the copy is done.

- The copy gets free ports of its own, also for query, RCON and the like. Forward them in the router if friends should join it.
- Automatic start, planned restarts, the stop when empty and planned backups are switched off in the copy. Backups stay with the original.
- Without **Copy the world too**, the new server starts with a new world; the configuration and the mods come along. Satisfactory keeps the settings of a running game inside the save game, so those start anew as well. On Windows all Satisfactory servers of one account share the folder with the save games.
- Logs, crash reports and temporary files are left out, and so are links that lead out of the server folder: both servers would write to the same files.
- If something goes wrong, nothing of the copy stays. On btrfs and XFS the copy shares its space with the original until files change.

### Resetting the world

Backups > **Reset world** removes the world of a stopped server, and the game creates a new one at the next start (Satisfactory: see below). Settings, mods, passwords, ports and existing backups stay. You choose whether the world is backed up first (recommended; it can be restored from the list) or not; without a backup the name of the server has to be typed. While the reset runs, the server cannot be started, backed up, restored, exported, changed to another version or deleted; a scheduled backup follows afterwards.

- A fixed seed in the settings (`level-seed` of Minecraft, the seed of 7 Days to Die) creates the same terrain again. For a different world, change it; that of Minecraft can also be emptied.
- Minecraft: the Nether and the End go too, and so does everything inside the world folder, such as data packs and the `serverconfig` folder of Forge mods.
- Project Zomboid: the accounts of the players, the whitelist, admin rights and bans lie in the player database and go with the world. The administrator is created again. The server also gets a new `ResetID` and `ServerPlayerID`, so the game clients do not take the new world for the old one.
- Satisfactory: the server stays claimed, but create a new game in the Server Manager. On Windows this is not available, because all Satisfactory servers of one account share the folder with the save games.
- Palworld: the new world keeps the id of the old one, so backups of both can be restored. The players therefore still see the parts of the map they explored before.
- Valheim and Terraria: the characters lie on the computers of the players and stay. The copies of worlds that tModLoader makes itself (`tmodloader/Worlds/Backups`) stay as well.
- A world behind a link to another folder is not reset, also when the server folder itself is the link.

### Supported loaders

| Loader   | Source                                                             | Download verification                  | Installation                                |
| -------- | ------------------------------------------------------------------ | -------------------------------------- | ------------------------------------------- |
| Vanilla  | Mojang (`piston-meta.mojang.com`)                                  | SHA-1 and size                         | `server.jar`                                |
| Fabric   | `meta.fabricmc.net`                                                | no checksum published: host and ZIP format | `fabric-server-launch.jar`              |
| Paper    | PaperMC Fill v3 (`fill.papermc.io`), stable builds preferred       | SHA-256 and size                       | `paper-<version>-<build>.jar`               |
| NeoForge | `maven.neoforged.net` (not for Minecraft 1.20.1, use Forge there)  | SHA-512/256/1 from the published file  | installer with `--install-server`           |
| Forge    | `files.minecraftforge.net`, installer from `maven.minecraftforge.net` (from Minecraft 1.7.2) | SHA-512/256/1 from the published file | installer with `--installServer` |

The required Java version comes from the Mojang version data of the respective Minecraft version (for Paper, additionally the value from PaperMC). Forge up to Minecraft 1.12.2 runs only with Java 8 and is rejected with higher versions. Downloads are restricted to these hosts (redirects included): `piston-data.mojang.com`, `launcher.mojang.com`, `meta.fabricmc.net`, `fill-data.papermc.io`, `maven.neoforged.net`, `maven.minecraftforge.net` (mods as before only `cdn.modrinth.com`). Version lists are cached for five minutes. Modern Forge and NeoForge installations are started through `@libraries/.../win_args.txt` or `unix_args.txt` (depending on the operating system), older Forge versions through the generated `forge-*.jar`.

### Java detection

`GET /api/system` lists the Java installations found (`JAVA_HOME`, `PATH`, `Program Files\Java`, Eclipse Adoptium, Microsoft, Zulu, BellSoft, Amazon Corretto, Semeru, `/usr/lib/jvm`, `/Library/Java/JavaVirtualMachines`, and the runtimes installed by WorldFoundry itself) with their major version. Runtimes installed by WorldFoundry have `source: "managed"` and an explanation of their origin in `origin`; `managedJava` gives size, checksum and which servers currently use them, `javaInstalls` the running installations, and `javaAutoInstall` the value of `JAVA_AUTO_INSTALL`. `?rescan=true` forces a new search; otherwise a short cache applies. Without a configured `javaPath`, the lowest matching version is chosen (for Forge up to 1.12.2 exactly Java 8). A configured `javaPath` is never replaced automatically.

Which version a server needs is shown in the server response (`requiredJavaMajor`), for example Java 21 for Minecraft 1.21.1 and Java 25 for 26.x.

### Automatic Java installation

If the matching Java version is missing for a server, WorldFoundry installs it itself, both for the Forge/NeoForge installers and at start (`JAVA_AUTO_INSTALL=false` restores the earlier errors `JAVA_NOT_FOUND`/`JAVA_VERSION_INCOMPATIBLE`; manual installation in the interface remains possible).

- **Source:** Eclipse Temurin through the Adoptium API (`https://api.adoptium.net/v3/assets/latest/<version>/hotspot`). The metadata provides download link, size and SHA-256. Only the three hosts that a download actually touches are allowed (checked on 5 Nov 2026, also for Java 8, 17, 21 and 25): `api.adoptium.net`, `github.com` (redirect to the release) and `release-assets.githubusercontent.com`. Every redirect is checked individually against this list.
- **Target:** `<DATA_DIR>/runtimes/temurin-<major version>/`, for WorldFoundry only. There is no system-wide installation and no change to PATH or the registry.
- **Procedure:** download to `.tmp-*`, check size and SHA-256, extract safely (zip on Windows, tar.gz on Linux/macOS; paths outside the target folder, absolute paths, `..`, symlinks pointing out of the folder and oversized archives are rejected), run `java -version` and check the major version, then write a marker and move the folder into place with a rename. Aborted or failed runs leave nothing usable; leftovers (`.tmp-*`, `.removing-*`, folders without a marker) are deleted at start. Free disk space is checked before the download.
- **Platforms:** win32/linux/darwin with x64/arm64. If a combination does not exist at Adoptium (for example Java 8 on Windows arm64), `422 JAVA_NOT_AVAILABLE` is returned with an explanation; for unknown platforms, `JAVA_PLATFORM_UNSUPPORTED`.
- **Which version:** The lowest long-term-supported version that satisfies the server is installed (8, 11, 17, 21, 25; Minecraft's Java 16 becomes 17); above that, the exact minimum version. Upper limits are respected: Forge up to 1.12.2 gets exactly Java 8.
- **JRE instead of JDK:** The JRE image is downloaded (about 40 to 60 MB instead of 100 to 200 MB). Server jars and the installers need only the runtime, not a compiler. Verified: the JRE 21 and 25 contain all runtime modules (among them `jdk.unsupported`, `jdk.zipfs`, `jdk.crypto.ec`, `jdk.management`, `jdk.jfr`, `java.sql`); only developer tools such as `jdk.compiler` are missing. The real Forge 1.12.2 installer ran through without errors with the JRE 8. Not checked by hand: modern Forge and NeoForge installers, and a real server start with the JRE. If no JRE image exists for a version and platform, WorldFoundry automatically takes the JDK.
- **One installation per version:** If several servers or jobs request the same version at the same time, they share one download including its progress. It is cancelled only when the last waiting party has given up (or the application ends).

**Procedure at start (without waiting inside the request):** `POST /api/servers/:id/start` answers immediately. If Java is missing, the server enters the new state `preparing` (interface: "Preparing") with the message "Installing Java 21 ...". Progress and steps appear in the server's console (system lines), in the status (`message`) and as the event `java.install`. The installation runs in the background **without** holding the server lock (otherwise it would block, for example, saving properties); the server still counts as running, which is why deleting, mod changes, installation and a second start are rejected with `409`. Once the runtime is there, the normal start path runs again under the lock (port, EULA and files are checked again) and the state goes through `starting` to `online`. An error (download, checksum, port in use ...) ends as `crashed` with a readable message and console line. **Stop, force-stop and restart** cancel the preparation (state `offline`, no process); the download continues for other servers. **When the application shuts down**, preparations are cancelled and the running installation including its `.tmp` folder is cleaned up. In the interface, the stop button is called "Abbrechen" (cancel) during this phase.

The list of runtimes with origin, "Install Java N" and "Remove" (only if no running server uses it, otherwise `409 JAVA_IN_USE`) is in a server's configuration.

## Worlds, backups and mods

Mod management (enabling and disabling mods, update backups), world backups, world import and export, the installation log and autostart are described together with their API routes in [API.md](API.md):

- [Mod management](API.md#mod-management), including [enabling and disabling mods](API.md#enabling-and-disabling-mods) and [update backups](API.md#update-backups)
- [World backups](API.md#world-backups)
- [Importing and exporting worlds](API.md#importing-and-exporting-worlds)
- [Installation log](API.md#installation-log) and [autostart](API.md#autostart)
