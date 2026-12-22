import { describe, expect, it } from 'vitest';
import { diagnoseExit, diagnoseStartFailure, type DiagnosisInput } from '../src/diagnosis/diagnose.js';
import { headlineOf } from '../src/diagnosis/headline.js';
import { crashReportName } from '../src/diagnosis/report.js';
import type { DiagnosisCause } from '../src/diagnosis/types.js';

const run = (log: string, change: Partial<DiagnosisInput> = {}): DiagnosisCause[] =>
  diagnoseExit({ game: 'minecraft', exitCode: 1, signal: null, memoryLimitMb: null, phase: 'start', port: 25565, lines: log.split('\n'), ...change });

const STOPPED_EARLY = { code: 'stopped-early', params: {}, confidence: 'likely', action: { code: 'open-console', target: null } };

interface Case {
  name: string;
  // where the lines come from
  source: string;
  log: string;
  input?: Partial<DiagnosisInput>;
  causes: Array<Pick<DiagnosisCause, 'code' | 'params'> & { confidence?: DiagnosisCause['confidence']; action?: string; target?: string }>;
  // similar lines that say nothing about the end of the server
  harmless: Array<string | { log: string; input: Partial<DiagnosisInput> }>;
}

const CASES: Case[] = [
  {
    name: 'EULA not accepted',
    source: 'string in net.minecraft.server.Main of the server files 1.16.5, 1.20.1 and 1.21.4',
    log: '[12:00:00] [main/WARN]: Failed to load eula.txt\n[12:00:00] [main/INFO]: You need to agree to the EULA in order to run the server. Go to eula.txt for more info.',
    input: { exitCode: 0 },
    causes: [{ code: 'eula', params: {}, action: 'accept-eula' }],
    harmless: ['[12:00:00] [Server thread/INFO]: <Steve> You need to agree to the EULA in order to run the server. Go to eula.txt for more info.', '[12:00:00] [main/WARN]: Failed to load eula.txt'],
  },
  {
    name: 'port in use (Java network code)',
    source: 'https://github.com/CIYAhq/playkeeper/pull/183 and strings of the server files',
    log: '[12:00:01] [Server thread/INFO]: Starting Minecraft server on *:25565\n[12:00:01] [Server thread/WARN]: **** FAILED TO BIND TO PORT!\n[12:00:01] [Server thread/WARN]: The exception was: java.net.BindException: Address already in use: bind\n[12:00:01] [Server thread/WARN]: Perhaps a server is already running on that port?',
    causes: [{ code: 'port-in-use', params: { port: 25565 }, action: 'change-port' }],
    harmless: [
      // RCON: the server goes on without it
      '[12:00:01] [Server thread/WARN]: Unable to initialise RCON on 0.0.0.0:25575\njava.net.BindException: Address already in use',
      '[12:00:01] [Server thread/WARN]: **** FAILED TO BIND TO PORT!\n[12:00:01] [Server thread/WARN]: The exception was: java.net.SocketException: Something else',
    ],
  },
  {
    name: 'port in use (native network code)',
    source: 'https://github.com/CIYAhq/playkeeper/pull/183',
    log: '[12:00:01] [Server thread/WARN]: **** FAILED TO BIND TO PORT!\n[12:00:01] [Server thread/WARN]: The exception was: io.netty.channel.unix.Errors$NativeIoException: bind(..) failed: Address already in use\n[12:00:01] [Server thread/WARN]: Perhaps a server is already running on that port?',
    causes: [{ code: 'port-in-use', params: { port: 25565 } }],
    harmless: [],
  },
  {
    name: 'port not allowed',
    source: 'https://github.com/CIYAhq/playkeeper/pull/183',
    log: '[12:00:01] [Server thread/WARN]: **** FAILED TO BIND TO PORT!\n[12:00:01] [Server thread/WARN]: The exception was: io.netty.channel.unix.Errors$NativeIoException: bind(..) failed: Permission denied',
    input: { port: 80 },
    causes: [{ code: 'port-denied', params: { port: 80 }, action: 'change-port' }],
    harmless: ['[12:00:01] [Server thread/WARN]: The exception was: java.io.IOException: Permission denied'],
  },
  {
    name: 'server-ip of another computer',
    source: 'https://github.com/CIYAhq/playkeeper/pull/183',
    log: '[12:00:01] [Server thread/WARN]: **** FAILED TO BIND TO PORT!\n[12:00:01] [Server thread/WARN]: The exception was: io.netty.channel.unix.Errors$NativeIoException: bind(..) failed: Cannot assign requested address\n[12:00:01] [Server thread/WARN]: Perhaps a server is already running on that port?',
    causes: [{ code: 'address-invalid', params: {}, action: 'open-properties' }],
    harmless: ['[12:00:01] [Worker/WARN]: java.net.BindException: Cannot assign requested address'],
  },
  {
    name: 'Java too old for the server',
    source: 'https://github.com/mircokroon/minecraft-world-downloader/issues/575',
    log: 'Error: A JNI error has occurred, please check your installation and try again\nException in thread "main" java.lang.UnsupportedClassVersionError: net/minecraft/bundler/Main has been compiled by a more recent version of the Java Runtime (class file version 61.0), this version of the Java Runtime only recognizes class file versions up to 52.0\n\tat java.lang.ClassLoader.defineClass1(Native Method)',
    causes: [{ code: 'java-version', params: { needed: 17, current: 8 }, action: 'open-java' }],
    harmless: [
      // Bukkit reports a plugin like this and goes on
      "[12:00:00 ERROR]: Could not load 'plugins/New.jar' in folder 'plugins'\nCaused by: java.lang.UnsupportedClassVersionError: com/example/NewPlugin has been compiled by a more recent version of the Java Runtime (class file version 65.0), this version of the Java Runtime only recognizes class file versions up to 61.0",
    ],
  },
  {
    name: 'Java too old, newer launcher',
    source: 'java.launcher.cls.error4 in launcher.properties of OpenJDK',
    log: 'Error: LinkageError occurred while loading main class io.papermc.paperclip.Main\n\tjava.lang.UnsupportedClassVersionError: io/papermc/paperclip/Main has been compiled by a more recent version of the Java Runtime (class file version 65.0), this version of the Java Runtime only recognizes class file versions up to 61.0',
    causes: [{ code: 'java-version', params: { needed: 21, current: 17 } }],
    harmless: [],
  },
  {
    name: 'Java too old, started by Fabric',
    source: 'https://github.com/BrokenDawn627/Infinity-Modpack/issues/49',
    log: 'Caused by: java.lang.RuntimeException: Error invoking MC server bundler: java.lang.UnsupportedClassVersionError: net/minecraft/bundler/Main has been compiled by a more recent version of the Java Runtime (class file version 61.0), this version of the Java Runtime only recognizes class file versions up to 52.0',
    causes: [{ code: 'java-version', params: { needed: 17, current: 8 } }],
    harmless: [],
  },
  {
    name: 'unknown Java option',
    source: 'https://github.com/msmhq/msm/issues/370; arguments.cpp of OpenJDK',
    log: "OpenJDK 64-Bit Server VM warning: Option UseConcMarkSweepGC was deprecated in version 9.0 and will likely be removed in a future release.\nUnrecognized VM option 'CMSIncrementalPacing'\nError: Could not create the Java Virtual Machine.\nError: A fatal exception has occurred. Program will exit.",
    causes: [{ code: 'java-options', params: { option: 'CMSIncrementalPacing' }, action: 'open-java' }],
    harmless: ['OpenJDK 64-Bit Server VM warning: Ignoring option PermSize; support was removed in 8.0'],
  },
  {
    name: 'more memory than the computer can give',
    source: 'https://github.com/NeonFail/Problem/issues/1; universe.cpp of OpenJDK',
    log: 'Error occurred during initialization of VM\nCould not reserve enough space for 2621440KB object heap',
    causes: [{ code: 'memory-system', params: {}, action: 'open-memory' }],
    harmless: ['Could not reserve enough space in the inventory'],
  },
  {
    name: 'no memory left for Java',
    source: 'https://github.com/scm-manager/scm-manager/issues/2267; vmError.cpp of OpenJDK',
    log: '#\n# There is insufficient memory for the Java Runtime Environment to continue.\n# Native memory allocation (mmap) failed to map 314572800 bytes. Error detail: G1 virtual space',
    input: { phase: 'running' },
    causes: [{ code: 'memory-system', params: {}, confidence: 'likely' }],
    harmless: [{ log: '#\n# A fatal error has been detected by the Java Runtime Environment:', input: { phase: 'running' } }],
  },
  {
    name: 'heap full',
    source: 'https://github.com/xJon/Tekkit-SMP/issues/63',
    log: '[06:12:11] [Server thread/ERROR] [minecraft/MinecraftServer]: Encountered an unexpected exception\njava.lang.OutOfMemoryError: Java heap space\n\tat java.util.HashMap.resize(HashMap.java:705) ~[?:1.8.0_482]',
    input: { phase: 'running' },
    causes: [{ code: 'memory-heap', params: {}, action: 'open-memory' }],
    harmless: [
      { log: '[06:12:11] [Server thread/INFO]: <Steve> java.lang.OutOfMemoryError: Java heap space', input: { phase: 'running' } },
      { log: '[06:12:11] [Server thread/INFO]: [Not Secure] <Steve> java.lang.OutOfMemoryError: Java heap space', input: { phase: 'running' } },
      // too many threads, not too little heap
      { log: 'java.lang.OutOfMemoryError: unable to create native thread: possibly out of memory or process/resource limits reached', input: { phase: 'running' } },
    ],
  },
  {
    name: 'heap full, garbage collection',
    source: 'https://github.com/NFINIT-Development/mystical-skies/issues/97',
    log: 'net.minecraftforge.fml.common.LoaderExceptionModCrash: Caught exception from Chance Cubes (chancecubes)\nCaused by: java.lang.OutOfMemoryError: GC overhead limit exceeded',
    causes: [{ code: 'memory-heap', params: {} }],
    harmless: [],
  },
  {
    name: 'start file missing',
    source: 'https://github.com/pterodactyl/panel/issues/5729',
    log: 'Error: Unable to access jarfile server.jar',
    causes: [{ code: 'program-missing', params: {}, action: 'repair-program' }],
    harmless: ['[12:00:00] [main/WARN]: Unable to access file notes.txt'],
  },
  {
    name: 'file without rights',
    source: 'https://github.com/felixklauke/paper-docker/issues/61',
    log: '[18:16:06 FATAL]: Failed to start the minecraft server\njava.nio.file.AccessDeniedException: /opt/minecraft/worlds/world\n\tat sun.nio.fs.UnixException.translateToIOException(UnixException.java:90) ~[?:?]',
    causes: [{ code: 'file-denied', params: { file: 'world' }, action: 'open-console' }],
    harmless: ['[18:16:06 WARN]: Could not save the map\njava.nio.file.AccessDeniedException: /opt/minecraft/plugins/map/tiles'],
  },
  {
    name: 'disk full',
    source: 'https://github.com/AllTheMods/ATM-9/issues/1538',
    log: '[26Mar2024 10:53:52.313] [Server thread/ERROR] [net.minecraft.server.MinecraftServer/]: Encountered an unexpected exception\ncom.google.gson.JsonIOException: java.io.IOException: No space left on device\n\tat com.google.gson.Gson.toJson(Gson.java:932) ~[gson-2.10.jar%2372!/:?]',
    input: { phase: 'running' },
    causes: [{ code: 'disk-full', params: {}, action: 'open-storage' }],
    harmless: [{ log: '[10:53:52] [Server thread/INFO]: <Steve> java.io.IOException: No space left on device', input: { phase: 'running' } }],
  },
  {
    name: 'disk full on Windows',
    source: 'https://github.com/HiveGamesOSS/Chunker/issues/2078',
    log: 'java.util.concurrent.CompletionException: java.io.IOException: There is not enough space on the disk',
    input: { phase: 'running' },
    causes: [{ code: 'disk-full', params: {} }],
    harmless: [{ log: '[10:53:52] [Server thread/INFO]: There is not enough space on the disk plate', input: { phase: 'running' } }],
  },
  {
    name: 'Fabric: missing mod',
    source: 'https://github.com/haykam821/Offline-Player-Teleport/issues/1; Messages.properties of Fabric Loader',
    log: "[21:52:09] [main/ERROR]: Incompatible mods found!\nnet.fabricmc.loader.impl.FormattedException: Some of your mods are incompatible with the game or each other!\nA potential solution has been determined, this may resolve your problem:\n\t - Install server_translations_api, any version.\nMore details:\n\t - Mod 'Offline Player Teleport' (offlineplayerteleport) 1.0.0 requires any version of server_translations_api, which is missing!\n\tat net.fabricmc.loader.impl.FormattedException.ofLocalized(FormattedException.java:51) ~[fabric-loader-0.15.6.jar:?]",
    causes: [{ code: 'mod-missing', params: { mod: 'Offline Player Teleport', other: 'server_translations_api' }, action: 'open-mods', target: 'offlineplayerteleport' }],
    harmless: [
      // a recommendation does not stop the start
      "[21:52:09] [main/WARN]: Warnings were found!\n - Mod 'A' (a) 1.0.0 recommends any version of b, which is missing!",
      "[21:52:09] [main/INFO]: Mod 'A' (a) 1.0.0 requires any version of b, which is missing!",
    ],
  },
  {
    name: 'Fabric: wrong version of a mod, name with an apostrophe',
    source: 'https://github.com/NemoNotFound/NemosBackpacks/issues/6',
    log: "net.fabricmc.loader.impl.FormattedException: Some of your mods are incompatible with the game or each other!\nMore details:\n\t - Mod 'Nemo's Backpacks' (nemos_backpacks) 26.1-2.0 requires version 0.18.5 or later of mod 'Fabric Loader' (fabricloader), but only the wrong version is present: 0.18.4!",
    causes: [{ code: 'mod-version', params: { mod: "Nemo's Backpacks", other: 'Fabric Loader', needed: '0.18.5', present: '0.18.4' }, target: 'nemos_backpacks' }],
    harmless: [],
  },
  {
    name: 'Fabric: mods that exclude each other',
    source: 'https://github.com/GaelQuinta/minecraft-metal-shaders/issues/7',
    log: "net.fabricmc.loader.impl.FormattedException: Some of your mods are incompatible with the game or each other!\nMore details:\n\t - Mod 'Metal Shaders (mcopt Metal)' (mcopt-metal) 1.2.2-alpha is incompatible with any version of mod 'Sodium' (sodium), yet a conflicting version is present: 0.9.3-beta.1+mc26.3!",
    causes: [{ code: 'mod-conflict', params: { mod: 'Metal Shaders (mcopt Metal)', other: 'Sodium' }, action: 'open-mods', target: 'mcopt-metal' }],
    harmless: [],
  },
  {
    name: 'Fabric: a mod needs a newer Java',
    source: 'https://github.com/LondonDerri/AutoRestart/issues/1',
    log: "net.fabricmc.loader.impl.FormattedException: Some of your mods are incompatible with the game or each other!\nMore details:\n\t - Mod 'AutoRestart' (autorestart) 1.20-1.0.0 requires version 21 or later of 'OpenJDK 64-Bit Server VM' (java), but only the wrong version is present: 17!",
    causes: [{ code: 'java-version', params: { needed: '21', current: '17' }, action: 'open-java' }],
    harmless: [],
  },
  {
    name: 'Fabric: a mod fails at the start',
    source: 'https://github.com/FlashyReese/CommandAliases/issues/84',
    log: "[15:54:27] [main/ERROR]: Failed to start the minecraft server\njava.lang.RuntimeException: Could not execute entrypoint stage 'main' due to errors, provided by 'commandaliases' at 'me.flashyreese.mods.commandaliases.fabric.CommandAliasesFabric'!\n\tat net.fabricmc.loader.impl.FabricLoaderImpl.lambda$invokeEntrypoints$0(FabricLoaderImpl.java:418)",
    causes: [{ code: 'mod-crashed', params: { mod: 'commandaliases' }, action: 'open-mods', target: 'commandaliases' }],
    harmless: ["[15:54:27] [main/DEBUG]: No subscribers for entrypoint 'main'"],
  },
  {
    name: 'Forge: missing dependency',
    source: 'https://github.com/AlexModGuy/AlexsCaves/issues/1097; ModSorter.java of Forge',
    log: "[18:57:38] [main/ERROR] [ne.mi.fm.lo.ModSorter/LOADING]: Missing or unsupported mandatory dependencies:\n\tMod ID: 'citadel', Requested by: 'alexscaves', Expected range: '[2.5.3,)', Actual version: '[MISSING]'",
    causes: [{ code: 'mod-missing', params: { mod: 'alexscaves', other: 'citadel' }, action: 'open-mods', target: 'alexscaves' }],
    harmless: ["[18:57:38] [main/ERROR] [ne.mi.fm.lo.ModSorter/LOADING]: Unsupported installed optional dependencies:\n\tMod ID: 'jei', Requested by: 'create', Expected range: '[15,)', Actual version: '14.0.1'"],
  },
  {
    name: 'NeoForge: wrong version of a dependency',
    source: 'https://github.com/cao-awa/Sepals/issues/56; ModSorter.java of NeoForge',
    log: "[22May2026 22:31:32.472] [main/ERROR] [net.neoforged.fml.loading.ModSorter/LOADING]: Missing or unsupported mandatory dependencies:\n\tMod ID: 'neoforge', Requested by: 'sepals', Expected range: '[21.1.132,21.1.132]', Actual version: '21.1.230'",
    causes: [{ code: 'mod-version', params: { mod: 'sepals', other: 'neoforge', needed: '21.1.132', present: '21.1.230' } }],
    harmless: [],
  },
  {
    name: 'Forge: the same mod twice',
    source: 'https://github.com/FiniteReality/embeddium/issues/489; UniqueModListBuilder.java of Forge',
    log: "[main/ERROR]: Found duplicate mods:\n\tMod ID: 'embeddium' from mod files: xenon-1.20.1-0.3.1.jar, embeddium-0.3.30+mc1.20.1.jar",
    causes: [{ code: 'mod-duplicate', params: { mod: 'embeddium', files: 'xenon-1.20.1-0.3.1.jar, embeddium-0.3.30+mc1.20.1.jar' }, action: 'open-mods', target: 'embeddium' }],
    harmless: ["[main/DEBUG]: Found 2 mods for first modid embeddium, selecting most recent based on version data"],
  },
  {
    name: 'NeoForge: a mod fails at the start',
    source: 'https://github.com/W3LFARe/docker-allthemods10-tts/issues/2; ModLoadingException.java of NeoForge',
    log: '[07:36:34] [main/ERROR] [minecraft/Main]: Failed to start the minecraft server\nnet.neoforged.fml.ModLoadingException: Loading errors encountered:\n\t- Euphoria Patcher (euphoria_patcher) has failed to load correctly\n\t  java.lang.RuntimeException: Attempted to load class net/minecraft/client/multiplayer/ClientLevel for invalid dist DEDICATED_SERVER',
    causes: [{ code: 'mod-crashed', params: { mod: 'Euphoria Patcher' }, action: 'open-mods', target: 'euphoria_patcher' }],
    harmless: ['[07:36:34] [main/WARN]: Loading warnings encountered:\n\t- Euphoria Patcher (euphoria_patcher) uses an old format'],
  },
  {
    name: 'Forge: a mod fails at the start',
    source: 'https://github.com/kubas-nether-ores/nether-ores/issues/3; LoadingFailedException.java of Forge',
    log: '[19:25:51] [Server thread/ERROR] [minecraft/MinecraftServer]: Encountered an unexpected exception\nnet.minecraftforge.fml.LoadingFailedException: Loading errors encountered: [\n\tNether ores (nether_ores) encountered an error during the common_setup event phase\n§7javafx/util/Pair\n]',
    causes: [{ code: 'mod-crashed', params: { mod: 'Nether ores' }, target: 'nether_ores' }],
    harmless: [],
  },
  {
    name: 'Forge: one suspected mod in the crash report',
    source: 'https://github.com/MigaMiDev/Just-Enough-Guns/issues/24; CrashReportAnalyser.java of Forge',
    log: '[12:00:00] [Server thread/ERROR]: Encountered an unexpected exception',
    input: {
      phase: 'running',
      report:
        '---- Minecraft Crash Report ----\n-- Head --\nThread: Server thread\nSuspected Mod: \n\tJust Enough Guns (jeg), Version: 0.13.2\n\t\tat TRANSFORMER/jeg@0.13.2/ttv.migami.jeg.entity.projectile.FlareProjectileEntity.onProjectileTick(FlareProjectileEntity.java:112)\nStacktrace:'.split('\n'),
    },
    causes: [{ code: 'mod-crashed', params: { mod: 'Just Enough Guns' }, confidence: 'likely', action: 'open-mods', target: 'jeg' }],
    harmless: [
      { log: 'x', input: { phase: 'running', report: ['Suspected Mods: NONE', 'Stacktrace:', 'Other (other), Version: 1'] } },
      // which of the two it was is not known
      { log: 'x', input: { phase: 'running', report: ['Suspected Mods: ', '\tOne (one), Version: 1', '\tTwo (two), Version: 2', 'Stacktrace:'] } },
    ],
  },
  {
    name: 'Paper: world of a newer version',
    source: 'https://github.com/MagmaGuy/EliteMobs/issues/234; patch "Do not let the server load chunks from newer versions" of Paper',
    log: '[Paper Common Worker #0/WARN]: java.lang.RuntimeException: Server attempted to load chunk saved with newer version of minecraft! 5023 > 4903\n\tat net.minecraft.world.level.chunk.storage.SerializableChunkData.lambda$parse$0(SerializableChunkData.java:152)',
    input: { phase: 'running' },
    causes: [{ code: 'world-newer', params: {}, action: 'change-version' }],
    harmless: [{ log: '[12:00:00] [Server thread/WARN]: Failed to load chunk 3,4', input: { phase: 'running' } }],
  },
  {
    name: 'world of an incompatible version',
    source: 'string in net.minecraft.server.Main of the server files 1.20.1 and 1.21.4',
    log: '[12:00:00] [main/INFO]: This world was created by an incompatible version.',
    input: { exitCode: 0 },
    causes: [{ code: 'world-incompatible', params: {}, action: 'change-version' }],
    harmless: ['[12:00:00] [main/INFO]: This world was created by an incompatible version of the map plugin.'],
  },
  {
    name: 'level.dat damaged',
    source: 'string in net.minecraft.server.Main of the server file 1.21.4',
    log: '[12:00:00] [main/ERROR]: Failed to load world data from ./world/level.dat and ./world/level.dat_old. World files may be corrupted. Shutting down.',
    causes: [{ code: 'world-damaged', params: {}, action: 'restore-backup' }],
    // the copy of the file can still help
    harmless: ['[12:00:00] [main/WARN]: Failed to load world data from ./world/level.dat\n[12:00:00] [main/WARN]: Attempting to use fallback ./world/level.dat_old'],
  },
  {
    name: 'level.dat damaged, newer servers',
    source: 'https://github.com/aternosorg/codex-minecraft/pull/225',
    log: '[16:25:13 ERROR]: Failed to load world data. World files may be corrupted. Shutting down.\njava.nio.file.NoSuchFileException: ./world/level.dat_old',
    causes: [{ code: 'world-damaged', params: {} }],
    harmless: [],
  },
  {
    name: 'data pack broken',
    source: 'https://github.com/tomalbrc/filament/issues/56',
    log: "[12:12:58] [main/WARN]: Failed to load datapacks, can't proceed with server load. You can either fix your datapacks or reset to vanilla with --safeMode",
    causes: [{ code: 'datapack-broken', params: {}, action: 'open-console' }],
    harmless: ['[12:12:58] [main/WARN]: Missing metadata in pack file/test'],
  },
  {
    name: 'watchdog of Minecraft',
    source: 'https://github.com/jaskarth/fabric-chunkpregenerator/issues/5',
    log: '[13:52:27] [Server Watchdog/FATAL]: A single server tick took 75.94 seconds (should be max 0.05)\n[13:52:27] [Server Watchdog/FATAL]: Considering it to be crashed, server will forcibly shutdown.',
    input: { phase: 'running' },
    causes: [{ code: 'tick-too-long', params: { seconds: 75 }, action: 'open-crash-report' }],
    harmless: [{ log: "[13:52:27] [Server thread/WARN]: Can't keep up! Is the server overloaded? Running 5012ms or 100 ticks behind", input: { phase: 'running' } }],
  },
  {
    name: 'watchdog of Paper',
    source: 'https://github.com/PaperMC/Paper/issues/11174; WatchdogThread.java of Paper',
    log: '[21:07:35] [Paper Watchdog Thread/ERROR]: The server has stopped responding! This is (probably) not a Paper bug.',
    input: { phase: 'running' },
    causes: [{ code: 'tick-too-long', params: {} }],
    harmless: [{ log: '[17:27:17 ERROR]: The server has not responded for 10 seconds! Creating thread dump', input: { phase: 'running' } }],
  },
  {
    name: 'system library missing',
    source: 'https://github.com/Brian-Aldridge/atlas-server-tools/issues/33',
    log: '/home/server/ATLAS/ShooterGame/Binaries/Linux/ShooterGameServer: error while loading shared libraries: libssl.so.1.0.0: cannot open shared object file: No such file or directory',
    input: { game: 'ark', exitCode: 127 },
    causes: [{ code: 'library-missing', params: { file: 'libssl.so.1.0.0' }, action: 'open-console' }],
    harmless: [{ log: 'dlopen failed trying to load:\nsteamclient.so\nwith error:\nsteamclient.so: cannot open shared object file: No such file or directory', input: { game: 'ark' } }],
  },
  {
    name: 'Project Zomboid: port in use',
    source: 'https://discourse.cubecoders.com/t/2690 and https://steamcommunity.com/app/108600/discussions/1/357287304437355362',
    log: 'LOG : Network , 1671101767142> 1,181,562,153> RakNet.Startup() return code: 5 (0 means success)',
    input: { game: 'zomboid', port: 16261 },
    causes: [{ code: 'port-in-use', params: { port: 16261 }, action: 'change-port' }],
    harmless: [{ log: 'LOG : Network , 1671101767142> 1,181,562,153> RakNet.Startup() return code: 0 (0 means success)', input: { game: 'zomboid' } }],
  },
];

