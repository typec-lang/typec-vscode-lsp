grammar TypeC

entry Module:
    imports+=Import*
    GlobalDefinition*;

interface Program {
    imports: Import[];
    definitions: (
        NamespaceDecl |
        FunctionDeclaration |
        TypeDeclaration |
        ExternFFIDecl |
        VariableDeclarationStatement |
        ClassType |
        ImplementationType |
        BuiltinDefinition |
        StructPrototypeDeclaration
    )[];
}

Import:
    'from' sourcePackage=QualifiedName 'import' SubImports |
    'from' sourcePackage=QualifiedName 'import' importAll?='*';

fragment SubImports:
    modules+=SubModule (',' modules+=SubModule)*;

SubModule:
    reference=[IdentifiableReference:ID] ('.' nestedPath+=ID)* ('as' alias=ID)?;

fragment GlobalDefinition:
    definitions+=(NamespaceDecl | FnDecl<true> | CFnDecl<true> | TypeDecl<true> | VariableDeclarationStatement<true> | ExternFFIDecl | BuiltinDefinition | StructPrototypeDeclaration) ;

ExternFFIDecl:
    (isLocal?='local')? 'extern' name=ID 'from' dynlib=STRING '='? '{' 
        methods+=ExternMethodHeader*
    '}';

ExternMethodHeader infers FFIMethodHeader:
    'fn' name=MemberName header=FnHeader<true> ;


NamespaceDecl:
    isLocal?='local'? 'namespace' name=ID '='? '{'
        GlobalDefinition*
    '}';

interface FunctionDeclaration {
    isLocal?: boolean;
    fnType: 'fn' | 'cfn';
    name: string;
    genericParameters?: GenericType[];
    operatorConstraints?: OperatorConstraint[];
    header: FunctionHeader;
    body?: BlockStatement;
    expr?: Expression;
}

FnDecl<allowLocal> returns FunctionDeclaration:
    (<allowLocal>isLocal?='local')?
    fnType='fn' 
    name=ID 
    GenericDecl? 
    header=FnHeader<true> 
    (
        ('=' expr=Expression) | 
        (body=BlockStatement)
    );

CFnDecl<allowLocal> returns FunctionDeclaration:
    (<allowLocal>isLocal?='local')?
    fnType='cfn' 
    name=ID 
    GenericDecl? 
    header=FnHeader<true> 
    (
        ('=' expr=Expression) | 
        (body=BlockStatement)
    );

interface FunctionHeader {
    args: FunctionParameter[];
    restGroups: RestGroup[];
    returnsNew: boolean;
    returnType: DataType;
}


interface FunctionTypeHeader {
    args: FunctionTypeParameter[];
    returnsNew: boolean;
    returnType: DataType;
}

/**
 * Either regular, where args are (x: u32)
 * or a lambda where arg types could be inferred: map([1u32], fn(x) = x*2)
 */
FnHeader<regular> returns FunctionHeader:
    '(' (FnArg<regular> (',' FnArg<regular>)*)? ')' ('->' (returnsNew?='new' returnType=DataType<true>? | returnType=DataType<true>))?;

// `...(a: T, b: U)` is a grouped rest parameter (2.5.2.1); each component is an array inside.
fragment FnArg<regular>:
    args+=FnParam<regular> |
    '...' restGroups+=RestGroup<regular>;

RestGroup<regular>:
    '(' (params+=FnParam<regular> (',' params+=FnParam<regular>)*)? ')';

InterfaceFnHeader returns FunctionHeader:
    '(' (InterfaceFnArg (',' InterfaceFnArg)*)? ')' ('->' (returnsNew?='new' returnType=DataType<true>? | returnType=DataType<true>))?;

// A rest group parses in an interface method too, where function.rest-context refuses it (2.5.2.1).
fragment InterfaceFnArg:
    args+=InterfaceFnParam |
    '...' restGroups+=RestGroup<true>;

FnTypeHeader returns FunctionTypeHeader:
    '(' ((args+=FnTypeParam) (',' args+=FnTypeParam)*)? ')' ('->' (returnsNew?='new' returnType=DataType<true>? | returnType=DataType<true>))?;


interface FunctionParameter {
    isMut: boolean;
    flows: boolean;
    name?: string;
    type?: DataType;
    defaultValue?: Expression;
}
FnParam<regular> returns FunctionParameter:
    (isMut?='mut')? (flows?='*')? name=ID (flows?='*')? (':' type=DataType<false>)? ('=' defaultValue=Expression)?;

InterfaceFnParam returns FunctionParameter:
    (isMut?='mut')? (flows?='*')? (name=ID (flows?='*')? ':')? type=DataType<false> ('=' defaultValue=Expression)?;


interface FunctionTypeParameter {
    isMut: boolean;
    flows: boolean;
    name?: string;
    type: DataType;
}

FnTypeParam returns FunctionTypeParameter:
    (isMut?='mut')? (flows?='*')? (name=ID (flows?='*')? ':')? type=DataType<false>;


fragment GenericDecl:
    '<' (genericParameters+=GenericTypeDeclaration (',' genericParameters+=GenericTypeDeclaration)*)
    ('||' operatorConstraints+=OperatorConstraintRule (',' operatorConstraints+=OperatorConstraintRule)*)?
    '>';

interface GenericType {
    name: string;
    constraint?: DataType;
}
GenericTypeDeclaration returns GenericType:
    name=ID (':' constraint=DataType<false>)?;

interface OperatorConstraint {
    isBinary: boolean;
    leftType?: DataType;
    op: string;
    rightType?: DataType;
    operandType?: DataType;
    resultType: DataType;
}

