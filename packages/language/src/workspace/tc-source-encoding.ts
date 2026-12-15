import { type LangiumDocument, type URI } from "langium";
import { NodeFileSystemProvider } from "langium/node";

/**
 * Source encoding (spec B.1, `lex.invalid-utf8`): a Type-C source file is valid
 * UTF-8 throughout. Files the workspace reads from disk are decoded strictly;
 * a file that fails to decode loads as empty text and the failure is remembered
 * for its URI, so validation reports one error at the start of the file and
 * nothing else. A leading byte-order mark is dropped by the decoder, as editors
 * drop it from the buffers they send, so a file reports the same columns whether
 * it was read here or opened in the editor. (The lexer also reads a leading
 * U+FEFF as a space, for text that reaches it with the mark still in place.)
 *
 * Open editor buffers are decoded by the client and never pass through here.
 */

const strictDecoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false });

/** Decode `bytes` as UTF-8, or return undefined when they are not valid UTF-8. */
export function decodeUtf8Strict(bytes: Uint8Array): string | undefined {
    try {
        return strictDecoder.decode(bytes);
    } catch {
        return undefined;
    }
}

/** Where the first byte sequence that is not UTF-8 starts: line and UTF-16 column of the valid text before it. */
export function invalidUtf8Position(bytes: Uint8Array): { line: number; character: number } {
    let line = 0, character = 0, i = 0;
    while (i < bytes.length) {
        const b = bytes[i];
        const n = b < 0x80 ? 1 : (b & 0xE0) === 0xC0 ? 2 : (b & 0xF0) === 0xE0 ? 3 : (b & 0xF8) === 0xF0 ? 4 : 0;
        if (n === 0 || i + n > bytes.length) break;
        let continues = true;
        for (let k = 1; k < n; k++) if ((bytes[i + k] & 0xC0) !== 0x80) continues = false;
        if (!continues) break;
        if (b === 0x0A) { line++; character = 0; } else character += n === 4 ? 2 : 1;
        i += n;
    }
    return { line, character };
}

/** Whether `uri` names a Type-C source file, the only files the strict rule covers. */
export function isTypeCSourceUri(uri: URI): boolean {
    return uri.path.endsWith('.tc');
}

/**
 * The source files of one set of shared services that failed to decode, keyed by
 * URI string. Each entry keeps the text the document was given, so a document
 * whose text later comes from elsewhere (an open editor buffer) is not reported.
 */
export class SourceDecodeFailures {
    private readonly failures = new Map<string, { text: string; position: { line: number; character: number } }>();

    /** Record the outcome of decoding the file at `uri`; returns the text to load. */
    record(uri: URI, decoded: string | undefined, bytes?: Uint8Array): string {
        const key = uri.toString();
        if (decoded === undefined) {
            this.failures.set(key, { text: '', position: bytes ? invalidUtf8Position(bytes) : { line: 0, character: 0 } });
            return '';
        }
        this.failures.delete(key);
        return decoded;
    }

    /** Whether `document` holds the text of a file that failed to decode. */
    isInvalid(document: LangiumDocument): boolean {
        const failure = this.failures.get(document.uri.toString());
        return failure !== undefined && document.textDocument.getText() === failure.text;
    }

    /** Where the invalid bytes of such a document start. */
    positionOf(document: LangiumDocument): { line: number; character: number } {
        return this.failures.get(document.uri.toString())?.position ?? { line: 0, character: 0 };
    }
}

const failuresByServices = new WeakMap<object, SourceDecodeFailures>();

/** The decode-failure record shared by the provider, workspace manager and validator of one shared-services instance. */
export function sourceDecodeFailures(sharedServices: object): SourceDecodeFailures {
    let failures = failuresByServices.get(sharedServices);
    if (!failures) {
        failures = new SourceDecodeFailures();
        failuresByServices.set(sharedServices, failures);
    }
    return failures;
}

/** Node file system provider that decodes `.tc` files strictly as UTF-8. */
export class TCNodeFileSystemProvider extends NodeFileSystemProvider {
    constructor(private readonly failures: SourceDecodeFailures) {
        super();
    }

    override async readFile(uri: URI): Promise<string> {
        if (!isTypeCSourceUri(uri)) return super.readFile(uri);
        const bytes = await this.readBinary(uri);
        return this.failures.record(uri, decodeUtf8Strict(bytes), bytes);
    }

    override readFileSync(uri: URI): string {
        if (!isTypeCSourceUri(uri)) return super.readFileSync(uri);
        const bytes = this.readBinarySync(uri);
        return this.failures.record(uri, decodeUtf8Strict(bytes), bytes);
    }
}

/** Drop-in replacement for Langium's `NodeFileSystem` module context. */
export const TypeCNodeFileSystem = {
    fileSystemProvider: (services: object) => new TCNodeFileSystemProvider(sourceDecodeFailures(services)),
};
