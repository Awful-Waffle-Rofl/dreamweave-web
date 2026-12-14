/**
 * The world matrix of one landscape scenery placement (the old three renderer's `SceneryInstancer.placementMatrix`, three-free): world = T(block + (x, z, y)) * R(quat) * S(scale),
 * column-major into `out` (16 numbers, Y-up). The orientation is the retail frame quaternion (`SceneryPlacement.quat`: ObjectDesc::GetObjFrame @ 005a5d50 / ObjAlign @ 005a5e50 ->
 * Frame::set_heading) when the placement carries one, else heading about Y composed in front of the BaseLoc orientation; AC Z-up -> Y-up swaps y and z (and negates x, z, y of the quaternion).
 */
export interface ScenerySource {
  x: number;
  y: number;
  z: number;
  scale: number;
  heading: number;
  quat?: { w: number; x: number; y: number; z: number };
  desc: { baseLoc: { orientation: { w: number; x: number; y: number; z: number } } };
}

/**
 * The pose of one placement in the scene (Y-up): position (block + (x, z, y)), unit quaternion, uniform scale, into `out[0..7]` as [px, py, pz, qx, qy, qz, qw, scale].
 * `sceneryPlacementMatrix` composes exactly this, so an anchor placed from the pose and an instance placed from the matrix agree.
 */
export function sceneryPlacementPose(out: { [i: number]: number }, p: ScenerySource, ox: number, oz: number): void {
  let x: number, y: number, z: number, w: number;
  if (p.quat) { x = -p.quat.x; y = -p.quat.z; z = -p.quat.y; w = p.quat.w; }
  else {
    const b = p.desc.baseLoc.orientation;
    const bx = -b.x, by = -b.z, bz = -b.y, bw = b.w;
    const h = (p.heading * Math.PI / 180) / 2;
    const hs = Math.sin(h), hc = Math.cos(h);
    // heading quaternion (0, hs, 0, hc) * base
    x = hc * bx + hs * bz; y = hc * by + hs * bw; z = hc * bz - hs * bx; w = hc * bw - hs * by;
  }
  out[0] = ox + p.x; out[1] = p.z; out[2] = oz + p.y;
  out[3] = x; out[4] = y; out[5] = z; out[6] = w;
  out[7] = p.scale;
}

const poseScratch = new Float64Array(8);

export function sceneryPlacementMatrix(out: { [i: number]: number }, p: ScenerySource, ox: number, oz: number): void {
  const q = poseScratch;
  sceneryPlacementPose(q, p, ox, oz);
  const x = q[3], y = q[4], z = q[5], w = q[6], s = q[7];
  const x2 = x + x, y2 = y + y, z2 = z + z;
  const xx = x * x2, xy = x * y2, xz = x * z2, yy = y * y2, yz = y * z2, zz = z * z2, wx = w * x2, wy = w * y2, wz = w * z2;
  out[0] = (1 - (yy + zz)) * s; out[1] = (xy + wz) * s; out[2] = (xz - wy) * s; out[3] = 0;
  out[4] = (xy - wz) * s; out[5] = (1 - (xx + zz)) * s; out[6] = (yz + wx) * s; out[7] = 0;
  out[8] = (xz + wy) * s; out[9] = (yz - wx) * s; out[10] = (1 - (xx + yy)) * s; out[11] = 0;
  out[12] = q[0]; out[13] = q[1]; out[14] = q[2]; out[15] = 1;
}
