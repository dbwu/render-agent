import type { AssetRef } from '../assets/contract.js';
export interface Delivery {
  publish(
    deliveryId: string,
    video: AssetRef,
    manifest: AssetRef,
  ): Promise<void>;
  acknowledge(deliveryId: string, receipt: string): Promise<void>;
}
