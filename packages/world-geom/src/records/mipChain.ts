/**
 * The mip chain record: whether this frame's object, building and env-cell textures sample their WHOLE stored mip chain (true) or retail's 4 levels (false).
 * The host's mip-chain hook (dreamweave/acgl2/mipChainHost.ts) WRITES it once per frame from the `aniso` effect (Low and up); acgl2's frame input
 * (dreamweave/acgl2/frameInput.ts) READS it into `FrameInput.fullMipChain`. false = Classic = retail's 4 levels (ImgTex::CreateD3DTexture @ 0053edb0).
 *
 * Imports nothing: tools/check-acgl2-boundary.ts and tests/verify-world-geom-records-three-free.ts keep three out of this directory. No allocation after construction.
 */
export interface MipChainRecord {
  /** true while the `aniso` effect is in force: the sampler may read every level the chain stores. */
  full: boolean;
}

export function createMipChainRecord(): MipChainRecord { return { full: false }; }

/** The shared record the mip-chain hook writes and acgl2's frame input reads. */
export const mipChainRecord: MipChainRecord = createMipChainRecord();