describe('rules', () => {
  for (const { name, source, log, input = {}, causes, harmless } of CASES) {
    it(`${name} (${source})`, () => {
      const found = run(log, input);
      expect(found).toHaveLength(causes.length);
      causes.forEach(({ action, target, ...expected }, index) => {
        expect(found[index]).toMatchObject({ confidence: 'sure', ...expected });
        expect(found[index]?.params).toEqual(expected.params);
        if (action !== undefined) expect(found[index]?.action.code).toBe(action);
        if (target !== undefined) expect(found[index]?.action.target).toBe(target);
      });
      for (const entry of harmless) {
        const other = typeof entry === 'string' ? run(entry) : run(entry.log, entry.input);
        const phase = typeof entry === 'string' ? 'start' : (entry.input.phase ?? 'start');
        expect(other, JSON.stringify(entry)).toEqual(phase === 'start' ? [STOPPED_EARLY] : []);
      }
    });
  }

  it('rules about the start do not look at a server that was online', () => {
    expect(run('Error: Unable to access jarfile server.jar', { phase: 'running' })).toEqual([]);
  });
});

describe('how the process ended', () => {
  it('names the memory limit after SIGKILL, also reported as exit code 137, and next to a cause from the log', () => {
    const limit = { code: 'memory-limit', params: { mb: 4096 }, confidence: 'likely', action: { code: 'open-limits', target: null } };
    expect(run('', { exitCode: null, signal: 'SIGKILL', memoryLimitMb: 4096, phase: 'running' })).toEqual([limit]);
    expect(run('', { exitCode: 137, memoryLimitMb: 4096, phase: 'running' })).toEqual([limit]);
    expect(run('java.lang.OutOfMemoryError: Java heap space', { signal: 'SIGKILL', memoryLimitMb: 4096 }).map((entry) => entry.code)).toEqual(['memory-heap', 'memory-limit']);
  });

  it('tells a kill from outside from a crash of the program', () => {
    expect(run('', { exitCode: null, signal: 'SIGKILL' })).toMatchObject([{ code: 'killed', params: { signal: 'SIGKILL' }, confidence: 'sure' }]);
    expect(run('', { exitCode: null, signal: 'SIGSEGV', phase: 'running' })).toMatchObject([{ code: 'program-crashed', params: { signal: 'SIGSEGV' }, confidence: 'sure' }]);
    expect(run('', { exitCode: 139, game: 'valheim', phase: 'running' })).toMatchObject([{ code: 'program-crashed', confidence: 'likely' }]);
  });

  it('says honestly when nothing is recognised', () => {
    expect(run('[12:00:00] [Server thread/ERROR]: Exception in server tick loop', { phase: 'running' })).toEqual([]);
    expect(run('something')).toEqual([STOPPED_EARLY]);
  });
});

