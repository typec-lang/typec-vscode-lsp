export const iterators = `
/** Traverses key-value pairs. Check \`hasNext()\` before calling \`next()\`. */
type Iterator<U, V> = interface {
    /** Returns true when another key-value pair is available. */
    mut fn *hasNext() -> bool
    /** Advances the iterator and returns the next key and value as a pair. */
    mut fn *next() -> (U, V)
}

/** Provides an iterator that yields keys of type \`U\` and values of type \`V\` for \`foreach\`. */
type Iterable<U, V> = interface {
    /** Returns the iterator used to traverse this collection in a \`foreach\` loop. */
    fn *getIterator() -> Iterator<U, V>
}
`;
