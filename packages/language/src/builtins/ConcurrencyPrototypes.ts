export const processPrototype = `
/**
 * @file ProcessPrototype.tc
 * @brief: Provides builtin prototypes for process types, used only by the LSP.
 */

from std.concurrent.primitives import ProcessStatus

prototype for process {
    /** Waits for the process to finish. Use the result only when the status is \`ProcessStatus.Ok\`. A crashed process reports \`Crashed\`. */
    fn await<T>() -> (T, ProcessStatus)
    /** Checks completion without waiting. Returns \`Running\` while the process is active. Use the result only for \`ProcessStatus.Ok\`. */
    fn tryAwait<T>() -> (T, ProcessStatus)
    /** Requests termination with the given exit code. Use \`await()\` to confirm termination. An effective kill reports \`Crashed\`. */
    fn kill(errorCode: uint) -> void
    /** Returns the process identifier. */
    fn pid() -> uint
    /** Returns the saved crash code and optional message without waiting. Returns \`(0, null)\` while running or after success. */
    fn getError() -> (uint, string?)
    /** Registers \`tx\` to receive an exit notification when the process ends. A return value of zero means registration succeeded. */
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
    /** The owner process. Await it after closing the handle to obtain the final value and completion status. */
    p: process<void>
    /** Stops accepting submissions. The owner finishes previously accepted work before returning its final value. */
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
    /** Waits until the channel accepts the value or closes. Returns \`ChannelStatus.Ok\` or \`ChannelStatus.Closed\`. */
    fn send<T>(*value: T) -> ChannelStatus
    /** Waits for a value or channel closure. Use the value only for \`ChannelStatus.Ok\`. A closed, drained channel reports \`Closed\`. */
    fn recv<T>() -> (T, ChannelStatus)
    /** Receives without waiting. Use the value only for \`ChannelStatus.Ok\`. An empty channel reports \`Empty\` if open or \`Closed\` if closed. */
    fn tryRecv<T>() -> (T, ChannelStatus)
    /** Sends without waiting. Returns \`Ok\` on success, \`Full\` if sending would block, or \`Closed\` after closure. */
    fn trySend<T>(*value: T) -> ChannelStatus
    /** Closes the channel for all handles. Receivers can still drain buffered values. Repeated calls have no effect. */
    fn close() -> void
    /** Returns a send-only handle to this channel. */
    fn *getSender<T>() -> sender<T>
    /** Returns a receive-only handle to this channel. */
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
    /** Waits until the channel accepts the value or closes. Returns \`ChannelStatus.Ok\` or \`ChannelStatus.Closed\`. */
    fn send<T>(*value: T) -> ChannelStatus
    /** Sends without waiting. Returns \`Ok\` on success, \`Full\` if sending would block, or \`Closed\` after closure. */
    fn trySend<T>(*value: T) -> ChannelStatus
    /** Closes the channel for all handles. Receivers can still drain buffered values. Repeated calls have no effect. */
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
    /** Waits for a value or channel closure. Use the value only for \`ChannelStatus.Ok\`. A closed, drained channel reports \`Closed\`. */
    fn recv<T>() -> (T, ChannelStatus)
    /** Receives without waiting. Use the value only for \`ChannelStatus.Ok\`. An empty channel reports \`Empty\` if open or \`Closed\` if closed. */
    fn tryRecv<T>() -> (T, ChannelStatus)
    /** Closes the channel for all handles. Receivers can still drain buffered values. Repeated calls have no effect. */
    fn close() -> void
}
`;