describe('untrusted text', () => {
  const missing = (name: string): DiagnosisCause | undefined =>
    run(`Some of your mods are incompatible with the game or each other!\n - Mod '${name}' (bad) 1.0 requires any version of other, which is missing!`)[0];

  it('shortens names, removes control characters and never passes on paths or addresses', () => {
    expect(missing(`A\u0007B\u202Ec${'d'.repeat(90)}`)?.params['mod']).toMatch(/^A B cd{55}$/);
    expect(missing('/srv/secret/world')?.params['mod']).toBe('bad');
    expect(missing('at 203.0.113.7')?.params['mod']).toBe('bad');
    expect(missing('https:x://y')?.params['mod']).toBe('bad');
  });

  it('gives at most three causes, each once', () => {
    const line = (id: number): string => ` - Mod 'M${id}' (m${id}) 1.0 requires any version of other, which is missing!`;
    const found = run(['Some of your mods are incompatible with the game or each other!', line(1), line(1), line(2), line(3), line(4)].join('\n'));
    expect(found.map((entry) => entry.params['mod'])).toEqual(['M1', 'M2', 'M3']);
  });

  it('stays fast with long and hostile lines, and looks only at the last ones', () => {
    const lines = [
      `java.lang.${'Exception: '.repeat(800)}No space left on devicE`,
      `Mod '${"' (a) 1 requires ".repeat(500)}`,
      ` - Mod '${"a' (b) ".repeat(500)}requires ${' of '.repeat(500)}!`,
      `Caused by: ${'a.'.repeat(4000)}java.lang.UnsupportedClassVersionError: `,
      `Mod ID: 'a' from mod files: ${', '.repeat(4000)}`,
      `${'- a (b) '.repeat(1000)}has failed`,
      `${'['.repeat(4000)}${'] ['.repeat(1000)}`,
      `Failed to load world data from ${' and '.repeat(1500)}`,
      `RakNet${'> '.repeat(4000)}`,
    ];
    const headers = ['Some of your mods are incompatible with the game or each other!', 'Found duplicate mods:', 'Missing or unsupported mandatory dependencies:', 'net.neoforged.fml.ModLoadingException: Loading errors encountered:'];
    const hostile = Array.from({ length: 20_000 }, (_, index) => (index % 11 === 10 ? headers[index % headers.length] : lines[index % 11]) ?? '');
    const start = performance.now();
    for (const game of ['minecraft', 'zomboid', 'ark'] as const) run('', { game, lines: hostile, report: hostile });
    expect(performance.now() - start).toBeLessThan(1500);

    expect(run('', { lines: ['java.lang.OutOfMemoryError: Java heap space', ...Array<string>(600).fill('ok')] })).toEqual([STOPPED_EARLY]);
  });
});

