# Blockwright

Working title for a suite of world tools for Minecraft: describe a world, find real seeds that match it, see how seeds change between versions, recreate old worlds in new versions, change structure generation, and check modpacks. Not an official Minecraft product; not approved by or associated with Mojang or Microsoft.

## Run it

```bash
make -C engine
```

```bash
node server.js
```

Then open http://localhost:4177. You need Node 22+ and a C compiler. There are no npm dependencies.

### Choosing a model (optional)

World descriptions can be interpreted by any model; pick one in the **Settings** tab:

- **Local:** Ollama, LM Studio, llama.cpp server, vLLM, or anything else that speaks the OpenAI chat API. No key or internet needed.
- **Hosted:** OpenAI, OpenRouter, Google Gemini, Groq, Mistral, DeepSeek, Together, or any other OpenAI-compatible endpoint, plus Anthropic (Claude). Claude needs `npm install @anthropic-ai/sdk`.
- **None:** the built-in parser. It's also the automatic fallback whenever a model is slow, offline, or returns something unusable.

Model output is checked against the catalog, and common small-model slips (wrong kind, undefined anchors, odd ids) are repaired with a note. Settings are stored in `~/.blockwright/config.json`, readable by your user only; keys never reach the browser. They can also be set with `BLOCKWRIGHT_LLM_PROVIDER` (`rules`, `openai` or `anthropic`), `BLOCKWRIGHT_LLM_BASE_URL`, `BLOCKWRIGHT_LLM_MODEL` and `BLOCKWRIGHT_LLM_API_KEY`.

```bash
node core/llm.test.js --live
```

This tests the provider layer against a mock server, and with `--live` against a local Ollama.

## Layout