OperatorConstraintRule returns OperatorConstraint:
    BinaryOperatorConstraint | UnaryOperatorConstraint;

BinaryOperatorConstraint returns OperatorConstraint:
    isBinary?='(' leftType=PostfixType op=BinaryConstraintOp rightType=PostfixType ')' '->' resultType=DataType<false>;

UnaryOperatorConstraint returns OperatorConstraint:
    op=UnaryConstraintOp operandType=DataType<false> '->' resultType=DataType<false>;

BinaryConstraintOp returns string:
    '+' | '-' | '*' | '/' | '%' |
    '<' | '>' | '<=' | '>=' |
    '==' | '!=' |
    '&' | '|' | '^' |
    '<<' | RightShiftOp |
    '&&' | '||' | '??';

UnaryConstraintOp returns string:
    '-' | '+' | '!' | '~' | '++' | '--' | '#';

/**
 * Variable Declarations:
 */
interface VariablesDeclarations {
    variables: VariableDeclaration[];
}
VariablesDecls<allowLocal>:
    'let' (variables+=VariableDecl<allowLocal> (',' variables+=VariableDecl<allowLocal>)*);

interface VariableDeclaration {
    isLocal?: boolean;
    isConst: boolean;
    name: string;
    annotation?: DataType;
    initializer?: Expression;
}
VariableDecl<allowLocal> returns VariableDeclaration:
    VariableDeclSingle<allowLocal> |
    VariableDeclArrayDestructuring<allowLocal> |
    VariableDeclStructDestructuring<allowLocal> |
    VariableDeclTupleDestructuring<allowLocal> {
        infer VariableDefinition
    };

/**
 * Chevrotain Error recovery is .. well.. bad.
 * If we have 
 ```tc
fn main() {
    let x: u32 = 1
    let y: f32 = 1.0f

    let z = 

} 

It breaks the AST and the `let z = ` is treated as a global variable and cannot access
the local variables .. hence we make the initializers optional but make a validation for them..

 ```
 */
VariableDeclSingle<allowLocal>:
     (<allowLocal>isLocal?='local')? (isConst?='const')? name=(ID | WILDCARD) ((':' annotation=DataType<false>) | (isNullable?='?'))? '=' (initializer=Expression)?;

VariableDeclArrayDestructuring<allowLocal>:
     (<allowLocal>isLocal?='local')? (isConst?='const')? '[' elements+=DestructuringElement<true, false> (',' elements+=DestructuringElement<true, false>)* ']' (':' annotation=DataType<false>)? '=' (initializer=Expression)?;

VariableDeclStructDestructuring<allowLocal>:
     (<allowLocal>isLocal?='local')? (isConst?='const')? '{' elements+=DestructuringElement<true, true> (',' elements+=DestructuringElement<true, true>)* '}' (':' annotation=DataType<false>)? '=' (initializer=Expression)?;

VariableDeclTupleDestructuring<allowLocal>:
     (<allowLocal>isLocal?='local')? (isConst?='const')? '(' elements+=DestructuringElement<false, false> (',' elements+=DestructuringElement<false, false>)* ')' (':' annotation=DataType<false>)? '=' (initializer=Expression)?;

DestructuringElement<allowDestructuring, allowNameOverride>:
    (<allowDestructuring>(isSpread?='...')?) (<allowNameOverride> (originalName=ID ':')?) name=ID isNullable?='?'? |
    <allowNameOverride> originalName=ID ':' WILDCARD |
    WILDCARD;

/**
 * Expressions
 */
Expression:
    AssignmentExpression;

// If expression
IfExpression infers Expression:
    'if' {infer ConditionalExpression.value = current } conditions+=Expression '=>' thens+=Expression
        ('else' 'if' conditions+=Expression '=>' thens+=Expression)*
        ('else' elseExpr=Expression)?;

// Match expression
MatchExpression infers Expression:
    'match' { infer MatchExpression} target=Expression '{'
        cases+=MatchCaseExpression
        (',' cases+=MatchCaseExpression)*
        // optional final trail case
        (WILDCARD '=>' defaultExpr=Expression)?
        ','?
    '}';

MatchCaseExpression:
    pattern=MatchCasePattern NotPattern? (',' morePatterns+=MatchCasePattern)* ('if' guard=Expression)? '=>' body=Expression;

// A pattern followed by an operator is an expression where a pattern stands: it parses so that
// syntax.invalid-source names it once, and the arms after it are read (2.11).
fragment NotPattern:
    notPatternOp=('+' | '-' | '*' | '/' | '%' | '<' | '>' | '<=' | '>=' | '==' | '!=' | '&&' | '||' | '&' | '^' | '<<' | '??') notPatternRest=Expression;

// Let-in expression
LetInExpression infers Expression:
    { infer LetInExpression } 'let' (vars+=VariableDecl<false> (',' vars+=VariableDecl<false>)*)? 'in' expr=Expression;

// `when s as x { body }` submits a body to the owner of `s`; `when s as x => e` waits for its
// result (2.9.28, 3.10.4).
WhenExpression infers Expression:
    {infer WhenExpression} 'when' handle=PostfixExpression 'as' binder=WhenBinder ('=>' expr=Expression | block=BlockStatement);

WhenBinder:
    name=ID;

// Channel builder (2.9.29): `with ch.send { … return m }` or `with ch.send => m`.
ChannelBuilderExpression infers Expression:
    {infer ChannelBuilderExpression} 'with' target=PostfixExpression (block=BuilderBlock | '=>' expr=Expression);

BuilderBlock infers DoExpression:
    body=BlockStatement;

