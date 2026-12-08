export const ALLOW_MARKER: string;
export const PLACEHOLDER_USERS: Set<string>;
export interface PrivacyHit { kind: string; text: string }
export function scanLayerA(line: string): PrivacyHit[];
export function patternsPath(env?: Record<string, string | undefined>): string;
export function loadLayerB(path: string): { regexes: RegExp[]; skipped: string | null; warnings: string[] };
export function scanLayerB(line: string, regexes: RegExp[]): PrivacyHit[];
export function scanDiffStream(
  lines: AsyncIterable<string> | Iterable<string>,
  onAdded: (file: string | null, line: number, text: string, commit: string | null) => void,
): Promise<void>;
