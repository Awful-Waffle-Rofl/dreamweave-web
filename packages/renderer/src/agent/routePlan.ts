/** Auto Play P3 NS1: the walker planner's route as plain data (types only; see navCost.ts for the leg costs). */
import type { NavPoint, NavStep } from './navPlanner.js';
import type { JumpSpec } from './jumpPlan.js';

export interface PlanLeg { kind: 'walk'|'door'|'jump'|'drop'|'leap'; from: NavPoint; to: NavPoint;
  path?: NavStep[]; jump?: JumpSpec; doorGuid?: number; costS: number; missRisk?: number; damage?: number; verified: boolean }
export interface RoutePlan { epoch: number; target: { guid?: number; x: number; y: number; z?: number }; legs: PlanLeg[]; totalS: number; doneIdx: number }
