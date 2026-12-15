import { arrayPrototype } from "./ArrayPrototypes.js";
import { stringPrototype } from "./StringPrototypes.js";
import { coroutinePrototype } from "./CoroutinePrototypes.js";
import { processPrototype, channelPrototype, senderPrototype, receiverPrototype, sharedPrototype } from "./ConcurrencyPrototypes.js";
import { iterators } from "./Iterators.js"

export const LibraryScheme = "tcd";
export const ArrayPrototypeBuiltin = `${LibraryScheme}:/ArrayPrototypes.tc`;
export const CoroutinePrototypeBuiltin = `${LibraryScheme}:/CoroutinePrototypes.tc`;
export const StringPrototypeBuiltin = `${LibraryScheme}:/StringPrototypes.tc`;
export const ProcessPrototypeBuiltin = `${LibraryScheme}:/ProcessPrototype.tc`;
export const ChannelPrototypeBuiltin = `${LibraryScheme}:/ChannelPrototype.tc`;
export const SenderPrototypeBuiltin = `${LibraryScheme}:/SenderPrototype.tc`;
export const ReceiverPrototypeBuiltin = `${LibraryScheme}:/ReceiverPrototype.tc`;
export const SharedPrototypeBuiltin = `${LibraryScheme}:/SharedPrototype.tc`;
export const ConcurrencyTypesBuiltin = `${LibraryScheme}:/ConcurrencyTypes.tc`;

export const IteratorBuiltin = `${LibraryScheme}:/Iterators.tc`

export const builtins = {
    [ArrayPrototypeBuiltin]: `${arrayPrototype}`,
    [CoroutinePrototypeBuiltin]: `${coroutinePrototype}`,
    [StringPrototypeBuiltin]: `${stringPrototype}`,
    [ProcessPrototypeBuiltin]: `${processPrototype}`,
    [ChannelPrototypeBuiltin]: `${channelPrototype}`,
    [SenderPrototypeBuiltin]: `${senderPrototype}`,
    [ReceiverPrototypeBuiltin]: `${receiverPrototype}`,
    [SharedPrototypeBuiltin]: `${sharedPrototype}`,
    [IteratorBuiltin]: `${iterators}`
}