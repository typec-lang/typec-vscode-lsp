import { createToken, type TokenType, type TokenVocabulary } from 'chevrotain';
import { DefaultTokenBuilder, GrammarAST, type TokenBuilderOptions } from 'langium';

export class TypeCTokenBuilder extends DefaultTokenBuilder {
    readonly stmtEndTokenType: TokenType;
    /**
     * `:=` is one token that no rule reads: the parser reports it as invalid source
     * (2.9.24.1) at its first character, as the compiler does, instead of at a `:`.
     */
    readonly colonEqualsTokenType: TokenType;

    constructor() {
        super();
        this.stmtEndTokenType = createToken({
            name: 'STMT_END',
            pattern: () => null, // Never matches during lexing
            line_breaks: false,
        });
        this.colonEqualsTokenType = createToken({ name: ':=', pattern: ':=' });
    }

    override buildTokens(grammar: GrammarAST.Grammar, options?: TokenBuilderOptions): TokenVocabulary {
        const tokens = super.buildTokens(grammar, options) as TokenType[];
        const colon = tokens.findIndex(token => token.name === ':');
        tokens.splice(colon < 0 ? 0 : colon, 0, this.colonEqualsTokenType);
        return tokens;
    }

    protected override buildTerminalToken(terminal: GrammarAST.TerminalRule): TokenType {
        if (terminal.name === 'STMT_END') {
            return this.stmtEndTokenType;
        }
        if (terminal.name === 'OBSOLETE_MODIFIER') {
            return createToken({ name: terminal.name, pattern: () => null, line_breaks: false });
        }
        return super.buildTerminalToken(terminal);
    }
}
