export const READER_POLICY_VERSION = 'reader-policy-v5';
export const CLEANUP_PROMPT_VERSION = 'cleanup-v5';
export const CLEANUP_PROMPT_HASH = '6364276d6a7afb9435448d5b15fc6db01b6b63774247f133b360bfc12f20e980';
export const SUPPORTED_CLEANUP_PROMPT_VERSIONS = ['cleanup-v1', 'cleanup-v2', 'cleanup-v3', 'cleanup-v4', 'cleanup-v5'] as const;
export const FACT_CHECK_POLICY_VERSION = 'reader-fact-check-v1';
export const FACT_CHECK_PROMPT_VERSION = 'fact-check-v1';
export const FACT_CHECK_PROMPT_HASH = '0e32a8f204cbbb254830c22339bec89f793d10af3f3ca92b9934d67334f9dc8d';
export interface CleanupPolicySnapshot { version: string; promptVersion: string; promptHash: string; categories: string[]; preferences: string[]; model?: string }
