import type { AssetRef } from '../assets/contract.js';
export interface Segment {
  source: AssetRef;
  startFrame: number;
  endFrameExclusive: number;
}
export interface Composer {
  compose(segments: readonly Segment[]): Promise<AssetRef>;
}
