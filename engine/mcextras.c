// mcextras — chest loot, ore positions and terrain height, built on xpple/cubiomes
// (MIT, vendor/xpple-cubiomes). Kept separate from mcseed so the verified search
// engine is unaffected. All output is JSON.
//
//   mcextras height <ver> <seed> <chunkX> <chunkZ> <chunksW> <chunksH>
//   mcextras ores   <ver> <seed> <chunkX> <chunkZ> <OreType,...>
//   mcextras loot   <ver> <seed> <structure> <blockX> <blockZ>

#include "../vendor/xpple-cubiomes/finders.h"
#include "../vendor/xpple-cubiomes/generator.h"
#include "../vendor/xpple-cubiomes/util.h"
#include "../vendor/xpple-cubiomes/terrainnoise.h"
#include "../vendor/xpple-cubiomes/features/ore.h"
#include "../vendor/xpple-cubiomes/loot/loot_tables.h"
#include "../vendor/xpple-cubiomes/loot/loot_table_context.h"
#include "../vendor/xpple-cubiomes/loot/loot_functions.h"
#include "../vendor/xpple-cubiomes/loot/mc_loot.h"
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

static const char *ORE_NAMES[] = {
    "AndesiteOre", "BlackstoneOre", "BuriedDiamondOre", "BuriedLapisOre", "ClayOre", "CoalOre", "CopperOre", "DeepslateOre",
    "DeltasGoldOre", "DeltasQuartzOre", "DiamondOre", "DioriteOre", "DirtOre", "EmeraldOre", "ExtraGoldOre", "GoldOre",
    "GraniteOre", "GravelOre", "InfestedOre", "IronOre", "LapisOre", "LargeCopperOre", "LargeDebrisOre", "LargeDiamondOre",
    "LowerAndesiteOre", "LowerCoalOre", "LowerDioriteOre", "LowerGoldOre", "LowerGraniteOre", "LowerRedstoneOre", "MagmaOre",
    "MediumDiamondOre", "MiddleIronOre", "NetherGoldOre", "NetherGravelOre", "NetherQuartzOre", "RedstoneOre", "SmallDebrisOre",
    "SmallIronOre", "SoulSandOre", "TuffOre", "UpperAndesiteOre", "UpperCoalOre", "UpperDioriteOre", "UpperGraniteOre", "UpperIronOre",
};

static int version(const char *s)
{
    int mc = str2mc(s);
    if (mc < 0) { fprintf(stderr, "unsupported version %s\n", s); exit(1); }
    return mc;
}

static int cmd_height(char **a)
{
    int mc = version(a[0]);
    uint64_t seed = strtoull(a[1], NULL, 10);
    int cx = atoi(a[2]), cz = atoi(a[3]), cw = atoi(a[4]), ch = atoi(a[5]);
    if (mc < MC_1_18 || cw < 1 || ch < 1 || cw * ch > 64) { fprintf(stderr, "height: 1.18+ and at most 64 chunks\n"); return 1; }
    TerrainNoise tn;
    setupTerrainNoise(&tn, mc, 0);
    initTerrainNoise(&tn, seed, DIM_OVERWORLD);
    int n = (cw << 4) * (ch << 4);
    int *ys = calloc(n, sizeof(int));
    generateRegion(&tn, cx, cz, cw, ch, NULL, 0, 48, ys, 1);   // 48 cells of 8 blocks: y -64..320
    // ys[relX * blockH + relZ] is the last air block above the terrain (aquifer water counts as solid here).
    printf("{\"x\":%d,\"z\":%d,\"w\":%d,\"h\":%d,\"lastAir\":[", cx << 4, cz << 4, cw << 4, ch << 4);
    for (int relZ = 0; relZ < (ch << 4); relZ++)
        for (int relX = 0; relX < (cw << 4); relX++)
            printf(relZ || relX ? ",%d" : "%d", ys[relX * (ch << 4) + relZ]);
    printf("]}\n");
    free(ys);
    return 0;
}

