/**
 * The lowering's own check, port of the compiler's `tc_ops_verify.c`: values used where they
 * exist, blocks that nest, targets that match their bodies, slots set before they are read.
 */

import { BodyFlag, BodyKind, ContractFlag, NONE, Op, OpFlag, Part, SlotKind, Target, typeOf, type Body, type Lowered, type Operation } from './form.js';

class Verify {
    faults: string[] = [];
    private b!: Body;
    private at = 0;
    private part: number[] = [];
    private open: number[] = [];
    private opener: number[] = [];
    private last: number[] = [];
    private parts = 0;
    private set: boolean[] = [];
    private states: { before: boolean[]; seen: boolean[] }[] = [];

    constructor(private readonly p: Lowered) {}

    private fault(why: string): void {
        this.faults.push(`invalid: ${this.b.name} operation ${this.at}: ${why}`);
    }

    private use(v: number): void {
        if (v === NONE) return;
        if (v < 0 || v >= this.b.nvalues || this.part[v] < 0) { this.fault('a value that no operation made'); return; }
        for (let i = this.open.length - 1; i >= 0; i--) if (this.open[i] === this.part[v]) return;
        if (this.part[v]) this.fault('a value made in a block that has ended');
    }

    private make(v: number): void {
        if (v < 0 || v >= this.b.nvalues) { this.fault('a result id outside the body'); return; }
        if (this.part[v] >= 0) this.fault('a value made twice');
        this.part[v] = this.open.length ? this.open[this.open.length - 1] : 0;
    }

    private list(at: number): number {
        const pool = this.b.pool;
        if (at >= pool.length || pool[at] < 0 || at + pool[at] >= pool.length) { this.fault('a list outside the pool'); return 0; }
        return pool[at];
    }

    private uses(at: number, step: number): void {
        const n = this.list(at);
        for (let i = 0; i < n; i += step) this.use(this.b.pool[at + 1 + i]);
        for (let i = 1; step === 2 && i < n; i += 2)
            if (this.b.pool[at + 1 + i] >= this.b.names.length) this.fault('a field name outside the body');
    }

    private target(o: Operation): void {
        const p = this.p, n = this.list(o.args), call = o.kind === Op.CALL;
        switch (o.part) {
            case Target.BODY: {
                if (o.ref >= p.bodies.length) { this.fault('a target body outside the table'); return; }
                const t = p.bodies[o.ref];
                const value = t.fnValue;
                if (o.kind === Op.MAKEFN) {
                    if (n !== t.ncaptures) this.fault('captures that do not match the body');
                    if (!value && t.kind !== BodyKind.FN) this.fault('a function value of a body that is no function');
                    return;
                }
                if (value) this.fault('a call by name of a function value body');
                if (!call && t.kind !== BodyKind.FN) this.fault('a process entry that is no function');
                if (t.receiver < 0 && o.a !== NONE) this.fault('a receiver for a body that has none');
                if (t.receiver >= 0 && o.a === NONE) this.fault('no receiver for a body that has one');
                if (n !== t.params.length) this.fault('arguments that do not match the parameters of the body');
                break;
            }
            case Target.DECLARED: {
                if (o.ref >= p.contracts.length) { this.fault('a declared target outside the table'); return; }
                const c = p.contracts[o.ref];
                const receiver = (c.flags & ContractFlag.RECEIVER) !== 0;
                if (o.kind === Op.MAKEFN) break;
                if (n !== c.nparams) this.fault('arguments that do not match the parameters of the declared target');
                if (receiver && o.a === NONE) this.fault('no receiver for a declared method');
                if (!receiver && o.a !== NONE) this.fault('a receiver for a declared target that has none');
                break;
            }
            case Target.OPERATOR: case Target.UNKNOWN:
                if (o.ref >= this.b.names.length) this.fault('a name outside the body');
                if (o.part === Target.OPERATOR && n > 1) this.fault('an operator with more than one operand beside its receiver');
                break;
            case Target.VALUE:
                if (o.kind !== Op.SPAWN && o.kind !== Op.OWNER) this.fault('a value target on an operation that names its target');
                break;
            default:
                this.fault('a target of no kind');
        }
    }

    private results(o: Operation): void {
        const n = o.b > 1 ? o.b : 1;
        for (let i = 0; o.res >= 0 && i < n; i++) this.make(o.res + i);
    }

    private slot(s: number): boolean {
        if (s >= 0 && s < this.b.slots.length) return true;
        this.fault('a slot outside the body');
        return false;
    }

    private get(o: Operation): void {
        if (!this.slot(o.a)) return;
        const kind = this.b.slots[o.a].kind;
        if ((kind === SlotKind.LOCAL || kind === SlotKind.TEMP) && !this.set[o.a]) this.fault('a read of a slot that no path has set');
    }

    private setSlot(o: Operation): void {
        if (!this.slot(o.a)) return;
        const kind = this.b.slots[o.a].kind;
        if (kind === SlotKind.CAPTURE || kind === SlotKind.SELF) this.fault('a set of a capture');
        this.set[o.a] = true;
    }

    private opened(at: number, kind: Op): void {
        const ops = this.b.ops;
        if (at < 0 || at >= this.at || ops[at].kind !== kind || ops[at].b < this.at) this.fault('a jump to a block that is not open');
    }

