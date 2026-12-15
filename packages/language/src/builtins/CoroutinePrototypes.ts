export const coroutinePrototype = `
/**
 * @file CoroutinePrototypes.tc
 * @brief: Provides builtin prototypes for coroutines, used only by the LSP.
 */
prototype for coro {
    /**
     * @brief: State that indicates whether the coroutine is alive, i.e Can be called
     */
    alive: bool
}
`;