/**
 * SmartBox::HandleReceivedPosition @ 00453fd0 poses an object without
 * animations at the UpdatePosition's placement (CPhysicsObj::SetPlacementFrame);
 * PositionPack::UnPack @ 00516740 reads an absent placement id as 0. Ours read
 * the id and threw it away.
 */
import { describe, expect, it } from 'vitest';
import { deserializeMessage } from '../packages/network/src/MessageSerializer.js';
import { ServerMessageHandler, type UpdatePositionData } from '../packages/renderer/src/network/ServerMessageHandler.js';

/** A 0xF748 UpdatePosition: identity orientation (W only), optional placement. */
function updatePosition(guid: number, placement?: number): Uint8Array {
  const flags = 0x10 | 0x20 | 0x40 | (placement !== undefined ? 0x02 : 0);
  const buf = new Uint8Array(4 + 4 + 4 + 4 + 12 + 4 + (placement !== undefined ? 4 : 0) + 8);
  const v = new DataView(buf.buffer);
  let o = 0;
  v.setUint32(o, 0xf748, true); o += 4;
  v.setUint32(o, guid, true); o += 4;
  v.setUint32(o, flags, true); o += 4;
  v.setUint32(o, 0xa9b40019, true); o += 4;
  for (const f of [84, 7.1, 94]) { v.setFloat32(o, f, true); o += 4; }
  v.setFloat32(o, 1, true); o += 4;
  if (placement !== undefined) { v.setUint32(o, placement, true); o += 4; }
  for (const ts of [1, 2, 0, 0]) { v.setUint16(o, ts, true); o += 2; }
  return buf;
}

describe('UpdatePosition placement id', () => {
  it('is read when HasPlacementID is set and is 0 when it is absent; the timestamps after it still line up', () => {
    const got: UpdatePositionData[] = [];
    const h = new ServerMessageHandler();
    h.setHandlers({ onUpdatePosition: (d) => { got.push(d); } });
    h.handleMessage(deserializeMessage(updatePosition(0x80000001, 0x65)));
    h.handleMessage(deserializeMessage(updatePosition(0x80000002)));
    expect(got.map((d) => [d.placementId, d.instanceSequence, d.positionSequence])).toEqual([[0x65, 1, 2], [0, 1, 2]]);
  });
});

describe('ServerObjectManager.setPlacementFrame', () => {
  it('records a placement only on a change, and the placement stays on the object for the parts it poses (the object has no node to re-pose)', async () => {
    const { ServerObjectManager } = await import('../packages/renderer/src/world/ServerObjectManager.js');
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const som = new ServerObjectManager({} as any, {} as any);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const obj = { guid: 1, setupId: 0x02000100, placement: undefined } as any;
    som.setPlacementFrame(obj, 0x65); // CreateObject without a placement is already Resting: nothing to record
    expect(obj.placement).toBeUndefined();
    som.setPlacementFrame(obj, 0);
    expect(obj.placement).toBe(0);
    obj.placement = 0x77; // a marker: a repeat of the same placement must not write again
    som.setPlacementFrame(obj, 0x77);
    expect(obj.placement).toBe(0x77);
    som.setPlacementFrame(obj, 0);
    expect(obj.placement).toBe(0);
  });
});