// Select expression (2.9.27): arms in any order; select.default-position, duplicate-default,
// missing-default and empty are checked by the validator.
SelectExpression infers Expression:
    {infer SelectExpression} 'select' '{'
        (SelectExpressionArm (',' SelectExpressionArm)* ','?)?
    '}';

fragment SelectExpressionArm:
    cases+=SelectCaseExpression | WILDCARD '=>' defaults+=Expression;

SelectCaseExpression:
    {infer SelectRecvCase} variable=SelectRecvVar '<<' channel=Expression '=>' body=Expression |
    {infer SelectSendCase} channel=PostfixExpression '>' '>' value=Expression '=>' body=Expression;

AssignmentExpression infers Expression:
    ConditionalExpression (
        {infer BinaryExpression.left = current} 
        op=AssignmentOp
        right=AssignmentExpression
    )?;

AssignmentOp returns string:
    ('='|'+='|'-='|'*='|'/='|'%='|'&='|'|='|'^='|'<<='|'>>=');

ConditionalExpression infers Expression:
    ChannelBuilderExpression |
    WhenExpression |
    LogicalExpression |
    IfExpression |
    MatchExpression |
    LetInExpression |
    SelectExpression;


// `||` and `??` bind loosest; `&&` binds tighter (so `a || b && c` is
// `a || (b && c)`). Split into two precedence tiers — previously all three
// shared one left-associative level, which made `&&` and `||` equal.
LogicalExpression infers Expression:
    LogicalAndExpression (
        {infer BinaryExpression.left = current}
        op=('||' | '??')
        right=LogicalAndExpression
    )*;

LogicalAndExpression infers Expression:
    EqualityExpression (
        {infer BinaryExpression.left = current}
        op='&&'
        right=EqualityExpression
    )*;

// Precedence follows 2.9.1: equality, ordering, `|`, `^`, `&`, shifts, additive,
// multiplicative, then `is`/`as` over the unary operators.
EqualityExpression infers Expression:
    RelationalExpression (
        {infer BinaryExpression.left = current}
        op=('==' | '!=')
        right=RelationalExpression
    )*;

RelationalExpression infers Expression:
    BitOrExpression (
        {infer BinaryExpression.left = current}
        op=('<' | '>' | '<=' | '>=')
        right=BitOrExpression
    )*;

BitOrExpression infers Expression:
    BitXorExpression (
        {infer BinaryExpression.left = current}
        op='|'
        right=BitXorExpression
    )*;

BitXorExpression infers Expression:
    BitAndExpression (
        {infer BinaryExpression.left = current}
        op='^'
        right=BitAndExpression
    )*;

BitAndExpression infers Expression:
    ShiftExpression (
        {infer BinaryExpression.left = current}
        op='&'
        right=ShiftExpression
    )*;

ShiftExpression infers Expression:
    AdditiveExpression (
        {infer BinaryExpression.left = current}
        op=('<<' | RightShiftOp)
        right=AdditiveExpression
    )*;

RightShiftOp returns string:
    '>' '>';

AdditiveExpression infers Expression:
    MultiplicativeExpression (
        {infer BinaryExpression.left = current}
        op=('+' | '-')
        right=MultiplicativeExpression
    )*;

MultiplicativeExpression infers Expression:
    TypeCheckExpression (
        {infer BinaryExpression.left = current}
        op=('*' | '/' | '%')
        right=TypeCheckExpression
    )*;

TypeCheckExpression infers Expression:
    UnaryExpression (
        {infer InstanceCheckExpression.left = current} 'is' destType=DataType<false> |
        {infer TypeCastExpression.left = current} castType=('as' | 'as?') destType=DataType<false>
    )*;

UnaryExpression infers Expression:
    {infer UnaryExpression} (op=('!' | '~' | '-' | '+' | '++' | '--' | '#') expr=UnaryExpression) |
    {infer ThrowExpression} 'throw' expr=Expression |
    {infer CoroutineExpression} 'coro' fn=UnaryExpression |
    {infer SpawnExpression} (isShared?='shared')? 'spawn' ('.' mode=('link' | 'monitor'))? fn=Expression |
    {infer YieldExpression} style=('yield'|'yield!') expr=Expression? |
    PostfixExpression;

/**
 * Postfix expressions: calls, index, ++, --
 */
PostfixExpression infers Expression:
    AtomicExpression (
        //({infer MemberAccessCall.expr = current} ('.'|(isNullable?='?.')?) element=[IdentifiableReference:ID]) GenericArgs? '(' Args? ')' |
        ({infer MemberAccess.expr = current} ('.'|(isNullable?='?.')) element=[IdentifiableReference:MemberName] GenericArgs?) |
        ({infer FunctionCall.expr = current} (isNullable?='?')? GenericArgs? '(' Args? ')') |
        //({infer GenericFunctionCall.expr = current}  '(' Args? ')') |
        ({infer ReverseIndexSet.expr = current} '[' '-' index=Expression ']' '=' value=Expression) |
        ({infer ReverseIndexAccess.expr = current} '[' '-' index=Expression ']') |
        ({infer IndexSet.expr = current} '[' Indexes ']' '=' value=Expression) |
        ({infer IndexAccess.expr = current} '[' Indexes? ']') |
        ({infer PostfixOp.expr = current} op=('++' | '--'))  |
        ({infer DenullExpression.expr = current} '!')
    )*;

