/** three-free vec3 / quat / mat4 / box3 / sphere math: write-into-`out`, allocation-free, matching three r186. See types.ts for layouts. */
export * as vec3 from './vec3.js';
export * as quat from './quat.js';
export * as mat4 from './mat4.js';
export * as box3 from './box3.js';
export * as sphere from './sphere.js';
export type { In, Out } from './types.js';
export type { EulerOrder } from './quat.js';
export { Vec3, Quat } from './vec3obj.js';
export { Mat4 } from './mat4obj.js';
