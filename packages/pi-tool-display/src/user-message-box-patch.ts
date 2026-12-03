export type UserMessageRenderFn = (width: number) => readonly string[];
export type UserMessageInvalidateFn = () => void;

const USER_MESSAGE_PATCH_OWNER = {};

export interface PatchableUserMessagePrototype {
  render: UserMessageRenderFn;
  invalidate?: UserMessageInvalidateFn;
  __piUserMessageOriginalRender?: UserMessageRenderFn;
  __piUserMessageOriginalInvalidate?: UserMessageInvalidateFn;
  __piUserMessageNativePatched?: boolean;
  __piUserMessagePatchVersion?: number;
  __piUserMessagePatchOwner?: object;
}

function restoreOriginalInvalidate(prototype: PatchableUserMessagePrototype): void {
  const originalInvalidate = prototype.__piUserMessageOriginalInvalidate;
  if (typeof originalInvalidate === "function") {
    prototype.invalidate = originalInvalidate;
  }
}

export function unregisterUserMessageRenderPrototypePatch(
  prototype: PatchableUserMessagePrototype,
): void {
  const originalRender = prototype.__piUserMessageOriginalRender;
  if (typeof originalRender === "function") {
    prototype.render = originalRender;
  }
  restoreOriginalInvalidate(prototype);

  delete prototype.__piUserMessageOriginalRender;
  delete prototype.__piUserMessageOriginalInvalidate;
  delete prototype.__piUserMessageNativePatched;
  delete prototype.__piUserMessagePatchVersion;
  delete prototype.__piUserMessagePatchOwner;
}

export function patchUserMessageRenderPrototype(
  prototype: PatchableUserMessagePrototype,
  patchVersion: number,
  buildRender: (originalRender: UserMessageRenderFn) => UserMessageRenderFn,
  buildInvalidate?: (originalInvalidate: UserMessageInvalidateFn) => UserMessageInvalidateFn,
): void {
  if (typeof prototype.render !== "function") {
    return;
  }

  const previousOriginalRender = prototype.__piUserMessageOriginalRender;
  const hasPreviousPatch = typeof previousOriginalRender === "function"
    && previousOriginalRender !== prototype.render;
  const isCurrentPatch = prototype.__piUserMessagePatchOwner === USER_MESSAGE_PATCH_OWNER;
  let restoredStalePatch = false;

  if (hasPreviousPatch && !isCurrentPatch) {
    prototype.render = previousOriginalRender;
    restoreOriginalInvalidate(prototype);
    delete prototype.__piUserMessageNativePatched;
    delete prototype.__piUserMessagePatchVersion;
    delete prototype.__piUserMessagePatchOwner;
    restoredStalePatch = true;
  }

  if (
    !restoredStalePatch
    && prototype.__piUserMessageNativePatched
    && prototype.__piUserMessagePatchVersion === patchVersion
    && typeof prototype.__piUserMessageOriginalRender === "function"
  ) {
    return;
  }

  if (!prototype.__piUserMessageOriginalRender) {
    prototype.__piUserMessageOriginalRender = prototype.render;
  }

  const originalRender = prototype.__piUserMessageOriginalRender;
  if (!originalRender) {
    return;
  }

  prototype.render = buildRender(originalRender);

  // Stock Pi inherits invalidate from Container, so this may add an own property to the prototype.
  const originalInvalidate = prototype.__piUserMessageOriginalInvalidate ?? prototype.invalidate;
  if (buildInvalidate && typeof originalInvalidate === "function") {
    prototype.__piUserMessageOriginalInvalidate = originalInvalidate;
    prototype.invalidate = buildInvalidate(originalInvalidate);
  }

  prototype.__piUserMessageNativePatched = true;
  prototype.__piUserMessagePatchVersion = patchVersion;
  prototype.__piUserMessagePatchOwner = USER_MESSAGE_PATCH_OWNER;
}
