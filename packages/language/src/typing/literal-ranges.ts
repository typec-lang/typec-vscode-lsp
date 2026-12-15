import { TypeKind } from "./type-c-types.js";

/** The value of a well-spelled integer literal token, without sign or suffix. */
export function integerLiteralValue(image: string): bigint | undefined {
    const digits = image.replace(/_/g, '').replace(/[ui]$/, '');
    try {
        return BigInt(digits);
    } catch {
        return undefined;
    }
}

/** The values each integer type holds (2.9.9.2). */
export const RANGES: Partial<Record<TypeKind, { min: bigint; max: bigint; text: string }>> = {
    [TypeKind.Byte]: { min: 0n, max: 255n, text: '0 to 255' },
    [TypeKind.Int]: { min: -(2n ** 63n), max: 2n ** 63n - 1n, text: '-9223372036854775808 to 9223372036854775807' },
    [TypeKind.Uint]: { min: 0n, max: 2n ** 64n - 1n, text: '0 to 18446744073709551615' },
};
