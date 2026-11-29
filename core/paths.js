// Where Blockwright's files live.
//   From source: everything is relative to the project folder.
//   Packaged app: BLOCKWRIGHT_ROOT is the folder the app unpacked its files to, and
//   anything downloaded later (Chunker, official servers) or user settings live in
//   BLOCKWRIGHT_HOME (default ~/.blockwright).

import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const PACKAGED = !!process.env.BLOCKWRIGHT_ROOT;
export const ROOT = process.env.BLOCKWRIGHT_ROOT || join(dirname(fileURLToPath(import.meta.url)), '..');
export const HOME = process.env.BLOCKWRIGHT_HOME || join(homedir(), '.blockwright');

export const WEB = join(ROOT, 'web');
export const DATA = join(ROOT, 'data');
export const ENGINE = join(ROOT, 'engine');
// Downloads: kept in the project while developing, in the user's home when packaged.
export const TOOLS = PACKAGED ? join(HOME, 'tools') : join(ROOT, 'tools');
export const VERIFY = PACKAGED ? join(HOME, 'verify') : join(ROOT, 'verify');
