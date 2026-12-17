export const coroutinePrototype = `
/**
 * @file CoroutinePrototypes.tc
 * @brief: Provides builtin prototypes for coroutines, used only by the LSP.
 */
prototype for coro {
    /** Returns true while the coroutine can still be resumed. */
    alive: bool
}
`;
