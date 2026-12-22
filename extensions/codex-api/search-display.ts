export interface CodexSearchSource {
  type?: string;
  refId?: string;
  title: string;
  domain?: string;
  url?: string;
  snippet?: string;
}

export interface CodexSearchDocument {
  source?: CodexSearchSource;
  body: string;
}

export type CodexSearchLookupType = "weather" | "finance" | "sports" | "time" | "data";

export interface CodexSearchLookupSection {
  title?: string;
  lines: string[];
}

export interface CodexSearchLookup {
  type: CodexSearchLookupType;
  /** Zero-based position of the corresponding item in the tool arguments. */
  requestIndex?: number;
  title: string;
  summary?: string;
  sections: CodexSearchLookupSection[];
}

export type CodexSearchDisplay =
  | { kind: "sources"; sources: CodexSearchSource[] }
  | { kind: "mixed"; sources: CodexSearchSource[]; lookups: CodexSearchLookup[]; documents?: CodexSearchDocument[]; body?: string }
  | {
      kind: "document";
      source?: CodexSearchSource;
      body: string;
      /** One entry per open/click/find/screenshot result block. */
      documents?: CodexSearchDocument[];
    }
  | { kind: "lookups"; lookups: CodexSearchLookup[] }
  | { kind: "data"; body: string };

export type CodexSearchDisplayLineRole =
  | "title"
  | "url"
  | "body"
  | "hint"
  | "warning"
  | "error";

export interface CodexSearchDisplayLine {
  role: CodexSearchDisplayLineRole;
  text: string;
  /** Styled keyHint kept separate so renderers do not recolor it. */
  expandHint?: string;
  /** Plain summary so the renderer can fit the key binding independently. */
  hiddenSummary?: string;
}

const PREVIEW_ITEMS = 3;
const PREVIEW_ROWS = 5; // Includes warnings and the optional expand hint.
// Short backend separators may be glued to prose. Require a recognizable
// result header after them so ordinary dashed text and URL paths stay intact.
const RESULT_SEPARATOR = /\s*-{40,}\s*|\s*-{3,}\s*(?=(?:[^\r\n]+\(https?:\/\/[^\r\n]+\)[ \t]*\r?\n[ \t]*cite|cite(?:turn\d+)?(?:forecast|weather|finance|sports|time)\d+|cite[ \t]*The time in UTC))/;
const CITATION_MARKER = /cite[^]*|cite/g;
const WORD_LIMIT = /\[wordlim:\s*[^\]]+\]/gi;
const SEARCH_METADATA = /^(?:(?:Published|Crawled):\s*[^;]+;\s*)+/i;
const URL_DECODE_PASSES = 12;

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function stringField(value: Record<string, unknown>, ...names: string[]): string | undefined {
  for (const name of names) {
    const field = value[name];
    if (typeof field === "string" && field.trim()) return field.trim();
  }
  return undefined;
}