AtomicExpression infers Expression:
    '(' Expression ({infer TupleExpression.expressions+=current} (',' expressions+=Expression)+)? ')' |
    LiteralExpression |
    LambdaExpression |
    { infer ThisExpression } 'this'  |
    {infer NewExpression} 'new' (instanceType=DataType<false>)? '(' Args? ')' |
    {infer ChannelConstructionExpression} 'channel' '<' channelType=DataType<false> '>' '(' (capacity=Expression)? ')' |
    {infer InboxConstructionExpression} 'inbox' '<' elementType=DataType<false> '>' '(' (capacity=Expression)? ')' |
    {infer ProcessSelfExpression} 'process' '.' 'self' '(' ')' |
    {infer ProcessPidExpression} 'process' '.' 'pid' '(' ')' |
    {infer ProcessYieldExpression} 'process' '.' 'yield' '(' ')' |
    {infer ProcessLinkExpression} 'process' '.' 'link' '(' target=Expression ')' |
    {infer ProcessUnlinkExpression} 'process' '.' 'unlink' '(' target=Expression ')' |
    {infer ProcessMonitorExpression} 'process' '.' 'monitor' '(' target=Expression ')' |
    {infer ProcessTrapExitExpression} 'process' '.' 'trapExit' '(' flag=Expression ')' |
    {infer ProcessRecvSignalExpression} 'process' '.' 'recvSignal' '(' ')' |
    {infer ProcessStaticCall} 'process' '.' member=ID '(' Args? ')' |
    {infer StringConstructionExpression} 'string' '(' expr=Expression ')' |
    {infer StringStaticCall} 'string' '.' member=ID '(' Args? ')' |
    DoExpression |
    QualifiedReference |
    ArrayConstructionExpression |
    AnonymousStructConstructionExpression |
    NamedStructConstructionExpression |
    { infer WildcardExpression } WILDCARD |
    { infer UnreachableExpression } 'unreachable';


ArrayConstructionExpression infers Expression:
    {infer ArrayConstructionExpression} '[' ArrayExpressionList? ']';

ArrayExpressionList:
    values+=ArrayElementExpression (',' values+=ArrayElementExpression)*;

ArrayElementExpression:
    {infer ExpressionElement } expr=Expression  |
    {infer ArraySpreadExpression} '...' expr=Expression;

// `{}` is not a value (literal.empty-struct); every other struct literal is named (2.9.11).
AnonymousStructConstructionExpression infers Expression:
    {infer AnonymousStructConstructionExpression} '{' '}';

NamedStructConstructionExpression infers Expression:
    {infer NamedStructConstructionExpression} '{' StructFieldExprList '}';

StructFieldExprList:
    fields+=StructFieldExpr (',' fields+=StructFieldExpr)*;

interface StructFieldKeyValuePair {
    name: string;
    expr: Expression;
}

// A bare name `x` is short for `x: x` (2.9.11); scope computation copies the name from the reference.
// Any other item without a name parses so that literal.unnamed-field reports it.
StructFieldExpr:
    {StructFieldKeyValuePair} name=ID ':' expr=Expression |
    {StructFieldKeyValuePair} expr=Expression |
    {infer StructSpreadExpression} '...' expression=Expression;

/**
 * Example "do" block
 */
DoExpression infers Expression:
    {infer DoExpression} 'do' body=BlockStatement ;

LambdaExpression infers Expression:
    {infer LambdaExpression} fnType=('fn' | 'cfn') header=FnHeader<false> (body=BlockStatement | '=' expr=Expression);

// Example literal
LiteralExpression infers LiteralExpression:
    IntegerLiteral |
    FloatingPointLiteral |
    StringLiteral |
    BinaryStringLiteral |
    BooleanLiteral |
    NullLiteral;

IntegerLiteral:
    value=HEXADECIMAL_INT_LITERAL { infer HexadecimalIntegerLiteral } |
    value=BINARY_INT_LITERAL { infer BinaryIntegerLiteral } |
    value=OCTAL_INT_LITERAL { infer OctalIntegerLiteral } |
    value=DECIMAL_INT_LITERAL { infer DecimalIntegerLiteral };

FloatingPointLiteral:
    value=FLOAT_LITERAL { infer FloatLiteral } |
    value=DOUBLE_LITERAL { infer DoubleLiteral };

BooleanLiteral:
    'true' { infer TrueBooleanLiteral } |
    'false' { infer FalseBooleanLiteral };

NullLiteral:
    'null' { infer NullLiteralExpression };

BinaryStringLiteral:
    value=BINARY_STRING { infer BinaryStringLiteralExpression };

StringLiteral:
    value=STRING { infer StringLiteralExpression };


/**
 * Statements:
 */

// At the start of a statement `{`, `if`, `match`, `select` and `do` begin the statement
// forms (2.10.1), so those alternatives come before ExpressionStatement: where both
// readings parse (`{ h() }`, `do { } while c`), the parser takes the earlier one. An
// expression statement that still starts with one of those tokens is reported by the
// statement-syntax validator.
Statement:
    STMT_END? (
    BlockStatement |
    BreakStatement |
    ContinueStatement |
    DoWhileStatement |
    ForStatement |
    ForeachStatement |
    FunctionDeclarationStatement |
    IfStatement |
    MatchStatement |
    SelectStatement |
    ReturnStatement |
    VariableDeclarationStatement<false> |
    WhileStatement |
    ExpressionStatement);


BlockStatement:
    '{' statements+=(Statement)* '}';

BreakStatement:
    kind='break';

ContinueStatement:
    kind='continue';

DoWhileStatement:
    kind='do' body=BlockStatement 'while' condition=Expression;

ExpressionStatement:
    expr=Expression;

ForStatement:
    kind='for' (init=Statement)? ';' (condition=Expression)? ';' (update=Expression)? body=BlockStatement;

