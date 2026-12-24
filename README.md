# WorldFoundry

> **WorldFoundry is an independent, free and open-source project. It is not an official product of any game publisher and is not approved by or associated with Mojang, Microsoft, The Indie Stone, Coffee Stain, Studio Wildcard, Snail Games, Iron Gate, The Fun Pimps, Pocketpair, Re-Logic, Stunlock Studios, System Era Softworks or Valve.** The disclaimer of each game is in [TRADEMARKS.md](TRADEMARKS.md).

WorldFoundry runs dedicated game servers on one of your own computers and is operated in the browser, from a PC, tablet or phone on your network. Creating, starting, monitoring, backing up, importing and exporting servers works without a command line.

**Status: early preview (0.18.x).** Expect bugs and breaking changes, and make backups. How far each game is:

- **Minecraft** works and runs real servers.
- **Project Zomboid** has run against a real server with real player data.
- **ARK: Survival Ascended** runs a real server on Linux (the Windows server through GE-Proton), but has not gone through the [full checklist](docs/REAL-SERVER-TESTS.md) yet.
- **Terraria with tModLoader** has been installed and started for real on Linux, with a mod from the Workshop, but without players.
- **All other games** (Satisfactory, ARK: Survival Evolved, Valheim, 7 Days to Die, Palworld, V Rising, Astroneer, and Terraria without tModLoader) are tested only against simulated servers in the test suite, **not yet against the real game servers**.

