import { test } from "node:test";
import assert from "node:assert/strict";
import { slugify } from "../src/slugify.js";

test("lowercases and joins words with hyphens", () => assert.equal(slugify("Hello World"), "hello-world"));
test("strips punctuation", () => assert.equal(slugify("Hello, World! It's me."), "hello-world-its-me"));
test("collapses whitespace and separators", () => assert.equal(slugify("  a  --  b__c  "), "a-b-c"));
test("transliterates accents", () => assert.equal(slugify("Crème Brûlée à la carte"), "creme-brulee-a-la-carte"));
test("empty input gives empty slug", () => assert.equal(slugify("   "), ""));
