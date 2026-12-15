/**
 * The form of the lowering step: every body of a program as a flat list of operations
 * (`documentation/spec/analysis-rules.md` of the compiler, sections 1 to 4). The names, the
 * numbers and the text are those of the compiler's `tc_ops.h`, so both give the same text.
 */

import type { AstNode } from 'langium';
import type { GenericType } from '../generated/ast.js';
import type { TypeDescription } from '../typing/type-c-types.js';

/** "No object": the value of a number, a bool, a string, an enum, `null`. Printed `_`. */
export const NONE = -1;

export enum Op {
    NEW, COPY, READ, WRITE, STORE, CALL, MAKEFN, RUN, SPAWN, AWAIT, AWAITALL, MAKECORO, RESUME, PUBLISH, SEND, OWNER,
    ASK, POST, GET, SET, GLOBAL, YIELD, BRANCH, ELSE, LOOP, STEP, DO, END, BREAK, BREAKIF, CONTINUE, LEAVE, RETURN, FAIL
}

export enum New { STRUCT, CLASS, ARRAY, VARIANT, HANDLE, COPY }

export enum Part { FIELD, ELEMENT, UNWRAPPED, PAYLOAD, FIELDS }

export enum Target { BODY, DECLARED, OPERATOR, UNKNOWN, VALUE }

export const OpFlag = {
    CONST: 1 << 0, TRY: 1 << 1, OWNER: 1 << 2, DETACHED: 1 << 3, GENERIC: 1 << 4,
    ATTR: 1 << 5, COPIED: 1 << 6, ITEM: 1 << 7, PUSH: 1 << 8,
    /** STORE: the part holds an object or none, not a number, a bool or an enum. */
    OBJECT: 1 << 9,
    /** NEW calls an initializer which may publish the receiver. */
    PUBLISH: 1 << 10
} as const;

export enum TypeKind { OTHER, CLASS, STRUCT, ARRAY, VARIANT, FUNCTION, HANDLE, INTERFACE, OPEN }

export const TypeFlag = { FN: 1 << 0, RUN: 1 << 1, MADE: 1 << 2 } as const;

/** One operation; `res`, `a`, `b`, `ref` and `args` mean what `form` of each kind says. */
export interface Operation {
    kind: Op;
    part: number;
    flags: number;
    line: number;
    col: number;
    res: number;
    a: number;
    b: number;
    ref: number;
    /** An index into the body's pool: the count, then the items. 0 is the empty list. */
    args: number;
}

export enum SlotKind { LOCAL, PARAM, RECEIVER, CAPTURE, SELF, TEMP }

export const SlotFlag = { CONST: 1 << 0, CONST_TYPE: 1 << 1, MUT: 1 << 2, PLAIN: 1 << 3, NO_WRITE: 1 << 4 } as const;

export interface Slot {
    name: string | undefined;
    kind: SlotKind;
    /** Type of the protected input, or NONE. */
    type: number;
    flags: number;
    /** For a capture: the slot of the body around that it reads. */
    outer: number;
    line: number;
}

export enum BodyKind { FN, METHOD, PROTOTYPE, LAMBDA, NESTED, GLOBAL, ATTR, STATIC_ATTR, STATIC_BLOCK, DEFAULT }

export const BodyFlag = {
    CORO: 1 << 0, PURE: 1 << 1, STATIC: 1 << 2, GENERIC: 1 << 3, INSTANCE: 1 << 4,
    WHEN: 1 << 5, BUILDER: 1 << 6, DONE: 1 << 7, ANSWERS: 1 << 8
} as const;

/** A parameter of a function, method, lambda or of a `when` body. */
export interface Param {
    name: string | undefined;
    isMut: boolean;
    /** Its type is written `const T`. */
    constType: boolean;
    /** Its default argument. */
    def: AstNode | undefined;
    node: AstNode;
}

/** A type parameter bound to a type, for a body checked for one set of type arguments. */
export type Bindings = ReadonlyMap<GenericType, TypeDescription>;

