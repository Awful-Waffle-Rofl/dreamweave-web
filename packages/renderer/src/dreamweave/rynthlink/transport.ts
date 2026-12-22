/** One connection to the player's rynth-host. webSocketTransport.ts is the socket. */
export interface LinkTransport {
  send(type: number, body: Uint8Array): boolean; // false: closed or over budget, told apart by bufferedBytes
  close(): void;
  readonly bufferedBytes: number;
  onFrame: ((type: number, body: Uint8Array) => void) | null;
  onClose: ((why: string) => void) | null;
}
