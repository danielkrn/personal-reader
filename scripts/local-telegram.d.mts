export type LocalTelegramOptions = {
  token: string;
  secret: string;
  allowedSenderIds: string[];
  pairingUpdateId?: number;
  initialOffset?: number;
  fetchImpl?: typeof fetch;
  getOffset?: (botId: number) => Promise<number | null>;
  saveOffset?: (offset: number, botId: number) => Promise<void>;
  signal?: AbortSignal;
  log?: (message: string) => void;
  workerUrl?: string;
};

export function validBotToken(value: unknown): value is string;
export function validSenderIds(value: unknown): value is string[];
export function parseLocalTelegramConfig(value: unknown): { botToken: string; allowedSenderIds: string[]; pairingUpdateId?: number; offset?: number };
export function readLocalTelegramConfig(path?: string): Promise<{ botToken: string; allowedSenderIds: string[]; pairingUpdateId?: number; offset?: number } | null>;
export function writeLocalTelegramConfig(config: { botToken: string; allowedSenderIds: string[]; pairingUpdateId?: number; offset?: number }, path?: string): Promise<void>;
export function readOffset(path?: string, expectedBotId?: number): Promise<number | null>;
export function writeOffset(offset: number, path?: string, botId?: number): Promise<void>;
export function telegramApi(token: string, method: string, params?: Record<string, unknown>, fetchImpl?: typeof fetch, signal?: AbortSignal): Promise<any>;
export function forwardUpdate(options: { update: any; token: string; secret: string; allowedSenderIds: string[]; fetchImpl?: typeof fetch; saveOffset: (offset: number) => Promise<void>; signal?: AbortSignal; workerUrl?: string }): Promise<'accepted' | 'disallowed'>;
export function processUpdateBatch(options: { updates: any[]; token: string; secret: string; allowedSenderIds: string[]; pairingUpdateId?: number; fetchImpl?: typeof fetch; saveOffset: (offset: number) => Promise<void>; signal?: AbortSignal; workerUrl?: string }): Promise<void>;
export function runPoller(options: LocalTelegramOptions): Promise<void>;
export class TelegramApiError extends Error { status: number; }
export class LocalIntakeError extends Error { retryable: boolean; }
export class LocalTelegramStateError extends Error {}
