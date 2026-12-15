import { type BaseParser, type IProduction, type OptionalProductionType, type Rule, Alternation, Alternative, EOF, NonTerminal, Option, Repetition, Terminal } from 'chevrotain';
import { LLStarLookaheadStrategy } from 'chevrotain-allstar';
import type { IOrAlt, IToken } from 'chevrotain';
import { startsExpressionStatement } from './tc-lexer.js';
import { canFollowTypeArguments, isMethodNameWord, isNameToken, isValueTypeArguments, matchTypeArguments } from './tc-type-arguments.js';

/** Langium appends this to the names of the parser rules it registers. */
const RULE_SUFFIX = '​';

/** The statement form each of these leading tokens begins (2.10.1). */
const STATEMENT_FORMS: Record<string, string> = {
    'let': 'VariableDeclarationStatement',
    'do': 'DoWhileStatement',
    '{': 'BlockStatement',
};

/**
 * The statement form these leading tokens begin when the adaptive prediction finds no
 * alternative: it gives none for some long conditions (`if t[i][j] == 0 {`), and the
 * statement form comes first in the grammar (2.10.1).
 */
const LEADING_FORMS: Record<string, string> = {
    'if': 'IfStatement',
    'match': 'MatchStatement',
    'select': 'SelectStatement',
};

/** How a decision that can begin with `<` treats it. */
type TypeArgumentDecision =
    | 'type'      // a type reference: `<` always opens type arguments
    | 'value'     // a name in an expression: type arguments by lookahead
    | 'postfix'   // after a member name in an expression: type arguments by lookahead
    | 'member';   // a member used as a value: type arguments by lookahead, when no call follows them

/** Tokens before a type after which `variant {` is a variant type and no name followed by a block. */
const BEFORE_VARIANT_TYPE: ReadonlySet<string> = new Set(['=', ':', '<', ',', '|', '&', '(']);

/**
 * The parser's lookahead, with the choice between type arguments and the comparison `<`
 * made by the rule of B.3 (see tc-type-arguments.ts) instead of by the adaptive
 * prediction, which would accept any reading that happens to parse.
 */
export class TypeCLookaheadStrategy extends LLStarLookaheadStrategy {
    /** A statement starting with `let`, `do` or `{` takes its form from the lexer's mark on that token. */
    override buildLookaheadForAlternation(options: {
        prodOccurrence: number;
        rule: Rule;
        maxLookahead: number;
        hasPredicates: boolean;
        dynamicTokensEnabled: boolean;
    }): (this: BaseParser, orAlts?: IOrAlt<unknown>[]) => number | undefined {
        const base = super.buildLookaheadForAlternation(options);
        const headers = functionHeaders(options.rule, options.prodOccurrence);
        if (headers !== undefined) {
            const { typeHeader, parameterHeader } = headers;
            return function (this: BaseParser, orAlts?: IOrAlt<unknown>[]): number | undefined {
                if (this.LA(1).image !== '(') return base.call(this, orAlts);
                return hasParameterSyntax(offset => this.LA(offset)) ? parameterHeader : typeHeader;
            };
        }
        const variantType = variantTypeAlternative(options.rule, options.prodOccurrence);
        if (variantType !== undefined) {
            // `variant {` where a type is written is a variant type whatever its braces hold,
            // so a malformed body is reported inside them.
            return function (this: BaseParser, orAlts?: IOrAlt<unknown>[]): number | undefined {
                const word = this.LA(1);
                const brace = this.LA(2);
                if (word.image === 'variant' && word.tokenType !== EOF && !isMethodNameWord(word) &&
                    brace.image === '{' && brace.startLine === word.endLine && BEFORE_VARIANT_TYPE.has(this.LA(0).image)) {
                    return variantType;
                }
                return base.call(this, orAlts);
            };
        }
        const forms = statementForms(options.rule, options.prodOccurrence);
        if (forms === undefined) return base;
        const { byToken, leading, expression } = forms;
        return function (this: BaseParser, orAlts?: IOrAlt<unknown>[]): number | undefined {
            const next = this.LA(1);
            const form = byToken.get(next.image);
            if (form === undefined || next.tokenType === EOF) return base.call(this, orAlts) ?? leading.get(next.image);
            return startsExpressionStatement(next) ? expression : form;
        };
    }

