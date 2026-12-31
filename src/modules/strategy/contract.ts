import type { ShotRequirement } from '../planner/contract.js';
export interface GenerationPlan {
  shot_id: string;
  model: string;
  prompt: string;
  duration_seconds: number;
}
export interface Strategy {
  prepare(shot: ShotRequirement): Promise<GenerationPlan>;
}
