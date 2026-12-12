export const ALLOW_MARKER: string;
export const PLACEHOLDER_USERS: Set<string>;
export interface PrivacyHit { kind: string; text: string }
export function scanLayerA(line: string, opts?: { waiver?: boolean }): PrivacyHit[];
export function scanCredentials(line: string, opts?: { waiver?: boolean; file?: string }): PrivacyHit[];
export function patternsPath(env?: Record<string, string | undefined>): string;
export function loadLayerB(path: string, env?: Record<string, string | undefined>): { regexes: RegExp[]; lines: number[]; skipped: string | null };
export function scanLayerB(line: string, regexes: RegExp[], patternLines?: number[]): PrivacyHit[];
export function scanDiffStream(
  lines: AsyncIterable<string> | Iterable<string>,
  onAdded: (file: string | null, line: number, text: string, commit: string | null) => void,
): Promise<void>;
export const CRED_NAMES: string[]; export const CRED_KEY_KINDS: string[];
