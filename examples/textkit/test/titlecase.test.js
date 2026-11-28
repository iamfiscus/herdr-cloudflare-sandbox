import { test } from "node:test";
import assert from "node:assert/strict";
import { titleCase } from "../src/titlecase.js";

test("capitalizes each word", () => assert.equal(titleCase("hello world"), "Hello World"));
test("keeps small words lowercase mid-title", () => assert.equal(titleCase("the lord of the rings"), "The Lord of the Rings"));
test("always capitalizes first and last word", () => assert.equal(titleCase("a tale to live in"), "A Tale to Live In"));
test("normalizes shouting", () => assert.equal(titleCase("WAR AND PEACE"), "War and Peace"));
test("preserves hyphenated parts", () => assert.equal(titleCase("state-of-the-art design"), "State-of-the-Art Design"));