static int cmd_ores(char **a)
{
    int mc = version(a[0]);
    uint64_t seed = strtoull(a[1], NULL, 10);
    int cx = atoi(a[2]), cz = atoi(a[3]);
    Generator g;
    setupGenerator(&g, mc, 0);
    applySeed(&g, DIM_OVERWORLD, seed);
    SurfaceNoise sn;
    initSurfaceNoise(&sn, DIM_OVERWORLD, seed);
    char list[1024];
    snprintf(list, sizeof list, "%s", a[4]);
    printf("{\"chunk\":[%d,%d],\"ores\":[", cx, cz);
    int first = 1;
    for (char *tok = strtok(list, ","); tok; tok = strtok(NULL, ",")) {
        int type = -1;
        for (int i = 0; i < (int)(sizeof ORE_NAMES / sizeof *ORE_NAMES); i++) if (!strcmp(ORE_NAMES[i], tok)) type = i;
        if (type < 0) continue;
        int biome = getBiomeForOreGen(&g, cx, cz, 0);
        OreConfig oc;
        if (!getOreConfig(type, mc, biome, &oc)) continue;
        Pos3List l = generateOres(&g, &sn, oc, cx, cz);
        for (int i = 0; i < l.size; i++) {
            printf("%s{\"type\":\"%s\",\"x\":%d,\"y\":%d,\"z\":%d}", first ? "" : ",", tok, l.pos3s[i].x, l.pos3s[i].y, l.pos3s[i].z);
            first = 0;
        }
        freePos3List(&l);
    }
    printf("]}\n");
    return 0;
}

static int cmd_loot(char **a)
{
    int mc = version(a[0]);
    uint64_t seed = strtoull(a[1], NULL, 10);
    int st = -1;
    for (int t = 0; t < FEATURE_NUM; t++) { const char *n = struct2str(t); if (n && !strcmp(n, a[2])) st = t; }
    if (st < 0) { fprintf(stderr, "unknown structure %s\n", a[2]); return 1; }
    int x = atoi(a[3]), z = atoi(a[4]);
    Generator g;
    setupGenerator(&g, mc, 0);
    applySeed(&g, DIM_OVERWORLD, seed);
    int biome = getBiomeAt(&g, 4, x >> 2, 320 >> 2, z >> 2);
    StructureSaltConfig ssc;
    if (!getStructureSaltConfig(st, mc, biome, &ssc)) { printf("{\"pieces\":[],\"note\":\"no loot data for this structure/version\"}\n"); return 0; }
    StructureVariant sv;
    getVariant(&sv, st, mc, seed, x, z, biome);
    Piece pieces[400];
    int n = getStructurePieces(pieces, 400, st, ssc, &sv, mc, seed, x, z);
    printf("{\"structure\":\"%s\",\"chests\":[", a[2]);
    int first = 1;
    for (int i = 0; i < n; i++) {
        for (int c = 0; c < pieces[i].chestCount; c++) {
            LootTableContext *ltc = NULL;
            if (!init_loot_table_name(&ltc, pieces[i].lootTables[c], mc)) continue;
            set_loot_seed(ltc, pieces[i].lootSeeds[c]);
            generate_loot(ltc);
            printf("%s{\"piece\":\"%s\",\"x\":%d,\"z\":%d,\"table\":\"%s\",\"lootSeed\":\"%lld\",\"items\":[", first ? "" : ",",
                   pieces[i].name ? pieces[i].name : "", pieces[i].chestPoses[c].x, pieces[i].chestPoses[c].z,
                   pieces[i].lootTables[c], (long long)pieces[i].lootSeeds[c]);
            first = 0;
            for (int k = 0; k < ltc->generated_item_count; k++) {
                ItemStack *it = &ltc->generated_items[k];
                printf("%s{\"id\":\"%s\",\"count\":%d,\"enchantments\":[", k ? "," : "", get_item_name(ltc, it->item), it->count);
                for (int e = 0; e < it->enchantment_count; e++)
                    printf("%s{\"id\":\"%s\",\"level\":%d}", e ? "," : "", get_enchantment_name(it->enchantments[e].enchantment), it->enchantments[e].level);
                printf("]}");
            }
            printf("]}");
            // No free: init_* returns precompiled tables (freeing them crashes); the process exits next.
        }
    }
    printf("]}\n");
    return 0;
}

int main(int argc, char **argv)
{
    if (argc >= 8 && !strcmp(argv[1], "height")) return cmd_height(argv + 2);
    if (argc >= 7 && !strcmp(argv[1], "ores")) return cmd_ores(argv + 2);
    if (argc >= 7 && !strcmp(argv[1], "loot")) return cmd_loot(argv + 2);
    fprintf(stderr, "usage: mcextras height|ores|loot ...\n");
    return 2;
}
