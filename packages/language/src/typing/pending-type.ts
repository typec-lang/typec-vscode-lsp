/**
 * A type asked while it is still being computed, inside a question that must not wait for it.
 *
 * The narrowing walk asks what the code of a site may write (a call, an operator, `new`, a
 * `foreach` over an object) to know whether a field path fact goes on past it (3.5.4). The
 * types of that site may depend on the very read being narrowed: `let cur = this.cells[i]`
 * at the head of a loop whose body later computes `k <= 1` from `cur`. The compiler answers
 * such a site with what is typed so far, and a site not typed yet ends the path fact. The
 * server types lazily, so "not typed yet" is a type asked again while it is computed: inside
 * `TypeCTypeProvider.whilePending`, that throws `PendingType` instead of giving a cut type,
 * nothing on the way is kept, and the walk ends the fact at the site.
 */
export class PendingType extends Error {
    constructor() {
        super('a type is asked while it is being computed');
    }
}

export function isPendingType(error: unknown): error is PendingType {
    return error instanceof PendingType;
}

/** For a `catch` that gives a fallback: a pending type is not a failure, it goes on up. */
export function rethrowPending(error: unknown): void {
    if (error instanceof PendingType) throw error;
}