Every game except Minecraft and Project Zomboid is marked **Experimental** in the interface, which asks for a confirmation before such a server is created. Please report what does not work in the [issue tracker](https://github.com/dxvro/WorldFoundry/issues).

## New in 0.18

- **Mod settings:** WorldFoundry finds the settings files of your mods, says which mod each one belongs to where it can tell, and lets you change them as a form or as text. For every game with mods except Palworld, see [Settings of mods](docs/USAGE.md#settings-of-mods)
- **Player password for Satisfactory:** set, change or remove the password players need to join, and claim a new server, without opening the game

All versions and their changes are on the [Releases page](https://github.com/dxvro/WorldFoundry/releases).

## Games

| Game | Status | Server files | Mods |
| --- | --- | --- | --- |
| Minecraft: Java Edition | Works | Downloaded from the official source of the loader (Vanilla, Fabric, Paper, NeoForge, Forge) | Modrinth; CurseForge (needs your own free API key) |
| Project Zomboid | Works: install, start, stop, console, settings files, backups (also while running). Runs a real server (build 42) | SteamCMD, anonymous login | Steam Workshop (ids, mod ids, maps in order) |
| Satisfactory | Early: install, start, clean stop (Linux), readiness through the server API, settings files, backups (also while running). Not yet tested against a real server | SteamCMD, anonymous login | ficsit.app (server builds, mod loader, dependencies) |
| ARK: Survival Evolved | Early: install, start, RCON console, players with kick/ban, clean stop with SaveWorld, settings files, backups (also while running). Not yet tested against a real server | SteamCMD, anonymous login | Steam Workshop (ActiveMods, downloaded by the server) |
| ARK: Survival Ascended | New: install (Windows files; on Linux through GE-Proton), RCON console, players with kick/ban, clean stop, settings files, backups (also while running). Runs a real server on Linux; full test still open | SteamCMD, anonymous login | CurseForge project ids (downloaded by the server) |
| Valheim | New: install, start, clean stop (SIGINT), world, password and visibility as settings, admin lists, backups (also while running). Not yet tested against a real server | SteamCMD, anonymous login | Thunderstore: mods with dependencies and the BepInEx loader |
| 7 Days to Die | New: install, telnet console, players with kick/ban, clean stop, serverconfig.xml, backups (also while running). Not yet tested against a real server | SteamCMD, anonymous login | Own mods (Mods folder) |
| Palworld | New: install, REST API for readiness, players, kick/ban and clean stop, PalWorldSettings.ini, backups (also while running). Not yet tested against a real server | SteamCMD, anonymous login | Own mods (.pak) |
| Terraria | New: install, console, players, clean stop with exit, serverconfig.txt, backups (also while running), tModLoader as the server program. Started for real only with tModLoader on Linux, without players | Download from terraria.org; tModLoader from GitHub, its .NET runtime from Microsoft | Steam Workshop (tModLoader): by link, with the mods they need |
| V Rising | New: install (Windows files; on Linux through GE-Proton), RCON console, game mode, difficulty, password and visibility as settings, admin and ban lists, save import, backups (also while running). Not yet tested against a real server | SteamCMD, anonymous login | Thunderstore: mods with dependencies and the BepInEx loader |
| Astroneer | New: install (Windows files; on Linux through GE-Proton), console, players with kick, admin, whitelist and block, player limit, password, owner, public IP address and encryption as settings, save import, backups (also while running). Not yet tested against a real server | SteamCMD, anonymous login | Not supported yet |

- **Minecraft:** NOT AN OFFICIAL MINECRAFT PRODUCT. NOT APPROVED BY OR ASSOCIATED WITH MOJANG OR MICROSOFT.
- **Project Zomboid:** Not an official Project Zomboid product. Not approved by or associated with The Indie Stone.
- **Satisfactory:** Not an official Satisfactory product. Not approved by or associated with Coffee Stain Studios or Coffee Stain Publishing.
- **ARK:** Not an official ARK product. Not approved by or associated with Studio Wildcard or Snail Games.
- **ARK: Survival Ascended:** Not an official ARK: Survival Ascended product. Not approved by or associated with Studio Wildcard or Snail Games.
- **Valheim:** Not an official Valheim product. Not approved by or associated with Iron Gate or Coffee Stain Publishing.
- **7 Days to Die:** Not an official 7 Days to Die product. Not approved by or associated with The Fun Pimps.
- **Palworld:** Not an official Palworld product. Not approved by or associated with Pocketpair.
- **V Rising:** Not an official V Rising product. Not approved by or associated with Stunlock Studios.
- **Astroneer:** Not an official Astroneer product. Not approved by or associated with System Era Softworks.
- **Terraria:** Not an official Terraria product. Not approved by or associated with Re-Logic. tModLoader is an independent open-source project and not affiliated with WorldFoundry. Its mods come from the Steam Workshop and belong to their authors.

WorldFoundry ships no game files, logos or artwork. Every server is downloaded on your machine at installation, and you accept the license of each game yourself. WorldFoundry never accepts one for you.

## What it does today

For every game:

- **Several servers** side by side, of the same or different games, grouped by game, with ports assigned so they do not collide
- **Guided creation** with the settings of the game (world, password, player limit, map …), changeable later
- **Installation without a command line:** the server files come from the official source or SteamCMD (anonymous login, no Steam account)
- **Hardware usage** page: CPU, memory, disk and load of the machine and CPU and memory of every server, with the last 10 minutes as charts and a history of 30 days that also says when the disk will be full
- **What is wrong?** After a crash or a failed start, the most likely cause in plain words, with a button to the place where it can be fixed
- **Actions in the search** (Ctrl+K): type "stop", "restart" or "back up" and the name of a server
- **Live console** with command input and history (RCON, telnet, the REST API or the console port of the game where it has one)
- **Players:** who is online, and kick, ban and admin lists where the game supports them
- **Updates of the game servers** in place, with a backup first; worlds, settings and mods stay
- **Clone a server** to try something out, or **reset its world** and keep the settings and mods
- **Settings files** of the game in an editor, and the **settings of mods** as a form with the descriptions, limits and defaults from the file (not for Palworld and Astroneer)
- **Guest access** for friends: a second password that can only start, stop and restart servers, or **accounts of their own** with the role operator or guest, limited to chosen servers and created with an **invitation link**; friends elsewhere connect through Tailscale or a public link, and an **activity log** of who did what
- **Notifications** to Discord, ntfy or any webhook when a server crashes, a backup fails or is broken, or an update is out
- **Discord bot** (your own, optional): friends on your list see, start and stop their servers with commands in Discord ([set-up](docs/CONFIGURATION.md#discord-bot))
- **Backups** by hand or on a schedule, with restore, also while the server runs: the game saves first, or (Satisfactory, Valheim, V Rising, which have no save command) the server restarts briefly for it. Scheduled backups are tried out, so that a broken one is noticed. Copies can go to a second disk, a NAS or cloud storage (rclone)
- **Import and export** of worlds
- **Mods:** from the mod source of the game (table above) and your own mod files (not for Astroneer yet)
- **Limits and isolation** (Linux): a memory and CPU limit per server, and a sandbox that keeps a harmful mod away from the other servers and the data of WorldFoundry
- **Two-step login**, and a list of the browsers that are signed in
- **Autostart** of individual servers, restarts at set times of day with a warning in the game, a restart after a crash (a few times, then it stays down) and a clean stop that saves the world first
- **Dark and light theme**, on the phone as well as on a large screen
- **Home-screen app:** add WorldFoundry to a phone's home screen or install it as a desktop app (see [docs/INSTALL.md](docs/INSTALL.md#adding-to-the-home-screen))

For Minecraft in addition:

- **Loaders:** Vanilla, Fabric, Paper, NeoForge and Forge
- **Mods and plugins** from Modrinth: install, enable and disable, update, with dependencies
- **Modpacks** from Modrinth: create a server from a pack such as Cobblemon; loader, versions, server mods and settings are installed together, client-only mods are left out
- **Server icon**: upload any picture; it is cut to 64 × 64 and saved as `server-icon.png`
- **Whitelist, operators and ban lists**, and all values of `server.properties` in an editor
- **Automatic Java installation** when the matching version is missing (Eclipse Temurin)

## Project Zomboid and other Steam games

WorldFoundry downloads SteamCMD from Valve into its data folder on first use and always logs in anonymously; no Steam account is needed. To use an existing SteamCMD, set `STEAMCMD_PATH`. On 64-bit Linux SteamCMD needs 32-bit libraries; `install.sh` installs them on Debian, Ubuntu and Fedora, by hand on Debian or Ubuntu it is `sudo apt install lib32gcc-s1`. Each Zomboid server keeps the program (`server/`) apart from its world and settings (`data/`). The in-game admin password is created by WorldFoundry and shown in the server's settings.

## Satisfactory

On Linux every Satisfactory server gets its own home folder (`home/` in the server folder), so save games of several servers stay apart, and stopping sends SIGINT so the game saves and quits. On Windows the game keeps its saves in `%LOCALAPPDATA%\FactoryGame` for every server of the computer, and stopping ends the process at once. After the first start, claim the server in its settings in WorldFoundry or in the game (Server Manager); WorldFoundry does not store its admin password.

## ARK: Survival Evolved

WorldFoundry creates an admin password for each ARK server and uses it for RCON: console commands, the player list, kick and ban, and a clean stop (SaveWorld, then DoExit). Never forward the RCON port on the router. Workshop mods are listed in `ActiveMods` and downloaded by the server itself on start.

## Astroneer

An Astroneer server needs a public IPv4 address of its own connection and a port forwarded in the router (UDP 8777 by default). Players join through that address, also those in the same home network. A connection with DS-Lite or CGNAT does not work. Details, the settings and what to do when nobody can join are in [docs/USAGE.md](docs/USAGE.md#astroneer).

## How it works

WorldFoundry is one program with a web interface. It runs on the computer that hosts the servers; you open `http://<IP address>:3000` from any device on your network and sign in with the password. Servers, worlds and data stay on that computer. Game servers run as ordinary processes of that computer, without containers.

> **Security notice:** The web interface can start programs and is unencrypted (HTTP). Run it only on a home network or another trusted network, and never expose the web port to the internet.

## Installation

Download the package for your system from the [Releases page](https://github.com/dxvro/WorldFoundry/releases): an installer or a portable ZIP for Windows, and tar.gz packages for Linux (x64 and arm64). The newest version and the one before it can be downloaded. The steps are in [docs/INSTALL.md](docs/INSTALL.md). Installed versions can update themselves from the web interface; updates are only installed when their signature is valid (see [docs/UPDATES.md](docs/UPDATES.md)).

## Running from source

Needs Node.js 22 or newer.

```
git clone https://github.com/dxvro/WorldFoundry.git
cd WorldFoundry
npm install
npm run build
npm start
```

Then open `http://localhost:3000`. On the first start WorldFoundry creates a password, prints it once in the terminal and writes it to `initial-password.txt` in the data folder (`data/` in the checkout). Sign in with it and set your own under **System > Password**; the file is deleted then. If you set `AUTH_TOKEN` in a `.env` file (see [.env.example](.env.example)), that token is the first sign-in instead and no password is created.

## Documentation

Some pages were written for the Minecraft part first and are still being extended for the other games.

- [docs/USAGE.md](docs/USAGE.md): the web interface, creating and starting servers, loaders, Java
- [docs/CONFIGURATION.md](docs/CONFIGURATION.md): environment variables, network access, password, security
- [docs/API.md](docs/API.md): HTTP API, backups, world import and export, WebSockets
- [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md): running from source, tests and building packages
- [docs/REAL-SERVER-TESTS.md](docs/REAL-SERVER-TESTS.md): the checklist a game goes through before it loses the Experimental mark
- [docs/INSTALL.md](docs/INSTALL.md) and [docs/UPDATES.md](docs/UPDATES.md): the installation packages and self-update

## Adding a game

A game is an adapter behind one interface, [`packages/backend/src/games/types.ts`](packages/backend/src/games/types.ts). The core owns what is the same for every game (process, console, ports, backups, import and export, sign-in); the adapter supplies installation, the start command, readiness detection, configuration files and mod sources. The facts and the disclaimer of each game are in [`packages/backend/src/games/registry.ts`](packages/backend/src/games/registry.ts).

## License

WorldFoundry is free software, licensed under the **GNU General Public License, version 3** (GPL-3.0-only). See [LICENSE](LICENSE) for the full text. It is free of charge and has no commercial offer.

## Contact

Contact: <worldfoundry0@gmail.com>, or the issue tracker of this repository. For security problems, please use the private reporting described in [SECURITY.md](SECURITY.md).

## Contributing

Bug reports, tests against real game servers and pull requests are welcome. See [CONTRIBUTING.md](CONTRIBUTING.md) and the [Code of Conduct](CODE_OF_CONDUCT.md). Commits must use a no-reply address (for example your GitHub `…@users.noreply.github.com` address); `npm test` and CI reject any other email address in a file or a commit.