function cleanInline(value: string): string {
  return value
    .replace(CITATION_MARKER, "")
    .replace(WORD_LIMIT, "")
    .trim()
    .replace(SEARCH_METADATA, "")
    .replace(/^#{1,6}\s+/, "")
    .replace(/\s+/g, " ")
    .trim();
}

function decodeRepeatedUrlEncoding(value: string): string {
  let decoded = value;
  for (let pass = 0; pass < URL_DECODE_PASSES; pass += 1) {
    try {
      const next = decodeURIComponent(decoded);
      if (next === decoded) break;
      decoded = next;
    } catch {
      break;
    }
  }
  return decoded;
}

function safeUrl(value: string | undefined): string | undefined {
  if (!value) return undefined;
  try {
    // The search service can return duplicate URLs with their percent escapes
    // encoded many times. Canonicalize for display and duplicate detection;
    // this never changes the raw ToolResult passed to the model.
    const url = new URL(decodeRepeatedUrlEncoding(value));
    return url.protocol === "https:" || url.protocol === "http:" ? url.toString() : undefined;
  } catch {
    return undefined;
  }
}

function domainFor(url: string | undefined): string | undefined {
  if (!url) return undefined;
  try {
    return new URL(url).hostname;
  } catch {
    return undefined;
  }
}

function normalizeSource(value: unknown): CodexSearchSource | undefined {
  const item = record(value);
  if (!item) return undefined;
  const url = safeUrl(stringField(item, "url", "source_url", "sourceUrl", "page_url", "pageUrl"));
  const domain = stringField(item, "domain", "source_domain", "sourceDomain") ?? domainFor(url);
  const title = cleanInline(stringField(item, "title", "name", "caption") ?? domain ?? url ?? "Search result");
  const snippetValue = stringField(item, "snippet", "description", "text", "content", "abstract", "caption");
  const cleanedSnippet = snippetValue ? cleanInline(snippetValue) : undefined;
  let snippet = cleanedSnippet && !/^Image:/i.test(cleanedSnippet) ? cleanedSnippet : undefined;
  if (snippet === title) snippet = undefined;
  else if (snippet?.startsWith(title)) {
    snippet = snippet.slice(title.length).replace(/^[\s.…:|—-]+/, "").trim() || undefined;
  }
  const refId = stringField(item, "ref_id", "refId");
  const type = stringField(item, "type");
  if (!url && !domain && !snippet && !refId) return undefined;
  return { type, refId, title, domain, url, snippet };
}

/** Mixed batches may use separators or adjacent citation-led result blocks. */
export function searchResultBlocks(output: string): string[] {
  return output.split(RESULT_SEPARATOR).flatMap((block) => block.split(
    /\r?\n(?=(?:[^\n]+\(https?:\/\/[^\n]+\)[ \t]*\r?\n[ \t]*cite|cite(?:turn\d+)?(?:forecast|weather|finance|sports|time)\d+|cite[ \t]*The time in UTC))/,
  )).map((block) => block.trim()).filter(Boolean);
}

/** Extract navigation blocks without removing line numbers, link IDs or metadata. */
export function codexSearchDocumentOutput(output: string): string {
  return searchResultBlocks(output).filter(isDocumentResult).join("\n----------------------------------------\n");
}

function rawSourceBlocks(output: string, imageResults = false): CodexSearchSource[] {
  const sources: CodexSearchSource[] = [];
  for (const block of searchResultBlocks(output)) {
    const lines = block.split("\n").map((line) => line.trim()).filter(Boolean);
    if (lines.length === 0) continue;
    const heading = /^(.*?)\s+\((https?:\/\/[^\s)]+)\)\s*$/.exec(lines[0]);
    if (!heading) continue;
    const pageTitle = cleanInline(heading[1]);
    const url = safeUrl(heading[2]);
    const imageHeading = imageResults
      ? lines.slice(1)
          .map((line) => line.replace(CITATION_MARKER, "").trim())
          .find((line) => /^#{1,6}\s+/.test(line))
      : undefined;
    const title = imageHeading ? cleanInline(imageHeading) : pageTitle;
    const candidates = lines.slice(1)
      .map(cleanInline)
      .filter((line) => line
        && line !== title
        && line !== pageTitle
        && !/^Image:/i.test(line)
        && !/^\d+$/.test(line));
    const snippet = imageResults
      ? candidates.find((line) => line.length >= 20)
      : candidates.join("\n") || undefined;
    const refId = /^cite(turn\d+[a-z]+\d+)/i.exec(lines[1] ?? "")?.[1];
    sources.push({ title, url, domain: domainFor(url), snippet, ...(refId ? { refId } : {}) });
  }
  return sources;
}

function removeDocumentLinePrefix(line: string): string {
  return line.replace(/^(?:L\d+:\s*)+/, "").trim();
}

function isDocumentChrome(line: string): boolean {
  return /^\*?\s*\[(?:Button|Input)(?::[^\]]*)?\]\s*$/i.test(line)
    || /^(?:\*\s*)+$/.test(line)
    || /^(?:\*\s*)?(?:L\d+:\s*)+$/.test(line);
}

function cleanDocumentLine(line: string): string {
  const cleaned = cleanInline(removeDocumentLinePrefix(line));
  return cleanInline(cleaned.replace(/(?:^|\s)L\d+:\s*/g, " "));
}

