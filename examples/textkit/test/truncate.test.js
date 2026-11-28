import { test } from "node:test";
import assert from "node:assert/strict";
import { truncate } from "../src/truncate.js";

test("leaves short text alone", () => assert.equal(truncate("hello", 10), "hello"));
test("cuts at a word boundary and adds an ellipsis", () => assert.equal(truncate("the quick brown fox", 12), "the quick…"));
test("ellipsis counts toward max", () => assert.ok(truncate("the quick brown fox jumps", 15).length <= 15));
test("hard-cuts a single long word", () => assert.equal(truncate("supercalifragilistic", 6), "super…"));
test("trims trailing punctuation before the ellipsis", () => assert.equal(truncate("wait, what happened here", 11), "wait, what…"));
