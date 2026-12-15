/**
 * The perf-lab page tasks below this directory were written when a server object was a three.js mesh (`obj.mesh`). Since C1b-3f-5 a server object is its
 * ObjectRecord (`obj.record`, `record.geometry === true` when it has parts) and has NO node, so a read of `obj.mesh` answers undefined for every real
 * object and a task that skips "objects without a mesh" would silently measure nothing (an empty hide set, an empty mask list, an empty fingerprint).
 *
 * `SERVER_OBJECT_NODE_JS` is a page-source prelude that defines `nodeOf(obj, who)`: the object's mesh when it has one, and a THROW when the object has
 * parts on its record but no mesh, naming the row that cannot run. There is no fallback and no emulated mesh: a row that needs a server object's node
 * has not been ported to the record, and says so. An object without a mesh and without parts (a partless server object) answers null as before.
 * The fake pages of the node-side tests carry a mesh and no record, so they pass through unchanged.
 */
export const SERVER_OBJECT_NODE_JS = `const nodeOf = (o, who) => {
    if (o && !o.mesh && o.record && o.record.geometry === true) {
      throw new Error(who + ': server object ' + (o.guid >>> 0).toString(16) + ' draws from its ObjectRecord and has no mesh node (C1b-3f-5); this perf-lab row reads obj.mesh and has not been ported to the record, so it would measure nothing');
    }
    return o ? (o.mesh || null) : null;
  };`;

/**
 * Page-source guard for a tool that SCANS THE SCENE for `server_<guid>_<name>` roots (the name three-era server objects carried): it throws when the world holds any server object
 * that has parts on its record, because those objects have no scene node and a scan would read zero roots and report a clean world. `who` names the tool in the message.
 */
export function refuseNodeScanJs(who: string): string {
  return `{ const som0 = window.__ac && window.__ac.serverObjectManager;
    if (som0 && som0.getAllObjects) for (const o0 of som0.getAllObjects().values()) if (o0 && o0.record && o0.record.geometry === true) throw new Error(${JSON.stringify(who)} + ': server objects have no scene node (C1b-3f-5), so a scan of the scene for server_ roots would see none; this tool has not been ported to the record'); }`;
}