ForeachStatement:
    {infer ForRangeIterator} kind='foreach' valueVar=IteratorVar (':' iterType=DataType<false>)? 'in' start=Expression ',' end=Expression (',' step=Expression)?  body=BlockStatement |
    {infer ForEachIterator} kind='foreach'(indexVar=IteratorVar ',')? valueVar=IteratorVar  'in' (collection=Expression) body=BlockStatement |
    {infer ForEachTupleIterator} kind='foreach' '(' vars+=IteratorVar (',' vars+=IteratorVar)* ')' 'in' collection=Expression body=BlockStatement;

IteratorVar:
    {infer IteratorVar} (name=ID | isWildcard?=WILDCARD);

SelectRecvVar:
    {infer SelectRecvVar} (name=ID | isWildcard?=WILDCARD);

FunctionDeclarationStatement:
    fn=(FnDecl<false> | CFnDecl<false>);

IfStatement:
    kind='if' condition=Expression body=BlockStatement ('else' elseIf+=IfStatement)* ('else' elseBody=BlockStatement)?;

MatchStatement:
    kind='match' target=Expression '{' cases+=MatchCaseStatement* '}';


MatchCaseStatement:
    // Leading STMT_END?: the ASI lexer injects a synthetic STMT_END before a
    // `[` that starts a new arm's array pattern (the previous arm body ends
    // with `}`, an expression-ender, on an earlier line). Consume it so
    // multi-line array-pattern arms parse.
    // morePatterns: multi-value arm `0u, 1u => …` — the arm fires if ANY listed
    // pattern matches. Statement-form cases are not comma-separated, so the
    // commas here are unambiguously pattern separators.
    // Update => only used for expression!!! in both select and match
    STMT_END? pattern=MatchCasePattern NotPattern? (',' morePatterns+=MatchCasePattern)* ('if' guard=Expression)?  body=BlockStatement ','?;

SelectStatement:
    kind='select' '{' cases+=SelectCaseStatement* '}';

SelectCaseStatement:
    {infer SelectRecvCase} variable=SelectRecvVar '<<' channel=Expression bodyBlock=BlockStatement ','? |
    {infer SelectSendCase} channel=PostfixExpression '>' '>' value=Expression bodyBlock=BlockStatement ','? |
    {infer SelectDefaultCase} WILDCARD bodyBlock=BlockStatement ','?;

ReturnStatement:
    kind='return' expr=Expression?;

VariableDeclarationStatement<allowLocal>:
    declarations=VariablesDecls<allowLocal>;

WhileStatement:
    kind='while' condition=Expression body=BlockStatement;


/**
 * Data Types:
 */
interface TypeDeclaration {
    isLocal?: boolean;
    name: string;
    genericParameters: GenericType[];
    operatorConstraints?: OperatorConstraint[];
    definition: DataType;
}

TypeDecl<allowLocal> returns TypeDeclaration:
    (<allowLocal>isLocal?='local')? 'type' name=ID GenericDecl? '=' definition=DataType<false>;


// A tuple type parses wherever a parenthesized type does; tuple.misplaced-type and
// tuple.nested (2.5.7) are checked by the validator.
DataType<functionReturn>:
    (<functionReturn> TypeGuard) |
    UnionType;

type GuardedParam = 
    FunctionTypeParameter |FunctionParameter;

TypeGuard:
    param=[GuardedParam:ID] 'is' type=DataType<false>;

UnionType infers DataType:
    JoinType ({infer UnionType.left = current} '|' right=JoinType)*;

JoinType infers DataType:
    PostfixType ({infer JoinType.left = current} '&' right=PostfixType)*;

// PostfixType handles both [] and ? operators at the same precedence level
// This allows both Type[]? (nullable array) and Type?[] (array of nullables)
PostfixType infers DataType:
    ConstPrefixType ({infer ArrayType.arrayOf = current} '['']' | {infer NullableType.baseType = current} '?' |
        {infer NullableType.baseType = current} isDouble?='??')*;

ConstPrefixType infers DataType:
    {infer ConstType} 'const' baseType=ConstPrefixType? | GroupType;

GroupType infers DataType:
    '(' DataType<false> ({infer TupleType.types+=current} (',' types+=DataType<false>)+)? ')' |
    PrimeType;

PrimeType infers DataType:
    {infer SelfType} 'Self' |
    CoroutineType {infer CoroutineType} |
    SharedType {infer SharedType} |
    InboxType {infer InboxType} |
    ReferenceType {infer ReferenceType} |
    PrimitiveType {infer PrimitiveType} |
    StructType {infer StructType} |
    VariantType {infer VariantType} |
    EnumType {infer EnumType} |
    InterfaceType {infer InterfaceType} |
    ClassType {infer ClassType} |
    ImplementationType {infer ImplementationType} |
    FunctionType {infer FunctionType} |
    ProcessType {infer ProcessType} |
    ChannelType {infer ChannelType} |
    SenderType {infer SenderType} |
    ReceiverType {infer ReceiverType} |
    StringEnumType {infer StringEnumType} |
    OpaqueType {infer OpaqueType};

ReferenceType:
    field=[IdentifiableReference:ID] (
        {infer ReferenceType.parent = current} '.' field=[IdentifiableReference:ID]
    )* 
    GenericArgs?
;

// Empty field, case and constructor lists parse; struct.empty, enum.empty and variant.empty report them.
StructType:
    name= 'struct'? '{' (fields+=StructField (',' fields+=StructField)* ','?)? '}';

VariantType:
    'variant' '{'
        (constructors+=VariantConstructor (',' constructors+=VariantConstructor)* ','?)?
    '}';

VariantConstructor:
    name=ID ('(' (params+=VariantConstructorField (',' params+=VariantConstructorField)*)? ')')?;


VariantConstructorField:
    name=ID ':' type=DataType<false> ('=' defaultValue=Expression)?;

StructField:
    (isOverride?='@')? name=ID ':' type=DataType<false>;

