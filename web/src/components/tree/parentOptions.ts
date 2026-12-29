import type { TreeNode } from "../../api";

/** The value of the space root among the places of a page: a Select has no null. */
export const ROOT = "__root__";
/** A function, so the label follows the language of the moment. */
export const rootOption = () => ({ value: ROOT, label: "Корінь простору" });

/** A page and every page below it. */
export function branchOf(nodes: readonly TreeNode[], rootId: string): Set<string> {
    const branch = new Set([rootId]);
    let size: number;
    do {
        size = branch.size;
        for (const node of nodes) if (node.parentId && branch.has(node.parentId)) branch.add(node.id);
    } while (branch.size > size);
    return branch;
}

/** The pages a page can be put under, each named by its path from the root. */
export function parentOptions(nodes: readonly TreeNode[], allowed: (node: TreeNode) => boolean): { value: string; label: string }[] {
    const byId = new Map(nodes.map((node) => [node.id, node]));
    const pathOf = (node: TreeNode): string => {
        const parts: string[] = [];
        const seen = new Set<string>();
        let current: TreeNode | undefined = node;
        while (current && !seen.has(current.id)) {
            seen.add(current.id);
            parts.unshift(current.title || "Без назви");
            current = current.parentId ? byId.get(current.parentId) : undefined;
        }
        return parts.join(" / ");
    };
    return nodes.filter(allowed).map((node) => ({ value: node.id, label: pathOf(node) }));
}
