import { describe, expect, test } from "bun:test";
import { type HtmlText, htmlToText } from "#src/web/html-text";

const BASE = "https://x.test/";

/**
 * The elapsed budget a hostile page must convert within, in milliseconds. It tells linear from
 * quadratic, not fast from slow: the quadratic converter took over 20 s on each of these pages, and
 * the linear one has taken up to 2.2 s on a slow CI runner.
 */
const BUDGET_MS = 10_000;

/** One hostile page: the unit a page repeats, and how many times it repeats it. */
type Repetition = readonly [ac: string, unit: string, count: number];

/**
 * Pages a caller controls that used to make `htmlToText` quadratic: no element in any of them is
 * ever closed, so every `<` was a tag the tokenizer scanned the rest of the page for.
 */
const REPEATED: readonly Repetition[] = [
  ["AC-1", "<a '", 50_000],
  ["AC-3", "<a ", 66_000],
  ["AC-4", '<a "', 50_000],
  ["AC-5", "<title x", 25_000],
  ["AC-6", "<title>x", 100_000],
  ["AC-7", "<pre>x", 130_000],
];

/** A tag whose quoted attribute is 100 KB long: still a tag, and still read whole. */
const LONG_ATTRIBUTE = `<p>a</p><img src="data:${"A".repeat(100_000)}"><p>b</p>`;

/** One `<a>` whose attribute text is a 200,000-character run of name characters with no `=`. */
const LONG_NAME_RUN = `<a ${"a".repeat(200_000)}>x</a>`;

/** Convert one page and report how long the call took. */
function timed(html: string): { readonly elapsedMs: number; readonly page: HtmlText } {
  const started = performance.now();
  const page = htmlToText(html, BASE);
  return { elapsedMs: performance.now() - started, page };
}

describe("htmlToText hostile input", () => {
  test.each(REPEATED)("%s: %p repeated %d times converts within the budget", (_ac, unit, count) => {
    const { elapsedMs } = timed(unit.repeat(count));
    expect(elapsedMs).toBeLessThan(BUDGET_MS);
  });

  test("AC-2: keeps an unterminated < as text", () => {
    expect(htmlToText("<a '".repeat(50_000), BASE).text).toContain("<a '");
  });

  test("AC-8: reads a long quoted attribute as part of its tag", () => {
    const page = htmlToText(LONG_ATTRIBUTE, BASE);
    expect(page.text).toContain("a");
    expect(page.text).toContain("b");
  });

  test("AC-9: keeps a long quoted attribute's value out of the page text", () => {
    expect(htmlToText(LONG_ATTRIBUTE, BASE).text).not.toContain("A".repeat(100_000));
  });

  test("AC-10: a long attribute-name run with no = converts within the budget", () => {
    expect(timed(LONG_NAME_RUN).elapsedMs).toBeLessThan(BUDGET_MS);
  });

  test("AC-11: keeps the text of an anchor with a long attribute-name run", () => {
    expect(htmlToText(LONG_NAME_RUN, BASE).text).toContain("x");
  });

  test("AC-12: collects the absolute URL of a classed anchor", () => {
    expect(htmlToText('<a class="c" href="https://x.test/p">t</a>', BASE).links).toContain("https://x.test/p");
  });

  test("does not read an attribute name out of the previous attribute's value", () => {
    // `data-a=href=text` is one attribute whose value happens to be `href`: no link is named.
    expect(htmlToText("<a data-a=href=text>t</a>", BASE).links).toEqual([]);
  });

  test("AC-13: keeps a > inside a quoted attribute from ending the tag", () => {
    expect(htmlToText('<p title="a>b">x</p>', BASE).text).toBe("x");
  });

  test("AC-14: keeps the text before an unterminated < after an anchor", () => {
    expect(htmlToText("<p>one</p><a '<p>two</p>", BASE).text).toContain("one");
  });

  test("AC-15: drops a script whose body holds a tag-shaped string", () => {
    expect(htmlToText('<script>var a = "<";</script><p>after</p>', BASE).text).toBe("after");
  });

  test("AC-16: reads the title of a page that also has a pre block", () => {
    expect(htmlToText("<title>T</title><pre>code</pre>", BASE).title).toBe("T");
  });

  test("AC-17: fences the pre block of a page that also has a title", () => {
    expect(htmlToText("<title>T</title><pre>code</pre>", BASE).text).toContain("```\ncode\n```");
  });
});