EnumType:
    'enum' ('as' encoding=DataType<false>)?  '{'
        (cases+=EnumCase (',' cases+=EnumCase)* ','?)?
    '}';

EnumCase:
    name=ID ('=' negative?='-'? init=IntegerLiteral)?;

OpaqueType:
    {infer OpaqueType} 'opaque' ('<' isPtr?='ptr' '>')?;

// One optional comma follows a method in an interface, class, implementation or prototype body (B.5).
InterfaceType:
    'interface' (superTypes+=DataType<false> (',' superTypes+=DataType<false>)* )?'{' (InterfaceMember ','?)* '}';

// An interface holds method headers; a `let` member, a `static` method and a method body
// parse so that function.interface-default (3.1.16) reports them.
fragment InterfaceMember:
    methods+=MethodHeader<false> |
    'let' strayAttributes+=ClassAttributeDecl (',' strayAttributes+=ClassAttributeDecl)*;

ClassType:
    'class' (superTypes+=DataType<false> (',' superTypes+=(DataType<false>))*)? '{' 
        (ClassMethodDecl ','? | ClassAttributesDecl | ClassStaticBlock | ClassImplementation)*
    '}';


ImplementationType:
    'impl' (superTypes+=DataType<false> ("," superTypes+=DataType<false>)*)? ('(' 
        (attributes+=ImplementationAttributeDecl ("," attributes+=ImplementationAttributeDecl)*)?
    ')')? '{'
        (ClassMethodDecl ','? | ImplementationStrayAttributes)*
    '}';

// An implementation declares its attributes in its header; a `let` member parses so that
// syntax.invalid-source (3.1.18, B.5) reports it and the methods after it are read.
fragment ImplementationStrayAttributes:
    'let' strayAttributes+=ClassAttributeDecl (',' strayAttributes+=ClassAttributeDecl)*;

ImplementationAttributeDecl:
    isStatic?='static'? isConst?='const'? name=ID ':' type=DataType<false>;

ImplementationMethodDecl:
    isStatic?='static'? method=MethodHeader<true> (body=BlockStatement | '=' expr=Expression);


FunctionType:
    fnType=('fn'|'cfn') header=(FnTypeHeader | FnHeader<true>);

CoroutineType:
    'coro' header=(FnTypeHeader | FnHeader<true>);

ProcessType:
    'process' '<' valueType=DataType<false> '>';

ChannelType:
    'channel' '<' elementType=DataType<false> '>';

SenderType:
    'sender' '<' elementType=DataType<false> '>';

ReceiverType:
    'receiver' '<' elementType=DataType<false> '>';

InboxType:
    'inbox' '<' elementType=DataType<false> '>';

SharedType:
    'shared' '<' valueType=DataType<false> '>';


StringEnumType:
    cases+=STRING;

PrimitiveType:
    integerType=('int' | 'uint' | 'byte') |
    floatType=('f32' | 'f64') |
    boolType='bool' |
    voidType='void' |
    stringType='string' |
    neverType='never' |
    nullType='null';

interface MethodHeader {
    header: FunctionHeader;
    genericParameters?: GenericType[];
    operatorConstraints?: OperatorConstraint[];
    names: string[];
    isMut: boolean;
    flowsSelf: boolean;
    obsoleteModifier?: string;
    isCoroutine: boolean;
    isStatic?: boolean;
    strayExpr?: Expression;
    strayBody?: BlockStatement;
}

MethodHeader<withinClass> returns MethodHeader:
    (<!withinClass> isStatic?='static')? (obsoleteModifier=OBSOLETE_MODIFIER)? (isMut?='mut')? ('fn' | isCoroutine?='cfn')
    MethodNames
    ((<withinClass> GenericDecl? header=FnHeader<true> ) |
     <!withinClass> GenericDecl? header=InterfaceFnHeader ('=' strayExpr=Expression | strayBody=BlockStatement)?);

fragment ClassAttributesDecl:
    'let' attributes+=ClassAttributeDecl (',' attributes+=ClassAttributeDecl)*;

ClassAttributeDecl:
    // order matters, local static const x: u32
    isLocal?='local'? isStatic?='static'? isConst?='const'? name=ID (':' type=DataType<false>)? (
        '=' initializer=Expression // optional initializer for class attributes
    )?;

fragment ClassMethodDecl:
   methods+= ClassMethod;

// A method declared without a body has an empty body (a non-void one does not return on every path).
ClassMethod:
    isOverride?='override'? isLocal?='local'?  isStatic?='static'? method=MethodHeader<true> (body=BlockStatement | '=' expr=Expression)?;
/**
 * TODO: allow keywords as segments
 */
QualifiedName:
    segments+=(ID|"string"|"array"|"select") ('.' segments+=(ID|"string"|"array"|"select"))*;

fragment ClassStaticBlock:
    'static' staticBlock+=BlockStatement;

fragment ClassImplementation:
    implementations+=ClassImplementationMethodDecl;

ClassImplementationMethodDecl:
    'impl' type=ReferenceType ('(' (args += [ClassAttributeDecl:ID] (',' args += [ClassAttributeDecl:ID])*)? ')')?;

fragment MethodNames:
    (flowsSelf?='*')? (names+=MemberName ReceiverSuffix? | names+=MethodOperatorName) ('|' MethodName)*;

fragment ReceiverSuffix:
    flowsSelf?='*';

// A method name, after `fn` in a class, interface, impl, prototype or extern and after `.`:
// a reserved word may stand there (B.2).
MemberName returns string:
    ID | ReservedWord;

