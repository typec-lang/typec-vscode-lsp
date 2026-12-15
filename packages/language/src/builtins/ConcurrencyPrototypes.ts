export const processPrototype = `
/**
 * @file ProcessPrototype.tc
 * @brief: Provides builtin prototypes for process types, used only by the LSP.
 */

from std.concurrent.primitives import ProcessStatus

prototype for process {
    fn await<T>() -> (T, ProcessStatus)
    fn tryAwait<T>() -> (T, ProcessStatus)
    fn kill(errorCode: uint) -> void
    fn pid() -> uint
    fn getError() -> (uint, string?)
    fn notify(tx: channel<uint>) -> uint
}
`;

export const sharedPrototype = `
/**
 * @file SharedPrototype.tc
 * @brief: Provides builtin prototypes for shared handles, used only by the LSP.
 * \`p\` is the owner process; its type is \`process<T>\` for a \`shared<T>\`.
 */

prototype for shared {
    p: process<void>
    fn close() -> void
}
`;

export const channelPrototype = `
/**
 * @file ChannelPrototype.tc
 * @brief: Provides builtin prototypes for channel types, used only by the LSP.
 */

from std.concurrent.primitives import ChannelStatus

prototype for channel {
    fn send<T>(*value: T) -> ChannelStatus
    fn recv<T>() -> (T, ChannelStatus)
    fn tryRecv<T>() -> (T, ChannelStatus)
    fn trySend<T>(*value: T) -> ChannelStatus
    fn close() -> void
    fn *getSender<T>() -> sender<T>
    fn *getReceiver<T>() -> receiver<T>
}
`;

export const senderPrototype = `
/**
 * @file SenderPrototype.tc
 * @brief: Provides builtin prototypes for sender types, used only by the LSP.
 */

from std.concurrent.primitives import ChannelStatus

prototype for sender {
    fn send<T>(*value: T) -> ChannelStatus
    fn trySend<T>(*value: T) -> ChannelStatus
    fn close() -> void
}
`;

export const receiverPrototype = `
/**
 * @file ReceiverPrototype.tc
 * @brief: Provides builtin prototypes for receiver types, used only by the LSP.
 */

from std.concurrent.primitives import ChannelStatus

prototype for receiver {
    fn recv<T>() -> (T, ChannelStatus)
    fn tryRecv<T>() -> (T, ChannelStatus)
    fn close() -> void
}
`;
