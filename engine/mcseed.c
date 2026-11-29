// mcseed — native seed engine built on cubiomes (Java Edition only).
//
// Commands (all output is JSON on stdout):
//   mcseed search            < job.txt   ranked candidate seeds (JSON lines + summary)
//   mcseed map <ver> <seed> <dim> <x> <z> <w> <h> <scale>   biome id grid
//   mcseed structs <ver> <seed> <x> <z> <w> <h> <type,...>  structure positions in area
//   mcseed spawn <ver> <seed>                               estimated spawn
//   mcseed biomes <ver>                                     biome names + colors
//
// Search job format (one directive per line, '#' comments):
//   version 1.21.3
//   flags 0                       (1 = large biomes)
//   start <seed> | random
//   budget <max seeds> <max ms> <threads>
//   top <k>
//   req <id> struct <type> <anchor> <maxdist> <weight> <must>
//   req <id> biome <id,id,..> <anchor> <radius> <minfrac> <weight> <must>
//   req <id> basin <anchor> <radius> <relief> <ringbiomes|-> <weight> <must>
// Anchors: "spawn", "origin", or the id of an earlier requirement (its found position).


#include "../vendor/cubiomes/finders.h"
#include "../vendor/cubiomes/generator.h"
#include "../vendor/cubiomes/util.h"

#include <math.h>
#include <pthread.h>
#include <stdatomic.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/time.h>

enum { R_STRUCT, R_BIOME, R_BASIN };
#define MAX_REQS 32
#define MAX_TOP  64
// Sample biomes high above ground (1:4 scale) so 1.18+ cave biomes never win over the surface.
#define SURFACE_Y4 (256 >> 2)
#define Stronghold 1000  // cubiomes handles strongholds with a separate iterator

typedef struct {
    char id[32];
    int kind;
    int stype;              // R_STRUCT
    char anchor[32];
    int anchorIdx;          // -1 spawn, -2 origin, else req index
    int dist;               // maxdist / radius
    double minfrac;         // R_BIOME
    double relief;          // R_BASIN
    uint64_t bset[4];       // biome bitset (256 ids)
    int hasBiomes;
    double weight;
    int must;
} Req;

typedef struct {
    int ok, found;
    int x, z;
    double dist;
    double score;           // 0..1 partial satisfaction
    double metric;          // req specific (fraction, relief, ...)
    double metric2;         // basin: fraction of the rim in the requested biomes
    double metric3;         // basin: lowest rim point above the floor
} ReqResult;

typedef struct {
    uint64_t seed;
    double score;
    int complete;           // every "must" requirement satisfied
    Pos spawn;
    ReqResult res[MAX_REQS];
} Cand;

static int g_mc = MC_NEWEST, g_flags = 0, g_nreq = 0, g_top = 10, g_threads = 4, g_isBedrock = 0;
static Req g_reqs[MAX_REQS];
static uint64_t g_start = 0, g_budget = 1000000;
static long g_maxms = 10000;
static atomic_ullong g_next, g_scanned, g_passed;
static atomic_int g_stop;
static pthread_mutex_t g_lock = PTHREAD_MUTEX_INITIALIZER;
static Cand g_best[MAX_TOP];
static int g_nbest = 0;
static long g_t0;

static long now_ms(void)
{
    struct timeval tv;
    gettimeofday(&tv, NULL);
    return tv.tv_sec * 1000L + tv.tv_usec / 1000;
}

static int bs_has(const uint64_t *b, int id) { return id >= 0 && id < 256 && (b[id >> 6] >> (id & 63)) & 1; }
static void bs_set(uint64_t *b, int id) { if (id >= 0 && id < 256) b[id >> 6] |= 1ULL << (id & 63); }

static int str2struct(const char *s)
{
    if (!strcmp(s, "stronghold")) return Stronghold;
    for (int t = 0; t < FEATURE_NUM; t++) {
        const char *n = struct2str(t);
        if (n && !strcmp(n, s)) return t;
    }
    return -1;
}

static int name2biome(const char *s)
{
    // Biome ids are stable across versions; accept current names for older versions too.
    for (int id = 0; id < 256; id++) {
        const char *n = biome2str(g_mc, id), *m = biome2str(MC_NEWEST, id);
        if ((n && !strcmp(n, s)) || (m && !strcmp(m, s))) return id;
    }
    return atoi(s) ? atoi(s) : (strcmp(s, "0") ? -1 : 0);
}

static void parse_biomes(Req *r, char *list)
{
    memset(r->bset, 0, sizeof r->bset);
    r->hasBiomes = 0;
    if (!strcmp(list, "-")) return;
    for (char *tok = strtok(list, ","); tok; tok = strtok(NULL, ",")) {
        int id = name2biome(tok);
        if (id >= 0) { bs_set(r->bset, id); r->hasBiomes = 1; }
        else fprintf(stderr, "unknown biome '%s'\n", tok);
    }
}

