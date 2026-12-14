/** userData: the Placement the wielded mesh was built with (for a re-attach: streamed files, an ObjDesc; the held copy's record carries it too). */
export const WIELDED_PLACEMENT_KEY = 'acWieldedPlacement';
/** The name prefix of a held copy's node (`wielded_<ParentLocation>`). */
export const WIELDED_PREFIX = 'wielded_';
/** userData: the held item's Setup id and its own ObjScale, stamped when the copy is built; the copy's record is composed from them (HeldRecords `heldCopyInfo`). */
export const WIELDED_SETUP_KEY = 'acWieldedSetup';
export const WIELDED_SCALE_KEY = 'acWieldedScale';
/** userData: the held item's own PhysicsDesc Translucency (set_description's translucencyOriginal), stamped when the copy is built; the wield step files it into the copy's record (`fileHeldCopy`), which does not exist yet at build. */
export const WIELDED_TRANSLUCENCY_KEY = 'acWieldedTranslucency';
