export const iterators = `
type Iterator<U, V> = interface {
    mut fn *hasNext() -> bool
    mut fn *next() -> (U, V)
}

type Iterable<U, V> = interface {
    fn *getIterator() -> Iterator<U, V>
}
`;