| Path | What it is |
|---|---|
| `engine/mcseed.c` | Native seed engine on [cubiomes](https://github.com/Cubitect/cubiomes) (MIT), multi-threaded. Does search, single-seed evaluation, biome maps, structure lists and spawn. |
| `core/catalog.js` | Feature catalog: versions, editions, platforms, structures, biome groups and landforms, each with support labels. |
| `core/constraints.js` | The shared design format. Validates designs, adds compatibility labels, compiles them to engine jobs, and explains results. |
| `core/parse.js` | Rule-based text-to-design parser and conversational revisions. |
| `core/ai.js` | Optional Claude parser with structured output. |
| `core/engine.js` | Node wrapper for the engine. Handles seeds, including Java text-seed hashing. |
| `studios/version/` | World inspector (`level.dat`, Java and Bedrock), DataVersion table, seed comparison across versions, seed adaptation, preservation record. |
| `studios/modpack/` | Mod, datapack and resource pack scanner: dependencies, conflicts, duplicates, version and pack_format checks, reproducible profile. |
| `studios/world-creator/` | Structure-frequency datapack export. |
| `web/` | The UI. |
| `studios/convert/` | World conversion: lossless NBT, region files, chunk sections, world scan, mapping rules, upgrade/downgrade, checkpoints. |
| `core/mcserver.js` | Headless official-server driver (RCON), used by verification and by upgrades. |
| `verify/` | Real-game verification, registry extraction and conversion end-to-end tests. |
| `server.js` | Local API. Bound to 127.0.0.1 and rejects other Host headers. |

## Verifying against the real game (no Minecraft purchase needed)

Mojang's dedicated server is a free download and runs the real game logic headlessly. The `verify/` scripts download nothing on their own; put official `server.jar` files in `verify/servers/<version>/` (the session that built this fetched 1.21.3, 1.20.6, 1.18.2 and 1.16.5 from piston-data.mojang.com and checked their SHA-1). Running a server requires accepting the [Minecraft EULA](https://aka.ms/MinecraftEULA); the scripts write `eula=true` into their own test folders only. Java 21 is required (`brew install openjdk@21`). Servers run one at a time with a 1 GB heap and are always stopped afterwards.

```bash
node verify/run.js
```

The seed engine is checked per version and seed for structures (`/locate`), biomes (`/locate biome`), spawn, the seed itself and the level.dat inspector. The structure datapack is checked in a real 1.21.3 world. Results go to `verify/results/latest.json` and show up in the Compatibility tab.

```bash
node verify/extract-registries.js
```

This extracts each version's blocks, items, entities, biomes, structures and item components from the official jars using Mojang's data generator, writing them to `data/registries/`. The converter depends on these.

```bash
node verify/convert-test.js
```

This builds real worlds, converts them, and loads the results in the target version's official server to check every block, item and entity.

## World conversion (Java Edition)

- **Upgrade:** Mojang's own upgrader. The official server for the target version runs with `--forceUpgrade`. Optionally, chunks nobody has spent time in are deleted first, so they regenerate with the newer terrain.
- **Downgrade:** our rewrite, from any 1.18+ world to any older 1.18+ version with extracted registries. Blocks, block properties, biomes, block entities, entities, items (including across the 1.20.5 item-format change), scheduled ticks and structure references the target lacks are replaced or removed. Every change is counted in the loss report.
- **Preview:** a dry run of the same code, so it shows exactly what will change.
- **Safety:** the original world is never modified. The result is loaded in the target's official server as a check. Each conversion appends a checkpoint to `<world>/blockwright/history.json`.
- **Below 1.18, and Java ↔ Bedrock:** these go through Chunker (see below), because those formats differ too much for the in-place rewrite.

## Bedrock, Chunker, loot and Content Studio

**Verified against the real game** (results in `verify/results/`, shown in the Compatibility tab):

- **Content Studio:** 31/31 in-game checks pass on each of 1.20.6, 1.21.3, 1.21.11, 26.2 and 26.3. This needed the 26.2 entity-predicate and 26.3 loot/condition formats, both learned from vanilla data after the 26.3 server rejected the first pack.
- **Chest loot:** 10/10 containers found have exactly the predicted items (1.21.11 and 26.3). Containers are matched by loot seed because xpple's container positions can be a few blocks off.
- **Terrain height:** 95% of 12,544 columns within 1 block, 83% exact. The rest are trees and structures.
- **Diamond ore:** about 88% of 1,130 real blocks predicted.
- **Chunker:** Java 1.21.3 → Bedrock, Bedrock → Java 1.21.3, and Java 1.21.3 → 1.16.5 all pass block and item checks in the real target servers. Entities other than paintings and item frames are not converted, which is Chunker's documented limit.
- **Bedrock biomes:** 32/33 checks match the real Bedrock server.
- **Bedrock structures:**
  - Fortresses and ruined portals: 6/6.
  - Monuments, outposts and ocean ruins: 5/6.
  - Villages and mansions: 4/6.
  - Ancient cities, buried treasure and bastions: not reliable, so not offered for Bedrock.

- **Bedrock seed search:** the engine's `bstructs` command and `edition bedrock` jobs use Bedrock's own structure placement. Each region is seeded from the world seed's low 32 bits plus Mojang's salts, and positions come from MT19937; algorithm documented by SeedForge (MIT), implementation ours. Bedrock 1.18+ shares biome generation with Java. Checked against the official Bedrock Dedicated Server with `node verify/bedrock-run.js`.
  - The server is Linux x86-64, so it runs in a small Colima container through Rosetta: profile `blockwright`, image `blockwright-bds`, built from `tools/bds/Dockerfile`.
  - Not modelled for Bedrock: strongholds, trail ruins, trial chambers and camps. "Near spawn" uses the Java spawn estimate.
- **Java ↔ Bedrock, and Java below 1.18:** these use [Chunker](https://github.com/HiveGamesOSS/Chunker) (MIT, Hive Games) through its official command-line jar in `tools/chunker/`. Results are loaded in the official target server: Java servers in `verify/servers`, Bedrock in the container. Run `node verify/chunker-test.js`.
- **Chest loot, ores and terrain height:** `engine/mcextras` is built on [xpple/cubiomes](https://github.com/xpple/cubiomes) (MIT, vendored in `vendor/xpple-cubiomes`, with its loot library by ScriptLine, MIT). Checked against real chests (loot seed plus the actual rolled items), real diamond blocks and the saved height maps with `node verify/extras-test.js`.
- **Content Studio:** describe recipes, mob drops, functions, advancements or tags. The chosen model (or built-in rules) drafts a datapack for the selected version, using that version's folder layout and JSON formats. Every id is checked against the version's extracted registries. Packs are loaded into official servers and exercised with `node verify/content-test.js`.

## How Blockwright compares to other seed tools

Surveyed October 2026; "claims" are each project's own statements.

| Tool | What it is | Engine | Open source | Newest Java claimed | How we used it |
|---|---|---|---|---|---|
| cubiomes | C library | itself | MIT | 1.21.4 (no commits since Nov 2024) | Blockwright's engine, patched for 1.21.5–26.3 |
| xpple/cubiomes | active cubiomes fork with terrain, loot, ores and camps | cubiomes | MIT | 26.3 | Built locally and compared output by output; camp sampling adopted |
| SeedForge | browser seed finder | cubiomes→WASM | MIT | 26.3 | Its biome tables compared node by node |
| cubiomes upstream PRs (#140–#166) | unmerged fixes | — | MIT | 26.2 | Read; stronghold/cherry-grove (#141) and Nether ruined-portal type (#145) fixes adopted |
| cubiomes-viewer | desktop app | cubiomes | GPL-3.0 | 1.21.4 | Not used: no 26.x support |
| Chunkbase | reference web map | closed, own implementation | no | 26.3 (+26.4 experimental) | Not automated: its terms forbid bots and reverse engineering |
| mcseedmap.net | web map (Java + Bedrock) | cubiomes | no | 26.3, 26.4 snapshot | Changelog used as a checklist for 26.x changes |
| mcseedview, ChunkSeeds, seeds.gg, seedmap.app, chunkscan.com | web maps and finders | mostly cubiomes (some undisclosed) | no | up to 26.3 | Not automated: closed source, several forbid scraping |
| Seed Atlas | Xaero's map mod overlay | native libs | conflicting licence info | 26.3 | Not used (in-game only) |
| SeedCandy, SASSA, GPULootSeedFinder | older seed-cracking and finding tools | KaptainWutax libraries or GPU | MIT / GPL-3.0 / no licence | ≤1.19 | Not used: outdated, archived or abandoned |

Since most web tools share cubiomes, the independent ground truth is still Mojang's official server.

**Agreement with independent work** (`node verify/crosscheck.js`):

- **1.21.5–26.1 biome table:** identical to xpple's and SeedForge's. All three were derived independently.
- **26.2 table:** identical except 2 nodes. At both, their table points past the end of its array, and the real server sided with ours.
- **26.3 tree:** ours is shaped differently from theirs because it was dumped from the 26.3 game itself. The two disagree at 34 of 200,000 points. These are exact climate ties, where the game keeps whatever its previous lookup returned, so the server split them evenly between us.
- **Structure positions:** identical to xpple's for every type in 1.21.11 (33,752 positions across 3 seeds). In 26.3, 4 of 35,477 positions differ: one village, one buried treasure and two camps.
- **Taken from them:**
  - xpple's abandoned-camp biome sampling: 96.8% accurate against the real 26.3 server, versus 88.3% for our earlier version.
  - The finding that cherry groves joined stronghold placement in 1.21.9, not 26.1.

## Tests

```bash
node studios/version/test.js
```

```bash
node studios/modpack/test.js
```

## Support today

- **Seed search:** Java Edition 1.0 through 26.3. Biomes match the real game in every verification check; most structure types match exactly, and those that don't are labelled approximate. Terrain shape (valleys) is approximate and only available from 1.18.
- **Newer releases:** cubiomes stopped at 1.21.4, so Blockwright adds versions itself (`vendor/patches/cubiomes-blockwright.patch`):
  - `verify/biome-tree.js` reads the game's own biome search tree from the official jar (26.1+ ships with readable class names) and writes it as a cubiomes table. The 26.1 tree reproduces cubiomes' 1.21.4 table except for 20 pale-garden leaves; that upstream table came from a snapshot and never produced pale gardens, which this fixes.
  - Structure placement and biome rules come from the jar's data (`verify/extract-registries.js`); the per-version differences go into the patch.
  - Every added version is then checked against its real server with `node verify/run.js --versions <v> --merge`.
- **World conversion across 26.1's new folder layout:** Mojang's upgrader was used to learn what moved, and the converter reverses it: dimensions, players, game rules, weather, clock, world-gen settings, boss bars and dragon fight. 1.21.11's game-rule renames (including three inverted rules and a merged fire rule) and its spawn and world-border changes were learned the same way (`verify/learn-gamerules.js`).
- **Bedrock:** seed search for 1.18+ (16 structure types) and world conversion through Chunker; see below.
- **Not yet built:** AI-made mods (Content Studio makes datapacks), painted-layout terrain, and Bedrock strongholds, trail ruins, trial chambers and camps.

```bash
node studios/convert/test.js
```
