export const READER_POLICY_VERSION = 'reader-policy-v1';
export const CLEANUP_PROMPT_VERSION = 'cleanup-v1';
export const CLEANUP_PROMPT_HASH = 'ca1efb384b21297266d925377a9fcbfd8283a76ba3b555d215e1f3f8e7df6389';
export const FACT_CHECK_POLICY_VERSION = 'reader-fact-check-v1';
export const FACT_CHECK_PROMPT_VERSION = 'fact-check-v1';
export const FACT_CHECK_PROMPT_HASH = '0e32a8f204cbbb254830c22339bec89f793d10af3f3ca92b9934d67334f9dc8d';
export interface CleanupPolicySnapshot { version: string; promptVersion: string; promptHash: string; categories: string[]; preferences: string[]; model?: string }
