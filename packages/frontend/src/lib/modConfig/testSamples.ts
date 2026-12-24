import type { ModConfigFormat } from './types';

// Files the way games and mods write them, for the tests

export const BEPINEX = `## Settings file was created by plugin Better Chests v2.1.0
## Plugin GUID: example.betterchests

[1 - General]

## If on, only server admins can change the configuration.
# Setting type: Toggle
# Default value: On
# Acceptable values: Off, On
Lock Configuration = On

## How far a chest is searched, in meters.
## Zero turns it off.
# Setting type: Single
# Default value: 10
# Acceptable value range: From 0 to 50.5
Range = 10

# Setting type: Boolean
# Default value: false
Show Hints = true

[2 - Chests]

## Rows of a wooden chest.
# Setting type: Int32
# Default value: 2
# Acceptable value range: From 1 to 20
Rows = 4

## Where chests may stand.
# Setting type: Places
# Default value: House, Ship
# Acceptable values: None, House, Ship, Cart
# Multiple values can be set at the same time by separating them with , (e.g. Debug, Warning)
Places = House, Cart

## Shown when a chest is opened. "#" is allowed here = really.
# Setting type: String
# Default value: 
Message = Say "hi" # C:\\\\chests \\n ok

# Setting type: String
# Default value: 
Webhook Url = 
`;

export const UNREAL = `[/Script/Engine.GameSession]
MaxPlayers=70

; the mod reads this
[StructuresPlus]
PickupRadius=8.5
AllowPickup=True
Title="My ""Server"
Name="Island # 1"
Item=(Name="a",Count=1)
Item=(Name="b",Count=2)
ApiToken=abc
[StructuresPlus]
PickupRadius=9
`;

export const NEOFORGE = `#General settings of the mod
[general]
\t#How many machines may run at once.
\t# Default: 16
\t# Range: 1 ~ 256
\tmaxMachines = 16
\t#Speed of all machines
\t#Range: 0.0 ~ 10.0
\tspeed = 1.5
\t#Range: > 0
\tburnTime = 1600
\t#Which ores to use
\tores = ["iron", "gold # 1", # "x"
\t\t"copper"]
\tenabled = true # on by default
\t#The look of the machines
\t#Allowed Values: PLAIN, FANCY, NONE
\tlook = "FANCY"

\t[general."deep section".more]
\t\tpath = 'C:\\mods\\"x"'
\t\ttext = "a \\"quoted\\" \\\\ text # no comment"
\t\tstarted = 1979-05-27 07:32:00Z
\t\tmask = 0xFF
\t\tinline = { a = 1, b = [ 2, 3 ] }
\t\tlong = """
one = 1
[two] \\"""
"""

[[rules]]
name = "first"
limits.max = 5
[[rules]]
name = "second"
limits.max = 6
[rules.extra]
name = "third"
`;

export const PAPER = `# Configuration of ExamplePlugin
# Read the wiki first.

# Language of all messages
language: en
debug: false

database:
  # Where the data goes
  type: "mysql"   # mysql or sqlite
  host: localhost:3306
  password: 'it''s # secret'
  pool-size: 10
  timeout: 2.5
  start: 12:30
  nothing:
homes:
    enabled: yes
    limits: {default: 3, vip: 10, names: [a, b], title: Big home}
    worlds:
    - world
    - world_nether
    welcome: |
      Hello # there
      key: value
    after: '&aWelcome, %player%!'
    colon: a:b
    url: https://example.org/#top
rewards:
  - name: Daily
    items: [bread]
    # Money for it
    money: 100
  - name: Weekly
    money: 1000
defaults: &defaults
  a: 1
copy: *defaults
tagged: !!str 5
12: number as a name
rate: 1
`;

export const JSON5 = `// Settings of the mod
{
  // How many wolves there are
  wolves: 4,
  /* The name
   * of the pack */
  'pack name': 'Tom\\'s "pack"',
  "hex": 0xFF, half: .5, plus: +1, // odd ones
  nested: {
    "list": [1, 2, [3]],
    big: 12345678901234567890,
    scale: 1.50, // default size
    empty: null,
    "none": {},
  },
  spawns: [
    { biome: "forest", weight: 5 },
    { biome: "snow // no comment", weight: 6, },
    7,
  ],
}
`;

export const SML = `{
\t"SML_ModVersion_DoNotChange": "3.7.0",
\t"General": {
\t\t"EnableLogs": true,
\t\t"Multiplier": 1.5,
\t\t"ApiKey": "",
\t\t"Color": { "R": 0.5, "G": 1, "B": 0 }
\t}
}`;

export const TMODLOADER = `{
  "SpawnRate": 3,
  "Blocked": [],
  "Title": "5",
  "Bosses": true
}`;

export const SANDBOX = `SandboxVars = {
    VERSION = 5,
    -- Changing this also sets the "Population Multiplier" in advanced options. Default = Normal
    -- 1 = Insane
    -- 2 = Very High
    Zombies = 4,
    -- Min: 0.00 Max: 4.00 Default: 1.00
    SpeedFactor = 1.0,
    Map = {
        AllowMiniMap = false,
    },
    -- How fast they are. Min: 1 Max: 3 Default: 2
    ZombieLore = {
        Speed = 2,
        ["Odd name"] = 'it\\'s',
    },
    ExampleMod = {
        -- Items per crate, Min: 1 Max: 100 Default: 10
        Items = 10,
        List = { 1, 2 },
        Names = "a,b -- c", -- by comma
        Gone = nil, -- nothing
        Next = -1,
    },
}
`;

export const FORGE = `# Configuration file

##########################################################################################################
# general
#--------------------------------------------------------------------------------------------------------#
# Everything else
##########################################################################################################

general {
    # Turns the mod on [default: true]
    B:enabled=true

    # Energy per tick
    # Second line [range: 0 ~ 1000, default: 20]
    I:energyPerTick=20

    # Size [range: 0.0 ~ 1.0, default: 0.5]
    D:size=0.5
    S:"a name"= text = with spaces 
    S:empty=

    # Blocks [default: [stone], [dirt]]
    S:blocks <
        stone
        a=b
        }
     >
    S:none < >

    "inner part" {
        I:energyPerTick=5
    }

}

world {
    I:energyPerTick=7
}
`;

export const PROPERTIES = `#Settings
#Thu Dec 24 10:00:00 UTC 2026
# How far you see
view-distance=10
motd=\\u00a7aHi\\: \\\\o/
  spaced : value with spaces
url http\\://example.org
! Password of the console
rcon.password=
pvp=TRUE
long=one,\\
    two=2
key\\ with\\=signs = x
last=1.25`;

export const SAMPLES: [string, ModConfigFormat, string][] = [
  ['BepInEx', 'ini', BEPINEX],
  ['Unreal', 'ini', UNREAL],
  ['NeoForge', 'toml', NEOFORGE],
  ['Paper', 'yaml', PAPER],
  ['JSON5', 'json', JSON5],
  ['Satisfactory', 'json', SML],
  ['tModLoader', 'json', TMODLOADER],
  ['Project Zomboid', 'lua', SANDBOX],
  ['Forge 1.12', 'forge', FORGE],
  ['properties', 'properties', PROPERTIES],
];