export function cleanCodexSearchOutput(output: string): string {
  const lines = output
    .split(RESULT_SEPARATOR)
    .join("\n\n")
    .split("\n")
    .map(cleanDocumentLine)
    .filter((line) => line && !/^Image:/i.test(line) && !isDocumentChrome(line));
  return lines.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

function requestedLookupType(
  params: Record<string, unknown>,
): CodexSearchLookupType | undefined {
  const requested = (["weather", "finance", "sports", "time"] as const)
    .filter((type) => hasItems(params[type]));
  return requested.length === 1 ? requested[0] : undefined;
}

function lookupIdentity(
  block: string,
  params: Record<string, unknown>,
  fallbackIndex: number,
): { type: CodexSearchLookupType; index: number } | undefined {
  // A search source is not a lookup, even if its prose mentions a lookup ID.
  if (rawSourceBlocks(block).length > 0) return undefined;
  const match = /(?:turn\d+)?(forecast|weather|finance|sports|time)(\d+)/i.exec(block);
  if (match) {
    const type = /^(?:forecast|weather)$/i.test(match[1])
      ? "weather"
      : match[1].toLowerCase() as CodexSearchLookupType;
    if (!hasItems(params[type])) return undefined;
    return { type, index: Number(match[2]) };
  }
  // Cached time results can omit reference IDs. Use their reported offset,
  // not their position among mixed or partially returned lookup results.
  const time = /^The time in UTC([+-]\d{2}:\d{2}) is .+$/i.exec(cleanInline(block));
  if (time) {
    const index = Array.isArray(params.time)
      ? params.time.findIndex((item) => record(item)?.utc_offset === time[1])
      : -1;
    return index >= 0 ? { type: "time", index } : undefined;
  }
  // Positional fallback is safe only for batches containing lookup commands alone.
  if (["search_query", "image_query", "open", "click", "find", "screenshot"].some((key) => hasItems(params[key]))) {
    return undefined;
  }
  const type = requestedLookupType(params);
  return type ? { type, index: fallbackIndex } : undefined;
}

function lookupCommand(
  params: Record<string, unknown>,
  type: CodexSearchLookupType,
  index: number,
): Record<string, unknown> | undefined {
  return record((params[type] as unknown[] | undefined)?.[index]);
}

function dedupeLocation(value: string): string {
  const parts = value.split(",").map((part) => part.trim()).filter(Boolean);
  return parts.filter((part, index) =>
    index === 0 || part.toLowerCase() !== parts[index - 1].toLowerCase()
  ).join(", ");
}

function weatherAlertSummaries(block: string): string[] {
  const summaries: string[] = [];
  for (const match of block.matchAll(/summary='((?:\\.|[^'])*)'/g)) {
    const summary = cleanInline(match[1]
      .replace(/\\n/g, " ")
      .replace(/\\'/g, "'")
      .replace(/\\\\/g, "\\"));
    if (summary && !summaries.includes(summary)) summaries.push(summary);
  }
  return summaries;
}

function formatForecastLine(line: string): string {
  const match = /^([^:]+):\s*(.*?),\s*High:\s*(.*?),\s*Low:\s*(.*)$/i.exec(line);
  if (!match) return line;
  return `${match[1]} · ${match[2]} · H ${match[3]} · L ${match[4]}`;
}

function weatherLookup(block: string): CodexSearchLookup {
  const lines = cleanCodexSearchOutput(block).split("\n").filter(Boolean);
  const heading = lines.find((line) => /^Weather for\s+/i.test(line));
  const current = lines.find((line) => /^Current Conditions:/i.test(line));
  const forecastStart = lines.findIndex((line) => /^Daily Forecast:?$/i.test(line));
  const alertsStart = lines.findIndex((line) => /^Severe weather alerts:?$/i.test(line));
  const forecastEnd = alertsStart >= 0 ? alertsStart : lines.length;
  const forecasts = forecastStart >= 0
    ? lines.slice(forecastStart + 1, forecastEnd).map(formatForecastLine)
    : [];
  const alerts = weatherAlertSummaries(block);
  const location = dedupeLocation(
    (heading ?? "Weather").replace(/^Weather for\s+/i, "").replace(/:$/, ""),
  );
  const sections: CodexSearchLookupSection[] = [];
  if (forecasts.length > 0) sections.push({ title: "Forecast", lines: forecasts });
  if (alerts.length > 0) sections.push({ title: "Alerts", lines: alerts });
  const knownLines = new Set([heading, current, "Daily Forecast:", "Daily Forecast", "Severe weather alerts:", "Severe weather alerts"]);
  if (sections.length === 0) {
    const remaining = lines.filter((line) => !knownLines.has(line));
    if (remaining.length > 0) sections.push({ lines: remaining });
  }
  return {
    type: "weather",
    title: location && location !== "Weather" ? `Weather · ${location}` : "Weather",
    ...(current ? { summary: current.replace(/^Current Conditions:\s*/i, "") } : {}),
    sections,
  };
}

function parsedNumber(value: string | undefined): number | undefined {
  if (!value || /^None$/i.test(value)) return undefined;
  const parsed = Number(value.replace(/,/g, ""));
  return Number.isFinite(parsed) ? parsed : undefined;
}

function formatNumber(value: number, maximumFractionDigits = 2): string {
  return new Intl.NumberFormat("en-US", {
    maximumFractionDigits,
    minimumFractionDigits: 0,
  }).format(value);
}

function formatCompactNumber(value: number): string {
  return new Intl.NumberFormat("en-US", {
    notation: "compact",
    maximumFractionDigits: 2,
  }).format(value);
}

