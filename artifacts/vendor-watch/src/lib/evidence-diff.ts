export type DifferencePart = { text: string; changed: boolean };

export function compareWords(before: string, after: string) {
  const oldTokens = before.match(/\s+|\S+/g) ?? [];
  const newTokens = after.match(/\s+|\S+/g) ?? [];
  const old: DifferencePart[] = [];
  const fresh: DifferencePart[] = [];
  const append = (parts: DifferencePart[], text: string, changed: boolean) => {
    const last = parts[parts.length - 1];
    if (last?.changed === changed) last.text += text;
    else parts.push({ text, changed });
  };
  // Bound work for unusually large paragraphs while retaining exact source text.
  if (oldTokens.length * newTokens.length > 2_000_000) {
    let start = 0;
    while (start < oldTokens.length && start < newTokens.length && oldTokens[start] === newTokens[start]) start++;
    let end = 0;
    while (end < oldTokens.length - start && end < newTokens.length - start &&
      oldTokens[oldTokens.length - 1 - end] === newTokens[newTokens.length - 1 - end]) end++;
    for (const [parts, tokens] of [[old, oldTokens], [fresh, newTokens]] as const) {
      append(parts, tokens.slice(0, start).join(''), false);
      append(parts, tokens.slice(start, tokens.length - end).join(''), true);
      append(parts, tokens.slice(tokens.length - end).join(''), false);
    }
    return { old, fresh };
  }
  const lengths = Array.from({ length: oldTokens.length + 1 }, () => new Uint16Array(newTokens.length + 1));
  for (let i = oldTokens.length - 1; i >= 0; i--) {
    for (let j = newTokens.length - 1; j >= 0; j--) {
      lengths[i][j] = oldTokens[i] === newTokens[j]
        ? lengths[i + 1][j + 1] + 1 : Math.max(lengths[i + 1][j], lengths[i][j + 1]);
    }
  }
  let i = 0;
  let j = 0;
  while (i < oldTokens.length || j < newTokens.length) {
    if (i < oldTokens.length && j < newTokens.length && oldTokens[i] === newTokens[j]) {
      append(old, oldTokens[i++], false);
      append(fresh, newTokens[j++], false);
    } else if (i < oldTokens.length && (j === newTokens.length || lengths[i + 1][j] >= lengths[i][j + 1])) {
      append(old, oldTokens[i++], true);
    } else {
      append(fresh, newTokens[j++], true);
    }
  }
  return { old, fresh };
}

export function buildExcerptComparison(beforeText: string, afterText: string) {
  const paragraphs = (text: string) => text.split(/\n\s*\n/).map(part => part.trim()).filter(Boolean);
  const before = paragraphs(beforeText);
  const after = paragraphs(afterText);
  if (before.length * after.length > 2_000_000) {
    return { rows: [compareWords(beforeText, afterText)], shared: [] as string[] };
  }
  const lengths = Array.from({ length: before.length + 1 }, () => new Uint16Array(after.length + 1));
  for (let i = before.length - 1; i >= 0; i--) {
    for (let j = after.length - 1; j >= 0; j--) {
      lengths[i][j] = before[i] === after[j]
        ? lengths[i + 1][j + 1] + 1 : Math.max(lengths[i + 1][j], lengths[i][j + 1]);
    }
  }
  const rows: ReturnType<typeof compareWords>[] = [];
  const shared: string[] = [];
  const old: string[] = [];
  const fresh: string[] = [];
  const flush = () => {
    for (let index = 0; index < Math.max(old.length, fresh.length); index++) {
      rows.push(compareWords(old[index] ?? '', fresh[index] ?? ''));
    }
    old.length = 0;
    fresh.length = 0;
  };
  let i = 0;
  let j = 0;
  while (i < before.length || j < after.length) {
    if (i < before.length && j < after.length && before[i] === after[j]) {
      flush();
      shared.push(before[i++]);
      j++;
    } else if (i < before.length && (j === after.length || lengths[i + 1][j] >= lengths[i][j + 1])) {
      old.push(before[i++]);
    } else {
      fresh.push(after[j++]);
    }
  }
  flush();
  return { rows, shared };
}