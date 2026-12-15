/**
 * The checker's types as the lowering reads them. The compiler's lowering asks its checker
 * a few questions about a type: does a value of it hold an object (`ops_plain`), what is it
 * without `?` and `const` (`ops_bare`), is it read-only (`sem_readonly`), how is it written
 * (`tc_sem_to_string`). These answer them over the language server's type descriptions.
 */

import { AstUtils, type AstNode } from 'langium';
import * as ast from '../generated/ast.js';
import type { TypeCServices } from '../type-c-module.js';
import {
    isArrayType, isClassType, isConstType, isCoroutineType, isEnumType, isFunctionType, isGenericType, isImplementationType,
    isInterfaceType, isJoinType, isMetaClassType, isNullableType, isOpaqueType, isProcessType, isChannelType, isReceiverType,
    isReferenceType, isSelfType, isSenderType, isStringEnumType, isStringLiteralType, isStructType, isTupleType, isUnionType, isVariantConstructorType,
    isVariantType, TypeKind as K, type TypeDescription
} from '../typing/type-c-types.js';

/** The shape of a type, as the compiler's `tc_sem_kind` tells them apart. */
export type Shape =
    | 'plain' | 'error' | 'any' | 'array' | 'tuple' | 'union' | 'join' | 'function' | 'struct' | 'nominal' | 'named';

/** The built-in types the lowering tells apart. */
export type Builtin = 'process' | 'shared' | 'channel' | 'sender' | 'receiver' | 'inbox' | 'coroutine';

export class Sems {
    private readonly texts = new WeakMap<TypeDescription, string>();

    /**
     * With `checked`, types are written as the checker writes them for its type records
     * (`@Type`): a string literal type as its literal, a join written in a type as its members.
     * The lowering writes them as `string` and as the joined interface.
     */
    constructor(private readonly services: TypeCServices, private readonly checked = false) {}

    private get provider() { return this.services.typing.TypeProvider; }

    /** One level of reference, `Self` and `this` resolved; the result keeps its `?` and `const`. */
    resolve(t: TypeDescription): TypeDescription {
        for (let i = 0; i < 16; i++) {
            if (isReferenceType(t)) {
                const r = this.provider.resolveReference(t);
                if (r === t) return t;
                t = r;
            } else if (isSelfType(t)) {
                const r = this.provider.selfContextType(t);
                if (!r || r === t) return t;
                t = r;
            } else return t;
        }
        return t;
    }

    /** `t` without `?` and `const` around it; a reference stays a reference (it names the type). */
    bare(t: TypeDescription | undefined): TypeDescription | undefined {
        for (let i = 0; t && i < 32; i++) {
            if (isNullableType(t) || isConstType(t)) t = t.baseType;
            else if (isSelfType(t)) { const r = this.provider.selfContextType(t); if (!r || r === t) return t; t = r; }
            else if (isReferenceType(t) && !this.named(t)) { const r = this.provider.resolveReference(t); if (r === t) return t; t = r; }
            else return t;
        }
        return t;
    }

    /** A reference that names a type of its own: a class, struct, variant, interface, impl, enum or handle. */
    private named(t: TypeDescription): boolean {
        if (!isReferenceType(t)) return false;
        const r = this.resolve(t);
        return isClassType(r) || isStructType(r) || isVariantType(r) || isInterfaceType(r) || isImplementationType(r) ||
            isEnumType(r) || isOpaqueType(r) || isStringEnumType(r) || isVariantConstructorType(r);
    }

    /** The declaration a type names: of a class, struct, variant, interface, impl, enum or handle. */
    decl(t: TypeDescription | undefined): ast.TypeDeclaration | undefined {
        const b = this.bare(t);
        if (!b) return undefined;
        if (isReferenceType(b)) return b.declaration;
        if (isVariantConstructorType(b)) return b.variantDeclaration;
        if (isMetaClassType(b)) return this.declOfNode(b.baseClass.node);
        if (isClassType(b) || isInterfaceType(b) || isImplementationType(b) || isVariantType(b) || isStructType(b)) return this.declOfNode(b.node);
        return undefined;
    }

    private declOfNode(node: AstNode | undefined): ast.TypeDeclaration | undefined {
        const d = node?.$container;
        return ast.isTypeDeclaration(d) ? d : undefined;
    }