function financeLookup(block: string): CodexSearchLookup {
  const text = cleanInline(block);
  const identity = /^(.+?)\s+\(([^()]+)\)\s+is\s+an?\s+(\w+)\s+in\s+the\s+(.+?)\s+market\./i.exec(text);
  const priceMatch = /The price is\s+([-+]?\d[\d,]*(?:\.\d+)?)\s+(\w+)\s+currently/i.exec(text);
  const changeMatch = /with a change of\s+([-+]?\d[\d,]*(?:\.\d+)?)\s+\(([-+]?\d[\d,]*(?:\.\d+)?)%\)/i.exec(text);
  const highMatch = /intraday high is\s+(None|[-+]?\d[\d,]*(?:\.\d+)?)\s+\w+\s+and the intraday low is\s+(None|[-+]?\d[\d,]*(?:\.\d+)?)\s+\w+/i.exec(text);
  const openMatch = /latest open price was\s+(None|[-+]?\d[\d,]*(?:\.\d+)?)\s+\w+/i.exec(text);
  const volumeMatch = /intraday volume is\s+([-+]?\d[\d,]*(?:\.\d+)?)/i.exec(text);
  const capMatch = /market cap is\s+([-+]?\d[\d,]*(?:\.\d+)?)/i.exec(text);
  const peMatch = /PE ratio is\s+([-+]?\d[\d,]*(?:\.\d+)?)/i.exec(text);
  const epsMatch = /EPS ratio is\s+([-+]?\d[\d,]*(?:\.\d+)?)/i.exec(text);
  const tradeMatch = /latest trade time is\s+(.+?)(?:\.|$)/i.exec(text);
  const price = parsedNumber(priceMatch?.[1]);
  const change = parsedNumber(changeMatch?.[1]);
  const currency = priceMatch?.[2] ?? "";
  const summaryParts: string[] = [];
  if (price !== undefined) summaryParts.push(`${formatNumber(price, 4)}${currency ? ` ${currency}` : ""}`);
  if (change !== undefined) {
    const previous = price === undefined ? undefined : price - change;
    const percent = previous && previous !== 0
      ? change / previous * 100
      : parsedNumber(changeMatch?.[2]);
    summaryParts.push(
      `${change > 0 ? "+" : ""}${formatNumber(change, 4)}`
        + (percent === undefined ? "" : ` (${percent > 0 ? "+" : ""}${formatNumber(percent)}%)`),
    );
  }
  const high = parsedNumber(highMatch?.[1]);
  const low = parsedNumber(highMatch?.[2]);
  const open = parsedNumber(openMatch?.[1]);
  const volume = parsedNumber(volumeMatch?.[1]);
  const marketCap = parsedNumber(capMatch?.[1]);
  const pe = parsedNumber(peMatch?.[1]);
  const eps = parsedNumber(epsMatch?.[1]);
  const details: string[] = [];
  const day = [
    open === undefined ? "" : `Open ${formatNumber(open, 4)}`,
    high === undefined ? "" : `High ${formatNumber(high, 4)}`,
    low === undefined ? "" : `Low ${formatNumber(low, 4)}`,
  ].filter(Boolean);
  if (day.length > 0) details.push(day.join(" · "));
  const scale = [
    volume === undefined ? "" : `Volume ${formatCompactNumber(volume)}`,
    marketCap === undefined ? "" : `Market cap ${formatCompactNumber(marketCap)}${currency ? ` ${currency}` : ""}`,
  ].filter(Boolean);
  if (scale.length > 0) details.push(scale.join(" · "));
  const ratios = [
    pe === undefined ? "" : `P/E ${formatNumber(pe)}`,
    eps === undefined ? "" : `EPS ${formatNumber(eps)}`,
  ].filter(Boolean);
  if (ratios.length > 0) details.push(ratios.join(" · "));
  if (tradeMatch?.[1]) details.push(`Updated ${tradeMatch[1]}`);
  const fallbackTitle = identity ? `${identity[1]} (${identity[2]})` : "Finance";
  return {
    type: "finance",
    title: identity
      ? `${fallbackTitle} · ${identity[3].toLowerCase()} · ${identity[4]}`
      : fallbackTitle,
    ...(summaryParts.length > 0 ? { summary: summaryParts.join(" · ") } : {}),
    sections: details.length > 0 ? [{ lines: details }] : [{ lines: [text] }],
  };
}

function sportsLookup(
  block: string,
  command: Record<string, unknown> | undefined,
): CodexSearchLookup {
  const lines = cleanCodexSearchOutput(block).split("\n").filter(Boolean);
  const sections: CodexSearchLookupSection[] = [];
  let current: CodexSearchLookupSection = { lines: [] };
  for (const line of lines) {
    const heading = /^(?:Conference|Division|League|Week|Date|Group):\s*(.+)$/i.exec(line);
    if (heading) {
      if (current.title || current.lines.length > 0) sections.push(current);
      current = { title: heading[1], lines: [] };
      continue;
    }
    current.lines.push(line);
  }
  if (current.title || current.lines.length > 0) sections.push(current);
  const standings = command?.fn === "standings";
  if (standings) {
    for (const section of sections) {
      section.lines = section.lines.map((line, index) =>
        /\b\d+-\d+\s*$/.test(line) ? `${index + 1}. ${line}` : line
      );
    }
  }
  const league = typeof command?.league === "string" ? command.league.toUpperCase() : "Sports";
  const action = command?.fn === "standings" ? "standings" : command?.fn === "schedule" ? "schedule" : "results";
  const only = sections.length === 1 && !sections[0].title && sections[0].lines.length === 1
    ? sections[0].lines[0]
    : undefined;
  return {
    type: "sports",
    title: `${league} ${action}`,
    ...(only ? { summary: only } : {}),
    sections: only ? [] : sections,
  };
}

