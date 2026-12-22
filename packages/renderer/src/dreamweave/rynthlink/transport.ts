/** One connection to the player's rynth-host, and how one is obtained. The socket and pairing come later. */
export interface LinkTransport {
  send(type: number, body: Uint8Array): boolean; // false: closed or over budget, told apart by bufferedBytes
  close(): void;
  readonly bufferedBytes: number;
  onFrame: ((type: number, body: Uint8Array) => void) | null;
  onClose: ((why: string) => void) | null;
}

export interface LinkPairing {
  current(): Promise<{ open(): Promise<LinkTransport>; token: string } | null>;
}