    /** What the declaration of a type defines: `class`, `struct`, `variant`, `interface`, `impl`, `enum`, `opaque` or undefined. */
    declKind(d: ast.TypeDeclaration | undefined): 'class' | 'struct' | 'variant' | 'interface' | 'impl' | 'enum' | 'opaque' | undefined {
        let def: ast.DataType | undefined = d?.definition;
        for (let i = 0; def && i < 16; i++) {
            if (ast.isClassType(def)) return 'class';
            if (ast.isStructType(def)) return 'struct';
            if (ast.isVariantType(def)) return 'variant';
            if (ast.isInterfaceType(def) || ast.isJoinType(def)) return ast.isInterfaceType(def) ? 'interface' : undefined;
            if (ast.isImplementationType(def)) return 'impl';
            if (ast.isEnumType(def) || ast.isStringEnumType(def)) return 'enum';
            if (ast.isOpaqueType(def)) return 'opaque';
            if (ast.isReferenceType(def) && !def.parent && ast.isTypeDeclaration(def.field?.ref)) def = def.field.ref.definition;
            else return undefined;
        }
        return undefined;
    }

    builtin(t: TypeDescription | undefined): Builtin | undefined {
        const b = this.bare(t);
        if (!b) return undefined;
        if (isProcessType(b)) return b.isShared ? 'shared' : 'process';
        if (isChannelType(b)) return 'channel';
        if (isSenderType(b)) return 'sender';
        if (isReceiverType(b)) return b.isInbox ? 'inbox' : 'receiver';
        if (isCoroutineType(b)) return 'coroutine';
        return undefined;
    }

    /** The shape of `t` without `?` and `const`. */
    shape(t: TypeDescription | undefined): Shape {
        const b = this.bare(t);
        if (!b) return 'error';
        if (this.plain(b)) return 'plain';
        if (isReferenceType(b)) {
            const r = this.resolve(b);
            if (isStructType(r) && !b.declaration.genericParameters.length) return 'struct';
            return 'nominal';
        }
        switch (b.kind) {
            case K.Array: return 'array';
            case K.Tuple: return 'tuple';
            case K.Union: return 'union';
            case K.Join: return 'join';
            case K.Function: return 'function';
            case K.Struct: return 'struct';
            case K.Generic: return 'named';
            case K.Any: return 'any';
            case K.Error: return 'error';
            case K.Class: case K.Interface: case K.Variant: case K.VariantConstructor: case K.Implementation: case K.MetaClass:
            case K.Process: case K.Channel: case K.Sender: case K.Receiver: case K.Coroutine: case K.Opaque:
                return 'nominal';
            default:
                return 'error';
        }
    }

    /** Parameter data with a const view, excluding handles and callable values. */
    hasConstView(t: TypeDescription): boolean {
        const b = this.bare(t);
        if (!b) return false;
        if (isTupleType(b)) return b.elementTypes.some(m => this.hasConstView(m));
        if (isUnionType(b)) return b.types.some(m => this.hasConstView(m));
        switch (this.shape(b)) {
            case 'array': case 'struct': case 'join': case 'named': return true;
            case 'nominal': return !this.builtin(b) && !isOpaqueType(this.resolve(b)) && this.declKind(this.decl(b)) !== 'impl';
            default: return false;
        }
    }

    /** Whether a value of the type holds no object (`ops_plain`). */
    plain(t: TypeDescription | undefined, depth = 0): boolean {
        if (!t || depth > 32) return false;
        switch (t.kind) {
            case K.Void: case K.Null: case K.Never: case K.Int: case K.Uint: case K.Byte: case K.F32: case K.F64:
            case K.Bool: case K.String: case K.StringLiteral: case K.Enum: case K.StringEnum: case K.MetaEnum:
                return true;
            case K.Nullable: case K.Const:
                return (isNullableType(t) || isConstType(t)) && this.plain(t.baseType, depth + 1);
            case K.Union:
                return isUnionType(t) && t.types.length > 0 && t.types.every(m => this.plain(m, depth + 1));
            case K.Opaque:
                return isOpaqueType(t) && !t.isPtr;
            case K.Reference: {
                const r = this.resolve(t);
                return r !== t && this.plain(r, depth + 1);
            }
            default:
                return false;
        }
    }

