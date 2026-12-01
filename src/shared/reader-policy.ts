export const READER_POLICY_VERSION = 'reader-policy-v3';
export const CLEANUP_PROMPT_VERSION = 'cleanup-v3';
export const CLEANUP_PROMPT_HASH = 'ece06b81cfa591ec23a2367838cccab1d22f1855080df6f0d16dbe3bf0092e53';
export const SUPPORTED_CLEANUP_PROMPT_VERSIONS = ['cleanup-v1', 'cleanup-v2', 'cleanup-v3'] as const;
export const FACT_CHECK_POLICY_VERSION = 'reader-fact-check-v1';
export const FACT_CHECK_PROMPT_VERSION = 'fact-check-v1';
export const FACT_CHECK_PROMPT_HASH = '0e32a8f204cbbb254830c22339bec89f793d10af3f3ca92b9934d67334f9dc8d';
export interface CleanupPolicySnapshot { version: string; promptVersion: string; promptHash: string; categories: string[]; preferences: string[]; model?: string }
