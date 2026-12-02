/**
 * The Veil cloud bake, worker entry: bakes the six RGBA8 cube faces off the main thread and transfers them back.
 * The work itself is clouds.ts bakeFaces; veilBake.ts is the page side (with the main-thread fallback).
 */
import { bakeFaces } from './clouds.js';

export interface VeilBakeRequest { size: number }
export interface VeilBakeReply { faces: Uint8Array[] }

const scope = self as unknown as {
  onmessage: ((e: MessageEvent<VeilBakeRequest>) => void) | null;
  postMessage(msg: VeilBakeReply, transfer: Transferable[]): void;
};
scope.onmessage = (e) => {
  const faces = bakeFaces(e.data.size);
  scope.postMessage({ faces }, faces.map((f) => f.buffer));
};
