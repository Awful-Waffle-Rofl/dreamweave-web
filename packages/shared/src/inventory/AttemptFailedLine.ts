/**
 * The named half of ACCWeenieObject::ServerSaysAttemptFailed @ 0058eae0 (the
 * account of the whole message is in InventoryRequest.ts). Apart from that
 * file so the bridge, which needs only its tables, does not reach the object
 * name helpers and the material table behind them.
 */

import {
  ATTEMPT_FAILED_VERB, attemptFailedSuffix,
  type AttemptFailedNameType, type AttemptFailedObject, type InventoryRequest,
} from './InventoryRequest.js';
import { getAppropriateName, getPluralName } from './objectName.js';

/** GetObjectNameWide(this, nameType, 0) as ServerSaysAttemptFailed calls it. */
export function attemptFailedObjectName(obj: AttemptFailedObject, nameType: AttemptFailedNameType): string {
  return nameType === 'plural'
    ? getPluralName(obj.name, obj.pluralName, obj.materialType)
    : getAppropriateName(obj.name, obj.pluralName, obj.stackSize, obj.materialType);
}

/** The verb line for a pending request, or '' when the request has no arm (None / ShopEvent). */
export function attemptFailedVerbLine(request: InventoryRequest, obj: AttemptFailedObject): string {
  const verb = ATTEMPT_FAILED_VERB[request];
  return verb ? verb.template.replace('%s', attemptFailedObjectName(obj, verb.nameType)) : '';
}

/**
 * The whole 0x1a string ServerSaysAttemptFailed sends for (pending request, code, object):
 * verb line + suffix. '' means retail sent an empty line, i.e. nothing visible.
 */
export function attemptFailedText(request: InventoryRequest, code: number, obj: AttemptFailedObject): string {
  return attemptFailedVerbLine(request, obj) + attemptFailedSuffix(code);
}
