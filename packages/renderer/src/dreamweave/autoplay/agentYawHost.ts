/**
 * DreamWeave fork, auto-play: the agent host's two heading entry points over the camera controller, in one place so the
 * page (main.ts) and the tests wire them the same way.
 *
 * - setYaw: the heading is assigned outright (a turn, a snap, a stock walk). Any steer target is dropped first, so a target
 *   the agent set a moment ago never pulls the body back off the heading just given.
 * - steerYaw: the wanted heading and the rate to turn at, for CameraController.update to turn toward on every frame
 *   (null: drop it). The camera is put back behind the body, as setYaw always did.
 */
import type { AgentHost } from '../../agent/AgentApi.ts';
import type { CameraController } from '../../scene/CameraController.js';

export type YawCamera = Pick<CameraController, 'clearYawSteer' | 'steerYawToward'> & Pick<CameraController, 'playerYaw' | 'cameraYawOffset'>;

export function agentYawHost(camera: YawCamera): Pick<AgentHost, 'setYaw'> & Required<Pick<AgentHost, 'steerYaw'>> {
  return {
    setYaw: (yaw) => { camera.clearYawSteer(); camera.playerYaw = yaw; camera.cameraYawOffset = 0; },
    steerYaw: (yaw, rateRadS = 0) => {
      if (yaw === null) { camera.clearYawSteer(); return; }
      camera.steerYawToward(yaw, rateRadS);
      camera.cameraYawOffset = 0;
    },
  };
}
