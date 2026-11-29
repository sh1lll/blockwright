// Entry point of the downloadable app (a Node single-executable application).
// On first launch it unpacks its bundled files (web UI, game data, engines) to
// ~/.blockwright/app/<version>/, then starts the server and opens the browser.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const sea = require('node:sea');

const VERSION = process.env.BLOCKWRIGHT_BUILD_VERSION || 'dev';
const home = process.env.BLOCKWRIGHT_HOME || path.join(os.homedir(), '.blockwright');
const root = path.join(home, 'app', VERSION);
const done = path.join(root, '.complete');

if (!fs.existsSync(done)) {
  const manifest = JSON.parse(sea.getAsset('manifest.json', 'utf8'));
  for (const file of manifest.files) {
    const dest = path.join(root, file);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, Buffer.from(sea.getAsset(file)));
    if (manifest.executables.includes(file)) fs.chmodSync(dest, 0o755);
  }
  fs.writeFileSync(done, new Date().toISOString());
}

process.env.BLOCKWRIGHT_ROOT = root;
process.env.BLOCKWRIGHT_HOME = home;
console.log(`Blockwright ${VERSION}`);
require('../server.js');
