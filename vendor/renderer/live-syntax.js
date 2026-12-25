// Selection geometry shared by inline marks and read-only inline widgets.
// All positions are CodeMirror UTF-16 source positions. Never infer them
// from rendered HTML, DOM text or visual line wrapping.
const inlineOwners = new Set([
  'InlineCode', 'InlineMath', 'StrongEmphasis', 'Emphasis',
  'Strikethrough', 'Link', 'Image',
]);
const key = node => `${node.name}:${node.from}:${node.to}`;
const contains = (outer,inner) => outer.from<=inner.from && inner.to<=outer.to;
const strictlyContains = (outer,inner) => contains(outer,inner) &&
  (outer.from<inner.from || inner.to<outer.to);

/** Half-open overlap for nonempty selections; boundary access for a caret. */
export function sourceTouched(span, selection) {
  return selection.ranges.some(range => range.empty
    ? span.from <= range.head && range.head <= span.to
    : span.from < range.to && range.from < span.to);
}

/**
 * A collapsed caret activates just its smallest enclosing inline token.
 * At a shared endpoint, use the caret association if known, otherwise favor
 * the right token. At a nested boundary the innermost owner wins: its outer
 * semantic parent remains styled and its unrelated delimiters stay hidden.
 * Nonempty ranges expose intersected owners, except a strict ancestor of
 * the smallest owner containing the entire selection.
 */
export function inlineActivation(state, tree) {
  const caretOwners = new Map();
  const nonempty = [];
  for (const range of state.selection.ranges) {
    if (!range.empty) {
      let minimum=null;
      // If the entire selected substring belongs to a child owner, the
      // surrounding parent's source delimiters are outside the selection.
      for(let node=tree.resolve(range.from,1);node;node=node.parent){
        if(inlineOwners.has(node.name)&&node.from<=range.from&&range.to<=node.to){minimum=node;break;}
      }
      nonempty.push({range,minimum});continue;
    }
    const candidates = new Map();
    const preferred = range.assoc < 0 ? -1 : 1;
    for (const side of [preferred, -preferred]) {
      for (let node = tree.resolve(range.head, side); node; node = node.parent) {
        if (inlineOwners.has(node.name) && node.from <= range.head && range.head <= node.to && !candidates.has(key(node))) {
          candidates.set(key(node), node);
        }
      }
    }
    const owners = [...candidates.values()];
    // A candidate which strictly contains a smaller candidate is not the
    // smallest available unit. Iteration order resolves an adjacent tie.
    const owner = owners.find(node => !owners.some(other => strictlyContains(node,other)));
    if (owner) caretOwners.set(key(owner),owner);
  }
  const caretSpans=[...caretOwners.values()];
  return (node, includeDescendants=false) => caretOwners.has(key(node)) ||
    (includeDescendants && caretSpans.some(owner => contains(node,owner))) ||
    nonempty.some(({range:r,minimum}) => node.from < r.to && r.from < node.to &&
      (includeDescendants || !minimum || !strictlyContains(node,minimum)));
}
