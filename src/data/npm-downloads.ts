import { NPM_PACKAGES } from '../config/npm';

export interface NpmDownloads {
  total: number;
  packages: number;
  // which packages the total covers, so caches made from an older package list are thrown away
  key: string;
  fetched?: boolean;
}

const KEY = NPM_PACKAGES.join(',');

// The bulk form (/point/last-week/a,b,c) rejects scoped packages, so each package is fetched on its own.
const POINT = 'https://api.npmjs.org/downloads/point/last-week';
// npm only updates download counts about once a day, so there's no point asking more often than this.
const KEEP_MS = 6 * 60 * 60_000;
const RETRY_MS = 60_000;
const DISK_CACHE = 'node_modules/.cache/portfolio/npm-downloads.json';

const fetchWeekly = async (name: string): Promise<number> => {
  const response = await fetch(`${POINT}/${name}`, { headers: { 'User-Agent': 'portfolio-npm-counter' } });
  const json = await response.json();
  if (!response.ok)
    throw new Error(`npm downloads ${response.status} for ${name}: ${json.error ?? JSON.stringify(json)}`);
  return json.downloads;
};

const loadDownloads = async (): Promise<NpmDownloads> => {
  const results = await Promise.allSettled(NPM_PACKAGES.map(fetchWeekly));
  let total = 0;
  let packages = 0;
  results.forEach((result, i) => {
    if (result.status === 'fulfilled') {
      total += result.value;
      packages += 1;
    } else console.error(`[npm-downloads] failed to fetch ${NPM_PACKAGES[i]}`, result.reason);
  });
  // a partial total is still shown, but isn't cached for long so the missing packages are retried soon
  return { total, packages, key: KEY, fetched: packages > 0 && packages === NPM_PACKAGES.length };
};

interface FileSystem {
  readFile(path: string, encoding: 'utf8'): Promise<string>;
  writeFile(path: string, data: string): Promise<void>;
  mkdir(path: string, options: { recursive: true }): Promise<unknown>;
}

const fileSystem = () => import(/* @vite-ignore */ 'node:fs/promises' as string) as Promise<FileSystem>;

const readDisk = async (): Promise<{ at: number; downloads: NpmDownloads } | undefined> => {
  try {
    const entry = JSON.parse(await (await fileSystem()).readFile(DISK_CACHE, 'utf8'));
    return Date.now() - entry.at < KEEP_MS && entry.downloads.key === KEY ? entry : undefined;
  } catch {
    return undefined;
  }
};

const writeDisk = async (downloads: NpmDownloads) => {
  try {
    const fs = await fileSystem();
    await fs.mkdir(DISK_CACHE.slice(0, DISK_CACHE.lastIndexOf('/')), { recursive: true });
    await fs.writeFile(DISK_CACHE, JSON.stringify({ at: Date.now(), downloads }));
  } catch {}
};

interface CacheEntry {
  at: number;
  ttl: number;
  downloads: Promise<NpmDownloads>;
}

let cached: CacheEntry | undefined;

const fill = async (entry: CacheEntry) => {
  const disk = await readDisk();
  if (disk) {
    entry.at = disk.at;
    return disk.downloads;
  }
  const downloads = await loadDownloads();
  if (downloads.fetched) await writeDisk(downloads);
  else entry.ttl = RETRY_MS;
  return downloads;
};

export const getNpmDownloads = () => {
  if (cached && Date.now() - cached.at < cached.ttl) return cached.downloads;
  const entry = { at: Date.now(), ttl: KEEP_MS } as CacheEntry;
  entry.downloads = fill(entry);
  cached = entry;
  return entry.downloads;
};