static int parse_job(FILE *f)
{
    char line[1024];
    while (fgets(line, sizeof line, f)) {
        char *p = line;
        while (*p == ' ' || *p == '\t') p++;
        if (*p == '#' || *p == '\n' || !*p) continue;
        char a[64] = {0}, b[64] = {0}, c[64] = {0}, d[512] = {0}, e[64] = {0}, f6[64] = {0}, g7[512] = {0}, h[64] = {0}, i9[64] = {0};
        int n = sscanf(p, "%63s %63s %63s %511s %63s %63s %511s %63s %63s", a, b, c, d, e, f6, g7, h, i9);
        if (!strcmp(a, "version")) {
            g_mc = str2mc(b);
            if (g_mc < 0) { fprintf(stderr, "unsupported version %s\n", b); return 0; }
        } else if (!strcmp(a, "flags")) g_flags = atoi(b);
        else if (!strcmp(a, "edition")) g_isBedrock = !strcmp(b, "bedrock");
        else if (!strcmp(a, "start")) {
            if (!strcmp(b, "random")) {
                uint64_t s = ((uint64_t)now_ms() * 6364136223846793005ULL) ^ ((uint64_t)rand() << 32);
                g_start = s;
            } else g_start = strtoull(b, NULL, 10);
        } else if (!strcmp(a, "budget")) {
            g_budget = strtoull(b, NULL, 10);
            g_maxms = atol(c);
            if (n >= 4) g_threads = atoi(d);
            if (g_threads < 1) g_threads = 1;
            if (g_threads > 64) g_threads = 64;
        } else if (!strcmp(a, "top")) {
            g_top = atoi(b);
            if (g_top < 1) g_top = 1;
            if (g_top > MAX_TOP) g_top = MAX_TOP;
        } else if (!strcmp(a, "req")) {
            if (g_nreq >= MAX_REQS) return 0;
            Req *r = &g_reqs[g_nreq];
            memset(r, 0, sizeof *r);
            snprintf(r->id, sizeof r->id, "%s", b);
            if (!strcmp(c, "struct")) {
                // req id struct type anchor maxdist weight must
                r->kind = R_STRUCT;
                r->stype = str2struct(d);
                if (r->stype < 0) { fprintf(stderr, "unknown structure %s\n", d); return 0; }
                snprintf(r->anchor, sizeof r->anchor, "%s", e);
                r->dist = atoi(f6);
                r->weight = atof(g7);
                r->must = atoi(h);
            } else if (!strcmp(c, "biome")) {
                // req id biome list anchor radius minfrac weight must
                r->kind = R_BIOME;
                parse_biomes(r, d);
                snprintf(r->anchor, sizeof r->anchor, "%s", e);
                r->dist = atoi(f6);
                r->minfrac = atof(g7);
                r->weight = atof(h);
                r->must = atoi(i9);
            } else if (!strcmp(c, "basin")) {
                // req id basin anchor radius relief ringbiomes weight must
                r->kind = R_BASIN;
                snprintf(r->anchor, sizeof r->anchor, "%s", d);
                r->dist = atoi(e);
                r->relief = atof(f6);
                parse_biomes(r, g7);
                r->weight = atof(h);
                r->must = atoi(i9);
            } else { fprintf(stderr, "unknown requirement kind %s\n", c); return 0; }
            if (!strcmp(r->anchor, "spawn")) r->anchorIdx = -1;
            else if (!strcmp(r->anchor, "origin")) r->anchorIdx = -2;
            else {
                r->anchorIdx = -3;
                for (int k = 0; k < g_nreq; k++)
                    if (!strcmp(g_reqs[k].id, r->anchor)) r->anchorIdx = k;
                if (r->anchorIdx == -3) { fprintf(stderr, "unknown anchor %s\n", r->anchor); return 0; }
            }
            g_nreq++;
        }
    }
    return 1;
}

// ---------------------------------------------------------------------------
// Bedrock structure placement. Bedrock seeds each region from the low 32 bits of
// the world seed and draws offsets from MT19937. Algorithm and Mojang's constants as
// documented by SeedForge (MIT, github.com/fwsoapy/seedforge); implementation ours.

typedef struct { int type; uint32_t salt; int spacing, separation, triangular, pick; } BedrockPlacement;
enum { PICK_ANY, PICK_FORTRESS, PICK_BASTION };
static const BedrockPlacement g_bedrock[] = {
    { Village,         10387312u,  34,  8, 1, PICK_ANY },
    { Mansion,         10387319u,  80, 20, 1, PICK_ANY },
    { End_City,        10387313u,  20, 11, 1, PICK_ANY },
    { Monument,        10387313u,  32,  5, 1, PICK_ANY },
    { Ancient_City,    20083232u,  24,  8, 1, PICK_ANY },
    { Outpost,        165745296u,  80, 24, 1, PICK_ANY },
    { Treasure,        16842397u,   4,  2, 1, PICK_ANY },
    { Ocean_Ruin,      14357621u,  20,  8, 0, PICK_ANY },
    { Shipwreck,      165745295u,  24,  4, 0, PICK_ANY },
    { Fortress,        30084232u,  30,  4, 0, PICK_FORTRESS },
    { Bastion,         30084232u,  30,  4, 0, PICK_BASTION },
    { Desert_Pyramid,  14357617u,  32,  8, 0, PICK_ANY },
    { Igloo,           14357617u,  32,  8, 0, PICK_ANY },
    { Swamp_Hut,       14357617u,  32,  8, 0, PICK_ANY },
    { Jungle_Pyramid,  14357617u,  32,  8, 0, PICK_ANY },
    { Ruined_Portal,   40552231u,  40, 15, 0, PICK_ANY },
};

