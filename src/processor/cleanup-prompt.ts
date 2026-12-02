import { readFile } from 'node:fs/promises';

const PROMPT_FILES: Record<string, string> = {
  'cleanup-v1': 'cleanup.md',
  'cleanup-v2': 'cleanup-v2.md',
  'cleanup-v3': 'cleanup-v3.md',
  'cleanup-v4': 'cleanup-v4.md',
  'cleanup-v5': 'cleanup-v5.md',
};

/** Load the exact prompt named by the queued job's frozen version. */
export async function readCleanupPrompt(promptVersion: string): Promise<string> {
  const file = PROMPT_FILES[promptVersion];
  if (!file) throw new Error('cleanup_policy_snapshot_unavailable');
  return readFile(new URL(`../../prompts/${file}`, import.meta.url), 'utf8');
}