// The reserved words of B.2 that the ID rule does not already read as a name.
ReservedWord returns string:
    'as' | 'bool' | 'break' | 'byte' | 'cfn' | 'channel' | 'class' | 'const' | 'continue' |
    'do' | 'else' | 'enum' | 'extern' | 'f32' | 'f64' | 'false' | 'fn' | 'for' | 'foreach' |
    'if' | 'impl' | 'in' | 'int' | 'interface' | 'is' | 'let' | 'local' | 'match' |
    'mut' | 'namespace' | 'never' | 'new' | 'null' | 'opaque' | 'override' | 'process' |
    'prototype' | 'receiver' | 'return' | 'select' | 'Self' | 'sender' | 'spawn' |
    'static' | 'string' | 'struct' | 'this' | 'throw' | 'true' | 'type' | 'uint' |
    'unreachable' | 'void' | 'while' | 'yield';

fragment MethodName:
    names+=MemberName |
    names+=MethodOperatorName;

// `<<` is one token, never two: `fn < <U>(…)` is the operator `<` with its own type parameter.
MethodOperatorName returns string:
    '+' | 
    '-' |
    '*' | 
    '/' | 
    '%' |  
    '<' | 
    '>' | 
    '<=' |
    '<' '=' |
    '>' '=' |
    '>' '>' |
    '!' | 
    '~' | 
    '&' | 
    '|' | 
    '^' | 
    '[' ']' | 
    '[' '-' ']' | 
    '[' ']' '=' | 
    '[' '-' ']' '=' | 
    '(' ')' | 
    '>=' | 
    '<<' | 
    '++' |
    '--' |
    '#' |
    NotOverloadableOperator;

// Built-in operators: they parse as method names and constraints so that
// operator.not-overloadable (2.9.13) reports them.
NotOverloadableOperator returns string:
    '&&' | '||' | '==' | '!=' | '??' | '=' | '+=' | '-=' | '*=' | '/=' | '%=' | '&=' | '|=' | '^=' | '<<=' | '>>=';

// First define what can be referenced
type IdentifiableReference =
    FunctionDeclaration |
    VariableDeclaration |
    DestructuringElement | // Variables from tuple/array/struct destructuring
    NamespaceDecl |
    FunctionParameter |
    TypeDeclaration |
    ClassAttributeDecl |  // Add class attributes
    ClassMethod |         // Add class methods
    MethodHeader |        // Interface method references resolve directly to MethodHeader
    ImplementationMethodDecl | // Impl block method references
    VariantConstructor |  // Add variant constructors
    EnumCase |
    GenericType |
    ExternFFIDecl |
    StructField |         // For named struct type fields
    StructFieldKeyValuePair |  // For duck-typed struct literal fields
    BuiltinSymbolID |
    BuiltinSymbolFn |
    IteratorVar |
    SelectRecvVar |       // Variable bound in select recv case
    WhenBinder |          // The payload name of a `when` body
    VariablePattern |     // Variables bound in match patterns
    StructPatternField;   // Shorthand struct-pattern field binding `{x}`

// Qualified reference that can handle all complex cases
QualifiedReference:
    reference=[IdentifiableReference:ID] (GenericArgs)?;

fragment Args:
    CallArg (',' CallArg)*;

// `f(...xs)` parses so that function.rest-spread refuses it: a call has no spread (2.5.2.1).
fragment CallArg:
    args+=Expression |
    '...' spreads+=Expression;

fragment Indexes:
    indexes+=Expression (',' indexes+=Expression)*;

fragment GenericArgs:
    '<' genericArgs+=DataType<false> (',' genericArgs+=DataType<false>)* '>';

fragment ExpressionList:
    expressions+=Expression (',' expressions+=Expression)*;

// Also need to add back MatchCasePattern for pattern matching
MatchCasePattern:
    NegativeLiteralPattern |
    VariablePattern |
    LiteralPattern |
    StructPattern |
    ArrayPattern |
    TypePattern |
    WildCardPattern;

// Negative integer/float literal as a match pattern (e.g. `-1`, `-2.5`).
// Parsed into the same UnaryExpression shape used in expressions, so codegen
// can evaluate it as a constant and compare like any other literal pattern.
NegativeLiteralPattern infers UnaryExpression:
    op='-' expr=(IntegerLiteral | FloatingPointLiteral);

VariablePattern:
    name=ID;

LiteralPattern:
    IntegerLiteral |
    FloatingPointLiteral |
    BooleanLiteral |
    NullLiteral |
    StringLiteral;

// A rest is one final `...name` or `..._` (2.9.24); a misplaced or repeated rest parses into
// `badRests` / `strayItems` so that pattern.bad-rest reports it.
ArrayPattern:
    '[' (pattners+=MatchCasePattern (',' pattners+=MatchCasePattern)* (',' RestTail)? |
         RestTail)? (',' ArrayStray)* ']';

fragment RestTail:
    '...' (trailVariable=VariablePattern | trailWildcard?=WILDCARD);

fragment ArrayStray:
    '...' badRests+=MatchCasePattern | strayItems+=MatchCasePattern;

StructPattern:
    '{' (fields+=StructPatternField (',' fields+=StructPatternField)* (',' RestTail)? |
         '...' badRests+=MatchCasePattern) (',' StructStray)* '}';

fragment StructStray:
    '...' badRests+=MatchCasePattern | strayFields+=StructPatternField;

StructPatternField:
    // `name: pattern` (explicit) or `name` shorthand (binds a variable named
    // `name` to the field of the same name). When `pattern` is absent codegen
    // treats it as a variable binding on `name`.
    name=ID (':' pattern=MatchCasePattern)?;

TypePattern:
    TypeInstancePattern ('(' (params+=MatchCasePattern (',' params+=MatchCasePattern)*)? ')')?;

