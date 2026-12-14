/**
 * The three-based half of the nametag text helpers, kept ONLY for the pin and Nav waypoint labels (dreamweave/pins/PinBeamOverlay.ts, dreamweave/nav/NavWaypointOverlay.ts), which
 * still build three sprites. Nametags themselves (scene/Nametags.ts) no longer touch three: they write the marker record. C6-pn moves those two overlays to the record and deletes this file.
 */
import * as THREE from 'three';

/** Draws a line of text as a texture, or null when it can't be drawn. */
export type NametagTextureFactory = (text: string, css: string) => { texture: THREE.Texture; width: number; height: number } | null;

/** A canvas of nametag text as a sprite texture, mipmapped far away. */
export function nametagTextureFromCanvas(canvas: HTMLCanvasElement): { texture: THREE.Texture; width: number; height: number } {
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.magFilter = THREE.LinearFilter;
  texture.minFilter = THREE.LinearMipmapLinearFilter;
  // The world camera carries a mirror on X (scene/WorldMirror.ts mirrorCameraX), so a camera-facing sprite
  // reads backwards; the texture is flipped once to cancel it (the first live look showed every tag backwards).
  texture.repeat.x = -1;
  texture.offset.x = 1;
  return { texture, width: canvas.width, height: canvas.height };
}