export interface Body {
    kind: BodyKind;
    flags: number;
    parent: number;
    /** The place in the order of initialization, for a global or a static attribute. */
    rank: number;
    name: string;
    /** A method's own name. */
    mname: string | undefined;
    /** The file the body belongs to; `src` is the file its code is in. */
    path: string;
    src: string;
    line: number;
    col: number;
    /** For a body checked for one set of type arguments: the generic body. */
    origin: number;
    /** One bit per result whose type is const. */
    rconst: number;
    /** The function, method, lambda, initializer or block the code comes from. */
    node: AstNode | undefined;
    /** The class, struct or interface of a method; the type of an attribute. */
    owner: AstNode | undefined;
    /** The `impl` a method comes from, for a method lowered for an adopting class. */
    impl: AstNode | undefined;
    /** The `impl Log(cur)` clause that binds the `impl` to the class. */
    binding: AstNode | undefined;
    /** The parameters, in order. */
    params: readonly Param[];
    /** A body made as a function value: a lambda, a nested function, a default of a nested function. */
    fnValue: boolean;
    targs: readonly TypeDescription[];
    bindings: Bindings | undefined;
    ops: Operation[];
    pool: number[];
    slots: Slot[];
    receiver: number;
    ncaptures: number;
    names: string[];
    nvalues: number;
    /** The type of each value: an index into the type table, -1 where no expression typed it. */
    types: number[];
    /** The masks of `mut` parameters a RUN or RESUME names; index 0 is no `mut` parameter. */
    masks: bigint[];
}

export enum ContractKind { INTERFACE, METHOD, EXTERN, FN }

export const ContractFlag = { PURE: 1 << 0, STATIC: 1 << 1, RECEIVER: 1 << 2 } as const;

/** A call target with no body: an interface method, a method or function with no body, an extern member. */
export interface Contract {
    kind: ContractKind;
    flags: number;
    owner: AstNode | undefined;
    /** The method (its header) or the function. */
    node: AstNode;
    name: string;
    /** How the target is printed: `interface I.m`, `declared C.m`, `extern lib.f`. */
    label: string;
    nparams: number;
    mut: bigint;
    /** The interface type a call goes through, for an interface method, and how it is written. */
    iface: TypeDescription | undefined;
    /** Substituted input types of an interface method. */
    inputs?: number[];
    through: string | undefined;
    /** The method bodies that may answer an interface method. */
    fits: number[];
}

export interface Global {
    name: string;
    owner: AstNode | undefined;
    node: AstNode;
    /** The body that publishes it; -1 when its initializer is a literal. */
    body: number;
    fns: number;
    nfns: number;
    /** Some value it is given is no known function value. */
    open: boolean;
}

/** A function body a global may hold, whole or in a field of its struct literal. */
export interface GlobalFn { global: number; field: string | undefined; body: number }

export interface OpsType {
    type: TypeDescription;
    text: string;
    decl: AstNode | undefined;
    kind: TypeKind;
    flags: number;
    nparams: number;
    parts: number[];
    fits: number[];
    /** Original component positions, including scalar slots omitted from the reachability graph. */
    components?: { type: number; readonly: boolean; flows: boolean }[];
    /** The field names of a struct type, in order. */
    fields?: string[];
    /** The text of the element type of an array type, read where the element holds no object. */
    elem?: string;
}

/** What the lowering step writes for one program. */
export interface Lowered {
    bodies: Body[];
    contracts: Contract[];
    globals: Global[];
    gfns: GlobalFn[];
    types: OpsType[];
    nops: number;
    unhandled: number;
    /** Each form the lowering has no row for: `unhandled: <node>/<form> at <file>:<line>`. */
    reports: string[];
    /** Nodes the server's type provider failed on (it threw); the lowering read them as untyped. */
    typeFaults: string[];
    genericUses: number[];
}

/** The bit of parameter `param` in a mask of `mut` parameters: the parameters from the 62nd on share bit 61. */
export function mutBit(param: number): bigint {
    return 1n << BigInt(param < 61 ? param : 61);
}

export function typeOf(body: Body, value: number): number {
    return value >= 0 && value < body.nvalues ? body.types[value] ?? NONE : NONE;
}
