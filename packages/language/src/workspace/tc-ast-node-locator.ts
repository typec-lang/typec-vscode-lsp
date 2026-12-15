import { type AstNode, DefaultAstNodeLocator } from 'langium';

/**
 * Node paths with each node's path kept: Langium builds a path from the root for every
 * reference and exported symbol, which costs the node's depth each time and makes a deeply
 * nested body index in quadratic time. A node never moves, so its path does not change.
 */
export class TypeCAstNodeLocator extends DefaultAstNodeLocator {
    private readonly paths = new WeakMap<AstNode, string>();

    override getAstNodePath(node: AstNode): string {
        const pending: AstNode[] = [];
        let path: string | undefined;
        for (let current: AstNode | undefined = node; current; current = current.$container) {
            const kept = this.paths.get(current);
            if (kept !== undefined) {
                path = kept;
                break;
            }
            if (!current.$container) {
                path = '';
                break;
            }
            pending.push(current);
        }
        for (let i = pending.length - 1; i >= 0; i--) {
            path = path + this.segmentSeparator + this.getPathSegment(pending[i]);
            this.paths.set(pending[i], path);
        }
        return path ?? '';
    }
}