    override buildLookaheadForOptional(options: {
        prodOccurrence: number;
        prodType: OptionalProductionType;
        rule: Rule;
        maxLookahead: number;
        dynamicTokensEnabled: boolean;
    }): (this: BaseParser) => boolean {
        const base = super.buildLookaheadForOptional(options);
        if (ruleName(options.rule) === 'MethodNames' && options.prodType === 'Option') {
            // Only the leading star is ambiguous. A second star after a name always marks flow.
            const first = findProduction(options.rule.definition, Option, options.prodOccurrence)?.definition[0];
            if (first instanceof Terminal && first.terminalType.name === '*') {
                return function (this: BaseParser): boolean {
                    if (this.LA(1).image !== '*') return false;
                    const next = this.LA(2).image;
                    const callOp = next === '(' && this.LA(3).image === ')' && this.LA(4).image === '(';
                    const generic = next === '<' && isNameToken(this.LA(3));
                    const alias = next === '|' && this.LA(3).tokenType !== EOF && this.LA(3).image !== '(';
                    return (!generic && next !== '(' && !alias) || callOp;
                };
            }
        }
        if (ruleName(options.rule) === 'ConstPrefixType' && options.prodType === 'Option') {
            // `-> const { … }`: a `{` after a bare `const` opens the body unless a struct type follows.
            return function (this: BaseParser): boolean {
                const next = this.LA(1);
                if (next.tokenType !== EOF && (next.startLine ?? 0) > (this.LA(0).endLine ?? 0)) return false;
                if (next.image !== '{') return base.call(this);
                let offset = 2;
                while (this.LA(offset).image === '' && this.LA(offset).tokenType !== EOF) offset++;
                const first = this.LA(offset);
                return first.image === '@' || first.image === '}' || (isNameToken(first) && this.LA(offset + 1).image === ':');
            };
        }
        if (ruleName(options.rule) === 'IfExpression' || ruleName(options.rule) === 'IfStatement') {
            // `else if` continues the arms and a lone `else` takes the last branch; an `else`
            // after a nested `if` belongs to the nearest `if`.
            const elseIf = options.prodType === 'Repetition';
            return function (this: BaseParser): boolean {
                return this.LA(1).image === 'else' && (!elseIf || this.LA(2).image === 'if');
            };
        }
        if (ruleName(options.rule) === 'ShiftExpression' && options.prodType === 'Repetition') {
            // `>>` is two `>` tokens (they also close nested type arguments): a single `>`
            // after an operand is the ordering operator of the level above (2.9.1). A split
            // `> >` still reads as the shift, which syntax.split-operator reports.
            return function (this: BaseParser): boolean {
                const next = this.LA(1);
                return next.image === '<<' || (next.image === '>' && this.LA(2).image === '>');
            };
        }
        const decision = typeArgumentDecision(options.rule, options.prodType, options.prodOccurrence);
        if (decision === undefined) return base;
        return function (this: BaseParser): boolean {
            const next = this.LA(1);
            if (next.image !== '<' || next.tokenType === EOF) return base.call(this);
            if (decision === 'type') {
                // In an operator constraint, `(T < T) -> bool`, a `<` after an operand
                // type opens type arguments only when they close.
                if (!inOperatorConstraint(this)) return true;
                return matchTypeArguments(offset => tokenOrUndefined(this.LA(offset + 1))) !== undefined;
            }
            if (decision === 'postfix' && !isNameToken(this.LA(0))) return false;
            if (decision === 'member') {
                const at = (offset: number) => tokenOrUndefined(this.LA(offset + 1));
                const close = matchTypeArguments(at);
                if (close === undefined || !isNameToken(this.LA(0))) return false;
                return at(close + 1)?.image !== '(' && canFollowTypeArguments(at(close)!, at(close + 1));
            }
            return isValueTypeArguments(offset => tokenOrUndefined(this.LA(offset + 1)));
        };
    }
}

function ruleName(rule: Rule): string {
    return rule.name.endsWith(RULE_SUFFIX) ? rule.name.slice(0, -RULE_SUFFIX.length) : rule.name;
}

function inOperatorConstraint(parser: BaseParser): boolean {
    const stack = (parser as unknown as { getHumanReadableRuleStack(): string[] }).getHumanReadableRuleStack();
    return stack.some(rule => rule.replace(RULE_SUFFIX, '') === 'BinaryOperatorConstraint');
}

function tokenOrUndefined(token: IToken): IToken | undefined {
    return token.tokenType === EOF ? undefined : token;
}

function typeArgumentDecision(rule: Rule, prodType: OptionalProductionType, occurrence: number): TypeArgumentDecision | undefined {
    const name = rule.name.endsWith(RULE_SUFFIX) ? rule.name.slice(0, -RULE_SUFFIX.length) : rule.name;
    if (name === 'PostfixExpression' && prodType === 'Repetition') {
        const repetition = findProduction(rule.definition, Repetition, occurrence);
        return repetition && canBeginWithLess(repetition.definition) ? 'postfix' : undefined;
    }
    if (name === 'PostfixExpression' && prodType === 'Option') {
        // `ns.f<int>` as a value; before a call the type arguments belong to the call.
        const option = findProduction(rule.definition, Option, occurrence);
        return option && isGenericArgsCall(option.definition) && endsItsSequence(rule.definition, option) ? 'member' : undefined;
    }
    if ((name === 'ReferenceType' || name === 'QualifiedReference') && prodType === 'Option') {
        const option = findProduction(rule.definition, Option, occurrence);
        if (!option || !isGenericArgsCall(option.definition)) return undefined;
        return name === 'ReferenceType' ? 'type' : 'value';
    }
    return undefined;
}

