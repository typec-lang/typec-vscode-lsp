import type { IToken } from 'chevrotain';
import { AstUtils, createParser, GrammarAST, isCompositeCstNode, isLeafCstNode, LangiumParser, type AstNode, type CompositeCstNode, type LangiumCoreServices, type ParseResult } from 'langium';
import type { TypeCLexer } from './tc-lexer.js';

/**
 * Nesting levels past which a declaration is dropped as TCE364, counted as the compiler counts
 * them (`TC_PARSE_MAX_DEPTH`, docs/design/parser-limits.md).
 */
export const MAX_NESTING_LEVELS = 3000;

/**
 * The stack, in MB, of the thread the language server runs on: parsing and checking
 * declarations nested to MAX_NESTING_LEVELS needs about 32 MB; Node's default stack (about
 * 1 MB) holds about 80 nested parentheses.
 */
export const SERVER_STACK_MB = 64;

/** Rules that open a nesting level, as the compiler's expression, unary, statement, type and namespace parsers do. */
const LEVEL_RULES = new Set(['Expression', 'UnaryExpression', 'Statement', 'IfStatement', 'DataType', 'NamespaceDecl']);

/** Rules whose loop the compiler enters once more after its last turn, one level deeper. */
const TRAILING_LEVEL_RULES = new Set(['PostfixExpression', 'TypeCheckExpression', 'PostfixType']);

/**
 * The rules from an expression down to a postfix expression, each of which only calls the next
 * one when no operator of its own follows (2.9.1).
 */
const PRECEDENCE_RULES = new Set([
    'Expression', 'AssignmentExpression', 'ConditionalExpression', 'LogicalExpression', 'LogicalAndExpression', 'EqualityExpression',
    'RelationalExpression', 'BitOrExpression', 'BitXorExpression', 'BitAndExpression', 'ShiftExpression', 'AdditiveExpression',
    'MultiplicativeExpression', 'TypeCheckExpression', 'UnaryExpression', 'PostfixExpression'
]);

/** Tokens that are a whole value by themselves, a name or a number, and the rule that reads each. */
const PLAIN_VALUES = new Map([
    ['IDENTIFIER', 'QualifiedReference'], ['DECIMAL_INT_LITERAL', 'IntegerLiteral'], ['HEXADECIMAL_INT_LITERAL', 'IntegerLiteral'],
    ['BINARY_INT_LITERAL', 'IntegerLiteral'], ['OCTAL_INT_LITERAL', 'IntegerLiteral'], ['FLOAT_LITERAL', 'FloatingPointLiteral'],
    ['DOUBLE_LITERAL', 'FloatingPointLiteral']
]);

/** Tokens no expression continues with: after a plain value, the value is the whole expression. */
const ENDS_A_VALUE = new Set([',', ')', ']', '}']);

/** Prefix operators of a unary expression that take one operand and nothing else. */
const PREFIX_OPERATORS = new Set(['-', '!', '~', '+']);

/** Levels the skipped rules would have opened at most: the limit is then met by neither way of parsing. */
const SKIPPED_LEVELS = 4;

/** `precedence`: 0 no precedence rule, 1 one above the unary expression, 2 the unary or postfix expression. */
interface RuleCallFacts { elseIfArm: boolean; opensLevel: boolean; closesWithLevel: boolean; precedence: number }

/** `afterLast`: the level the compiler counts after a loop's last turn, past the last token read. */
class NestingTooDeep extends Error {
    constructor(readonly afterLast: boolean) {
        super();
    }
}

/** The members of Langium's parser that `subrule` uses and its typings keep private. */
interface LangiumParserInternals {
    nodeBuilder: { buildCompositeNode(feature: GrammarAST.AbstractElement): CompositeCstNode };
    wrapper: { currIdx: number; tokVector: IToken[]; wrapSubrule(idx: number, rule: unknown, args: unknown): unknown; LA(k: number): IToken };
    getRule(name: string): unknown;
    construct(): unknown;
    isValidToken(token: IToken): boolean;
    performSubruleAssignment(result: unknown, feature: GrammarAST.AbstractElement, cstNode: CompositeCstNode): void;
}

/** Nodes built by a `+=current` action after the `(` that opens them: `(a, b)` as a tuple. */
const PARENTHESIZED_LISTS = new Set(['TupleExpression', 'TupleType']);

/** Out of stack: V8 reports it as a RangeError, or as a SyntaxError when it happens while compiling a regular expression. */
function isStackOverflow(error: unknown): boolean {
    return (error instanceof RangeError && /call stack/i.test(error.message)) ||
        (error instanceof SyntaxError && /stack overflow/i.test(error.message));
}

