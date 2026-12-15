export const arrayPrototype = `
/**
 * @file ArrayPrototypes.tc
 * @brief: Provides builtin prototypes for arrays, used only by the LSP.
 */
prototype for array {
    /**
     * @brief: Returns the length of the array.
     */
    length: uint
    
    /**
     * @brief: Resizes the array to the given length; it may only shrink or keep the length.
     * @param newLength: The new length of the array.
     */
    mut fn resize<T>(newLength: uint) -> void

    /**
     * @brief: Resizes the array to the given length, filling new slots with the fill value.
     * @param newLength: The new length of the array.
     * @param initValue: The value of every added slot.
     */
    mut fn resize<T>(newLength: uint, mut *initValue: T) -> void

    /**
     * @brief: Returns a fresh array containing the selected range.
     * @param start: The start index of the slice.
     * @param end: The end index of the slice.
     */
    fn *slice<T>(start: uint, end: uint) -> new T[]

    /**
     * @brief: Appends an element to the end of the array.
     * @param value: The element to append.
     * @example: [1, 2, 3].push(4) -> array becomes [1, 2, 3, 4]
     */
    mut fn push<T>(mut *value: T) -> void

    /**
     * @brief: Removes and returns the last element of the array. Traps if the array is empty.
     * @return: The last element of the array.
     * @example: [1, 2, 3].pop() -> returns 3, array becomes [1, 2]
     */
    mut fn *pop<T>() -> T

    /**
     * @brief: Inserts an element at the given index, shifting subsequent elements right. Traps if index > length.
     * @param index: The index at which to insert the element.
     * @param value: The element to insert.
     * @example: [1, 2, 3].insert(1, 10) -> array becomes [1, 10, 2, 3]
     */
    mut fn insert<T>(index: uint, mut *value: T) -> void

    /**
     * @brief: Removes and returns the element at the given index, shifting subsequent elements left. Traps if index >= length.
     * @param index: The index of the element to remove.
     * @return: The removed element.
     * @example: [1, 2, 3].remove(1) -> returns 2, array becomes [1, 3]
     */
    mut fn *remove<T>(index: uint) -> T

    /**
     * @brief: Creates and returns a new array containing elements from both arrays. Neither source is modified.
     * @param other: The array to concatenate with.
     * @return: A new array containing elements from both arrays.
     * @example: [1, 2].concat([3, 4]) -> [1, 2, 3, 4]
     */
    fn *concat<T>(*other: T[]) -> new T[]

    /**
     * @brief: Byte arrays only. Returns a byte array with its own backing storage and the same bytes.
     * @return: A new byte array holding the same bytes.
     * @example: let b = a.copy() -> b[0] = 9 leaves a unchanged
     */
    fn copy<T>() -> T[]

    /**
     * @brief: Copies all elements of src into this array starting at start, overwriting in place. Traps if start + src.length > length.
     * @param start: The destination index at which to start writing.
     * @param src: The array whose elements are copied in.
     * @example: let a = [1, 2, 3, 4]; a.copyFrom(1, [9, 9]) -> a becomes [1, 9, 9, 4]
     */
    mut fn copyFrom<T>(start: uint, *src: T[]) -> void

    /**
     * @brief: Returns the index of the first occurrence of the value, or max uint if not found.
     * @param value: The value to search for.
     * @return: The index of the first occurrence, or max uint (the not-found sentinel) if not found.
     * @example: [10, 20, 30].indexOf(20) -> 1
     * @example: [10, 20, 30].indexOf(99) -> max uint
     */
    fn indexOf<T>(value: T) -> uint

    /**
     * @brief: Returns true if the array contains the given value, false otherwise.
     * @param value: The value to search for.
     * @return: true if the value is found, false otherwise.
     * @example: [1, 2, 3].contains(2) -> true
     * @example: [1, 2, 3].contains(5) -> false
     */
    fn contains<T>(value: T) -> bool
}
`;