/**
 * A function type's parameters read as a type header (`fn(int, x: T) -> U`) unless one of
 * them has a default value or is a rest group, which only a parameter header takes.
 */
function functionHeaders(rule: Rule, occurrence: number): { typeHeader: number; parameterHeader: number } | undefined {
    const name = ruleName(rule);
    if (name !== 'FunctionType' && name !== 'CoroutineType') return undefined;
    const alternation = findProduction(rule.definition, Alternation, occurrence);
    if (!alternation) return undefined;
    const indexOf = new Map<string, number>();
    alternation.definition.forEach((alternative, index) => {
        const first = (alternative as Alternative).definition[0];
        if (first instanceof NonTerminal) indexOf.set(first.nonTerminalName.replace(RULE_SUFFIX, ''), index);
    });
    const typeHeader = indexOf.get('FnTypeHeader');
    const parameterHeader = indexOf.get('FnHeader');
    if (typeHeader === undefined || parameterHeader === undefined) return undefined;
    return { typeHeader, parameterHeader };
}

/** Between the `(` at LA(1) and its `)`, a `=` or `...` stands directly in the list. */
function hasParameterSyntax(la: (offset: number) => IToken): boolean {
    let depth = 0;
    for (let offset = 1; ; offset++) {
        const token = la(offset);
        if (token.tokenType === EOF) return false;
        const image = token.image;
        if (image === '(' || image === '[' || image === '{') {
            depth++;
        } else if (image === ')' || image === ']' || image === '}') {
            if (--depth === 0) return false;
        } else if (depth === 1 && (image === '=' || image === '...')) {
            return true;
        }
    }
}

/** The alternative of PrimeType that is a variant type. */
function variantTypeAlternative(rule: Rule, occurrence: number): number | undefined {
    if (ruleName(rule) !== 'PrimeType') return undefined;
    const alternation = findProduction(rule.definition, Alternation, occurrence);
    const index = alternation?.definition.findIndex(alternative => {
        const first = (alternative as Alternative).definition[0];
        return first instanceof NonTerminal && first.nonTerminalName.replace(RULE_SUFFIX, '') === 'VariantType';
    });
    return index === undefined || index < 0 ? undefined : index;
}

/** Nothing follows `production` in the sequence that holds it. */
function endsItsSequence(definition: IProduction[], production: IProduction): boolean {
    const at = definition.indexOf(production);
    if (at >= 0) return at === definition.length - 1;
    return definition.some(nested => !(nested instanceof NonTerminal) &&
        endsItsSequence((nested as { definition?: IProduction[] }).definition ?? [], production));
}

function statementForms(rule: Rule, occurrence: number): { byToken: Map<string, number>; leading: Map<string, number>; expression: number } | undefined {
    if (rule.name.replace(RULE_SUFFIX, '') !== 'Statement') return undefined;
    const alternation = findProduction(rule.definition, Alternation, occurrence);
    if (!alternation) return undefined;
    const indexOf = new Map<string, number>();
    alternation.definition.forEach((alternative, index) => {
        const first = (alternative as Alternative).definition[0];
        if (first instanceof NonTerminal) indexOf.set(first.nonTerminalName.replace(RULE_SUFFIX, ''), index);
    });
    const expression = indexOf.get('ExpressionStatement');
    if (expression === undefined) return undefined;
    const byToken = new Map<string, number>();
    for (const [token, form] of Object.entries(STATEMENT_FORMS)) {
        const index = indexOf.get(form);
        if (index !== undefined) byToken.set(token, index);
    }
    const leading = new Map<string, number>();
    for (const [token, form] of Object.entries(LEADING_FORMS)) {
        const index = indexOf.get(form);
        if (index !== undefined) leading.set(token, index);
    }
    return { byToken, leading, expression };
}

function findProduction<T extends Option | Repetition | Alternation>(
    definition: IProduction[],
    kind: new (...args: never[]) => T,
    occurrence: number
): T | undefined {
    for (const production of definition) {
        if (production instanceof kind && production.idx === occurrence) return production;
        if (production instanceof NonTerminal) continue; // another rule
        const nested = (production as { definition?: IProduction[] }).definition;
        if (nested) {
            const found = findProduction(nested, kind, occurrence);
            if (found) return found;
        }
    }
    return undefined;
}

function isGenericArgsCall(definition: IProduction[]): boolean {
    const first = definition[0];
    return first instanceof NonTerminal && first.nonTerminalName.replace(RULE_SUFFIX, '') === 'GenericArgs';
}

/** Some path into the productions starts with the `<` of a type-argument list. */
function canBeginWithLess(definition: IProduction[]): boolean {
    const stack = [...definition];
    while (stack.length > 0) {
        const production = stack.pop()!;
        if (production instanceof NonTerminal) {
            if (production.nonTerminalName.replace(RULE_SUFFIX, '') === 'GenericArgs') return true;
            continue; // another rule
        }
        if (production instanceof Terminal) continue;
        const nested = (production as { definition?: IProduction[] }).definition;
        if (nested) stack.push(...nested);
    }
    return false;
}
