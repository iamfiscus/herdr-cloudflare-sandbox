import { test } from "node:test";
import assert from "node:assert/strict";
import { wordCount } from "../src/wordcount.js";

test("counts words case-insensitively", () => assert.deepEqual(wordCount("The cat the CAT"), { the: 2, cat: 2 }));
test("ignores punctuation", () => assert.deepEqual(wordCount("Hi! hi, hi."), { hi: 3 }));
test("keeps apostrophes inside words", () => assert.deepEqual(wordCount("don't stop, don't"), { "don't": 2, stop: 1 }));
test("empty input gives empty object", () => assert.deepEqual(wordCount(""), {}));
test("keys are ordered by first appearance", () => assert.deepEqual(Object.keys(wordCount("b a b c a")), ["b", "a", "c"]));
