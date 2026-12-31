import type { Submission } from '../task/input.js';
import type { RenderPlan } from './plan.js';
export interface ShotRequirement {
  id: string;
  prompt: string;
  duration_seconds?: number;
}
export interface Planner {
  plan(input: Submission): Promise<RenderPlan>;
}
