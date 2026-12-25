import { randomUUID } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { makeZergAgent, registerAgent } from '@risk/selfplay';
import { branchStats, writeBranchStats } from './branch.js';
import { branchFromEnv, branchSeatsFromEnv, tunedParams } from './branch-env.js';
import { hordeRolloutPick } from './horde-branch.js';
import { discoverNetAgents, modelsDir } from './net-agent.js';
import { jacob, jacob2, makeJacob } from './jacob.js';
import { makeTeacher, teacher } from './teacher.js';
import { DEFAULT_ZERG_BRANCH, zergBranchAgent } from './zerg-branch.js';

registerAgent(teacher);
registerAgent(jacob);
registerAgent(jacob2);

const dir = modelsDir();
const tuned = tunedParams(dir);
for (const [id, params] of tuned.sensei) registerAgent(makeTeacher(id, params));
for (const [id, v] of tuned.jacob) if (id !== jacob.id && id !== jacob2.id) registerAgent(makeJacob(id, v.params, v.duel));

for (const agent of branchSeatsFromEnv(dir)) registerAgent(agent);
registerAgent(branchFromEnv(dir, process.env, 'range', { id: 'delove-branch@1:range-horde', rolloutPick: hordeRolloutPick }));
registerAgent(branchFromEnv(dir, process.env, undefined, { id: 'delove-branch@1:fog', rolloutPick: (pick) => pick }, 'determinize'));
const statsDir = process.env.DELOVE_BRANCH_STATS;
if (statsDir) process.on('exit', () => void (branchStats.decisions > 0 && writeBranchStats(join(statsDir, `stats-${process.pid}-${randomUUID().slice(0, 8)}.json`))));

for (const agent of discoverNetAgents()) registerAgent(agent);

const zenv = (k: string, d: number) => (process.env[`ZERG_BRANCH_${k}`] !== undefined ? Number(process.env[`ZERG_BRANCH_${k}`]) : d);
registerAgent(
  zergBranchAgent('zerg-branch@1', jacob2, null, {
    options: zenv('OPTIONS', DEFAULT_ZERG_BRANCH.options),
    rollouts: zenv('ROLLOUTS', DEFAULT_ZERG_BRANCH.rollouts),
    horizon: zenv('HORIZON', DEFAULT_ZERG_BRANCH.horizon),
    killWeight: zenv('KILL_WEIGHT', DEFAULT_ZERG_BRANCH.killWeight),
    margin: zenv('MARGIN', DEFAULT_ZERG_BRANCH.margin),
    selfWeight: zenv('SELF_WEIGHT', DEFAULT_ZERG_BRANCH.selfWeight),
  }),
);

if (existsSync(dir)) {
  for (const f of readdirSync(dir).filter((f) => /^zerg@\d+\.json$/.test(f) && f !== 'zerg@1.json' && f !== 'zerg@2.json')) {
    registerAgent(makeZergAgent(f.slice(0, -'.json'.length), JSON.parse(readFileSync(join(dir, f), 'utf8')).params));
  }
}
