# Testing against real game servers

The test suite runs every game against a simulated server. A game is only marked as tested (`tested: true` in `packages/backend/src/games/registry.ts`, no "Experimental" mark in the interface) once a release has run it against the real dedicated server and it works there: by going through this list, or because the maintainer runs such a server and confirms it. Record the result per game at the end of this file.

## Machine

A Linux machine or VM with enough room for the games under test. Rough sizes (server files and memory of a small server):

| Game | Disk | RAM | Notes |
| --- | --- | --- | --- |
| Minecraft | 1 GB | 2–4 GB | Java is installed by WorldFoundry |
| Project Zomboid | 5 GB | 4–8 GB | SteamCMD |
| Satisfactory | 10 GB | 8–12 GB | SteamCMD |
| ARK: Survival Evolved | 20 GB | 8–12 GB | SteamCMD |
| ARK: Survival Ascended | 15 GB | 12–16 GB | Windows server through GE-Proton |
| Valheim | 2 GB | 2–4 GB | SteamCMD |
| 7 Days to Die | 15 GB | 8–12 GB | SteamCMD |
| Palworld | 5 GB | 8–16 GB | SteamCMD |
| Terraria | 0.1 GB | 1–2 GB | download from terraria.org |
| Terraria with tModLoader | 0.3 GB | 2–4 GB | download from GitHub and Microsoft; Linux needs libicu |
| V Rising | 3 GB | 4–8 GB | Windows server through Proton |
| Astroneer | 4 GB | 6 GB | Windows server through GE-Proton; needs a public IPv4 address and a forwarded UDP port |

Run the big games one after another, not side by side. `scripts/deploy-vm.sh` installs the current build on a VM over SSH.

## For every game

Tick each step, and note the WorldFoundry version and the game build.

1. **Install:** create the server in the wizard. The install log ends without errors; the files are in `SERVERS_DIR/<id>`.
2. **Ports:** the ports the server page shows are the ones the game listens on (`ss -lntup`). The firewall rule is open.
3. **Start and ready:** the state goes from "starting" to "online" on its own, not only after the start timeout.
4. **Join:** a real client joins over the LAN address. The player appears in the player count or list, and disappears after leaving.
5. **Console:** a console command reaches the game (for example a chat message), and its answer is shown.
6. **Backup while running:** with a player online, make a backup. It ends as "ok"; for games with a save command the console shows that command. Games without one (Valheim, Satisfactory, V Rising) ask to restart and come back online.
7. **Restore:** change something in the world, restore the backup, start again: the change is gone, the world loads.
8. **Clean stop:** stop the server. It exits within the stop timeout, not by force, and the world contains what was built just before.
9. **Crash restart:** kill the game process (`kill -9 <pid>`). WorldFoundry shows the crash, starts it again after 10 seconds, and it comes online.
10. **Planned restart:** set a restart two or three minutes ahead with a one-minute warning. Players see the warning in the game where the game supports it; the server restarts and comes online.
11. **Settings:** change a game setting while stopped (name, password, player limit). After the next start the game uses it.
12. **Mods** (where the game has them in WorldFoundry): install one mod; the server starts with it and the client sees it. V Rising on Linux: install a server mod such as KindredCommands from the Mods tab, wait for the first start (several minutes), then check that `server/BepInEx/LogOutput.log` names the mod and that a chat command of it works.
13. **Reboot:** with autostart on, reboot the machine. The server is online again afterwards.
14. **Resources:** note memory and CPU while one player is online (usage page) and the size of one backup.

For Terraria, run the list once with each server program, and in between:

- Switch the installed vanilla server to tModLoader and back. It does not start before the new installation, and each program finds its own world as it was left.
- With tModLoader, join with a tModLoader client of the same version. Check it with isolated servers switched on as well.
- Put a mod with a missing dependency into `tmodloader/Mods` and its name into `enabled.json`: the console warns that the mod was switched off.
- Install Magic Storage (`https://steamcommunity.com/sharedfiles/filedetails/?id=2563309347`) in the Mods tab: Serous Common Lib comes with it, and `server.log` names both after `Adding Content`. Join without the mods: they are downloaded from the server.
- Switch a mod off and on, check for updates, update tModLoader, and start each time. Change a setting of a mod, make a backup with settings and restore it.
- Once on Windows: install, start, stop and update tModLoader, and install a mod.

For Astroneer, in addition. Step 4 goes through the public address here, not the LAN address:

- Leave the public IP address in the settings empty and forward the UDP port in the router. The server registers and comes online. Join from outside the home network with `<public IP>:<port>` under Dedicated Servers.
- Join from the home network through the same public address, if the router supports NAT loopback.
- Enter the public IP address by hand and start again: the server comes online and players can join.
- With the owner left empty, the first player who joins becomes the owner. On a second server with a Steam name as the owner, that player is the owner, also when somebody else joins first.
- On Linux, join with the network encryption switched on. If that fails, note the version of GE-Proton, switch the encryption off, change `Engine.ini` of the player as described in [USAGE.md](USAGE.md#astroneer) and join again.
- Import a `.savegame` file from the game on Windows and join that world.

Anything that fails goes into the issue tracker with the console lines and the install log.

## Results

| Game | Version | Date | Result |
| --- | --- | --- | --- |
| Minecraft | 0.5.0, Fabric 0.20.1, Minecraft 26.3 | 2026-12-08 | Passed steps 1–14. Two fixes found on the way: rebuildable LOD caches (`lss-lod`, `vss-lod`) are left out of backups, and player data rewritten during a running backup no longer breaks it. A modded 18 GB world with one player: 1.7 GB RAM; running backup 10.2 GB, 6 minutes with saving paused. |
| Project Zomboid | | | |
| Satisfactory | not noted | 2026-12-26 | Works on a real server, confirmed by the maintainer. The single steps were not recorded. |
| ARK: Survival Evolved | | | |
| ARK: Survival Ascended | 0.15.0 to 0.18.0, Linux through GE-Proton | 2026-12-26 | Works on a real server, confirmed by the maintainer. The single steps were not recorded. |
| Valheim | 0.18.0, Linux | 2026-12-26 | Works on a real server, confirmed by the maintainer. The single steps were not recorded. |
| 7 Days to Die | | | |
| Palworld | | | |
| Terraria | | | |
| Terraria with tModLoader | before 0.16.0, Linux | 2026-12 | Not passed yet, only partly tried: installed and started with Magic Storage and Serous Common Lib from the Workshop, without players. The steps have not been gone through. |
| V Rising | | | |
| Astroneer | | | |
