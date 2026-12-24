# WorldFoundry: Step-by-step installation

> **WorldFoundry is not an official product of any game publisher.** The disclaimer of each game is in [TRADEMARKS.md](../TRADEMARKS.md).
> NOT AN OFFICIAL MINECRAFT PRODUCT. NOT APPROVED BY OR ASSOCIATED WITH MOJANG OR MICROSOFT.

WorldFoundry runs several game servers on one computer, of the same or of different games. You operate it in a web browser from your local network (LAN).

This guide covers installing the ready-made packages on **Windows** and **Linux**. The [project README](../README.md) gives a short overview; further documentation is listed there. Everything here is taken from the installer files and the application.

> The installer dialogs and the web interface are in English.

**Contents**

1. Requirements
2. Windows
3. Linux (systemd)
4. Reaching the web interface from other devices
5. Password and login
6. Updates
7. Troubleshooting
8. Configuration reference

---

## 1. Requirements

### 1.1 Hardware

- **RAM:** The WorldFoundry process itself is small. Most memory is used by the game servers. A new Minecraft server starts with a minimum of 1024 MB and a maximum of 2048 MB; the other games take what they need (ARK, Satisfactory and Palworld often 8 GB or more). You can change both per server in the wizard and on the server page. Plan the computer's RAM as: operating system, plus the maximum RAM of all servers that run at the same time, plus a reserve.
  As a rough rule of thumb (not a project figure): a small vanilla server for a few players runs with 2 to 4 GB. Modpacks often need 6 to 8 GB or more per server.
- **Disk space:** Servers, worlds, backups and Java runtimes. A Java runtime that WorldFoundry downloads is about 40 to 60 MB. Backups are stored as `.tar.gz` archives in the data folder, so plan room for several of them. WorldFoundry checks free space before it writes a backup.
- **CPU:** No minimum is defined. The dashboard shows the CPU count and load.

### 1.2 Network and ports

| Port | Protocol | Purpose | Who must reach it |
| --- | --- | --- | --- |
| 3000 (`PORT`) | TCP | Web interface and API. Can be changed in the web interface. | Devices on your LAN that manage servers |
| 25565-25575 | TCP | Minecraft servers (one port each) | Players |
| 16261-16280 | UDP | Project Zomboid servers (two ports each) | Players |
| 7777-7790 | TCP and UDP | Satisfactory (game port, TCP and UDP), Terraria (TCP), ARK and ARK: Survival Ascended (UDP) | Players |
| 8888-8899 | TCP | Satisfactory reliable port | Players |
| 2456-2470 | UDP | Valheim (game port and the query port after it) | Players |
| 8211-8221 | UDP | Palworld game port | Players |
| 8777-8787 | UDP | Astroneer (one port per server, no query port) | Players |
| 9876-9890 | UDP | V Rising (game port and the query port after it) | Players |
| 26900-26910 | TCP and UDP | 7 Days to Die (game port and the two ports after it) | Players |
| 27015-27030 | UDP | Steam query ports of ARK and Palworld (server list) | Players |
| 27020+, 8081+, 8212+, 1234+ | TCP | RCON (ARK, ARK: Survival Ascended, V Rising from 9900), telnet (7 Days to Die), REST API (Palworld), console (Astroneer). Used only by WorldFoundry on this computer: never forward them to the internet. | Nobody |

The installers open the player ports above for private networks when you choose the firewall task. Each server shows its own ports on its page.

