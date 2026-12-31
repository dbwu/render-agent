import type { H3Request } from '../gateway/contract.js';

// M5 supplies decoded source frame offsets, independent of the planned timeline.
export interface CutList {
  plan_ref: string;
  revision: number;
  seq: number;
  status: string;
  shots: {
    shot_id: string;
    planned_range: number[] | null;
    selected: {
      attempt_id: string;
      attempt_no: number;
      asset: { sha256: string } | null;
      source_range: [number, number] | null;
      prompt: string;
      model_config: Omit<H3Request, 'content'>;
    } | null;
  }[];
}
