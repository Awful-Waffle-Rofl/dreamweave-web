/** Shared by the quest feeds: a whole C2S game message is a little-endian u32 opcode followed by the body. */
export function buildOpcodeMessage(opcode: number, body: Uint8Array): Uint8Array {
  const b = new Uint8Array(4 + body.length);
  new DataView(b.buffer).setUint32(0, opcode, true);
  b.set(body, 4);
  return b;
}