function timeLookup(block: string, command: Record<string, unknown> | undefined): CodexSearchLookup {
  const text = cleanCodexSearchOutput(block).replace(/\n+/g, " ");
  const match = /The time in\s+(UTC[^\s]+)\s+is\s+(.+)$/i.exec(text);
  const offset = match?.[1] ?? (typeof command?.utc_offset === "string" ? `UTC${command.utc_offset}` : "Time");
  return {
    type: "time",
    title: `Time · ${offset}`,
    ...(match?.[2] ? { summary: match[2] } : { summary: text }),
    sections: [],
  };
}

function lookupResults(
  output: string,
  params: Record<string, unknown>,
): CodexSearchLookup[] {
  const blocks = output.split(RESULT_SEPARATOR).map((block) => block.trim()).filter(Boolean);
  const lookups: CodexSearchLookup[] = [];
  blocks.forEach((block, blockIndex) => {
    if (/^(?:Found no tool response|Internal Error|Error parsing function call)/i.test(cleanInline(block))) {
      return;
    }
    const identity = lookupIdentity(block, params, blockIndex);
    if (!identity) return;
    const command = lookupCommand(params, identity.type, identity.index);
    let lookup: CodexSearchLookup | undefined;
    if (identity.type === "weather") lookup = weatherLookup(block);
    else if (identity.type === "finance") lookup = financeLookup(block);
    else if (identity.type === "sports") lookup = sportsLookup(block, command);
    else if (identity.type === "time") lookup = timeLookup(block, command);
    if (lookup) lookups.push({ ...lookup, requestIndex: identity.index });
  });
  return lookups;
}

