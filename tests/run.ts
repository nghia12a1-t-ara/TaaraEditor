// Unit tests for the pure front-end modules. Run: npm test
// (node --experimental-strip-types; no test framework, no browser).
import assert from "node:assert/strict";
import { interpretProps, matchesGlob, parseEditorConfig, resolveProps } from "../src/editorconfig-core.ts";
import { transformLines } from "../src/line-transform.ts";
import { groupByLetter, hasNoExtension, languageFromContent } from "../src/language-detect.ts";
import { LineStamper, hexDump, parseHex, portLabel, portsInCommand } from "../src/serial-format.ts";
import { comboFromEvent, displayCombo, needsModifier, normalizeBinding, normalizeCombo } from "../src/keys.ts";

let failed = 0;
let passed = 0;
function test(name: string, fn: () => void) {
  try {
    fn();
    passed++;
  } catch (e) {
    failed++;
    console.error(`FAIL ${name}\n  ${(e as Error).message.split("\n").join("\n  ")}`);
  }
}

// ---------------------------------------------------------------- editorconfig globs
test("glob without slash matches the name in any folder", () => {
  assert.ok(matchesGlob("*.c", "main.c"));
  assert.ok(matchesGlob("*.c", "src/drivers/uart.c"));
  assert.ok(!matchesGlob("*.c", "main.h"));
  assert.ok(matchesGlob("Makefile", "sub/Makefile"));
});
test("glob with slash is relative to the config folder", () => {
  assert.ok(matchesGlob("src/*.c", "src/main.c"));
  assert.ok(!matchesGlob("src/*.c", "lib/src/main.c"));
  assert.ok(!matchesGlob("src/*.c", "src/a/main.c"));
  assert.ok(matchesGlob("/src/*.c", "src/main.c"));
});
test("** crosses folders, a/**/b also matches a/b", () => {
  assert.ok(matchesGlob("lib/**.js", "lib/a/b/c.js"));
  assert.ok(matchesGlob("a/**/b", "a/b"));
  assert.ok(matchesGlob("a/**/b", "a/x/y/b"));
});
test("braces, ranges, classes, ?", () => {
  assert.ok(matchesGlob("*.{c,h}", "x.h"));
  assert.ok(!matchesGlob("*.{c,h}", "x.cpp"));
  assert.ok(matchesGlob("*.{c,{cpp,hpp}}", "x.hpp"));
  assert.ok(matchesGlob("file{1..3}.txt", "file2.txt"));
  assert.ok(!matchesGlob("file{1..3}.txt", "file4.txt"));
  assert.ok(matchesGlob("[ab].c", "a.c"));
  assert.ok(!matchesGlob("[!ab].c", "a.c"));
  assert.ok(matchesGlob("?.c", "x.c"));
  assert.ok(!matchesGlob("?.c", "xy.c"));
  assert.ok(matchesGlob("{single}.c", "{single}.c"));
});
test("dots and other characters are literal", () => {
  assert.ok(!matchesGlob("a.c", "abc"));
  assert.ok(matchesGlob("a+b(1).c", "a+b(1).c"));
});

// ---------------------------------------------------------------- editorconfig parsing
const sample = `# top
root = true

[*]
indent_style = space
indent_size = 4
end_of_line = lf
insert_final_newline = true
trim_trailing_whitespace = true

[Makefile]
indent_style = tab

[*.md]
trim_trailing_whitespace = false ; markdown line breaks

[*.{c,h}]
indent_size = 2
`;
test("parse sections, root, comments", () => {
  const c = parseEditorConfig(sample);
  assert.equal(c.root, true);
  assert.equal(c.sections.length, 4);
  assert.equal(c.sections[2].props.trim_trailing_whitespace, "false");
});
test("later sections win, nearer files win", () => {
  const outer = parseEditorConfig(sample);
  const inner = parseEditorConfig("[*.c]\nindent_size = 8\n");
  const p = resolveProps([
    { config: outer, relPath: "drivers/uart.c" },
    { config: inner, relPath: "uart.c" },
  ]);
  assert.deepEqual(interpretProps(p), { insertSpaces: true, indentSize: 8, tabSize: 8, eol: "\n", trimTrailingWhitespace: true, insertFinalNewline: true });
  const mk = interpretProps(resolveProps([{ config: outer, relPath: "Makefile" }]));
  assert.equal(mk.insertSpaces, false);
  const md = interpretProps(resolveProps([{ config: outer, relPath: "README.md" }]));
  assert.equal(md.trimTrailingWhitespace, false);
});
test("indent_size = tab uses tab_width; unset is ignored", () => {
  assert.deepEqual(interpretProps({ indent_style: "tab", indent_size: "tab", tab_width: "8" }), { insertSpaces: false, indentSize: 8, tabSize: 8 });
  assert.deepEqual(interpretProps({ indent_size: "unset", end_of_line: "crlf" }), { eol: "\r\n" });
});