describe('a start that failed before there was a process', () => {
  it('reads the code of the error, also inside another message, and never names another server', () => {
    const wrapped = { key: 'AUTOSTART_FAILED', params: { reason: { key: 'PORT_IN_USE', params: { port: 25565, serverName: 'Secret' } } } };
    expect(diagnoseStartFailure(wrapped, 'minecraft')).toEqual([{ code: 'port-in-use', params: { port: 25565 }, confidence: 'sure', action: { code: 'change-port', target: null } }]);
    expect(diagnoseStartFailure({ key: 'PORT_IN_USE', params: { port: 80, reason: 'denied' } }, 'minecraft')).toMatchObject([{ code: 'port-denied', params: { port: 80 } }]);
    expect(diagnoseStartFailure({ key: 'EULA_NOT_ACCEPTED' }, null)).toMatchObject([{ code: 'eula' }]);
    expect(diagnoseStartFailure({ key: 'JAVA_NOT_FOUND' }, 'minecraft')).toMatchObject([{ code: 'java-missing' }]);
    expect(diagnoseStartFailure({ key: 'START_FAILED', params: { reason: 'java-not-found' } }, 'valheim')).toMatchObject([{ code: 'program-missing' }]);
    expect(diagnoseStartFailure({ key: 'START_FAILED', params: { reason: 'spawn-failed' } }, 'valheim')).toEqual([]);
    expect(diagnoseStartFailure({ key: 'SERVER_BUSY' }, null)).toEqual([]);
    expect(diagnoseStartFailure(null, null)).toEqual([]);
  });
});

