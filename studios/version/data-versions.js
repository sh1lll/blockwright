// Java Edition DataVersion -> release name table.
//
// DataVersion was introduced in 1.9 (15w32a). Worlds last saved by an older
// release have no DataVersion tag at all.
//
// `verified: false` marks entries recalled with lower confidence; treat their
// numbers as best-effort. Snapshots / pre-releases are intentionally omitted:
// a world saved by a snapshot will resolve to the nearest lower release with
// `approximate: true`.

export const DATA_VERSIONS = Object.freeze([
  { dataVersion: 169, release: '1.9', verified: true },
  { dataVersion: 175, release: '1.9.1', verified: true },
  { dataVersion: 176, release: '1.9.2', verified: true },
  { dataVersion: 183, release: '1.9.3', verified: true },
  { dataVersion: 184, release: '1.9.4', verified: true },
  { dataVersion: 510, release: '1.10', verified: true },
  { dataVersion: 511, release: '1.10.1', verified: true },
  { dataVersion: 512, release: '1.10.2', verified: true },
  { dataVersion: 819, release: '1.11', verified: true },
  { dataVersion: 921, release: '1.11.1', verified: true },
  { dataVersion: 922, release: '1.11.2', verified: true },
  { dataVersion: 1139, release: '1.12', verified: true },
  { dataVersion: 1241, release: '1.12.1', verified: true },
  { dataVersion: 1343, release: '1.12.2', verified: true },
  { dataVersion: 1519, release: '1.13', verified: true },
  { dataVersion: 1628, release: '1.13.1', verified: true },
  { dataVersion: 1631, release: '1.13.2', verified: true },
  { dataVersion: 1952, release: '1.14', verified: true },
  { dataVersion: 1957, release: '1.14.1', verified: true },
  { dataVersion: 1963, release: '1.14.2', verified: true },
  { dataVersion: 1968, release: '1.14.3', verified: true },
  { dataVersion: 1976, release: '1.14.4', verified: true },
  { dataVersion: 2225, release: '1.15', verified: true },
  { dataVersion: 2227, release: '1.15.1', verified: true },
  { dataVersion: 2230, release: '1.15.2', verified: true },
  { dataVersion: 2566, release: '1.16', verified: true },
  { dataVersion: 2567, release: '1.16.1', verified: true },
  { dataVersion: 2578, release: '1.16.2', verified: true },
  { dataVersion: 2580, release: '1.16.3', verified: true },
  { dataVersion: 2584, release: '1.16.4', verified: true },
  { dataVersion: 2586, release: '1.16.5', verified: true },
  { dataVersion: 2724, release: '1.17', verified: true },
  { dataVersion: 2730, release: '1.17.1', verified: true },
  { dataVersion: 2860, release: '1.18', verified: true },
  { dataVersion: 2865, release: '1.18.1', verified: true },
  { dataVersion: 2975, release: '1.18.2', verified: true },
  { dataVersion: 3105, release: '1.19', verified: true },
  { dataVersion: 3117, release: '1.19.1', verified: true },
  { dataVersion: 3120, release: '1.19.2', verified: true },
  { dataVersion: 3218, release: '1.19.3', verified: true },
  { dataVersion: 3337, release: '1.19.4', verified: true },
  { dataVersion: 3463, release: '1.20', verified: true },
  { dataVersion: 3465, release: '1.20.1', verified: true },
  { dataVersion: 3578, release: '1.20.2', verified: true },
  { dataVersion: 3698, release: '1.20.3', verified: true },
  { dataVersion: 3700, release: '1.20.4', verified: true },
  { dataVersion: 3837, release: '1.20.5', verified: true },
  { dataVersion: 3839, release: '1.20.6', verified: true },
  { dataVersion: 3953, release: '1.21', verified: true },
  { dataVersion: 3955, release: '1.21.1', verified: true },
  { dataVersion: 4080, release: '1.21.2', verified: true },
  { dataVersion: 4082, release: '1.21.3', verified: true },
  { dataVersion: 4189, release: '1.21.4', verified: true },
  { dataVersion: 4325, release: '1.21.5', verified: true },
  { dataVersion: 4435, release: '1.21.6', verified: false },
  { dataVersion: 4438, release: '1.21.7', verified: false },
  { dataVersion: 4440, release: '1.21.8', verified: false },
  { dataVersion: 4554, release: '1.21.9', verified: false },
  { dataVersion: 4556, release: '1.21.10', verified: false },
  { dataVersion: 4671, release: '1.21.11', verified: false },
]);

export const MIN_DATA_VERSION = DATA_VERSIONS[0].dataVersion;
export const MAX_KNOWN_DATA_VERSION = DATA_VERSIONS[DATA_VERSIONS.length - 1].dataVersion;

/**
 * Map a DataVersion to a release.
 * @param {number} n
 * @returns {{dataVersion:number, release:string|null, verified:boolean,
 *            approximate:boolean, matchedDataVersion:number|null, note?:string}}
 *   approximate=true when n is not an exact release (snapshot, unknown, or
 *   newer than the table); release is then the nearest lower release.
 */
export function dataVersionToRelease(n) {
  const dv = Number(n);
  if (!Number.isFinite(dv)) {
    return { dataVersion: dv, release: null, verified: false, approximate: true, matchedDataVersion: null, note: 'not a number' };
  }
  if (dv < MIN_DATA_VERSION) {
    return { dataVersion: dv, release: null, verified: false, approximate: true, matchedDataVersion: null, note: 'older than 1.9 (DataVersion 169)' };
  }
  // Binary search for the last entry with dataVersion <= dv.
  let lo = 0, hi = DATA_VERSIONS.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (DATA_VERSIONS[mid].dataVersion <= dv) lo = mid; else hi = mid - 1;
  }
  const e = DATA_VERSIONS[lo];
  const exact = e.dataVersion === dv;
  const out = { dataVersion: dv, release: e.release, verified: e.verified, approximate: !exact, matchedDataVersion: e.dataVersion };
  if (!exact) {
    out.note = dv > MAX_KNOWN_DATA_VERSION
      ? `newer than the newest known release (${e.release}); probably a later snapshot or release`
      : `between releases; probably a snapshot/pre-release after ${e.release}`;
  }
  return out;
}