// ---------------------------------------------------------------- line transformations
test("sorts", () => {
  assert.deepEqual(transformLines("sortAsc", ["b", "a", "c"]), ["a", "b", "c"]);
  assert.deepEqual(transformLines("sortDesc", ["b", "a", "c"]), ["c", "b", "a"]);
  assert.deepEqual(transformLines("sortNumAsc", ["10 x", "2 y", "z", "-1.5 w"]), ["-1.5 w", "2 y", "10 x", "z"]);
  assert.deepEqual(transformLines("sortNumDesc", ["10", "2", "z", "33"]), ["33", "10", "2", "z"]);
});
test("duplicates and empty lines", () => {
  assert.deepEqual(transformLines("removeDuplicates", ["a", "b", "a", "c", "b"]), ["a", "b", "c"]);
  assert.deepEqual(transformLines("removeConsecutiveDuplicates", ["a", "a", "b", "a"]), ["a", "b", "a"]);
  assert.deepEqual(transformLines("removeEmpty", ["a", "", "  ", "b"]), ["a", "  ", "b"]);
  assert.deepEqual(transformLines("removeBlank", ["a", "", " \t", "b"]), ["a", "b"]);
});
test("blank operations", () => {
  assert.deepEqual(transformLines("trimLeading", ["  a ", "\tb"]), ["a ", "b"]);
  assert.deepEqual(transformLines("trimBoth", ["  a ", "\tb\t"]), ["a", "b"]);
  assert.deepEqual(transformLines("tabsToSpaces", ["\ta\tb", "ab\tc"], 4), ["    a   b", "ab  c"]);
  assert.deepEqual(transformLines("eolToSpace", ["a", "b"]), ["a b"]);
});

// ---------------------------------------------------------------- keys
test("key display forms normalize like keydown events", () => {
  assert.equal(normalizeCombo("Ctrl+Shift+K"), "ctrl+shift+k");
  assert.equal(normalizeCombo("Shift+Ctrl+K"), "ctrl+shift+k");
  assert.equal(normalizeCombo("Alt+Left"), "alt+arrowleft");
  assert.equal(normalizeCombo("Ctrl+="), "ctrl+=");
  assert.equal(normalizeCombo("Ctrl++"), "ctrl+=");
  assert.equal(normalizeCombo("Ctrl+Space"), "ctrl+space");
  assert.equal(normalizeBinding("Ctrl+K Ctrl+T"), "ctrl+k ctrl+t");
});
test("keydown events give normalized combos", () => {
  const ev = (key: string, code: string, m: { ctrlKey?: boolean; shiftKey?: boolean; altKey?: boolean } = {}) => ({ key, code, ctrlKey: false, shiftKey: false, altKey: false, ...m }) as KeyboardEvent;
  assert.equal(comboFromEvent(ev("K", "KeyK", { ctrlKey: true, shiftKey: true })), "ctrl+shift+k");
  assert.equal(comboFromEvent(ev("!", "Digit1", { ctrlKey: true, shiftKey: true })), "ctrl+shift+1");
  assert.equal(comboFromEvent(ev("~", "Backquote", { ctrlKey: true, shiftKey: true })), "ctrl+shift+`");
  assert.equal(comboFromEvent(ev("Shift", "ShiftLeft", { shiftKey: true })), null);
});
test("combos display and round-trip", () => {
  for (const d of ["Ctrl+Shift+K", "Alt+Left", "Ctrl+PageDown", "F5", "Shift+F12", "Ctrl+Space", "Ctrl+K Ctrl+T", "Ctrl+`"]) assert.equal(displayCombo(normalizeBinding(d)), d);
  assert.ok(needsModifier("a") && needsModifier("shift+a") && needsModifier("arrowleft"));
  assert.ok(!needsModifier("ctrl+a") && !needsModifier("f5") && !needsModifier("shift+f5") && !needsModifier("alt+arrowleft"));
});