- Use a **fixed IP address** for the computer, so the address does not change (see section 4).
- **Do not forward port 3000 to the internet.** The web interface uses plain HTTP and can start programs. Forward only the ports of the game servers (shown on each server's page) if players from outside should join. Use a VPN for remote management.
- **Virtual machines:** Use bridged networking, or forward the ports in the hypervisor. The default NAT mode is not reachable from the LAN.

### 1.3 Outbound internet access

The computer needs HTTPS access to these hosts, depending on what you use:

- **Java download:** `api.adoptium.net`, `github.com`, `release-assets.githubusercontent.com`
- **Minecraft and loader downloads:** `piston-meta.mojang.com`, `piston-data.mojang.com`, `launcher.mojang.com`, `meta.fabricmc.net`, `fill.papermc.io`, `fill-data.papermc.io`, `maven.neoforged.net`, `maven.minecraftforge.net`, `files.minecraftforge.net`; `api.mojang.com` to look up players by name
- **Mods and modpacks from Modrinth:** `api.modrinth.com`, `cdn.modrinth.com`; modpacks can also name files on `github.com` (with `objects.githubusercontent.com` and `release-assets.githubusercontent.com`), `raw.githubusercontent.com` and `gitlab.com`
- **Mods from CurseForge** (Minecraft, with your own key): `api.curseforge.com`, `edge.forgecdn.net`, `mediafilez.forgecdn.net`
- **Mods from Thunderstore** (Valheim, V Rising): `thunderstore.io`, `gcdn.thunderstore.io`, `ccdn.thunderstore.io`; the first start of V Rising with mods also needs `unity.bepinex.dev`
- **Mods from ficsit.app** (Satisfactory): `api.ficsit.app`, `storage.ficsit.app`
- **Workshop mods** (Project Zomboid, ARK: Survival Evolved): `api.steampowered.com` for names and pictures; the server downloads the mods itself from Steam
- **GE-Proton** (ARK: Survival Ascended, V Rising and Astroneer on Linux): `api.github.com`, `github.com`, `release-assets.githubusercontent.com`, `objects.githubusercontent.com`
- **Terraria:** `terraria.org`; with tModLoader `api.github.com`, `github.com`, `release-assets.githubusercontent.com`, `objects.githubusercontent.com` and `builds.dotnet.microsoft.com`; for its mods `api.steampowered.com`, `steamcommunity.com`, and the hosts of SteamCMD
- **Astroneer:** `api.ipify.org`, asked for the public IPv4 address of this connection at every start of an Astroneer server, unless the address is set in the settings of the server. The server itself registers at the backend of the publisher
- **SteamCMD:** `steamcdn-a.akamaihd.net` for the program itself, then the download servers of Steam (`*.steampowered.com`, `*.steamcontent.com`, `*.steamserver.net` and others that Steam chooses)
- **Update check (optional):** `api.github.com`, `github.com` and the GitHub download hosts
- **Discord bot (optional):** `discord.com` and `*.discord.gg`

Your browser loads the pictures of mods directly from the mod sources; without them the interface shows a letter instead.

### 1.4 Browser

Any current desktop or mobile browser works. HTTPS is not required, so `http://<LAN address>:3000` is fine.

### 1.5 Java

You do **not** have to install Java yourself on Windows or Linux. Each Minecraft version needs a particular Java version. For example, Minecraft 1.21.1 needs Java 21, and 26.x needs Java 25. When a server needs a Java version that is missing, WorldFoundry downloads Eclipse Temurin for it into its data folder. This is the default (`JAVA_AUTO_INSTALL=true`).

If you set `JAVA_AUTO_INSTALL=false`, install the required Java version yourself and select it in the server settings.

### 1.6 Packages

Ready-made packages exist for **Windows x64**, **Linux x64** and **Linux arm64**. They are on the Releases page of the project on GitHub (no Git, npm, Node.js or Java is needed on the target computer):

| File | For |
| --- | --- |
| `worldfoundry-<version>-setup.exe` | Windows 10/11 and Windows Server 2016 or newer (x64), as a service |
| `worldfoundry-<version>-win-x64.zip` | Windows without installation and without a service (portable) |
| `worldfoundry-<version>-linux-x64.tar.gz` | Linux with systemd, Intel/AMD 64 bit |
| `worldfoundry-<version>-linux-arm64.tar.gz` | Linux with systemd, ARM 64 bit (e.g. Raspberry Pi 4/5 with a 64-bit system, Ampere/Graviton VMs) |
| `SHA256SUMS.txt` | Checksums of all files (`sha256sum -c` or `Get-FileHash`) |

The arm64 package is meant for Minecraft. The other games need x64: their server programs, SteamCMD and GE-Proton exist only for Intel and AMD processors.

Each package contains the official Node.js LTS runtime (only the executable, verified against `SHASUMS256.txt` from nodejs.org), the built application with its production dependencies, the matching native SQLite library (libsql) for the target system, and `LICENSE.txt` and `THIRD-PARTY-NOTICES.txt`. To build the packages yourself, see [DEVELOPMENT.md](DEVELOPMENT.md#building-the-packages-yourself).

---

## 2. Windows

### 2.1 Supported versions

- **64-bit (x64) only.** Windows on ARM is not supported.
- **Windows 10 or Windows 11, or Windows Server 2016 or newer.** The installer refuses older versions (`MinVersion=10.0` in `installer/windows/worldfoundry.iss`). The portable ZIP has no version check of its own, so use the same Windows versions for it.
- **Administrator rights** are needed for the installer, because it sets up a Windows service. Windows asks for confirmation (UAC).
- The Node.js runtime included in the package is shown in `version.json` in the installation folder (field `node`).

### 2.2 Option A: installer (recommended)

1. Open the releases page: <https://github.com/dxvro/WorldFoundry/releases>
   Download `worldfoundry-<version>-setup.exe` (the examples below use 0.16.0; use the version you downloaded) and `SHA256SUMS.txt`.

2. **Optional but recommended: check the checksum.** Open PowerShell in the download folder and run:

   ```powershell
   Get-FileHash .\worldfoundry-0.16.0-setup.exe
   ```

   Compare the `Hash` value with the line for the setup file in `SHA256SUMS.txt`. Upper and lower case do not matter.

3. Start the installer by double-clicking it. The installer is **not code-signed**, so Windows SmartScreen shows "Windows protected your PC". Click **More info**, then **Run anyway**. Only do this if you trust the download and the checksum matches.

4. Confirm the UAC prompt.

5. Read the welcome page and click **Next**. It repeats the disclaimer.

6. On the task page, choose the optional tasks:
   - **Windows Firewall**: creates inbound rules for **private** networks only: one for the web port (3000, or the port in the configuration) and two for the default game server ports (TCP 25565-25575, 7777-7790, 8888-8899, 26900-26910; UDP 2456-2470, 7777-7790, 8211-8221, 8777-8787, 9876-9890, 16261-16280, 26900-26910, 27015-27030). Without this task, other devices on the LAN cannot reach the computer while the Windows firewall is on. Recommended.
   - **Start menu shortcut**: opens the web interface in your browser.

7. Click **Install**. The installer copies the files, writes the configuration, registers the service `worldfoundry`, starts it, and waits until the web interface responds.

8. **Write down the access details.** The last page of the installer ("Access details") shows:
   - the web addresses (`http://<computer name>:3000`, the LAN IP addresses, and `http://localhost:3000`)
   - the **access token** (first installation only). The token is also the first password for the web interface.

   The same data is stored in:
   - `C:\ProgramData\WorldFoundry\worldfoundry.env` (line `AUTH_TOKEN=`)
   - `C:\ProgramData\WorldFoundry\credentials.txt` (readable by administrators only). After you have noted the token, you may delete this file.

9. Open the address in your browser and log in with the token (section 5).

**Silent installation (optional, administrator command prompt):**

```bat
worldfoundry-0.16.0-setup.exe /VERYSILENT /SUPPRESSMSGBOXES /NORESTART
```

Without `/TASKS`, both tasks (firewall and Start menu) are enabled. To choose them yourself, use `/TASKS="firewall,startmenu"`, or `/TASKS=""` for none. A silent installation shows no token, so read `credentials.txt` afterwards.

### 2.3 Option B: portable ZIP (no installer, no service)

Use this if you do not want a service or an installation. Note that the portable version is local-only by default.

1. Download `worldfoundry-<version>-win-x64.zip` and check its checksum as in step 2 of option A.
2. Extract the ZIP to a folder where your user account can write, for example `C:\WorldFoundry`. Do not use `Program Files`, because the data is written next to the script.
3. Double-click `start-portable.cmd`. On the first start, the script creates the folder `data` with the configuration, the data folders and `data\credentials.txt`, which contains the token.
4. Open `http://localhost:3000` in your browser and log in.
5. **Allow LAN access (optional):** The portable version listens only on `127.0.0.1`. In the web interface, go to **System > Network & access**, set **Listen on** to all network adapters, and click **Restart now**. `start-portable.cmd` starts WorldFoundry again on its own after the restart. Then open the firewall for the web port (section 2.4).
6. Stop WorldFoundry with **Ctrl+C** in its window. Running game servers are stopped cleanly first.

The portable version does not start with Windows and has no self-update. To update it, extract the new ZIP and keep the `data` folder.

### 2.4 Firewall

If you selected the **Windows Firewall** task, the rules are already there. They are named `WorldFoundry - Web`, `WorldFoundry - Game servers (TCP)` and `WorldFoundry - Game servers (UDP)`, and they apply to the **Private** network profile only. If Windows classifies your network as **Public**, change it to **Private** in the Windows network settings first.

If you did not select the task (or use the portable version), run this in an **administrator** PowerShell. Use your web port if it is not 3000:

```powershell
New-NetFirewallRule -DisplayName "WorldFoundry" -Direction Inbound -Protocol TCP -LocalPort 3000 -Action Allow -Profile Private
New-NetFirewallRule -DisplayName "WorldFoundry - Game servers (TCP)" -Direction Inbound -Protocol TCP -LocalPort 25565-25575,7777-7790,8888-8899,26900-26910 -Action Allow -Profile Private
New-NetFirewallRule -DisplayName "WorldFoundry - Game servers (UDP)" -Direction Inbound -Protocol UDP -LocalPort 2456-2470,7777-7790,8211-8221,8777-8787,9876-9890,16261-16280,26900-26910,27015-27030 -Action Allow -Profile Private
```

If you change the web port in the web interface, the installer rule does not follow automatically. Run the installer again (it keeps your data and updates the rule to the current port), or add a rule for the new port by hand.

### 2.5 Service, folders and logs (installer version)

| What | Location |
| --- | --- |
| Program (Node.js, application, service wrapper) | `C:\Program Files\WorldFoundry` |
| Configuration (token, port, paths) | `C:\ProgramData\WorldFoundry\worldfoundry.env` |
| Database, Java runtimes, backups | `C:\ProgramData\WorldFoundry\data` |
| Game servers | `C:\ProgramData\WorldFoundry\servers` |
| Service logs | `C:\ProgramData\WorldFoundry\logs` |

The files of the self-update are in `C:\ProgramData\WorldFoundry Update`.

- **Service:** `worldfoundry` (display name "WorldFoundry"). It starts automatically with Windows.
- **Service account:** `NT SERVICE\worldfoundry`, a virtual account without a password. It is not `SYSTEM`. Game servers and mods run under the same account and have no administrator rights.
- **Manage the service:** in `services.msc`, or in an administrator PowerShell:

  ```powershell
  Get-Service worldfoundry
  Restart-Service worldfoundry
  Stop-Service worldfoundry
  Start-Service worldfoundry
  ```

  Changes to the configuration file take effect after a service restart.
- **Stopping:** when the service stops (also during an update and an uninstallation), the service wrapper WinSW first sends Ctrl+C to the application (`stopparentprocessfirst`) and waits up to 180 seconds (`stoptimeout`). In this time the application stops all game servers cleanly (the world is saved) and exits. Only after that is the process killed. If you raise `STOP_TIMEOUT_SECONDS` above about 160, also raise `<stoptimeout>` in `C:\Program Files\WorldFoundry\worldfoundry-service.xml` (and set up the service again, most simply by running the installer again). Windows gives services only limited time when shutting down or restarting, so if large worlds are running, stop the service yourself first.
- **Why a virtual service account:** `NT SERVICE\worldfoundry` is not shared with other services and limits the rights to exactly this folder. It can change only the data folder under `C:\ProgramData\WorldFoundry`; it can read the program files but not change them. The data folder is accessible only to `SYSTEM`, administrators and the service account, and the configuration file with the token is read-only for the service account.

### 2.6 Updating on Windows

- **In the app (recommended):** WorldFoundry shows a banner when a new release exists. Under **System > Updates**, click **Update now** and confirm. See section 6.
- **By hand:** run the new `worldfoundry-<version>-setup.exe` over the existing installation. The installer stops the service, replaces the program files, starts the service again, and keeps your data, servers, configuration and token.
- **Version 0.4.0 or older:** install the new version once by hand; afterwards updates are found automatically.
- **Firewall:** if the rules of the installer exist, an update creates them again with the port ranges of the new version, so the ports of new games are added (after 0.16.0: UDP 8777-8787 for Astroneer). Rules you made by hand stay as they are; open the new range yourself, in an administrator PowerShell:

  ```powershell
  New-NetFirewallRule -DisplayName "WorldFoundry - Astroneer (UDP)" -Direction Inbound -Protocol UDP -LocalPort 8777-8787 -Action Allow -Profile Private
  ```

- **Portable version:** replace the program files with the new ZIP content and keep the `data` folder.

### 2.7 Uninstalling on Windows

1. Open **Settings > Apps** in Windows, select **WorldFoundry**, and click **Uninstall**.
2. The uninstaller removes the service, the program files and the firewall rules.
3. **Your data stays** in `C:\ProgramData\WorldFoundry` (servers, worlds, backups, configuration). A later reinstallation finds everything again.
4. To remove everything, delete that folder by hand. This cannot be undone.

For the portable version, delete the folder. Back up `data` first if you want to keep your servers.

---

## 3. Linux (systemd)

### 3.1 Compatible distributions

WorldFoundry for Linux is a systemd-based package. The installer needs these conditions:

1. **Architecture:** `x86_64` (64-bit Intel or AMD), use the `linux-x64` package. Or `aarch64` (64-bit ARM), use the `linux-arm64` package. 32-bit ARM (armv7) is not supported.
2. **systemd** as the init system. `install.sh` stops with an error if systemd is not running.
3. **glibc 2.28 or newer.** The bundled Node.js runtime uses the official Linux binaries, which need glibc 2.28 or newer. Alpine Linux and other musl-based systems are not supported.
4. **Root access** (`sudo`).

Check your system:

```bash
uname -m                              # x86_64 = linux-x64, aarch64 = linux-arm64
ldd --version                         # first line shows the glibc version, it must be 2.28 or newer
test -d /run/systemd/system && echo "systemd: yes"
```

**Distributions and versions that meet these conditions:**

| Distribution | Minimum version | glibc | Status |
| --- | --- | --- | --- |
| Ubuntu (Desktop and Server) | 20.04 LTS and newer | 2.31 and newer | **Tested in CI** (install, login, update and uninstall on the GitHub runner `ubuntu-latest`, which is an Ubuntu image). Other versions expected to work. |
| Linux Mint | 20 and newer (based on Ubuntu 20.04 and newer) | 2.31 and newer | Expected to work, not tested |
| Debian | 10 (buster), 11, 12, 13 | 2.28 and newer | Expected to work, not tested. Debian 12 or newer recommended, because 10 is past regular support. |
| Raspberry Pi OS **64-bit** | Bullseye (11) and Bookworm (12), 64-bit image only | 2.31 and newer | Expected to work, not tested. Raspberry Pi 4 or 5 with 64-bit OS, 4 GB RAM or more recommended (rule of thumb). |
| Ubuntu Server for Raspberry Pi (arm64) | 20.04 LTS and newer | 2.31 and newer | Expected to work, not tested |
| RHEL, Rocky Linux, AlmaLinux, Oracle Linux | 8, 9 and 10 | 2.28 (EL 8) and newer | Expected to work, not tested |
| CentOS Stream | 8 and 9 and newer | 2.28 and newer | Expected to work, not tested |
| Fedora | current supported releases | newer than 2.28 | Expected to work, not tested |
| openSUSE Leap | 15.2 and newer | 2.31 and newer | Expected to work, not tested |
| openSUSE Tumbleweed | rolling release | current | Expected to work, not tested |
| SUSE Linux Enterprise Server (SLES) | 15 SP2 and newer | 2.31 and newer | Expected to work, not tested |
| Arch Linux, Manjaro | rolling release | current | Expected to work, not tested |

**Too old or unsupported:**

- CentOS 7, RHEL 7 (glibc 2.17)
- Ubuntu 18.04 and older (glibc 2.27 and older)
- Debian 9 and older (glibc 2.24 and older)
- Alpine Linux and other musl-based systems
- Systems without systemd, for example Devuan (default sysvinit) or Void Linux with runit
- 32-bit ARM, for example Raspberry Pi OS 32-bit

### 3.2 Install the required tools

The installer uses standard tools that are present on all distributions listed above. You need `tar` and `gzip` to unpack the archive. If `tar` is missing, install it:

```bash
sudo apt install tar        # Debian, Ubuntu, Linux Mint, Raspberry Pi OS
sudo dnf install tar        # Fedora, RHEL, Rocky Linux, AlmaLinux, Oracle Linux
sudo zypper install tar     # openSUSE, SLES
sudo pacman -S tar          # Arch Linux, Manjaro
```

Install `gzip` the same way if it is missing. `sha256sum`, `useradd`/`groupadd`, `systemctl`, `sed` and `grep` are normally installed already. If one is missing, `install.sh` stops with a shell error message.

### 3.3 Step by step

**Step 1: download the package.** Open <https://github.com/dxvro/WorldFoundry/releases> and download:

- `worldfoundry-<version>-linux-x64.tar.gz` (Intel or AMD) **or** `worldfoundry-<version>-linux-arm64.tar.gz` (ARM 64-bit)
- `SHA256SUMS.txt`

Put both files in the same folder. The examples below use version 0.16.0; use the version you downloaded.

**Step 2: check the checksum.**

```bash
sha256sum -c SHA256SUMS.txt --ignore-missing
```

The output should contain `worldfoundry-0.16.0-linux-x64.tar.gz: OK` (or the arm64 file name). If it says `FAILED`, download the file again and do not install it.

**Step 3: extract the archive.**

```bash
tar -xzf worldfoundry-0.16.0-linux-x64.tar.gz
cd worldfoundry-0.16.0-linux-x64
```

**Step 4: run the installer.**

```bash
sudo ./install.sh
```

Options:

| Option | Meaning |
| --- | --- |
| `--port 8080` | Web port for the **first** installation (default 3000). Ignored on updates. |
| `--open-firewall` | Opens the web port and the default game server ports (see section 1.2) in `ufw` or `firewalld`, if one of them is active. |
| `--no-start` | Sets up the service but does not start it. |
| `--no-steam-libs` | Does not install the libraries SteamCMD and Proton need. Without this option `install.sh` installs them on x64 with apt (`lib32gcc-s1 libvulkan1`, Debian, Ubuntu) or dnf (`glibc.i686`, `libstdc++.i686`, `vulkan-loader`, Fedora, RHEL); a failure only leaves a note in the summary. Proton (V Rising, Astroneer, ARK: Survival Ascended) needs the Vulkan loader even on a machine without a graphics card. |

The installer:

- creates the system user `worldfoundry` (no login shell)
- installs the program to `/opt/worldfoundry`
- creates the configuration `/etc/worldfoundry/worldfoundry.env` (mode 640, owner `root:worldfoundry`) with a random `AUTH_TOKEN`
- uses `/var/lib/worldfoundry` for data, Java runtimes and backups
- installs, enables and starts the systemd service `worldfoundry`
- installs the command `worldfoundry` (`/usr/local/bin/worldfoundry`)
- prints the web addresses and the access token at the end

**Write down the token and the addresses** that the installer prints.

**Step 5: check the service.**

```bash
systemctl status worldfoundry
journalctl -u worldfoundry -f
```

The journal shows the line `Web interface available at:` with the addresses. Stop following the log with Ctrl+C.

**Step 6: read the token again if needed.**

```bash
sudo grep AUTH_TOKEN /etc/worldfoundry/worldfoundry.env
```

**Step 7: open the firewall (if you did not use `--open-firewall`).** `install.sh` changes the firewall only when `ufw` or `firewalld` is active. Use your web port in place of 3000.

With `ufw`:

```bash
sudo ufw allow 3000/tcp
sudo ufw allow 25565:25575/tcp
sudo ufw allow 7777:7790/tcp
sudo ufw allow 8888:8899/tcp
sudo ufw allow 26900:26910/tcp
sudo ufw allow 2456:2470/udp
sudo ufw allow 7777:7790/udp
sudo ufw allow 8211:8221/udp
sudo ufw allow 8777:8787/udp
sudo ufw allow 9876:9890/udp
sudo ufw allow 16261:16280/udp
sudo ufw allow 26900:26910/udp
sudo ufw allow 27015:27030/udp
```

With `firewalld`:

```bash
sudo firewall-cmd --permanent --add-port=3000/tcp
sudo firewall-cmd --permanent --add-port=25565-25575/tcp --add-port=7777-7790/tcp --add-port=8888-8899/tcp --add-port=26900-26910/tcp
sudo firewall-cmd --permanent --add-port=2456-2470/udp --add-port=7777-7790/udp --add-port=8211-8221/udp --add-port=8777-8787/udp --add-port=9876-9890/udp --add-port=16261-16280/udp --add-port=26900-26910/udp --add-port=27015-27030/udp
sudo firewall-cmd --reload
```

**Step 8: open the web interface** at one of the printed addresses, for example `http://192.168.178.20:3000`, and log in (section 5).

### 3.4 Files, paths and service management

| What | Location |
| --- | --- |
| Program | `/opt/worldfoundry` |
| Configuration | `/etc/worldfoundry/worldfoundry.env` |
| Database, Java, backups | `/var/lib/worldfoundry` (`runtimes/`, `backups/`) |
| Game servers | `/var/lib/worldfoundry/servers` |
| Log | `journalctl -u worldfoundry -f` |

```bash
sudo systemctl status worldfoundry
sudo systemctl restart worldfoundry
sudo systemctl stop worldfoundry
```

- The service restarts automatically after a crash (`Restart=on-failure`).
- On stop, systemd gives WorldFoundry up to 180 seconds (`TimeoutStopSec=180`) to stop all game servers cleanly. `SIGTERM` goes only to the application (`KillMode=mixed`), which shuts down all game servers cleanly; only after the timeout is the rest killed with `SIGKILL`. If `STOP_TIMEOUT_SECONDS` is above about 160, also raise `TimeoutStopSec` with `systemctl edit`.
- The unit sets `NoNewPrivileges`, `ProtectSystem=strict` (write access only to `/var/lib/worldfoundry`), `ProtectHome`, `PrivateTmp`, and restricted address families and capabilities. It deliberately has **no** `MemoryDenyWriteExecute` and no system call filter, so that Java runs.
- The unit is hardened. WorldFoundry can write only to `/var/lib/worldfoundry`. If you set `SERVERS_DIR` to another folder, add that path to the service with `sudo systemctl edit worldfoundry` (`ReadWritePaths=`).
- Friends outside the home network: `sudo worldfoundry setup-tailscale` installs Tailscale, connects this machine and shows a link for signing in. See [Friends outside the home network](CONFIGURATION.md#friends-outside-the-home-network).

### 3.5 Updating on Linux

- **In the app (recommended):** see section 6.
- **By hand:** download the new archive, check its checksum, extract it, and run the installer in the new folder:

  ```bash
  tar -xzf worldfoundry-0.16.0-linux-x64.tar.gz
  cd worldfoundry-0.16.0-linux-x64
  sudo ./install.sh
  ```

  The installer stops the service (servers stop cleanly, which can take a few minutes), replaces the program files, keeps the data and configuration, and starts the service again. Database migrations run on start.
- **Version 0.4.0 or older:** install the new version once by hand (`install.sh`); afterwards updates are found automatically.
- **Firewall:** an update does not change the firewall, also when `--open-firewall` was used before. Ports of games that came later stay closed until you open them once. After 0.16.0 that is UDP 8777-8787 for Astroneer: `sudo ufw allow 8777:8787/udp`, or with `firewalld` `sudo firewall-cmd --permanent --add-port=8777-8787/udp && sudo firewall-cmd --reload`. Updating by hand with `sudo ./install.sh --open-firewall` does the same.

### 3.6 Uninstalling on Linux

```bash
sudo /opt/worldfoundry/uninstall.sh
```

This removes the service, the program and the firewall rules that `--open-firewall` created. It **keeps** `/var/lib/worldfoundry` (servers, worlds, backups) and `/etc/worldfoundry` (configuration), so a later `sudo ./install.sh` finds everything again.

To remove everything:

```bash
sudo /opt/worldfoundry/uninstall.sh --purge
```

You are asked to type `yes`. Use `--yes` to skip the question. `--purge` deletes the servers, worlds, backups, configuration and the system user. This cannot be undone.

---

## 4. Reaching the web interface from other devices

**Address format:** `http://<computer name>:3000` or `http://<LAN IP>:3000`, for example `http://192.168.178.20:3000`.

**Find the address:**

- Installer (Windows): last page of the installer.
- Linux: the output of `install.sh`, or `journalctl -u worldfoundry`.
- In the web interface: **System > Network & access**.
- Command line: `ipconfig` (Windows) or `hostname -I` (Linux).

**Fixed address:** Give the computer a fixed IP address in your router (DHCP reservation). On a FRITZ!Box: **Home Network > Network**, edit the device, and enable **"Always assign this network device the same IPv4 address"**. Alternatively, use a host name (see below).

**Host names:** WorldFoundry accepts the computer name and IP addresses. It also accepts names ending in `.local`, `.lan`, `.home`, `.home.arpa` and `.fritz.box`. For any other name, add it under **System > Network & access > Other allowed host names**, or set `ALLOWED_HOSTS` in the configuration file. Otherwise the server answers `403 HOST_FORBIDDEN`.

**Change address and port:** open **System > Network & access** in the web interface:

| Setting | Meaning |
| --- | --- |
| Listen on | All network adapters (`0.0.0.0`), one of the addresses of this computer, or `127.0.0.1` (this computer only) |
| Web port | 1 to 65535. The port must be free and must not belong to a game server. |
| Other allowed host names | Extra host names, see above |
| Public address (optional) | Shown to everyone as the address to connect to |

Changes take effect after a restart. Click **Restart now**. WorldFoundry stops the running servers cleanly and restarts itself. The browser switches to the new address by itself.

After a port change, also update the firewall rule for the new port (section 2.4 on Windows, or `ufw`/`firewalld` on Linux).

**Note:** settings made in the web interface take precedence over `HOST`, `PORT` and `ALLOWED_HOSTS` in the configuration file. If you change the port only in the file and the web interface still has a port stored, the web interface value is used.

**Who restarts WorldFoundry after "Restart now"?** WorldFoundry ends with exit code 75 and the servers that were running are started again after the restart:

| Installation | Restart after exit code 75 |
| --- | --- |
| Linux (systemd) | automatic: `Restart=on-failure` (and `RestartForceExitStatus=75`), after about 5 seconds |
| Windows service (WinSW) | automatic: recovery action "Restart" (`onfailure`), after 10 to 60 seconds |
| Portable ZIP | `start-portable.cmd` restarts itself on code 75 |
| Source (`npm start`, `npm run dev`) | start again by hand; the interface points this out |

**Safety net:** if the saved address no longer exists (adapter removed, address changed by the router), WorldFoundry listens on all adapters instead and writes a warning to the log. If the saved port is in use, the port from the configuration file is taken. The address actually used is stored in `<DATA_DIR>/network.json`. More details: [CONFIGURATION.md](CONFIGURATION.md#access-on-the-home-network).

### Adding to the home screen

You can put WorldFoundry on the home screen of a phone or install it as an app on a computer:

- **iPhone and iPad (Safari):** open WorldFoundry, tap **Share**, and choose **Add to Home Screen**.
- **Android and desktop (Chrome, Edge and similar browsers):** open the browser menu and choose **Install app** or **Add to Home screen**. A real app installation needs HTTPS, for example the Tailscale address or a reverse proxy (see [CONFIGURATION.md](CONFIGURATION.md#friends-outside-the-home-network)); over plain HTTP on the home network it creates a shortcut instead.

WorldFoundry deliberately uses no service worker, because an outdated copy of the interface after an update would be worse than having no offline page.

---

## 5. Password and login

- **Access token:** At installation, a random token (`AUTH_TOKEN`, at least 8 characters) is created. It is the **first password** of the web interface.
- **Your own password:** Under **System > Password**, set a password of at least 10 characters. To change it, enter the current password (for the first change, the token). After the change, all other sessions are invalid.
- **Scripts and API:** The token stays the machine access. Send it as `Authorization: Bearer <token>`. Changing the password does not change the token. The token is changed only in the configuration file, followed by a service restart.
- **Failed logins:** After 5 wrong logins within 5 minutes, the IP address is blocked (HTTP 429) for a while. After 30 for one account within 15 minutes, logins to it from the internet are blocked as well; addresses of the home network are not affected. Wrong access tokens have a separate limit of 5 within 5 minutes.
- **No HTTPS:** The login protects against random access on the LAN. It does not protect against someone reading the traffic on your network. Do not share the token.
- **No token and no password:** the next start creates a random password and writes it to `initial-password.txt` in the data folder. The installers always create a token, so this applies only if you have removed it yourself.

**Forgot the password?** Reset it only on the computer itself:

- **Linux:**

  ```bash
  sudo worldfoundry reset-password
  ```

  This creates and displays a new random password. To set your own password, use `--password-stdin` and pass the password on standard input. The service does not need to be stopped.
- **Windows (installed):** Start menu, folder **WorldFoundry** **> Reset Password**. Windows asks for administrator rights.
- **Windows (portable):** run `reset-password.cmd` in the folder.

A reset ends all existing sessions. The access token is not changed.

---

## 6. Updates

- **Notification:** WorldFoundry checks GitHub for new releases every 6 hours, shortly after start, and on demand (**System > Updates > Check now**). A banner on every page shows the new version and its release notes.
- **Nothing installs by itself.** An administrator clicks **Update now** and confirms.
- **What happens during an update:**
  1. The package for your system is downloaded. Its signature and checksum are verified. Servers keep running during the download.
  2. A countdown starts (default 60 seconds, `UPDATE_COUNTDOWN_SECONDS`, 0 to 600). Players are warned in the game (Valheim, Satisfactory and Astroneer have no command for that).
  3. Running servers are stopped cleanly (the world is saved).
  4. The update service installs the new version. It checks that the new version responds.
  5. The servers that were running are started again.
  The progress and history are shown under **System**. You can cancel during the countdown.
- **Plan an update:** instead of updating at once, **Plan update** starts it at a time you choose, or as soon as nobody plays on any server.
- **If the update fails,** the update service restores the previous version. A copy of the database is kept as `<DATA_DIR>/updates/db-before-update.db`.
- **Available for:** the Windows installer and the Linux installer. Portable and source installations only show a notice with a download link.
- **Turn it off:** set `UPDATE_CHECK=false` in the configuration file (no checks, no banner, no updates). To disable only the background check, switch off **Check for updates automatically** under **System**.
- **Pre-releases:** `UPDATE_CHANNEL=prerelease` also offers pre-release versions. The default is `stable`.
- **More detail:** the chain of trust (signatures, privilege separation, rollback), the update API and how the owner publishes a release are in [UPDATES.md](UPDATES.md).

---

## 7. Troubleshooting

| Symptom | Likely cause | What to do |
| --- | --- | --- |
| Other devices cannot open `http://<IP>:3000` | Firewall blocks the port, or the network is set to Public (Windows) | Open the port (sections 2.4 and 3.3). On Windows, set the network to Private. |
| Works on the computer itself, not from the LAN | Listening address is `127.0.0.1` (portable default, or **This computer only** in the settings) | Set **Listen on** to all network adapters and restart (section 2.3 step 5). |
| Virtual machine not reachable | NAT networking | Use bridged networking, or forward the ports in the hypervisor. |
| `403 HOST_FORBIDDEN` | You open the page with a host name that is not allowed | Add the name under **Other allowed host names** or in `ALLOWED_HOSTS`, or use the IP address. |
| Startup aborts with a message about the port being in use | Another program uses the web port | Choose another port in **System > Network & access** (or `PORT` in the configuration file if no web setting exists) and restart. |
| A server reports `409 PORT_IN_USE` | Another server or program uses the port | Give each server its own port. WorldFoundry picks free ones for new servers. |
| `--port ... ignored` warning during install | The configuration already exists, so `--port` is ignored | Change `PORT` in `/etc/worldfoundry/worldfoundry.env` and restart the service. Note that a port set in the web interface takes precedence. |
| `systemd is required` during install | The system does not run systemd | Use a systemd-based distribution (section 3.1). |
| `The bundled Node executable cannot be started` | glibc older than 2.28, or a musl-based system such as Alpine | Check with `ldd --version`. Use a supported distribution (section 3.1). |
| `This package is for linux-x64, but this computer is linux-arm64` | Wrong archive for the processor | Download the matching archive (`uname -m`). |
| `The package is incomplete` | Archive not fully extracted | Extract the archive again. |
| Windows installer stops with an error mentioning the setup log | A step failed | Open the Inno Setup log. By default it is stored in your temp folder, and its file name starts with `Setup Log`. |
| Server stays in state `preparing` ("Installing Java 21 ...") | Java download in progress or stuck | Check the server console. The download needs access to the Java hosts (section 1.3) and enough free disk space. |
| Error `JAVA_NOT_AVAILABLE` or `JAVA_PLATFORM_UNSUPPORTED` | No Temurin build for this Java version or platform | Use another Java version, or set `JAVA_AUTO_INSTALL=false` and install Java yourself. |
| Java download fails | No access to `api.adoptium.net`, `github.com` or `release-assets.githubusercontent.com`, or a proxy blocks it | Allow these hosts. |
| Server does not start: EULA | The Minecraft EULA has not been accepted for this server | Accept the EULA in the server settings. WorldFoundry never accepts it for you. |
| Backup fails with `507 DISK_FULL` | Not enough free disk space | Free space, or move `DATA_DIR`. |
| Players outside the LAN cannot connect | Router does not forward the game ports | Forward the ports shown on the server's page (protocol included) to the computer. |
| Players cannot join an Astroneer server | No public IPv4 address of your own (DS-Lite, CGNAT), the UDP port is not forwarded, no NAT loopback in the router, or the network encryption on Linux | See [Astroneer](USAGE.md#astroneer). |
| Service does not answer after installation | Start failed | Linux: `journalctl -u worldfoundry -e`. Windows: see the logs folder. |
| Service stops during Windows shutdown with large worlds | Windows gives services little time | Stop the `worldfoundry` service yourself before shutdown. |
| Update failed | Shown in the history under **System** | The previous version is restored automatically. The history gives the reason. |
| Uninstall left files | The data folder is kept on purpose | Delete the data folder by hand if you want everything removed. |

**Where to find logs**

| What | Where |
| --- | --- |
| WorldFoundry (Linux) | `journalctl -u worldfoundry -f` |
| WorldFoundry (Windows, installed) | `C:\ProgramData\WorldFoundry\logs` |
| Installation of a game server | `<SERVERS_DIR>/<server ID>/install.log`, also shown in the web interface |
| Console, log files and crash reports of a game server | Web interface, server page > Console |

For more detail, set `LOG_LEVEL=debug` in the configuration file and restart the service. Set it back to `info` afterwards.

---

## 8. Configuration reference

The configuration file is:

- Windows (installed): `C:\ProgramData\WorldFoundry\worldfoundry.env`
- Windows (portable): `data\worldfoundry.env` next to `start-portable.cmd`
- Linux: `/etc/worldfoundry/worldfoundry.env`

Restart the service after a change (`Restart-Service worldfoundry` or `sudo systemctl restart worldfoundry`). Real environment variables take precedence over the file. Settings changed in the web interface take precedence over the file for address, port and host names.

| Variable | Default | Meaning |
| --- | --- | --- |
| `HOST` | `0.0.0.0` | Address to listen on. `127.0.0.1` means this computer only. |
| `PORT` | `3000` | Web port |
| `AUTH_TOKEN` | created by the installer | Access token, at least 8 characters. Enables the login. |
| `ALLOWED_HOSTS` | empty | Extra host names, without port, comma-separated |
| `DATA_DIR` | set by the installer (see below) | Database, Java runtimes and backups |
| `SERVERS_DIR` | set by the installer (see below) | Folder with the game servers |
| `JAVA_AUTO_INSTALL` | `true` | Download missing Java versions automatically |
| `STOP_TIMEOUT_SECONDS` | `120` | Seconds a server gets to save after `stop` (5 to 3600). Above about 160, also raise the service stop timeout (`stoptimeout` in `worldfoundry-service.xml` on Windows, `TimeoutStopSec` on Linux). |
| `MOD_BACKUP_KEEP` | `3` | Backups per mod kept after updates (1 to 100) |
| `MOD_UPDATE_CHECK_HOURS` | `6` | Hours between two automatic searches for mod updates (0 to 168, `0`: only after a server start) |
| `IMPORT_MAX_MB` | `262144` | Largest accepted world archive in MB (default 256 GB). Free disk space is the real limit. |
| `LOG_LEVEL` | `info` | `fatal`, `error`, `warn`, `info`, `debug`, `trace`, `silent` |
| `UPDATE_CHECK` | `true` | Check for new releases |
| `UPDATE_CHANNEL` | `stable` | `stable` or `prerelease` |
| `UPDATE_COUNTDOWN_SECONDS` | `60` | Countdown before servers are stopped for an update (0 to 600) |

These are the most common ones. The rest (`BACKUP_DIR`, `TRUST_PROXY`, `HSTS`, `RESOURCE_LIMITS`, `STEAMCMD_PATH`, `RCLONE_PATH`, `TAILSCALE_PATH` and others) is in [CONFIGURATION.md](CONFIGURATION.md#configuration).

Installed locations of `DATA_DIR` and `SERVERS_DIR` are set by the installers: Windows `C:\ProgramData\WorldFoundry\data` and `...\servers`, Linux `/var/lib/worldfoundry` and `/var/lib/worldfoundry/servers`.