    /** Whether the type is read-only (`sem_readonly`): const at its top, or a union or tuple of const parts. */
    /** An array whose elements are read-only (`sem_holds_readonly`): a slice, a spread or a literal of const values. */
    holdsReadonly(t: TypeDescription | undefined): boolean {
        while (t && isNullableType(t)) t = t.baseType;
        if (t && isReferenceType(t) && !this.named(t)) return this.holdsReadonly(this.resolve(t));
        return !!t && isArrayType(t) && (this.readonly(t.elementType) || this.holdsReadonly(t.elementType));
    }

    readonly(t: TypeDescription | undefined): boolean {
        while (t && isNullableType(t)) t = t.baseType;
        if (!t) return false;
        if (isConstType(t)) return true;
        if (isReferenceType(t) && !this.named(t)) return this.readonly(this.resolve(t));
        const parts = isUnionType(t) ? t.types : isTupleType(t) ? t.elementTypes : undefined;
        if (!parts || parts.length === 0) return false;
        let any = false;
        for (const m of parts) {
            if (this.readonly(m)) any = true;
            else if (!this.primitive(m)) return false;
        }
        return any;
    }

    private primitive(t: TypeDescription): boolean {
        return [K.Void, K.Null, K.Never, K.Int, K.Uint, K.Byte, K.F32, K.F64, K.Bool, K.String, K.StringLiteral, K.Error, K.Any].includes(t.kind);
    }

    /** The element of an array, the value of a nullable. */
    elem(t: TypeDescription | undefined): TypeDescription | undefined {
        const b = this.bare(t);
        return b && isArrayType(b) ? b.elementType : undefined;
    }

    /** The parts of a tuple type; undefined for any other type. */
    tuple(t: TypeDescription | undefined): readonly TypeDescription[] | undefined {
        let b = t;
        for (let i = 0; b && i < 8 && (isConstType(b) || isNullableType(b) || (isReferenceType(b) && !this.named(b))); i++)
            b = isConstType(b) || isNullableType(b) ? b.baseType : this.resolve(b);
        return b && isTupleType(b) ? b.elementTypes : undefined;
    }

    /** The function type of a function value, of a coroutine instance's body, or of a type parameter's bound. */
    fnType(t: TypeDescription | undefined): TypeDescription | undefined {
        let b = this.bare(t);
        if (b && isGenericType(b) && b.constraint) b = this.bare(b.constraint);
        return b && (isFunctionType(b) || isCoroutineType(b)) ? b : undefined;
    }

    /** The name a nominal or named struct type has, with its namespaces (`geo.Box`). */
    declName(d: AstNode): string {
        let name = 'name' in d && typeof d.name === 'string' ? d.name : '';
        for (let c = d.$container; c; c = c.$container) if (ast.isNamespaceDecl(c)) name = `${c.name}.${name}`;
        return name;
    }

    /** The type written as the compiler writes it (`tc_sem_to_string`). */
    text(t: TypeDescription): string {
        let s = this.texts.get(t);
        if (s === undefined) { s = this.write(t, 0, 0); this.texts.set(t, s); }
        return s;
    }

