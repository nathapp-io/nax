/**
 * The spacing an attached image's placeholder gets: one space before it when the character
 * before the cursor exists and is not whitespace, and one space after it unless whitespace
 * already follows.
 *
 * The rule exists because the prompt holds the picture's placeholder as an ordinary word: with
 * nothing around it, the next typed word runs into it (`[Image #1]what is this`). The cases
 * here fix the boundary the other way too — the text the user typed is never rewritten, and a
 * space or a line break already standing beside the cursor is not doubled. Everything is pure,
 * so the fixtures are hand-built attachments whose only meaningful property is `data.length`.
 */
import { describe, expect, test } from "bun:test";
import { type ImageAttachment, MAX_IMAGES_PER_MESSAGE } from "@nathapp/nax-agent";
import {
  attachToDraft,
  EMPTY_IMAGE_DRAFT,
  type ImageDraft,
  imagePlaceholder,
  imagesForSend,
} from "@/tui/chat/image-draft";
import type { EditorState } from "@/tui/chat/line-editor";

/** An attachment whose base64 payload is `chars` characters long. */
function imageOf(chars = 4): ImageAttachment {
  return { mimeType: "image/png", data: "A".repeat(chars), source: "clipboard" };
}

/** The success arm, or a throw naming the refusal — keeps each case reading as an assertion. */
function attached(result: ReturnType<typeof attachToDraft>): {
  readonly draft: ImageDraft;
  readonly editor: EditorState;
} {
  if ("refusal" in result) throw new Error(`expected the image to attach, refused with: ${result.refusal}`);
  return result;
}

/** The placeholders of images 1..count, space-separated, as the prompt would hold them. */
function placeholdersFor(count: number): string {
  return Array.from({ length: count }, (_unused, index) => imagePlaceholder(index + 1)).join(" ");
}

describe("an attached placeholder is spaced from the text around it", () => {
  test("AC-1 into empty text gives the placeholder and one trailing space", () => {
    const result = attached(attachToDraft(EMPTY_IMAGE_DRAFT, { text: "", cursor: 0 }, imageOf()));

    expect(result.editor).toEqual({ text: "[Image #1] ", cursor: 11 });
  });

  test("AC-2 after a word gains a space on both sides of the placeholder", () => {
    const result = attached(attachToDraft(EMPTY_IMAGE_DRAFT, { text: "what is", cursor: 7 }, imageOf()));

    expect(result.editor).toEqual({ text: "what is [Image #1] ", cursor: 19 });
  });

  test("AC-3 after a trailing space adds no second space before the placeholder", () => {
    const result = attached(attachToDraft(EMPTY_IMAGE_DRAFT, { text: "what is ", cursor: 8 }, imageOf()));

    expect(result.editor).toEqual({ text: "what is [Image #1] ", cursor: 19 });
  });

  test("AC-4 between two letters spaces the placeholder from both", () => {
    const result = attached(attachToDraft(EMPTY_IMAGE_DRAFT, { text: "ab", cursor: 1 }, imageOf()));

    expect(result.editor).toEqual({ text: "a [Image #1] b", cursor: 13 });
  });

  test("AC-5 before an existing space adds none after the placeholder", () => {
    const result = attached(attachToDraft(EMPTY_IMAGE_DRAFT, { text: "a b", cursor: 1 }, imageOf()));

    expect(result.editor).toEqual({ text: "a [Image #1] b", cursor: 12 });
  });

  test("AC-6 at the start of a second line adds no space before the placeholder", () => {
    const result = attached(attachToDraft(EMPTY_IMAGE_DRAFT, { text: "x\ny", cursor: 2 }, imageOf()));

    expect(result.editor).toEqual({ text: "x\n[Image #1] y", cursor: 13 });
  });

  test("AC-7 two attaches in a row are spaced apart, with the cursor at the end", () => {
    const first = attached(attachToDraft(EMPTY_IMAGE_DRAFT, { text: "", cursor: 0 }, imageOf()));
    const second = attached(attachToDraft(first.draft, first.editor, imageOf()));

    expect(second.editor.text).toBe("[Image #1] [Image #2] ");
    expect(second.editor.cursor).toBe(Array.from(second.editor.text).length);
  });

  test("AC-8 after an emoji measures the neighbours and the cursor in code points", () => {
    const result = attached(attachToDraft(EMPTY_IMAGE_DRAFT, { text: "😀", cursor: 1 }, imageOf()));

    expect(result.editor).toEqual({ text: "😀 [Image #1] ", cursor: 13 });
  });

  test("AC-9 still refuses the eleventh image and leaves the text as it was", () => {
    const text = placeholdersFor(MAX_IMAGES_PER_MESSAGE);
    const editor: EditorState = Object.freeze({ text, cursor: text.length });
    const draft: ImageDraft = {
      next: MAX_IMAGES_PER_MESSAGE + 1,
      images: Array.from({ length: MAX_IMAGES_PER_MESSAGE }, (_unused, index) => ({
        number: index + 1,
        image: imageOf(),
      })),
    };

    expect(attachToDraft(draft, editor, imageOf())).toEqual({
      refusal: `at most ${MAX_IMAGES_PER_MESSAGE} images per message`,
    });
    expect(editor).toEqual({ text, cursor: text.length });
  });

  test("AC-10 a send keeps the spaced text as typed and carries its image", () => {
    const image = imageOf();
    const draft: ImageDraft = { next: 2, images: [{ number: 1, image }] };

    expect(imagesForSend(draft, "[Image #1] what is this")).toEqual({
      text: "[Image #1] what is this",
      images: [image],
    });
  });
});
