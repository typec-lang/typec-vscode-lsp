import { type LangiumDocument, type ValidationOptions } from "langium";
import { TypeCDocumentValidator } from "./tc-document-validator.js";
import { CancellationToken } from "vscode-jsonrpc";
import type { LangiumServices } from "langium/lsp";
import type { Diagnostic } from "vscode-languageserver-types";
import { ErrorCode } from "../codes/errors.js";
import { sourceDecodeFailures, type SourceDecodeFailures } from "../workspace/tc-source-encoding.js";

/**
 * Document validator, on top of the bare-member one, that reports `lex.invalid-utf8` for a source file that
 * failed strict UTF-8 decoding when read from disk. Such a document is loaded as
 * empty text; it gets exactly one error, where the invalid bytes start, and no
 * lexing, parsing, linking or AST diagnostics. Every other document validates as usual.
 */
export class TypeCSourceEncodingValidator extends TypeCDocumentValidator {
    private readonly decodeFailures: SourceDecodeFailures;

    constructor(services: LangiumServices) {
        super(services);
        this.decodeFailures = sourceDecodeFailures(services.shared);
    }

    override async validateDocument(document: LangiumDocument, options: ValidationOptions = {}, cancelToken = CancellationToken.None): Promise<Diagnostic[]> {
        if (this.decodeFailures.isInvalid(document)) {
            const at = this.decodeFailures.positionOf(document);
            return [{
                severity: 1,
                range: { start: at, end: at },
                message: 'Source file is not valid UTF-8: every byte of a Type-C source file, including comments and strings, must be valid UTF-8.',
                code: ErrorCode.TC_INVALID_UTF8,
                data: { code: ErrorCode.TC_INVALID_UTF8 },
                source: this.getSource(),
            }];
        }
        return super.validateDocument(document, options, cancelToken);
    }
}