typedef struct { uint32_t mt[624]; int idx; } Mt19937;
static void mtInit(Mt19937 *r, uint32_t seed)
{
    r->mt[0] = seed;
    for (int i = 1; i < 624; i++) r->mt[i] = 1812433253u * (r->mt[i-1] ^ (r->mt[i-1] >> 30)) + (uint32_t)i;
    r->idx = 624;
}
static uint32_t mtNext(Mt19937 *r)
{
    if (r->idx >= 624) {
        for (int i = 0; i < 624; i++) {
            uint32_t y = (r->mt[i] & 0x80000000u) | (r->mt[(i+1) % 624] & 0x7fffffffu);
            r->mt[i] = r->mt[(i + 397) % 624] ^ (y >> 1) ^ ((y & 1) ? 0x9908b0dfu : 0);
        }
        r->idx = 0;
    }
    uint32_t y = r->mt[r->idx++];
    y ^= y >> 11; y ^= (y << 7) & 0x9d2c5680u; y ^= (y << 15) & 0xefc60000u; y ^= y >> 18;
    return y;
}

static int bedrockPos(const BedrockPlacement *b, uint64_t seed, int rx, int rz, Pos *p)
{
    Mt19937 r;
    uint32_t range = (uint32_t)(b->spacing - b->separation), ox, oz;
    mtInit(&r, (uint32_t)seed + (uint32_t)rx * 2570712328u + (uint32_t)rz * 4048968661u + b->salt);
    if (b->triangular) {
        uint32_t t0 = mtNext(&r) % range, t1 = mtNext(&r) % range, t2 = mtNext(&r) % range, t3 = mtNext(&r) % range;
        ox = (t0 + t1) / 2; oz = (t2 + t3) / 2;
    } else { ox = mtNext(&r) % range; oz = mtNext(&r) % range; }
    if (b->pick != PICK_ANY && ((mtNext(&r) % 6 >= 2) != (b->pick == PICK_BASTION))) return 0;
    p->x = (int)(((int64_t)rx * b->spacing + ox) * 16 + 8);
    p->z = (int)(((int64_t)rz * b->spacing + oz) * 16 + 8);
    return 1;
}

// ---------------------------------------------------------------------------
// Structure placement overrides (to predict worlds using a structure_set datapack).
// spacing/separation in chunks; 0 = vanilla.

static int g_ovSpacing[FEATURE_NUM], g_ovSeparation[FEATURE_NUM];

int getStructureConfig_override(int stype, int mc, StructureConfig *sconf)
{
    int ok = getStructureConfig(stype, mc, sconf);
    if (ok && stype >= 0 && stype < FEATURE_NUM && g_ovSpacing[stype] > 0) {
        sconf->regionSize = (int8_t)g_ovSpacing[stype];
        sconf->chunkRange = (int8_t)(g_ovSpacing[stype] - g_ovSeparation[stype]);
    }
    return ok;
}

// "mansion:16:4,village:12:2"
static void parse_overrides(const char *spec)
{
    char buf[512];
    snprintf(buf, sizeof buf, "%s", spec);
    for (char *tok = strtok(buf, ","); tok; tok = strtok(NULL, ",")) {
        char name[64]; int sp, se;
        if (sscanf(tok, "%63[^:]:%d:%d", name, &sp, &se) != 3) continue;
        int st = str2struct(name);
        if (st >= 0 && st < FEATURE_NUM && sp > 1 && se >= 0 && se < sp) { g_ovSpacing[st] = sp; g_ovSeparation[st] = se; }
    }
}

// ---------------------------------------------------------------------------
// Requirement evaluation

typedef struct {
    Generator ov, ne;
    SurfaceNoise sn;
    uint64_t seed;
    int neReady, snReady;
} Ctx;

static double dist2d(int ax, int az, int bx, int bz)
{
    double dx = ax - bx, dz = az - bz;
    return sqrt(dx * dx + dz * dz);
}

// Partial credit: 1 inside the limit, decaying to 0 at 2x the limit.
static double falloff(double d, double lim)
{
    if (lim <= 0) return d <= 0 ? 1 : 0;
    if (d <= lim) return 1 - 0.15 * d / lim;   // inside the limit, closer still ranks higher
    if (d >= 2 * lim) return 0;
    return 1 - (d - lim) / lim;
}

