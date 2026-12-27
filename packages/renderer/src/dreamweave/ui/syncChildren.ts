/**
 * Make `parent` hold exactly `children`, in order, moving only what is out of place: a node that stays is never detached, so a list
 * that loses or gains one row lays out one row.
 */
export function syncChildren(parent: Element, children: readonly Element[]): void {
  const wanted = new Set<Node>(children);
  for (const node of [...parent.childNodes]) if (!wanted.has(node)) parent.removeChild(node);
  let at: ChildNode | null = parent.firstChild;
  for (const child of children) {
    if (child === at) at = at.nextSibling;
    else parent.insertBefore(child, at);
  }
}
