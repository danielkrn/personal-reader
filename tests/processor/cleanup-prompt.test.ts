import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';
import { readCleanupPrompt } from '../../src/processor/cleanup-prompt.ts';
import { CLEANUP_PROMPT_HASH, CLEANUP_PROMPT_VERSION, SUPPORTED_CLEANUP_PROMPT_VERSIONS } from '../../src/shared/reader-policy.ts';

describe('versioned cleanup prompts', () => {
  it('keeps v1-v4 bytes frozen and resolves the current v5 prompt and config provenance', async () => {
    const [v1, v2, v3, v4, v5, configText] = await Promise.all([readCleanupPrompt('cleanup-v1'), readCleanupPrompt('cleanup-v2'), readCleanupPrompt('cleanup-v3'), readCleanupPrompt('cleanup-v4'), readCleanupPrompt('cleanup-v5'), readFile(new URL('../../prompts/reader-config.json', import.meta.url), 'utf8')]);
    expect(createHash('sha256').update(v1).digest('hex')).toBe('ca1efb384b21297266d925377a9fcbfd8283a76ba3b555d215e1f3f8e7df6389');
    expect(createHash('sha256').update(v2).digest('hex')).toBe('da2af22c2253f7361e87158bfb14bc241000268ac2dc43ea7c1297d927d77647');
    expect(createHash('sha256').update(v3).digest('hex')).toBe('ece06b81cfa591ec23a2367838cccab1d22f1855080df6f0d16dbe3bf0092e53');
    expect(createHash('sha256').update(v4).digest('hex')).toBe('ca2b334044a69b67500ea63ce85b7173c38df9bdeec2b12ff7a7748543afd82f');
    expect(createHash('sha256').update(v5).digest('hex')).toBe(CLEANUP_PROMPT_HASH);
    expect(JSON.parse(configText)).toMatchObject({ version: 'reader-policy-v5', promptVersion: 'cleanup-v5', promptHash: CLEANUP_PROMPT_HASH });
    expect(CLEANUP_PROMPT_VERSION).toBe('cleanup-v5');
    expect(SUPPORTED_CLEANUP_PROMPT_VERSIONS).toEqual(['cleanup-v1', 'cleanup-v2', 'cleanup-v3', 'cleanup-v4', 'cleanup-v5']);
    expect(v2).toContain('metadata.generatedTitle');
    expect(v3).toContain('smallest possible edits');
    expect(v3).toContain('12 free open-source skills for Atlas 3.2');
    expect(v5).toContain('Keep it unchanged only when every condition below is true');
    expect(v5).toContain('10 most popular design systems on palette.example');
    expect(v5).toContain('technical ceiling, not a quality target');
    expect(v5).toContain('## Repository overview exception for GitHub repository captures');
  });

  it('fails closed for unknown frozen prompt versions', async () => {
    await expect(readCleanupPrompt('../cleanup-v2')).rejects.toThrow('cleanup_policy_snapshot_unavailable');
  });
});