static Generator *gen_for_dim(Ctx *c, int dim)
{
    if (dim == DIM_NETHER) {
        if (!c->neReady) { applySeed(&c->ne, DIM_NETHER, c->seed); c->neReady = 1; }
        return &c->ne;
    }
    return &c->ov;
}

// Nearest viable structure of a type within 2*maxdist of (ax,az).
// Edition-aware placement: Java uses cubiomes' placement, Bedrock the MT19937 one above.
static const BedrockPlacement *bedrockFor(int st)
{
    for (size_t i = 0; i < sizeof g_bedrock / sizeof *g_bedrock; i++) if (g_bedrock[i].type == st) return &g_bedrock[i];
    return NULL;
}

// Biome sample height (1:4) for Bedrock viability: deep dark is underground.
static int bedrockSampleY4(int st, int dim)
{
    if (dim == DIM_NETHER) return 16;
    if (st == Ancient_City) return -51 >> 2;
    return SURFACE_Y4;
}

static int placementRegion(int st, StructureConfig *sc)
{
    if (!getStructureConfig_override(st, g_mc, sc)) return 0;
    if (!g_isBedrock) return sc->regionSize * 16;
    const BedrockPlacement *b = bedrockFor(st);
    return b ? b->spacing * 16 : 0;
}

static int placementPos(int st, uint64_t seed, int rx, int rz, Pos *p)
{
    if (!g_isBedrock) return getStructurePos(st, g_mc, seed, rx, rz, p);
    const BedrockPlacement *b = bedrockFor(st);
    return b && bedrockPos(b, seed, rx, rz, p);
}

static int placementViable(int st, Generator *g, int dim, int x, int z)
{
    if (dim == DIM_END) return 1;
    if (g_isBedrock)
        return isViableFeatureBiome(g_mc, st, getBiomeAt(g, 4, x >> 2, bedrockSampleY4(st, dim), z >> 2));
    if (!isViableStructurePos(st, g, x, z, 0)) return 0;
    return !(g_mc >= MC_1_18 && dim == DIM_OVERWORLD && !isViableStructureTerrain(st, g, x, z));
}

static void eval_struct(Ctx *c, const Req *r, int ax, int az, ReqResult *out)
{
    out->found = 0;
    out->dist = 1e18;
    if (r->stype == Stronghold) {
        if (g_isBedrock) return;   // Bedrock places strongholds differently; not modelled
        StrongholdIter sh;
        initFirstStronghold(&sh, g_mc, c->seed);
        for (int i = 0; i < 3; i++) {   // first ring is the only one near spawn
            if (nextStronghold(&sh, &c->ov) <= 0 && i > 0) break;
            double d = dist2d(sh.pos.x, sh.pos.z, ax, az);
            if (d < out->dist) { out->dist = d; out->x = sh.pos.x; out->z = sh.pos.z; out->found = 1; }
        }
    } else {
        StructureConfig sc;
        int reg = placementRegion(r->stype, &sc);
        if (!reg) return;
        Generator *g = gen_for_dim(c, sc.dim);
        int lim = r->dist * 2 + reg;
        int rx0 = (int)floor((double)(ax - lim) / reg), rx1 = (int)floor((double)(ax + lim) / reg);
        int rz0 = (int)floor((double)(az - lim) / reg), rz1 = (int)floor((double)(az + lim) / reg);
        for (int rz = rz0; rz <= rz1; rz++)
            for (int rx = rx0; rx <= rx1; rx++) {
                Pos p;
                if (!placementPos(r->stype, c->seed, rx, rz, &p)) continue;
                double d = dist2d(p.x, p.z, ax, az);
                if (d >= out->dist || d > lim) continue;
                if (!placementViable(r->stype, g, sc.dim, p.x, p.z)) continue;
                out->dist = d; out->x = p.x; out->z = p.z; out->found = 1;
            }
    }
    out->score = out->found ? falloff(out->dist, r->dist) : 0;
    out->ok = out->found && out->dist <= r->dist;
    out->metric = out->found ? out->dist : -1;
}

// Fraction of the disc around the anchor covered by the biome set, and nearest match.
static void eval_biome(Ctx *c, const Req *r, int ax, int az, ReqResult *out)
{
    int rad = r->dist;
    if (rad <= 0) {
        int id = getBiomeAt(&c->ov, 4, ax >> 2, SURFACE_Y4, az >> 2);
        out->found = out->ok = bs_has(r->bset, id);
        out->x = ax; out->z = az; out->dist = 0;
        out->metric = out->ok; out->score = out->ok;
        return;
    }
    int step = rad / 12; if (step < 16) step = 16;
    int hit = 0, tot = 0;
    out->found = 0; out->dist = 1e18;
    for (int dz = -rad; dz <= rad; dz += step)
        for (int dx = -rad; dx <= rad; dx += step) {
            if (dx * dx + dz * dz > rad * rad) continue;
            int x = ax + dx, z = az + dz;
            int id = getBiomeAt(&c->ov, 4, x >> 2, SURFACE_Y4, z >> 2);
            tot++;
            if (bs_has(r->bset, id)) {
                hit++;
                double d = dist2d(x, z, ax, az);
                if (d < out->dist) { out->dist = d; out->x = x; out->z = z; out->found = 1; }
            }
        }
    double frac = tot ? (double)hit / tot : 0;
    out->metric = frac;
    double need = r->minfrac > 0 ? r->minfrac : 1.0 / (tot ? tot : 1);
    out->ok = out->found && frac >= need;
    out->score = out->ok ? 1 : (need > 0 ? frac / need : 0);
}

