import ts from 'typescript';

export type WranglerConfig = { name?: string; compatibility_date?: string; d1_databases?: { binding: string; database_name: string; database_id: string; migrations_dir?: string }[]; r2_buckets?: { binding: string; bucket_name: string }[] };

export function readWranglerConfig(text: string, fileName = 'wrangler.jsonc'): WranglerConfig {
  const parsed = ts.parseConfigFileTextToJson(fileName, text);
  if (parsed.error) throw new Error(`Invalid Wrangler JSONC: ${ts.flattenDiagnosticMessageText(parsed.error.messageText, ' ')}`);
  const value = parsed.config;
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid Wrangler configuration root');
  if (value.r2_buckets !== undefined && (!Array.isArray(value.r2_buckets) || value.r2_buckets.some((item: unknown) => !item || typeof item !== 'object' || typeof (item as { bucket_name?: unknown }).bucket_name !== 'string'))) throw new Error('Invalid Wrangler R2 bucket configuration');
  if (value.d1_databases !== undefined && (!Array.isArray(value.d1_databases) || value.d1_databases.some((item: unknown) => !item || typeof item !== 'object' || typeof (item as { database_id?: unknown }).database_id !== 'string'))) throw new Error('Invalid Wrangler D1 configuration');
  return value as WranglerConfig;
}

export function sourceBucketFromConfig(text: string): string {
  const bucket = readWranglerConfig(text).r2_buckets?.[0]?.bucket_name;
  if (!bucket || bucket.includes('REPLACE_WITH')) throw new Error('Configure the source R2 bucket name in wrangler.jsonc');
  return bucket;
}