    private block(o: Operation): void {
        const ops = this.b.ops, d = this.open.length - 1;
        if (o.kind === Op.BRANCH || o.kind === Op.LOOP || o.kind === Op.DO) {
            if (o.b <= this.at || o.b >= ops.length || ops[o.b].kind !== Op.END) this.fault('a block with no end');
            this.opener.push(this.at); this.last.push(this.at);
            this.open.push(++this.parts);
            this.states.push({ before: [...this.set], seen: this.set.map(() => false) });
            return;
        }
        if (!this.open.length) { this.fault('a part or an end of no block'); return; }
        const first = ops[this.opener[d]];
        if (ops[this.last[d]].a !== this.at) this.fault('a block part that the part before does not link to');
        if (o.kind === Op.ELSE && first.kind !== Op.BRANCH) this.fault('an else of a block that is no branch');
        if (o.kind === Op.STEP && (first.kind !== Op.LOOP || this.last[d] !== this.opener[d])) this.fault('a step that is not the one step of a loop');
        if (o.kind === Op.END && first.b !== this.at) this.fault('an end that its opener does not name');
        const state = this.states[d];
        if (first.kind === Op.BRANCH) {
            state.seen = state.seen.map((x, i) => x || this.set[i]);
            this.set = o.kind === Op.END ? [...state.seen] : [...state.before];
        }
        this.last[d] = this.at;
        if (o.kind === Op.END) { this.open.pop(); this.opener.pop(); this.last.pop(); this.states.pop(); }
        else this.open[d] = ++this.parts;
    }

    private operation(o: Operation): void {
        const p = this.p, b = this.b;
        switch (o.kind) {
            case Op.NEW:
                if (o.ref !== NONE && o.ref >= b.names.length) this.fault('a type name outside the body');
                this.uses(o.args, o.part === 0 ? 2 : 1);
                this.make(o.res);
                break;
            case Op.COPY: case Op.MAKECORO:
                this.use(o.a); this.make(o.res);
                if (o.kind === Op.COPY) this.use(o.b);
                if (o.kind === Op.COPY && (o.flags & OpFlag.ITEM) && o.b < 0) this.fault('an item of no value');
                break;
            case Op.READ: case Op.STORE:
                this.use(o.a);
                if (o.kind === Op.READ) this.make(o.res); else this.use(o.b);
                if (o.part > Part.FIELDS) this.fault('a part of no kind');
                if (o.part === Part.FIELD && o.ref >= b.names.length) this.fault('a field name outside the body');
                break;
            case Op.WRITE: case Op.FAIL: this.use(o.a); break;
            case Op.SEND: case Op.POST: this.use(o.a); this.use(o.b); break;
            case Op.ASK: this.use(o.a); this.use(o.b); if (o.res >= 0) this.make(o.res); break;
            case Op.CALL: case Op.SPAWN: case Op.OWNER:
                this.use(o.a); this.uses(o.args, 1); this.target(o);
                if (o.kind === Op.CALL) this.results(o); else this.make(o.res);
                break;
            case Op.MAKEFN: this.uses(o.args, 1); this.target(o); this.make(o.res); break;
            case Op.RUN: case Op.RESUME:
                this.use(o.a); this.uses(o.args, 1); this.results(o);
                if (o.ref && o.ref >= b.masks.length) this.fault('a mask outside the body');
                break;
            case Op.AWAIT: case Op.AWAITALL: this.use(o.a); this.results(o); break;
            case Op.YIELD: this.use(o.a); this.uses(o.args, 1); this.results(o); break;
            case Op.RETURN: this.use(o.a); this.uses(o.args, 1); break;
            case Op.PUBLISH: this.use(o.a); if (o.ref >= p.globals.length) this.fault('a global outside the table'); break;
            case Op.GLOBAL: this.make(o.res); if (o.ref >= p.globals.length) this.fault('a global outside the table'); break;
            case Op.GET: this.get(o); this.make(o.res); break;
            case Op.SET: this.setSlot(o); this.use(o.b); break;
            case Op.BREAK: case Op.BREAKIF: case Op.CONTINUE: this.opened(o.a, Op.LOOP); break;
            case Op.LEAVE: this.opened(o.a, Op.DO); break;
            case Op.BRANCH: case Op.ELSE: case Op.LOOP: case Op.STEP: case Op.DO: case Op.END: this.block(o); break;
            default: this.fault('an operation of no kind');
        }
    }

    body(b: Body): void {
        this.b = b; this.parts = 0;
        this.open = []; this.opener = []; this.last = []; this.states = [];
        this.part = Array(b.nvalues).fill(-1);
        this.set = b.slots.map(() => false);
        this.at = 0;
        for (const s of b.slots) {
            if (s.kind !== SlotKind.CAPTURE && s.kind !== SlotKind.SELF) continue;
            if (b.parent < 0 || s.outer < 0 || s.outer >= this.p.bodies[b.parent].slots.length) this.fault('a capture of no slot of the body around');
        }
        for (let v = 0; v < b.nvalues; v++) if (typeOf(b, v) >= this.p.types.length) this.fault('a value type outside the table');
        if (b.origin !== NONE && (!(b.flags & BodyFlag.INSTANCE) || b.origin < 0 || b.origin >= this.p.bodies.length ||
            !(this.p.bodies[b.origin].flags & BodyFlag.GENERIC)))
            this.fault('an origin that is no generic body');
        for (this.at = 0; this.at < b.ops.length; this.at++) this.operation(b.ops[this.at]);
        if (this.open.length) this.fault('a block left open at the end of the body');
    }
}

/** The faults of the lowering of a program; none is expected. */
export function verify(p: Lowered): string[] {
    const v = new Verify(p);
    for (const b of p.bodies) v.body(b);
    return v.faults;
}
