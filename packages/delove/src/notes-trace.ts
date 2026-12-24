import { tmpdir } from 'node:os';
import { join } from 'node:path';

if (!process.argv.includes('--no-notes') && (!process.env.DELOVE_BRANCH_TRACE || process.env.DELOVE_NOTES_TRACE_OWNED)) {
  process.env.DELOVE_BRANCH_TRACE = join(tmpdir(), `delove-notes-trace-${process.pid}.jsonl`);
  process.env.DELOVE_NOTES_TRACE_OWNED = '1';
}
