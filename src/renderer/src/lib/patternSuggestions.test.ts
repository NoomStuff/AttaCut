import { expect, it } from "vitest";
import { nameTokens } from "../../../shared/filename";
import { patternSuggestions } from "./patternSuggestions";

const found = (pattern: string, caret = pattern.length) => patternSuggestions(pattern, caret)?.tokens.map(({ token }) => token);

it("offers tokens once a brace is open", () => {
   expect(found("Meme {")).toHaveLength(nameTokens.length);
   expect(found("Meme {so")).toEqual(["{source}", "{total}"]);
   expect(found("{t")).toEqual(["{total}", "{start}", "{end}"]);
   expect(found("{clip")).toEqual(["{n}", "{count}", "{duration}"]);
   expect(found("{Clip n")).toEqual(["{n}"]);
   for (const pattern of ["", "Meme", "Source", "{source}", "{source} (Trim)", "{x", "{start}-"]) expect(found(pattern)).toBeUndefined();
});

it("replaces what was typed, with the rest of a token that is still closed", () => {
   expect(patternSuggestions("a {so b", 5)).toMatchObject({ from: 2, to: 5 });
   expect(patternSuggestions("{sorce} (Trim)", 3)).toMatchObject({ from: 0, to: 7 });
   expect(patternSuggestions("{ {end}", 1)).toMatchObject({ from: 0, to: 1 });
});
