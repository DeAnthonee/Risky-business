import { mkdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const [server, tier, label, fog] = process.argv.slice(2);
if (!server || !tier) throw new Error('usage: setup.mjs <server> <Tier> <label> [fog]');
const dir = process.env.YARDSTICK_DIR || join(homedir(), 'risk-yardstick');
mkdirSync(dir, { recursive: true });
const CHARACTERS = ['Shen', 'Jinx', 'Thresh', 'Leona', 'Teemo'];
const options = {
  map: 'classic', maxPlayers: 6, autoSetup: true, randomDeal: true, balancedBlitz: true, firstRoundBonus: true,
  fortifyMode: 'connected', fogOfWar: fog === 'fog', cardValues: 'progressive', spectatorChat: true,
  capitals: true, chooseCapitals: true, blizzards: 8,
};
const key = process.env.RISK_CHARACTERS_KEY;
const post = async (path, body, headers = {}) => {
  const res = await fetch(`${server}/api${path}`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
  const json = await res.json();
  if (!res.ok) throw new Error(`${path}: ${json.error ?? res.status}`);
  return json;
};
const agent = `claude-${tier.toLowerCase()}`;
const host = await post('/games', {
  playerName: `${tier} ${CHARACTERS[0]}`, gameName: `${tier} table (${label ?? ''})`, options, agent,
  ...(key ? { board: 'training' } : {}),
}, key ? { 'x-characters-key': key } : {});
const seats = [{ name: `${tier} ${CHARACTERS[0]}`, character: `league/${CHARACTERS[0].toLowerCase()}`, token: host.token }];
for (const c of CHARACTERS.slice(1)) {
  const j = await post(`/games/${host.gameId}/join`, { playerName: `${tier} ${c}`, agent });
  seats.push({ name: `${tier} ${c}`, character: `league/${c.toLowerCase()}`, token: j.token });
}
writeFileSync(join(dir, `host-${host.gameId}.json`), JSON.stringify({ token: host.token }));
writeFileSync(join(dir, `seats-${host.gameId}.json`), JSON.stringify(seats, null, 1));
console.error(key ? 'board: training' : 'board: public (no RISK_CHARACTERS_KEY)');
console.log(JSON.stringify({ gameId: host.gameId, deloveName: `${tier} Garen`, seats }));