static float approx_height(Ctx *c, int x, int z, int *id)
{
    float y;
    if (!c->snReady) { initSurfaceNoise(&c->sn, DIM_OVERWORLD, c->seed); c->snReady = 1; }
    mapApproxHeight(&y, id, &c->ov, &c->sn, x >> 2, z >> 2, 1, 1);
    return y;
}

// Valley/basin: a low, dry center whose surrounding ring rises by >= relief blocks,
// optionally with the ring made of the given biomes. Searches centers within the radius.
static void eval_basin(Ctx *c, const Req *r, int ax, int az, ReqResult *out)
{
    out->found = 0; out->ok = 0; out->score = 0; out->metric = 0; out->dist = 1e18;
    if (g_mc < MC_1_18) return;  // height approximation only exists for 1.18+ terrain
    int rad = r->dist, step = 96, ring = 224;
    double bestQ = -1;
    for (int dz = -rad; dz <= rad; dz += step)
        for (int dx = -rad; dx <= rad; dx += step) {
            if (dx * dx + dz * dz > rad * rad) continue;
            int cx = ax + dx, cz = az + dz, cid;
            float ch = approx_height(c, cx, cz, &cid);
            if (ch < 64 || isOceanic(cid)) continue;
            double sum = 0, mn = 1e9; int ringHit = 0, n = 12;
            for (int k = 0; k < n; k++) {
                double a = k * 2 * M_PI / n;
                int id;
                float h = approx_height(c, cx + (int)(cos(a) * ring), cz + (int)(sin(a) * ring), &id);
                sum += h; if (h < mn) mn = h;
                if (r->hasBiomes && bs_has(r->bset, id)) ringHit++;
            }
            double rise = sum / n - ch;
            double enclosure = mn - ch;   // lowest point of the rim above the floor
            double ringFrac = r->hasBiomes ? (double)ringHit / n : 1;
            // Rise and enclosure saturate once met; the requested rim biomes matter most.
            double q = r->hasBiomes
                ? fmin(rise / r->relief, 1) * 0.3 + fmin(fmax(enclosure, 0) / (r->relief * 0.4), 1) * 0.15 + fmin(ringFrac / 0.4, 1) * 0.55
                : fmin(rise / r->relief, 1) * 0.65 + fmin(fmax(enclosure, 0) / (r->relief * 0.4), 1) * 0.35;
            if (q > bestQ) {
                bestQ = q;
                out->x = cx; out->z = cz; out->found = 1;
                out->dist = dist2d(cx, cz, ax, az);
                out->metric = rise;
                out->metric2 = ringFrac;
                out->metric3 = enclosure;
                out->ok = rise >= r->relief && enclosure > 0 && ringFrac >= 0.4;
            }
        }
    out->score = bestQ < 0 ? 0 : fmin(bestQ, 1);
}

static int evaluate(Ctx *c, Cand *cand, int full)
{
    Pos origin = {0, 0};
    double total = 0, wsum = 0;
    int spawnDone = 0;
    cand->complete = 1;
    for (int i = 0; i < g_nreq; i++) {
        const Req *r = &g_reqs[i];
        int ax, az;
        if (r->anchorIdx == -2) { ax = origin.x; az = origin.z; }
        else if (r->anchorIdx == -1) {
            if (!spawnDone) { cand->spawn = estimateSpawn(&c->ov, NULL); spawnDone = 1; }
            ax = cand->spawn.x; az = cand->spawn.z;
        } else {
            ReqResult *a = &cand->res[r->anchorIdx];
            if (!a->found) {
                cand->res[i] = (ReqResult){0};
                if (r->must) cand->complete = 0;
                wsum += r->weight;
                continue;
            }
            ax = a->x; az = a->z;
        }
        ReqResult *o = &cand->res[i];
        memset(o, 0, sizeof *o);
        if (r->kind == R_STRUCT) eval_struct(c, r, ax, az, o);
        else if (r->kind == R_BIOME) eval_biome(c, r, ax, az, o);
        else eval_basin(c, r, ax, az, o);
        // Structures are cheap hard filters; terrain/biome "musts" only demote the
        // candidate so near misses can still be ranked and explained.
        if (r->must && !o->ok) {
            if (!full && r->kind == R_STRUCT) return 0;
            cand->complete = 0;
        }
        total += o->score * r->weight;
        wsum += r->weight;
    }
    if (!spawnDone) cand->spawn = estimateSpawn(&c->ov, NULL);
    cand->score = wsum > 0 ? total / wsum : 1;
    if (!cand->complete) cand->score *= 0.6;
    return 1;
}