TypeInstancePattern:
    type=DataType<false>;

WildCardPattern:
    {infer WildcardPattern} WILDCARD;

/**
 * Builtins are definitions used to resolve symbols such as array.length and such.
 * Currently applicable to coroutines and arrays.
 */
BuiltinDefinition:
    'prototype' 'for' name=('array' | 'coro' | 'string' | 'process' | 'channel' | 'sender' | 'receiver' | 'shared') '{' symbols+=BuiltinSymbol (symbols+=BuiltinSymbol)* '}'
;

/**
 * Struct prototype declarations bind methods and operator overloads to named struct types.
 * Example:
 *   prototype Vector {
 *       fn add(v2: Vector) -> Vector { ... }
 *       fn +(v2: Vector) -> Vector = this.add(v2)
 *   }
 */
StructPrototypeDeclaration:
    'prototype' target=[TypeDeclaration:ID] GenericDecl? '{'
        (methods+=ClassMethod ','?)*
    '}';

BuiltinSymbol:
    {infer BuiltinSymbolID} name=ID ':' type=DataType<false> |
    {infer BuiltinSymbolFn} (isMut?='mut')? 'fn' MethodNames GenericDecl? '(' ((args+=FnParam<true>) (',' args+=FnParam<true>)*)? ')'
    '->' (returnsNew?='new')? returnType=DataType<true> (body=BlockStatement)?;

// `from`, `ptr` and `pid` are contextual words (B.2): keywords only in imports, `opaque<ptr>`
// and `process.pid()`. So are `variant`, before the braces of a variant type, and `link`,
// `unlink`, `monitor`, `trapExit` and `recvSignal`, after `process.` and `spawn.`.
// The reserved words that begin a form (`coro`, `inbox`, `with`, `shared`, `when`), and `import`,
// also read as a name where a name stands, so the reserved-name check reports them there.
// Any other reserved word written where a variable, an attribute, a parameter or a variant
// constructor is declared reaches this rule as an IDENTIFIER token (markDeclaredNameWords in
// the lexer): the declaration parses, and the same check reports the word once.
ID returns string:
    IDENTIFIER | OBSOLETE_MODIFIER | 'array' | 'from' | 'self' | 'ptr' | 'pid' | 'variant' | 'link' | 'unlink' | 'monitor' | 'trapExit' | 'recvSignal' |
    'coro' | 'inbox' | 'with' | 'shared' | 'when' | 'import'
;

 
// Whitespace is ASCII space, tab, vertical tab, form feed and line endings (B.1). Other
// Unicode whitespace, and a byte-order mark anywhere but the start of the file, cannot
// begin a token and is a lexer error.
hidden terminal WS: /[ \t\u000B\u000C\r\n]+/;
terminal STMT_END: 'synthetic:stmt_end';
// A recovery token, still usable as a name when an expression ends before a function declaration.
terminal OBSOLETE_MODIFIER: 'synthetic:obsolete-modifier';

/**
 * Literals, order matters.
 */

// Numeric literals are lexed greedily: a literal runs on through every letter, digit and
// underscore glued to it, so `0xZZ`, `1__0` or `42u32` stay one token and the literal
// validator reports what is wrong with it (bad digit, bad separator, bad suffix) instead
// of the lexer splitting it into a number and an identifier.

// Float literal: a fractional part, an exponent or both, ending in the `f` suffix; `5f` too
terminal FLOAT_LITERAL: /([0-9][0-9_]*\.[0-9_]*|\.[0-9][0-9_]*|[0-9][0-9_]*)([eE][+-]?[0-9_]+)?[fF][0-9a-zA-Z_]*/;

// Double literal: a fractional part, an exponent or both, without the `f` suffix
terminal DOUBLE_LITERAL: /([0-9][0-9_]*\.[0-9_]*|\.[0-9][0-9_]*|[0-9][0-9_]*[eE][+-]?[0-9_]+)([eE][+-]?[0-9_]+)?([a-zA-Z_][0-9a-zA-Z_]*)?/;

// Hexadecimal integer literal with optional sign suffix (u = uint, i = int)
terminal HEXADECIMAL_INT_LITERAL: /0x[0-9a-zA-Z_]*/;

// Binary integer literal with optional sign suffix
terminal BINARY_INT_LITERAL: /0b[0-9a-zA-Z_]*/;

// Octal integer literal with optional sign suffix
terminal OCTAL_INT_LITERAL: /0o[0-9a-zA-Z_]*/;

// Decimal integer literal with optional sign suffix
terminal DECIMAL_INT_LITERAL: /[0-9][0-9a-zA-Z_]*/;

// Strings stay on one line. A string with no closing quote before the end of its line
// still lexes as one token, so the literal validator can report it at its opening quote.

// binary string: b"hello", treated as byte[]
terminal BINARY_STRING: /b"([^"\\\r\n]|\\[^\r\n]?)*"?/;

// regular string: "hello", treated as std interface/class
terminal STRING: /"([^"\\\r\n]|\\[^\r\n]?)*"?/;

terminal IDENTIFIER: /(_[a-zA-Z0-9_]+|[a-zA-Z][a-zA-Z0-9_]*)/;
terminal WILDCARD: '_';

/**
 * Potential keyword for future
 */
terminal ReturnOf: "returnof";
terminal Partial: "partial";
terminal ReadOnly: "readonly";


// A block comment ends at the first `*/`. One with no `*/` runs to the end of the file, so
// it stays one token and the lexer reports it as unterminated (B.1).
hidden terminal ML_COMMENT: /\/\*(?:[^*]|\*+[^*\/])*(?:\*+\/|\**)/;
hidden terminal SL_COMMENT: /\/\/[^\n\r]*/;