function cleanCodexDocumentOutput(output: string): string {
  let lines = output.split(RESULT_SEPARATOR).join("\n\n").split("\n");
  const firstHeading = lines.findIndex((line) => /^#{1,6}\s+/.test(removeDocumentLinePrefix(line)));
  if (firstHeading >= 0 && firstHeading <= 30) lines = lines.slice(firstHeading);
  return cleanCodexSearchOutput(lines.join("\n"));
}

function uniqueSources(
  results: unknown[] | undefined,
  output: string,
  imageResults = false,
): CodexSearchSource[] {
  const candidates = (results ?? []).map(normalizeSource).filter((value): value is CodexSearchSource => value !== undefined);
  const sources = [...candidates];
  for (const raw of rawSourceBlocks(output, imageResults)) {
    const index = sources.findIndex((source) => raw.refId && source.refId === raw.refId);
    const matchIndex = index >= 0 ? index : sources.findIndex((source) => raw.url && source.url === raw.url);
    if (matchIndex < 0) sources.push(raw);
    else {
      const source = sources[matchIndex];
      sources[matchIndex] = {
        type: source.type ?? raw.type,
        refId: source.refId ?? raw.refId,
        url: source.url ?? raw.url,
        domain: source.domain ?? raw.domain,
        snippet: source.snippet ?? raw.snippet,
        title: source.title === "Search result" || source.title === source.domain || source.title === source.url
          ? raw.title : source.title,
      };
    }
  }
  const seen = new Set<string>();
  return sources.filter((source) => {
    const key = source.url ?? source.refId ?? `${source.title}\n${source.snippet ?? ""}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/** Compact search blocks without using the UI's deduplicated, abbreviated snippets. */
export function compactCodexSearchSources(output: string, sources: CodexSearchSource[]): string[] {
  const seenRefs = new Set<string>();
  const seenUrls = new Set<string>();
  const blocks: string[] = [];
  for (const block of searchResultBlocks(output)) {
    const source = rawSourceBlocks(block)[0];
    if (!source) continue;
    if (source.refId) seenRefs.add(source.refId);
    if (source.url) seenUrls.add(source.url);
    // Keep all snippet lines and citation IDs, including aliases for the same URL.
    // Publication/crawl dates carry useful evidence; only remove word-limit chrome.
    // Indentation and single blank lines are structure, not chrome: trimming them
    // flattens indented code blocks and nested lists, and deletes paragraph breaks.
    const compacted = block.split("\n")
      // Swallow the chrome's surrounding spacing so the metadata line keeps one space.
      .map((line) => line.replace(/[ \t]*\[wordlim:[^\]]+\][ \t]*/gi, " ").replace(/[ \t]+$/, ""))
      .join("\n")
      .replace(/^[ \t]+$/gm, "")
      .replace(/\n{3,}/g, "\n\n")
      .trim();
    if (compacted) {
      // A result header may contain only its citation; the caption or paper
      // abstract can be present exclusively in the out-of-band metadata.
      const metadata = !source.snippet && source.refId
        ? sources.find((item) => item.refId === source.refId) : undefined;
      blocks.push(metadata?.snippet ? `${compacted}\n${metadata.snippet}` : compacted);
    }
  }
  for (const source of sources) {
    if (source.refId ? seenRefs.has(source.refId) : source.url && seenUrls.has(source.url)) continue;
    blocks.push([
      source.url ? `${source.title} (${source.url})` : source.title,
      source.refId && /^turn\d+[a-z]+\d+$/i.test(source.refId) ? `cite${source.refId}` : "",
      source.snippet ?? "",
    ].filter(Boolean).join("\n"));
  }
  return blocks;
}

function hasItems(value: unknown): boolean {
  return Array.isArray(value) && value.length > 0;
}

/** Replace only backend error headings followed by citation metadata, not page prose. */
export function normalizeCodexOpenErrors(output: string): string {
  return output.replace(
    /(^|\n-{40,}[ \t]*\r?\n)([ \t]*)Internal Error[ \t]*\([ \t]*\)[ \t]*(?=\r?\n[ \t]*cite)/g,
    "$1$2Unable to open page",
  );
}

function documentSourceFromBlock(block: string): CodexSearchSource | undefined {
  const first = block.split("\n").map((line) => line.trim()).find(Boolean);
  if (!first) return undefined;
  if (first === "Unable to open page") return { type: "error", title: first };
  const heading = /^(.*?)\s*\((https?:\/\/[^)]*)?\)\s*$/.exec(first);
  if (!heading) return undefined;
  const url = safeUrl(heading[2]);
  const refId = /^cite(turn\d+[a-z]+\d+)/im.exec(block)?.[1];
  const parsedTitle = cleanInline(heading[1]);
  const title = parsedTitle || domainFor(url) || "Opened page";
  if (!parsedTitle && !url) return undefined;
  return {
    ...(/^Internal Error$/i.test(title) ? { type: "error" } : {}),
    title,
    ...(refId ? { refId } : {}),
    ...(url ? { domain: domainFor(url), url } : {}),
  };
}

function mergeDocumentSource(
  blockSource: CodexSearchSource | undefined,
  resultSources: CodexSearchSource[],
  index: number,
): CodexSearchSource | undefined {
  if (!blockSource) return resultSources[index];
  const matched = (blockSource.refId ? resultSources.find((source) => source.refId === blockSource.refId) : undefined)
    ?? resultSources.find((source) =>
      (blockSource.url !== undefined && source.url === blockSource.url)
      || source.title === blockSource.title
    );
  if (!matched) return blockSource;
  return {
    ...blockSource,
    ...matched,
    type: blockSource.type ?? matched.type,
    ...(blockSource.refId ? { refId: blockSource.refId } : {}),
    title: matched.title || blockSource.title,
    domain: matched.domain ?? blockSource.domain,
    url: matched.url ?? blockSource.url,
  };
}

function documentBody(output: string, source: CodexSearchSource | undefined): string {
  const lines = cleanCodexDocumentOutput(output).split("\n");
  if (source) {
    while (lines.length > 0) {
      const first = lines[0];
      const headingText = first.replace(/\s+\([^)]*\)\s*$/, "");
      const isHeading = first === source.title
        || headingText === source.title
        || (source.url !== undefined && first.includes(source.url))
        || (source.domain !== undefined && first === source.domain);
      if (!isHeading) break;
      lines.shift();
    }
  }
  return lines.filter((line, index) => line !== lines[index - 1]).join("\n").trim();
}

function searchDocuments(
  output: string,
  results: unknown[] | undefined,
): CodexSearchDocument[] {
  const resultSources = (results ?? [])
    .map(normalizeSource)
    .filter((value): value is CodexSearchSource => value !== undefined);
  const blocks = output.split(RESULT_SEPARATOR).map((block) => block.trim()).filter(Boolean);
  const effectiveBlocks = blocks.length > 0 ? blocks : [output];
  return effectiveBlocks.map((block, index) => {
    const source = mergeDocumentSource(documentSourceFromBlock(block), resultSources, index);
    return { source, body: documentBody(block, source) };
  });
}

function isDocumentResult(block: string): boolean {
  const header = block.split("\n").slice(0, 2).join("\n");
  // Search snippets can contain numbered lines; an explicit search reference wins.
  if (/citeturn\d+(?:search|academia|literature|image)\d+/.test(header)) return false;
  return /citeturn\d+view\d+/.test(header)
    || /Source:\s*(?:open|click|find|screenshot)\b/i.test(header)
    || /^L\d+:/m.test(block)
    || /^(?:Unable to open page|Internal Error)/i.test(block);
}

export function createCodexSearchDisplay(
  params: Record<string, unknown>,
  output: string,
  results?: unknown[],
): CodexSearchDisplay {
  if (hasItems(params.open)) output = normalizeCodexOpenErrors(output);
  const hasSearch = hasItems(params.search_query) || hasItems(params.literature_search_query) || hasItems(params.image_query);
  const hasLookup = ["weather", "finance", "sports", "time"].some((key) => hasItems(params[key]));
  const hasDocument = ["open", "click", "find", "screenshot"].some((key) => hasItems(params[key]));
  if (Number(hasSearch) + Number(hasLookup) + Number(hasDocument) > 1) {
    const lookups: CodexSearchLookup[] = [];
    const documents: CodexSearchDocument[] = [];
    const remaining: string[] = [];
    const documentResults = results?.filter((item) => {
      const source = record(item);
      return source && /^turn\d+view\d+$/.test(stringField(source, "ref_id", "refId") ?? "");
    });
    let screenshotIndex = 0;
    for (const block of searchResultBlocks(output)) {
      if (hasDocument && isDocumentResult(block)) {
        const parsed = searchDocuments(block, documentResults);
        const screenshots = Array.isArray(params.screenshot) ? params.screenshot : [];
        const screenshotOnly = !["open", "click", "find"].some((key) => hasItems(params[key]));
        if (screenshots.length > 0 && (screenshotOnly || /Source:\s*screenshot\b/i.test(block))) {
          for (const document of parsed) {
            const item = record(screenshots[screenshotIndex++]);
            const page = typeof item?.pageno === "number" ? item.pageno + 1 : screenshotIndex;
            document.source = { ...(document.source ?? { title: "PDF screenshot" }), title: `PDF screenshot · page ${page}` };
          }
        }
        documents.push(...parsed);
        continue;
      }
      const parsed = lookupResults(block, params);
      if (parsed.length > 0) lookups.push(...parsed);
      else remaining.push(block);
    }
    // Lookup result metadata can carry ref IDs too; do not turn it into source cards.
    const searchResults = results?.filter((item) => {
      const source = record(item);
      const refId = source && stringField(source, "ref_id", "refId");
      return !refId || !/^(?:turn\d+)?(?:forecast|weather|finance|sports|time|view)\d+$/i.test(refId);
    });
    const searchOutput = remaining.join("\n----------------------------------------\n");
    const sources = uniqueSources(searchResults, searchOutput, hasItems(params.image_query));
    const body = remaining.filter((block) => rawSourceBlocks(block).length === 0)
      .map(cleanCodexSearchOutput).filter(Boolean).join("\n\n");
    if (sources.length > 0 || lookups.length > 0 || documents.length > 0) {
      return { kind: "mixed", sources, lookups,
        ...(documents.length > 0 ? { documents } : {}), ...(body ? { body } : {}) };
    }
  }
  const sources = uniqueSources(results, output, hasItems(params.image_query));
  if (hasSearch && sources.length > 0) {
    const body = searchResultBlocks(output).filter((block) => rawSourceBlocks(block).length === 0)
      .map(cleanCodexSearchOutput).filter(Boolean).join("\n\n");
    if (body) return { kind: "mixed", sources, lookups: [], body };
    return { kind: "sources", sources };
  }
  if (hasItems(params.open) || hasItems(params.click) || hasItems(params.find) || hasItems(params.screenshot)) {
    const documents = searchDocuments(output, results);
    const screenshotItems = Array.isArray(params.screenshot) ? params.screenshot : [];
    documents.forEach((document, index) => {
      if (screenshotItems.length === 0) return;
      const item = record(screenshotItems[index]);
      const page = typeof item?.pageno === "number" ? item.pageno + 1 : index + 1;
      document.source = {
        ...(document.source ?? { title: "PDF screenshot" }),
        title: `PDF screenshot · page ${page}`,
      };
    });
    const first = documents[0] ?? { source: sources[0], body: documentBody(output, sources[0]) };
    return {
      kind: "document",
      source: first.source,
      body: first.body,
      documents,
    };
  }
  const lookups = lookupResults(output, params);
  if (lookups.length > 0) return { kind: "lookups", lookups };
  return { kind: "data", body: cleanCodexSearchOutput(output) };
}

function excerptLines(body: string, indent = ""): CodexSearchDisplayLine[] {
  return body.split("\n").filter(Boolean).map((text) => ({
    role: /^Tip:/i.test(text) ? "warning" : "body",
    text: indent + text,
  }));
}

// Reserve a slot for each later family so a full page of sources cannot
// bury a document or structured lookup in a mixed call.
function previewCards(
  sources: CodexSearchSource[],
  documents: CodexSearchDocument[],
  lookups: CodexSearchLookup[],
): CodexSearchDisplayLine[] {
  const rows: CodexSearchDisplayLine[] = [];
  const add = (title: string, detail?: string, role: CodexSearchDisplayLineRole = "title") => {
    const suffix = detail && detail !== title ? ` · ${detail}` : "";
    rows.push({ role, text: `${rows.length + 1}. ${title}${suffix}` });
  };
  const lookupSlots = lookups.length ? 1 : 0;
  const pageSlots = documents.length ? 1 : 0;
  for (const source of sources.slice(0, PREVIEW_ITEMS - pageSlots - lookupSlots)) {
    add(source.title, source.domain ?? source.url, source.type === "error" ? "error" : "title");
  }
  for (const { source, body } of documents.slice(0, PREVIEW_ITEMS - rows.length - lookupSlots)) {
    const first = body.split("\n", 1)[0];
    add(source?.title || first || "Page", source?.domain ?? source?.url ?? first,
      source?.type === "error" ? "error" : "title");
  }
  for (const lookup of lookups.slice(0, PREVIEW_ITEMS - rows.length)) {
    const alert = lookup.sections.find((section) => section.title === "Alerts")?.lines[0];
    add(lookup.title, alert ?? lookup.summary ?? lookup.sections[0]?.lines[0], alert ? "warning" : "title");
  }
  return rows;
}

export function formatCodexSearchDisplay(
  display: CodexSearchDisplay,
  expanded: boolean,
  expandHint?: string,
  hints: readonly string[] = [],
): CodexSearchDisplayLine[] {
  const sources = "sources" in display ? display.sources : [];
  const documents = display.kind === "document"
    ? display.documents ?? [{ source: display.source, body: display.body }]
    : display.kind === "mixed" ? display.documents ?? [] : [];
  const lookups = "lookups" in display ? display.lookups : [];
  const body = display.kind === "data" || display.kind === "mixed" ? display.body : undefined;
  const total = sources.length + documents.length + lookups.length;
  const lines: CodexSearchDisplayLine[] = [];
  const warnings: CodexSearchDisplayLine[] = [...new Set(hints)].map((text) => ({ role: "warning", text }));
  const compact = !expanded && total > 1;
  if (compact) {
    lines.push(...previewCards(sources, documents, lookups));
  } else {
    // Expanded lookup text is also used for the model. Only previews reorder
    // alerts or substitute domains for full URLs.
    function heading(source: CodexSearchSource, index?: number) {
      const title = index === undefined ? source.title : `${index + 1}. ${source.title}`;
      lines.push({ role: source.type === "error" ? "error" : "title", text: title });
      const location = expanded ? source.url ?? source.domain : source.domain ?? source.url;
      if (location) lines.push({ role: "url", text: `   ${location}` });
    }
    sources.forEach((source, i) => {
      heading(source, i);
      if (source.snippet) lines.push({ role: "body", text: `   ${source.snippet}` });
    });
    documents.forEach((document, i) => {
      if (document.source) heading(document.source, documents.length > 1 ? i : undefined);
      lines.push(...excerptLines(document.body, "   "));
    });
    lookups.forEach((lookup, i) => {
      lines.push({ role: "title", text: lookups.length > 1 ? `${i + 1}. ${lookup.title}` : lookup.title });
      if (lookup.summary) lines.push({ role: "body", text: `   ${lookup.summary}` });
      for (const section of lookup.sections) {
        const warning = section.title === "Alerts";
        if (expanded && section.title) lines.push({ role: warning ? "warning" : "hint", text: `   ${section.title}` });
        section.lines.forEach((text, index) => {
          const label = !expanded && section.title && index === 0 ? `${section.title} · ` : "";
          const target = warning && !expanded ? warnings : lines;
          target.push({ role: warning ? "warning" : "body", text: `   ${label}${text}` });
        });
      }
    });
  }
  if (body) for (const line of excerptLines(body)) lines.push(line);
  if (expanded) return [...lines, ...warnings];

  // Reserve the last row for omissions, including width-only clipping at render time.
  const capacity = PREVIEW_ROWS - 1;
  const keep = Math.min(lines.length, Math.max(1, total), PREVIEW_ITEMS);
  const warningCount = Math.min(warnings.length, capacity - keep);
  const shown = lines.slice(0, capacity - warningCount).concat(warnings.slice(0, warningCount));
  const hiddenItems = Math.max(0, total - PREVIEW_ITEMS);
  const hiddenLines = lines.length + warnings.length - shown.length;
  let summary = "";
  if (hiddenItems) summary = `… ${hiddenItems} more result${hiddenItems === 1 ? "" : "s"}`;
  else if (hiddenLines) summary = `… ${hiddenLines} more line${hiddenLines === 1 ? "" : "s"}`;
  else if (compact && (sources.some((s) => s.snippet || s.url)
    || documents.some((d) => d.body || d.source?.url) || lookups.some((l) => l.sections.length))) {
    summary = "… more details";
  }
  if (summary) shown.push({
    role: "hint", hiddenSummary: summary,
    text: expandHint ? `${summary} (${expandHint})` : summary,
    ...(expandHint ? { expandHint } : {}),
  });
  return shown;
}
