const lifecycleMonthNumbers: Record<string, number> = {
  jan: 0,
  january: 0,
  feb: 1,
  february: 1,
  mar: 2,
  march: 2,
  apr: 3,
  april: 3,
  may: 4,
  jun: 5,
  june: 5,
  jul: 6,
  july: 6,
  aug: 7,
  august: 7,
  sep: 8,
  sept: 8,
  september: 8,
  oct: 9,
  october: 9,
  nov: 10,
  november: 10,
  dec: 11,
  december: 11,
};

function parseLifecycleDate(text: string): string | null {
  const isoDate = text.match(/\b(20\d{2})-(\d{2})-(\d{2})\b/)?.slice(1);
  const longDate = text.match(
    /\b(Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:t(?:ember)?)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\.?\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(20\d{2})\b/i,
  )?.slice(1);
  if (isoDate) {
    const [yearText, monthText, dayText] = isoDate;
    const year = Number(yearText);
    const month = Number(monthText);
    const day = Number(dayText);
    const date = new Date(Date.UTC(year, month - 1, day));
    if (
      date.getUTCFullYear() === year &&
      date.getUTCMonth() === month - 1 &&
      date.getUTCDate() === day
    ) {
      return `${yearText}-${monthText}-${dayText}`;
    }
    return null;
  }
  if (!longDate) return null;

  const [monthText, dayText, yearText] = longDate;
  const year = Number(yearText);
  const month = lifecycleMonthNumbers[monthText!.replace(/\.$/, "").toLowerCase()];
  const day = Number(dayText);
  if (month === undefined) return null;
  const date = new Date(Date.UTC(year, month, day));
  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month ||
    date.getUTCDate() !== day
  ) {
    return null;
  }
  return date.toISOString().slice(0, 10);
}

export function extractEffectiveDate(content: string): string | null {
  const effectiveContext = content.match(
    /\b(?:effective(?:\s+date|\s+on)?|retirement\s+date|retire(?:ment)?\s+(?:on|by)|deprecation\s+date|sunset\s+date|shutdown\s+date|ends?\s+(?:on|by)|starts?\s+(?:on|from)|available\s+(?:on|from)|beginning\s+on|takes?\s+effect\s+(?:on|from))\b.{0,100}/i,
  )?.[0];
  if (effectiveContext) {
    const explicitDate = parseLifecycleDate(effectiveContext);
    if (explicitDate) return explicitDate;
  }

  // Some lifecycle tables place the shutdown date in a separate first column
  // and only show "Deprecated" in the model's status column. When the header
  // is absent from the changed row, use the date nearest that lifecycle status.
  const lifecycleStatus = content.match(/\b(?:deprecated|retirement|shutdown)\b/i);
  if (!lifecycleStatus) return null;
  const datePattern =
    /\b(?:Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:t(?:ember)?)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\.?\s+\d{1,2}(?:st|nd|rd|th)?,?\s+20\d{2}\b|\b20\d{2}-\d{2}-\d{2}\b/gi;
  const dates = [...content.matchAll(datePattern)]
    .map((match) => ({
      date: parseLifecycleDate(match[0]),
      index: match.index ?? 0,
    }))
    .filter((candidate): candidate is { date: string; index: number } =>
      candidate.date !== null
    );
  return dates.sort((left, right) =>
    Math.abs(left.index - (lifecycleStatus.index ?? 0)) -
    Math.abs(right.index - (lifecycleStatus.index ?? 0))
  )[0]?.date ?? null;
}
