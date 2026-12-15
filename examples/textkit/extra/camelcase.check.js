// The optional fifth slice (5-member swarms). Kept outside test/ and named *.check.js so the
// default `node --test` run, and every 4-member spec, still sees exactly 20 tests.
import { test } from "node:test";
import assert from "node:assert/strict";
import { camelCase } from "../src/camelcase.js";

test("joins words and capitalizes all but the first", () => assert.equal(camelCase("hello big world"), "helloBigWorld"));
test("treats dashes, underscores and dots as separators", () => assert.equal(camelCase("foo-bar_baz.qux"), "fooBarBazQux"));
test("lowercases a shouting input", () => assert.equal(camelCase("HELLO WORLD"), "helloWorld"));
test("ignores leading, trailing and repeated separators", () => assert.equal(camelCase("  --make__it   work-- "), "makeItWork"));
test("keeps digits inside words", () => assert.equal(camelCase("version 2 update"), "version2Update"));