// Cheap prefilter: every "must" structure anchored at spawn/origin needs a candidate
// position near the origin (spawn is almost always within ~600 blocks of it).
static int prefilter(Ctx *c)
{
    for (int i = 0; i < g_nreq; i++) {
        const Req *r = &g_reqs[i];
        if (!r->must || r->kind != R_STRUCT || r->anchorIdx >= 0 || r->stype == Stronghold) continue;
        StructureConfig sc;
        int reg = placementRegion(r->stype, &sc), lim = r->dist + (r->anchorIdx == -1 ? 640 : 0);
        if (!reg) return 0;
        int any = 0;
        for (int rz = (int)floor(-(double)lim / reg); rz <= lim / reg && !any; rz++)
            for (int rx = (int)floor(-(double)lim / reg); rx <= lim / reg && !any; rx++) {
                Pos p;
                if (placementPos(r->stype, c->seed, rx, rz, &p) &&
                    p.x * (double)p.x + p.z * (double)p.z <= (double)lim * lim) any = 1;
            }
        if (!any) return 0;
    }
    return 1;
}

static void offer(const Cand *cand)
{
    pthread_mutex_lock(&g_lock);
    if (g_nbest < g_top) g_best[g_nbest++] = *cand;
    else if (cand->score > g_best[g_nbest - 1].score) g_best[g_nbest - 1] = *cand;
    for (int i = g_nbest - 1; i > 0 && g_best[i].score > g_best[i - 1].score; i--) {
        Cand t = g_best[i]; g_best[i] = g_best[i - 1]; g_best[i - 1] = t;
    }
    pthread_mutex_unlock(&g_lock);
}

static void *worker(void *arg)
{
    (void)arg;
    Ctx *c = calloc(1, sizeof *c);
    setupGenerator(&c->ov, g_mc, g_flags);
    setupGenerator(&c->ne, g_mc, g_flags);
    Cand cand;
    for (;;) {
        if (atomic_load(&g_stop)) break;
        uint64_t i = atomic_fetch_add(&g_next, 1);
        if (i >= g_budget) break;
        if ((i & 255) == 0 && now_ms() - g_t0 > g_maxms) { atomic_store(&g_stop, 1); break; }
        c->seed = g_start + i;
        c->neReady = c->snReady = 0;
        atomic_fetch_add(&g_scanned, 1);
        if (!prefilter(c)) continue;
        applySeed(&c->ov, DIM_OVERWORLD, c->seed);
        memset(&cand, 0, sizeof cand);
        cand.seed = c->seed;
        if (!evaluate(c, &cand, 0)) continue;
        if (cand.complete) atomic_fetch_add(&g_passed, 1);
        offer(&cand);
    }
    free(c);
    return NULL;
}

static void print_cand(const Cand *cd)
{
    printf("{\"type\":\"candidate\",\"seed\":\"%lld\",\"score\":%.4f,\"complete\":%s,\"spawn\":{\"x\":%d,\"z\":%d},\"results\":[",
           (long long)cd->seed, cd->score, cd->complete ? "true" : "false", cd->spawn.x, cd->spawn.z);
    for (int i = 0; i < g_nreq; i++) {
        const ReqResult *o = &cd->res[i];
        printf("%s{\"id\":\"%s\",\"ok\":%s,\"found\":%s,\"x\":%d,\"z\":%d,\"dist\":%.0f,\"score\":%.3f,\"metric\":%.3f,\"metric2\":%.3f,\"metric3\":%.1f}",
               i ? "," : "", g_reqs[i].id, o->ok ? "true" : "false", o->found ? "true" : "false",
               o->x, o->z, o->found ? o->dist : -1, o->score, o->metric, o->metric2, o->metric3);
    }
    printf("]}\n");
}

static int cmd_search(void)
{
    srand((unsigned)now_ms());
    if (!parse_job(stdin)) return 1;
    g_t0 = now_ms();
    pthread_t th[64];
    for (int i = 0; i < g_threads; i++) pthread_create(&th[i], NULL, worker, NULL);
    for (int i = 0; i < g_threads; i++) pthread_join(th[i], NULL);
    for (int i = 0; i < g_nbest; i++) print_cand(&g_best[i]);
    printf("{\"type\":\"summary\",\"version\":\"%s\",\"start\":\"%lld\",\"scanned\":%llu,\"passed\":%llu,\"ms\":%ld,\"timedOut\":%s}\n",
           mc2str(g_mc), (long long)g_start, (unsigned long long)atomic_load(&g_scanned),
           (unsigned long long)atomic_load(&g_passed), now_ms() - g_t0, atomic_load(&g_stop) ? "true" : "false");
    return 0;
}

// Full evaluation of one seed (for "explain this seed" and version comparison).
static int cmd_eval(const char *seedStr)
{
    if (!parse_job(stdin)) return 1;
    Ctx *c = calloc(1, sizeof *c);
    setupGenerator(&c->ov, g_mc, g_flags);
    setupGenerator(&c->ne, g_mc, g_flags);
    c->seed = strtoull(seedStr, NULL, 10);
    applySeed(&c->ov, DIM_OVERWORLD, c->seed);
    Cand cand = {0};
    cand.seed = c->seed;
    evaluate(c, &cand, 1);
    print_cand(&cand);
    free(c);
    return 0;
}