/** Parses again without each declaration that nests past the limit, until none does. */
export class TypeCParser extends LangiumParser {
    private levels = 0;
    /** The parse stops (too deep, or out of stack): the rules it leaves build nothing more. */
    private abandoned = false;
    /** What each rule call of the grammar means here, worked out once: the same few hundred calls are asked for every token. */
    private readonly calls = new Map<GrammarAST.AbstractElement, RuleCallFacts>();

    private factsOf(feature: GrammarAST.AbstractElement): RuleCallFacts {
        let facts = this.calls.get(feature);
        if (facts === undefined) {
            const name = GrammarAST.isRuleCall(feature) ? feature.rule.ref?.name ?? '' : '';
            facts = {
                elseIfArm: isElseIfArm(feature), opensLevel: opensLevel(feature), closesWithLevel: closesWithLevel(feature),
                precedence: !PRECEDENCE_RULES.has(name) ? 0 : name === 'UnaryExpression' || name === 'PostfixExpression' ? 2 : 1
            };
            this.calls.set(feature, facts);
        }
        return facts;
    }

    /**
     * The rule to run in place of a precedence rule, when what follows is decided already: a
     * plain value followed by a token that ends it is that value at every level, and a prefix
     * operator on such a value is that unary expression. The levels in between would each call
     * the next and add nothing, at about 1 µs each for every value of a long literal. The tree
     * is the same; the text nodes between are not built.
     */
    private direct(kind: number): unknown {
        if (kind === 0 || this.levels + SKIPPED_LEVELS > MAX_NESTING_LEVELS) return undefined;
        const parser = this as unknown as LangiumParserInternals;
        const first = parser.wrapper.LA(1).tokenType.name;
        const value = PLAIN_VALUES.get(first);
        if (value !== undefined) return ENDS_A_VALUE.has(parser.wrapper.LA(2).tokenType.name) ? parser.getRule(value) : undefined;
        if (kind === 1 && PREFIX_OPERATORS.has(first) && PLAIN_VALUES.has(parser.wrapper.LA(2).tokenType.name) && ENDS_A_VALUE.has(parser.wrapper.LA(3).tokenType.name)) {
            return parser.getRule('UnaryExpression');
        }
        return undefined;
    }

    constructor(services: LangiumCoreServices) {
        super(services);
        const parser = this as unknown as { construct(): unknown };
        const construct = parser.construct.bind(this);
        parser.construct = () => this.abandoned ? undefined : construct();
    }

    private deeper(afterLast = false): void {
        if (++this.levels <= MAX_NESTING_LEVELS) return;
        this.abandoned = true;
        throw new NestingTooDeep(afterLast);
    }

    /**
     * Langium's `subrule`, except that whether the rule read any text is decided from the
     * tokens it consumed: Langium measures the rule's CST node, which walks down to its last
     * leaf and costs time linear in the nesting at every level.
     */
    override subrule(idx: number, rule: Parameters<LangiumParser['subrule']>[1], fragment: boolean, feature: Parameters<LangiumParser['subrule']>[3], args: Parameters<LangiumParser['subrule']>[4]): void {
        if (this.isRecording()) return super.subrule(idx, rule, fragment, feature, args);
        const facts = this.factsOf(feature);
        if (facts.elseIfArm) this.deeper();
        const levels = this.levels;
        if (facts.opensLevel) this.deeper();
        const parser = this as unknown as LangiumParserInternals;
        const cstNode = fragment ? undefined : parser.nodeBuilder.buildCompositeNode(feature);
        const before = parser.wrapper.currIdx;
        let result: unknown;
        try {
            result = parser.wrapper.wrapSubrule(idx, this.direct(facts.precedence) ?? rule, args);
            if (facts.closesWithLevel) this.deeper(true);
        } catch (error) {
            // Near the end of the stack only checks that call nothing are safe.
            if (error instanceof RangeError || error instanceof SyntaxError) this.abandoned = true;
            throw error;
        } finally {
            this.levels = levels;
            if (result === undefined && !fragment) result = parser.construct();
            if (result !== undefined && cstNode && this.readText(before, parser.wrapper.currIdx)) {
                parser.performSubruleAssignment(result, feature, cstNode);
            }
        }
    }

    /** The tokens after `before` up to `last` that have CST leaves span some text. */
    private readText(before: number, last: number): boolean {
        const parser = this as unknown as LangiumParserInternals;
        const tokens = parser.wrapper.tokVector;
        let first = before + 1;
        while (first <= last && !parser.isValidToken(tokens[first])) first++;
        while (last >= first && !parser.isValidToken(tokens[last])) last--;
        return first <= last && tokens[last].startOffset + tokens[last].image.length > tokens[first].startOffset;
    }

