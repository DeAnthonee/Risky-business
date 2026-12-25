import { existsSync, readdirSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { RiskApi } from '@risk/mcp';
import type { RosterEntry } from './presets.js';

export const ROSTER_UNIVERSE = 'league';

const ID_RE = /^[a-z0-9][a-z0-9_-]*\/[a-z0-9][a-z0-9_-]*$/;

export interface CharacterText {
  personalMemory?: string;
  experience?: string;
  markdown: string;
  relationships: string | null;
  source: 'server' | 'local';
}

export function findAiDir(override?: string): string | null {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [override, path.resolve(here, '../../../AI'), path.resolve(here, '../../AI'), path.resolve(process.cwd(), 'AI')].filter((x): x is string => !!x);
  for (const c of candidates) if (existsSync(path.join(c, 'characters'))) return c;
  return null;
}

const titleOf = (markdown: string, id: string) => markdown.match(/^#\s+(.+)$/m)?.[1].trim() || id.split('/')[1];

export async function localRoster(aiDir: string | null, universe = ROSTER_UNIVERSE): Promise<RosterEntry[]> {
  if (!aiDir) return [];
  const dir = path.join(aiDir, 'characters', universe);
  let files: string[];
  try {
    files = readdirSync(dir);
  } catch {
    return [];
  }
  const out: RosterEntry[] = [];
  for (const f of files.sort()) {
    const m = /^([a-z0-9][a-z0-9_-]*)\.md$/.exec(f);
    if (!m) continue;
    const id = `${universe}/${m[1]}`;
    try {
      out.push({ id, name: titleOf(await readFile(path.join(dir, f), 'utf8'), id) });
    } catch {
    }
  }
  return out;
}

export async function discoverRoster(api: RiskApi, aiDir: string | null, log: (line: string) => void, universe = ROSTER_UNIVERSE): Promise<RosterEntry[]> {
  const byId = new Map<string, RosterEntry>();
  let fromServer = 0;
  try {
    const { characters } = await api.listCharacters();
    for (const c of characters) {
      if (!c.id.startsWith(`${universe}/`) || !ID_RE.test(c.id)) continue;
      byId.set(c.id, { id: c.id, name: c.name || c.id.split('/')[1] });
      fromServer++;
    }
  } catch (e) {
    log(`Could not read the server's character list (${(e as Error).message}); using local profile files`);
  }
  let fromLocal = 0;
  for (const c of await localRoster(aiDir, universe)) {
    if (byId.has(c.id)) continue;
    byId.set(c.id, c);
    fromLocal++;
  }
  const roster = [...byId.values()].sort((a, b) => a.id.localeCompare(b.id));
  log(`Roster: ${roster.length} ${universe} characters (${fromServer} from the server, ${fromLocal} from local files${aiDir ? ` in ${aiDir}` : ', no AI folder found'})`);
  return roster;
}

export async function readLocalCharacter(aiDir: string | null, id: string): Promise<CharacterText | null> {
  if (!aiDir || !ID_RE.test(id)) return null;
  const [universe, name] = id.split('/');
  const base = path.join(aiDir, 'characters', universe, name);
  try {
    const markdown = await readFile(`${base}.md`, 'utf8');
    let relationships: string | null = null;
    try {
      relationships = (await readFile(`${base}.relationships.md`, 'utf8')).trim() || null;
    } catch {
    }
    return { markdown, relationships, source: 'local' };
  } catch {
    return null;
  }
}

export async function loadCharacter(api: RiskApi, id: string, aiDir: string | null): Promise<CharacterText | null> {
  try {
    return { markdown: (await api.getCharacter(id)).markdown, relationships: null, source: 'server' };
  } catch {
    return readLocalCharacter(aiDir, id);
  }
}