    private write(t: TypeDescription, depth: number, guard: number): string {
        if (guard > 40) return '?';
        const g = guard + 1;
        if (isConstType(t)) {
            const base = t.baseType;
            const b = this.bare(base);
            const grouped = !!b && (isArrayType(b) || isJoinType(b));
            const inner = this.write(base, depth, g);
            return grouped ? `const (${inner})` : `const ${inner}`;
        }
        if (isArrayType(t)) return `${this.operand(t.elementType, true, depth, g)}[]`;
        if (isNullableType(t)) return `${this.operand(t.baseType, true, depth, g)}?`;
        if (isTupleType(t)) return `(${t.elementTypes.map(m => this.write(m, depth + 1, g)).join(', ')})`;
        if (isUnionType(t)) return t.types.map(m => this.operand(m, false, depth, g)).join(' | ');
        if (this.checked && isStringLiteralType(t)) return JSON.stringify(t.value);
        if (this.checked && isStringEnumType(t)) return t.values.map(v => JSON.stringify(v)).join(' | ');
        if (this.checked && isInterfaceType(t) && ast.isJoinType(t.node)) {
            return [t.node.left, t.node.right].map(m => this.operand(this.provider.getType(m), false, depth, g)).join(' & ');
        }
        if (isJoinType(t)) return t.types.map(m => this.operand(m, false, depth, g)).join(' & ');
        if (isFunctionType(t)) {
            const ps = t.parameters.map(p => `${p.isMut ? 'mut ' : ''}${p.flows ? '*' : ''}_: ${this.write(p.type, depth, g)}`).join(', ');
            return `${t.fnType === 'cfn' ? 'cfn' : 'fn'}(${ps}) -> ${t.returnsNew ? 'new ' : ''}${this.write(t.returnType, depth, g)}`;
        }
        if (isCoroutineType(t)) {
            const ps = t.parameters.map(p => `${p.isMut ? 'mut ' : ''}${p.flows ? '*' : ''}_: ${this.write(p.type, depth + 1, g)}`).join(', ');
            return `coro(${ps}) -> ${this.write(t.yieldType, depth + 1, g)}`;
        }
        if (isStructType(t)) {
            const d = this.declOfNode(t.node);
            if (d) return this.declName(d);
            return `${depth > 0 ? '{ ' : 'struct { '}${t.fields.map(f => `${f.name}: ${this.write(f.type, depth, g)}`).join(', ')} }`;
        }
        if (isReferenceType(t)) {
            if (!this.named(t)) return this.write(this.resolve(t), depth, g);
            const args = t.genericArgs.length ? `<${t.genericArgs.map(a => this.write(a, depth + 1, g)).join(', ')}>` : '';
            return `${this.declName(t.declaration)}${args}`;
        }
        if (isVariantConstructorType(t)) {
            const name = t.variantDeclaration ? this.declName(t.variantDeclaration) : 'variant';
            const args = t.genericArgs.length ? `<${t.genericArgs.map(a => this.write(a, depth + 1, g)).join(', ')}>` : '';
            return `${name}.${t.constructorName}${args}`;
        }
        if (isInterfaceType(t) && t.commonOf) return `common(${t.commonOf[0]}, ${t.commonOf[1]})`;
        if (t.kind === K.Class || t.kind === K.Interface || t.kind === K.Variant || t.kind === K.Implementation) {
            const d = this.declOfNode(t.node);
            const args = isClassType(t) && t.genericArgs.length ? `<${t.genericArgs.map(a => this.write(a, depth + 1, g)).join(', ')}>` : '';
            return d ? `${this.declName(d)}${args}` : t.toString();
        }
        if (isGenericType(t)) return t.name;
        if (isProcessType(t)) return `${t.isShared ? 'shared' : 'process'}<${this.write(t.valueType, depth + 1, g)}>`;
        if (isChannelType(t)) return `channel<${this.write(t.elementType, depth + 1, g)}>`;
        if (isSenderType(t)) return `sender<${this.write(t.elementType, depth + 1, g)}>`;
        if (isReceiverType(t)) return `${t.isInbox ? 'inbox' : 'receiver'}<${this.write(t.elementType, depth + 1, g)}>`;
        if (isOpaqueType(t)) return t.name;
        if (t.kind === K.Error) return '<error>';
        if (t.kind === K.StringLiteral || t.kind === K.StringEnum) return 'string';
        if (isSelfType(t)) {
            const r = this.provider.selfContextType(t);
            return r ? this.write(r, depth, g) : 'Self';
        }
        return t.kind;
    }

    private operand(t: TypeDescription, beforeSuffix: boolean, depth: number, guard: number): string {
        const r = isReferenceType(t) && !this.named(t) ? this.resolve(t) : t;
        const group = isFunctionType(r) || isCoroutineType(r) || (beforeSuffix && (isUnionType(r) || isJoinType(r) ||
            (this.checked && ((isStringEnumType(r) && r.values.length > 1) || (isInterfaceType(r) && ast.isJoinType(r.node))))));
        const s = this.write(t, depth, guard);
        return group ? `(${s})` : s;
    }

    /** The innermost type declaration around a node: of a class, interface or impl body. */
    ownerDecl(node: AstNode): ast.TypeDeclaration | undefined {
        const proto = AstUtils.getContainerOfType(node, ast.isStructPrototypeDeclaration);
        if (proto) return ast.isTypeDeclaration(proto.target?.ref) ? proto.target.ref : undefined;
        return AstUtils.getContainerOfType(node, ast.isTypeDeclaration);
    }
}