static int cmd_map(char **a)
{
    int mc = str2mc(a[0]);
    if (mc < 0) { fprintf(stderr, "unsupported version\n"); return 1; }
    uint64_t seed = strtoull(a[1], NULL, 10);
    int dim = atoi(a[2]), x = atoi(a[3]), z = atoi(a[4]), w = atoi(a[5]), h = atoi(a[6]), sc = atoi(a[7]);
    if (w * h > 1024 * 1024) { fprintf(stderr, "area too large\n"); return 1; }
    Generator g;
    setupGenerator(&g, mc, 0);
    applySeed(&g, dim, seed);
    Range r = {sc, x, z, w, h, sc == 1 ? 256 : 64, 1};
    int *ids = allocCache(&g, r);
    genBiomes(&g, ids, r);
    printf("{\"version\":\"%s\",\"x\":%d,\"z\":%d,\"w\":%d,\"h\":%d,\"scale\":%d,\"ids\":[", mc2str(mc), x, z, w, h, sc);
    for (int i = 0; i < w * h; i++) printf(i ? ",%d" : "%d", ids[i]);
    printf("]}\n");
    free(ids);
    return 0;
}

static int cmd_structs(char **a)
{
    int mc = str2mc(a[0]);
    if (mc < 0) { fprintf(stderr, "unsupported version\n"); return 1; }
    uint64_t seed = strtoull(a[1], NULL, 10);
    int x0 = atoi(a[2]), z0 = atoi(a[3]), w = atoi(a[4]), h = atoi(a[5]);
    if (a[7]) parse_overrides(a[7]);
    Generator ov, ne;
    setupGenerator(&ov, mc, 0); applySeed(&ov, DIM_OVERWORLD, seed);
    setupGenerator(&ne, mc, 0); applySeed(&ne, DIM_NETHER, seed);
    char list[1024];
    snprintf(list, sizeof list, "%s", a[6]);
    printf("{\"version\":\"%s\",\"structures\":[", mc2str(mc));
    int first = 1;
    for (char *tok = strtok(list, ","); tok; tok = strtok(NULL, ",")) {
        int st = str2struct(tok);
        if (st < 0) continue;
        if (st == Stronghold) {
            StrongholdIter sh;
            initFirstStronghold(&sh, mc, seed);
            for (int i = 0; i < 128; i++) {
                if (nextStronghold(&sh, &ov) <= 0 && i > 0) break;
                if (sh.pos.x >= x0 && sh.pos.x < x0 + w && sh.pos.z >= z0 && sh.pos.z < z0 + h) {
                    printf("%s{\"type\":\"stronghold\",\"x\":%d,\"z\":%d,\"viable\":true}", first ? "" : ",", sh.pos.x, sh.pos.z);
                    first = 0;
                }
            }
            continue;
        }
        StructureConfig sc;
        if (!getStructureConfig_override(st, mc, &sc)) continue;
        Generator *g = sc.dim == DIM_NETHER ? &ne : &ov;
        int reg = sc.regionSize * 16;
        for (int rz = (int)floor((double)z0 / reg); rz <= (int)floor((double)(z0 + h) / reg); rz++)
            for (int rx = (int)floor((double)x0 / reg); rx <= (int)floor((double)(x0 + w) / reg); rx++) {
                Pos p;
                if (!getStructurePos(st, mc, seed, rx, rz, &p)) continue;
                if (p.x < x0 || p.x >= x0 + w || p.z < z0 || p.z >= z0 + h) continue;
                int v = sc.dim == DIM_END ? 1 : isViableStructurePos(st, g, p.x, p.z, 0);
                if (v && mc >= MC_1_18 && sc.dim == DIM_OVERWORLD) v = isViableStructureTerrain(st, g, p.x, p.z);
                if (!v) continue;
                printf("%s{\"type\":\"%s\",\"x\":%d,\"z\":%d,\"viable\":true}", first ? "" : ",", tok, p.x, p.z);
                first = 0;
            }
    }
    printf("]}\n");
    return 0;
}

// Biome ids at points read from stdin ("x y z" per line, block coords).
// scale 4 samples the noise biome at (x>>2, y>>2, z>>2) like the game's /locate biome;
// scale 1 applies the voronoi zoom like a block's biome.
static int cmd_points(char **a)
{
    int mc = str2mc(a[0]);
    if (mc < 0) { fprintf(stderr, "unsupported version\n"); return 1; }
    int dim = atoi(a[2]), sc = atoi(a[3]);
    Generator g;
    setupGenerator(&g, mc, 0);
    applySeed(&g, dim, strtoull(a[1], NULL, 10));
    long x, y, z;
    int first = 1;
    printf("[");
    while (scanf("%ld %ld %ld", &x, &y, &z) == 3) {
        int id = sc == 1 ? getBiomeAt(&g, 1, (int)x, (int)y, (int)z) : getBiomeAt(&g, 4, (int)(x >> 2), (int)(y >> 2), (int)(z >> 2));
        printf(first ? "%d" : ",%d", id);
        first = 0;
    }
    printf("]\n");
    return 0;
}