describe('small helpers', () => {
  it('finds the name of the crash report, and nothing outside of its folder', () => {
    const saved = (file: string): string => `[12:00:00] [Server thread/ERROR]: This crash report has been saved to: ${file}`;
    expect(crashReportName(['x', saved('/srv/a b/crash-reports/crash-2026-12-22_10.00.00-server.txt')])).toBe('crash-2026-12-22_10.00.00-server.txt');
    expect(crashReportName([saved('C:\\srv\\crash-reports\\crash-1-server.txt')])).toBe('crash-1-server.txt');
    expect(crashReportName([saved('/srv/crash-reports/../../etc/passwd')])).toBeNull();
    expect(crashReportName(['[12:00:00] [Server thread/INFO]: <Steve> This crash report has been saved to: /x/crash-reports/crash-1.txt'])).toBeNull();
  });

  it('marks a likely cause in the headline', () => {
    const cause: DiagnosisCause = { code: 'memory-limit', params: { mb: 512 }, confidence: 'likely', action: { code: 'open-limits', target: null } };
    expect(headlineOf(cause)).toBe('Probably: The server needed more memory than its limit of 512 MB.');
    expect(headlineOf({ ...cause, confidence: 'sure' })).toBe('The server needed more memory than its limit of 512 MB.');
  });
});
