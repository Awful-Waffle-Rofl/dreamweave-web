/**
 * DreamWeave fork, auto-play planning worker: the entry. All the logic is in plannerCore.ts (startPlannerWorker), which the
 * tests drive with a fake scope.
 */
import { startPlannerWorker, type PlannerScope } from './plannerCore.js';

startPlannerWorker(self as unknown as PlannerScope);