// ---------------------------------------------------------------- language detection
test("language from the first line", () => {
  assert.equal(languageFromContent("#!/bin/bash\necho hi"), "shell");
  assert.equal(languageFromContent("#!/usr/bin/env python3\nprint(1)"), "python");
  assert.equal(languageFromContent("#! /bin/sh"), "shell");
  assert.equal(languageFromContent("﻿<?xml version=\"1.0\"?>"), "xml");
  assert.equal(languageFromContent("<!DOCTYPE html>\r\n<html>"), "html");
  assert.equal(languageFromContent("#!/usr/bin/perl"), null);
  assert.equal(languageFromContent("int main(void) {}"), null);
});
test("files without an extension", () => {
  assert.ok(hasNoExtension("C:\\x\\build") && hasNoExtension("/home/u/.bashrc") && hasNoExtension("Makefile"));
  assert.ok(!hasNoExtension("C:\\x.y\\main.c") && !hasNoExtension("a.txt"));
});
test("languages grouped by letter", () => {
  const g = groupByLetter([{ id: "python", label: "Python" }, { id: "c", label: "C" }, { id: "cpp", label: "C++" }, { id: "x", label: "1C" }]);
  assert.deepEqual(g.map((x) => x.letter), ["#", "C", "P"]);
  assert.deepEqual(g[1].langs.map((l) => l.id), ["c", "cpp"]);
});

// ---------------------------------------------------------------- serial monitor
const plain = (s: string) => s.replace(/\x1b\[\d+m/g, "");
test("timestamps at the start of each line, across chunks", () => {
  const st = new LineStamper();
  const t = new Date(2026, 0, 1, 12, 3, 4, 5);
  assert.equal(plain(st.push("boot\r\nre", t)), "[12:03:04.005] boot\r\n[12:03:04.005] re");
  assert.equal(plain(st.push("ady\n", t)), "ady\n");
  assert.equal(plain(st.push("\n", t)), "\n");
  assert.equal(plain(st.push("x\r50%\r", t)), "[12:03:04.005] x\r50%\r");
});
test("hex dump rows of 16 bytes", () => {
  const out = plain(hexDump(Uint8Array.from([0x48, 0x69, 0x0d, 0x0a])));
  assert.equal(out, "48 69 0D 0A" + " ".repeat(47 - 11) + "  |Hi..|\r\n");
  assert.equal(plain(hexDump(new Uint8Array(17))).split("\r\n").length, 3);
});
test("hex input", () => {
  assert.deepEqual([...parseHex("55 AA 01")], [0x55, 0xaa, 1]);
  assert.deepEqual([...parseHex("0x55,0xAA")], [0x55, 0xaa]);
  assert.deepEqual([...parseHex("55aa01")], [0x55, 0xaa, 1]);
  assert.deepEqual([...parseHex("5 A")], [5, 10]);
  assert.throws(() => parseHex("hello"), /not a hex number/);
  assert.throws(() => parseHex("55A"), /odd number/);
});
test("COM ports in a flash command", () => {
  assert.deepEqual(portsInCommand('STM32_Programmer_CLI -c port=com5 br=115200 -w "a.bin" 0x08000000'), ["COM5"]);
  assert.deepEqual(portsInCommand("st-flash write a.bin 0x8000000"), []);
  assert.deepEqual(portsInCommand("x COM3 y COM3 COM12"), ["COM3", "COM12"]);
});
test("port labels", () => {
  assert.equal(portLabel({ name: "COM5", description: "USB Serial Device (COM5)", manufacturer: "" }), "COM5 — USB Serial Device");
  assert.equal(portLabel({ name: "COM1", description: "", manufacturer: "" }), "COM1");
});

console.log(`${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
