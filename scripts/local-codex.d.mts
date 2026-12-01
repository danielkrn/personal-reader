export type LocalCodexHomeResult = { ready: true; home: string } | { ready: false; reason: string };
export function prepareLocalCodexHome(sourceHome: string, readerHome: string): Promise<LocalCodexHomeResult>;
export function sanitizedProxyEnvironment(source?: NodeJS.ProcessEnv): NodeJS.ProcessEnv;