    /**
     * Each turn of a loop that extends what is parsed so far (`a + b + c`, `f().g()`, `T[]?`)
     * opens a level until the rule ends, as the compiler's loops do. The `(` read before a
     * tuple's first element belongs to the tuple, not to that element.
     */
    override action($type: string, action: GrammarAST.Action): void {
        super.action($type, action);
        if (this.isRecording()) return;
        if (action.feature && inLoop(action)) this.deeper();
        if (!PARENTHESIZED_LISTS.has($type)) return;
        const tuple = (this as unknown as { nodeBuilder: { current: CompositeCstNode } }).nodeBuilder.current;
        const first = tuple.content[0];
        if (!isCompositeCstNode(first)) return;
        const open = first.content.findIndex(node => isLeafCstNode(node) && node.tokenType.name === '(');
        if (open < 0 || first.content.slice(0, open).some(node => !isLeafCstNode(node))) return;
        tuple.content.unshift(...first.content.splice(0, open + 1));
    }

    override parse<T extends AstNode = AstNode>(input: string, options?: { rule?: string }): ParseResult<T> {
        const lexer = this.lexer as TypeCLexer;
        const tooDeep: number[] = [];
        for (;;) {
            this.levels = 0;
            this.abandoned = false;
            lexer.tooDeep = tooDeep;
            try {
                const result = super.parse<T>(input, options);
                if (result.parserErrors.length > 0) dropUnfinishedMembers(result.value);
                return result;
            } catch (error) {
                if (!(error instanceof NestingTooDeep) && !isStackOverflow(error)) throw error;
                const lookahead = error instanceof NestingTooDeep && error.afterLast ? 0 : 1;
                const offset = (this.wrapper as unknown as { LA(k: number): { startOffset: number } }).LA(lookahead).startOffset;
                const at = Number.isNaN(offset) ? input.length : offset;
                if (tooDeep.includes(at)) throw error;
                tooDeep.push(at);
                (this as unknown as { stack: unknown[] }).stack.length = 0;
                this.unorderedGroups.clear();
            } finally {
                lexer.tooDeep = [];
            }
        }
    }
}

/**
 * A method the parser left without its name or its parameter list, after a token that starts
 * no member of a type body, is no member: the body keeps the methods that were read.
 */
function dropUnfinishedMembers(root: AstNode): void {
    type Header = { names?: string[]; header?: unknown };
    const finished = (header: Header | undefined) => !!header?.header && (header.names?.length ?? 0) > 0;
    for (const node of AstUtils.streamAst(root)) {
        const methods = (node as { methods?: (AstNode & Header & { method?: Header })[] }).methods;
        if (!Array.isArray(methods)) continue;
        let type: 'method' | 'header' | undefined;
        if (node.$type === 'ClassType' || node.$type === 'ImplementationType' || node.$type === 'StructPrototypeDeclaration') type = 'method';
        else if (node.$type === 'InterfaceType') type = 'header';
        if (!type) continue;
        const kept = methods.filter(member => finished(type === 'method' ? member.method : member));
        if (kept.length === methods.length) continue;
        methods.length = 0;
        kept.forEach((member, index) => {
            (member as { $containerIndex?: number }).$containerIndex = index;
            methods.push(member);
        });
    }
}

function opensLevel(feature: GrammarAST.AbstractElement): boolean {
    return GrammarAST.isRuleCall(feature) && LEVEL_RULES.has(feature.rule.ref?.name ?? '');
}

/** The condition of an `else if` arm of an `if` expression: each arm is one level deeper, as the compiler nests them. */
function isElseIfArm(feature: GrammarAST.AbstractElement): boolean {
    return GrammarAST.isAssignment(feature.$container) && feature.$container.feature === 'conditions' && inLoop(feature);
}

function closesWithLevel(feature: GrammarAST.AbstractElement): boolean {
    return GrammarAST.isRuleCall(feature) && TRAILING_LEVEL_RULES.has(feature.rule.ref?.name ?? '');
}

function inLoop(element: GrammarAST.AbstractElement): boolean {
    for (let node: AstNode | undefined = element; node && !GrammarAST.isAbstractParserRule(node); node = node.$container) {
        const cardinality = (node as GrammarAST.AbstractElement).cardinality;
        if (cardinality === '*' || cardinality === '+') return true;
    }
    return false;
}

export function createTypeCParser(services: LangiumCoreServices): LangiumParser {
    const parser = new TypeCParser(services);
    createParser(services.Grammar, parser, services.parser.Lexer.definition);
    parser.finalize();
    return parser;
}