// bstructs <java-version-for-biomes> <seed> <x0> <z0> <w> <h> <type,...>
static int cmd_bstructs(char **a)
{
    int mc = str2mc(a[0]);
    if (mc < MC_1_18) { fprintf(stderr, "Bedrock search needs 1.18+ generation\n"); return 1; }
    uint64_t seed = strtoull(a[1], NULL, 10);
    int x0 = atoi(a[2]), z0 = atoi(a[3]), w = atoi(a[4]), h = atoi(a[5]);
    Generator ov, ne;
    setupGenerator(&ov, mc, 0); applySeed(&ov, DIM_OVERWORLD, seed);
    setupGenerator(&ne, mc, 0); applySeed(&ne, DIM_NETHER, seed);
    char list[1024];
    snprintf(list, sizeof list, "%s", a[6]);
    printf("{\"version\":\"%s\",\"edition\":\"bedrock\",\"structures\":[", mc2str(mc));
    int first = 1;
    for (char *tok = strtok(list, ","); tok; tok = strtok(NULL, ",")) {
        int st = str2struct(tok);
        const BedrockPlacement *b = bedrockFor(st);
        if (!b) continue;
        StructureConfig sc;
        if (!getStructureConfig(st, mc, &sc)) continue;
        Generator *g = sc.dim == DIM_NETHER ? &ne : &ov;
        int reg = b->spacing * 16;
        for (int rz = (int)floor((double)z0 / reg); rz <= (int)floor((double)(z0 + h) / reg); rz++)
            for (int rx = (int)floor((double)x0 / reg); rx <= (int)floor((double)(x0 + w) / reg); rx++) {
                Pos p;
                if (!bedrockPos(b, seed, rx, rz, &p)) continue;
                if (p.x < x0 || p.x >= x0 + w || p.z < z0 || p.z >= z0 + h) continue;
                // Biome rule check (shared temple grid: the biome decides which temple).
                int v = sc.dim == DIM_END ? 1 : isViableFeatureBiome(mc, st, getBiomeAt(g, 4, p.x >> 2, bedrockSampleY4(st, sc.dim), p.z >> 2));
                if (!v) continue;
                printf("%s{\"type\":\"%s\",\"x\":%d,\"z\":%d,\"viable\":true}", first ? "" : ",", tok, p.x, p.z);
                first = 0;
            }
    }
    printf("]}\n");
    return 0;
}

static int cmd_spawn(char **a)
{
    int mc = str2mc(a[0]);
    if (mc < 0) { fprintf(stderr, "unsupported version\n"); return 1; }
    Generator g;
    setupGenerator(&g, mc, 0);
    applySeed(&g, DIM_OVERWORLD, strtoull(a[1], NULL, 10));
    Pos p = estimateSpawn(&g, NULL);
    printf("{\"x\":%d,\"z\":%d}\n", p.x, p.z);
    return 0;
}

static int cmd_biomes(char **a)
{
    int mc = str2mc(a[0]);
    if (mc < 0) { fprintf(stderr, "unsupported version\n"); return 1; }
    unsigned char col[256][3];
    initBiomeColors(col);
    printf("{\"version\":\"%s\",\"biomes\":[", mc2str(mc));
    int first = 1;
    for (int id = 0; id < 256; id++) {
        const char *n = biome2str(mc, id);
        if (!n) continue;
        printf("%s{\"id\":%d,\"name\":\"%s\",\"color\":[%d,%d,%d]}", first ? "" : ",", id, n, col[id][0], col[id][1], col[id][2]);
        first = 0;
    }
    printf("]}\n");
    return 0;
}

int main(int argc, char **argv)
{
    if (argc < 2) { fprintf(stderr, "usage: mcseed search|eval|map|structs|spawn|biomes ...\n"); return 2; }
    if (!strcmp(argv[1], "search")) return cmd_search();
    if (!strcmp(argv[1], "eval") && argc >= 3) return cmd_eval(argv[2]);
    if (!strcmp(argv[1], "map") && argc >= 10) return cmd_map(argv + 2);
    if (!strcmp(argv[1], "structs") && argc >= 9) return cmd_structs(argv + 2);
    if (!strcmp(argv[1], "spawn") && argc >= 4) return cmd_spawn(argv + 2);
    if (!strcmp(argv[1], "points") && argc >= 6) return cmd_points(argv + 2);
    if (!strcmp(argv[1], "bstructs") && argc >= 9) return cmd_bstructs(argv + 2);
    if (!strcmp(argv[1], "biomes") && argc >= 3) return cmd_biomes(argv + 2);
    fprintf(stderr, "bad arguments\n");
    return 2;
}
