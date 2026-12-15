/**
 * Offset ranges of fenced code blocks (backticks or tildes), using the same
 * fence rules as `validateNamedBullets`. An unclosed fence runs to the end.
 *
 * @param {string} text
 * @returns {{start: number, end: number}[]}
 */
function fencedRanges(text) {
    const ranges = [];
    let offset = 0;
    let open = null;
    for (const line of text.split("\n")) {
        if (open === null) {
            const opening = line.match(/^\s*(`{3,}|~{3,})/);
            if (opening) {
                open = {start: offset, character: opening[1][0], length: opening[1].length};
            }
        } else if (new RegExp(`^\\s*${open.character}{${open.length},}\\s*$`).test(line)) {
            ranges.push({start: open.start, end: offset + line.length});
            open = null;
        }
        offset += line.length + 1;
    }
    if (open !== null) {
        ranges.push({start: open.start, end: text.length});
    }
    return ranges;
}

function isFenced(ranges, offset) {
    return ranges.some((range) => offset >= range.start && offset < range.end);
}

/**
 * Matches of a global, multiline pattern that start on a line outside any
 * fenced code block. Example headings in code blocks are not real headings.
 *
 * @param {string} text
 * @param {RegExp} pattern
 * @returns {RegExpMatchArray[]}
 */
export function realMatches(text, pattern) {
    const ranges = fencedRanges(text);
    return [...text.matchAll(pattern)].filter((match) => !isFenced(ranges, match.index));
}

/**
 * First real `## ` section whose heading matches `headingPattern` (global,
 * multiline). `start` follows the heading match, `end` is the newline before
 * the next real `## ` heading, or the text length.
 *
 * @param {string} text
 * @param {RegExp} headingPattern
 * @returns {{headingStart: number, start: number, end: number}|null}
 */
export function realSection(text, headingPattern) {
    const match = realMatches(text, headingPattern)[0];
    if (!match) {
        return null;
    }
    const start = match.index + match[0].length;
    return {headingStart: match.index, start, end: nextRealSectionBreak(text, start)};
}

/** Content offsets inside a canonical section wrapper (including empty content), or the legacy range.
 * Raw section offsets remain unchanged for hashing and lossless writes.
 */
export function sectionContentRange(text, start, end) {
    const raw = text.slice(start, end);
    const wrapper = raw.match(/^\s*<details>\n<summary>[^\n<>]+<\/summary>\n\n(?!\n)(?:([\s\S]*?)\n)?<\/details>\s*$/);
    if (!wrapper) {
        return {start, end};
    }
    const contentStart = start + raw.indexOf("</summary>\n\n") + "</summary>\n\n".length;
    return {start: contentStart, end: contentStart + (wrapper[1]?.length ?? 0)};
}

/**
 * Index of the newline that precedes the next real `## ` heading at or after
 * `from`, or the text length when there is none.
 *
 * @param {string} text
 * @param {number} from
 * @returns {number}
 */
export function nextRealSectionBreak(text, from) {
    const ranges = fencedRanges(text);
    for (let index = text.indexOf("\n## ", from); index >= 0; index = text.indexOf("\n## ", index + 1)) {
        if (!isFenced(ranges, index + 1)) {
            return index;
        }
    }
    return text.length;
}

export function parsePlanDocument(markdown) {
    const errors = [];
    if (!markdown.startsWith("---\n")) {
        return {metadata: {}, body: markdown, errors: ["Plan must start with managed front matter."]};
    }
    const end = markdown.indexOf("\n---\n", 4);
    if (end < 0) {
        return {metadata: {}, body: markdown, errors: ["Plan front matter is not closed."]};
    }
    const metadata = {};
    for (const line of markdown.slice(4, end).split("\n")) {
        if (line.trim() === "") {
            continue;
        }
        const separator = line.indexOf(":");
        if (separator < 1) {
            errors.push(`Invalid front matter line: ${line}.`);
            continue;
        }
        const key = line.slice(0, separator).trim();
        const raw = line.slice(separator + 1).trim();
        try {
            metadata[key] = JSON.parse(raw);
        } catch {
            metadata[key] = raw;
        }
    }
    return {metadata, body: markdown.slice(end + 5), errors};
}

export function parseExecutionContract(body) {
    const executionSection = extractSection(body, "Execution");
    const items = [];
    const errors = [];

    for (const line of executionSection.split(/\r?\n/)) {
        if (line.trim() === "") {
            continue;
        }
        const pending = line.match(/^\s*-\s+\[ \]\s+(WP[1-9][0-9]*)\s*$/);
        if (pending) {
            items.push({id: pending[1], completed: false, completedAt: null, verification: null});
            continue;
        }
        const completed = line.match(/^\s*-\s+\[[xX]\]\s+(WP[1-9][0-9]*)\s+—\s+(\d{4}-\d{2}-\d{2})\s+—\s+(.+?)\s*$/);
        if (completed && isIsoDate(completed[2])) {
            items.push({id: completed[1], completed: true, completedAt: completed[2], verification: completed[3]});
            continue;
        }
        errors.push(`Invalid Execution entry: ${line.trim()}.`);
    }

    return {items, errors};
}

export function extractSection(body, heading) {
    const section = realSection(body, new RegExp(`^## ${escapeRegex(heading)}\\s*$`, "gm"));
    if (!section) {
        return "";
    }
    const content = sectionContentRange(body, section.start, section.end);
    return body.slice(content.start, content.end);
}

function isIsoDate(value) {
    const date = new Date(`${value}T00:00:00.000Z`);
    return /^\d{4}-\d{2}-\d{2}$/.test(value)
        && !Number.isNaN(date.getTime())
        && date.toISOString().startsWith(`${value}T`);
}

export function escapeRegex(value) {
    return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
