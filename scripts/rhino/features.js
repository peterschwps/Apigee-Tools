// Feature tests for Rhino 1.7.13, the JavaScript engine of Apigee X.
//
// Each test runs through eval with the language version of the engine and
// reports one line: name, status (ok, wrong, syntax, error, skipped) and the
// result or error. scripts/rhino-matrix.ts runs this file in the Rhino shell
// for every languageVersion of the JavaScript policy; the same file also runs
// inside a JavaScript policy, which writes the lines to `probe.output` and
// skips the comma-separated test names of the `skip` property.
var tests = [
  // ES5 baseline
  ['es5: getter in object literal', '({get a(){return 1}}).a', '1'],
  ['es5: Array map/filter/reduce', '[1,2,3].map(function(x){return x*2}).filter(function(x){return x>2}).reduce(function(a,b){return a+b},0)', '10'],
  ['es5: Function.prototype.bind', '(function(){return this.v}).bind({v:3})()', '3'],
  ['es5: JSON.parse/stringify', 'JSON.stringify(JSON.parse(\'{"a":[1,2]}\'))', '{"a":[1,2]}'],
  ['es5: Object.keys', 'Object.keys({a:1,b:2}).join()', 'a,b'],
  ['es5: Object.defineProperty', 'var o={}; Object.defineProperty(o,"x",{value:5}); o.x', '5'],
  ['es5: String trim', '"  a ".trim()', 'a'],
  ['es5: Date toISOString', 'new Date(0).toISOString()', '1970-01-01T00:00:00.000Z'],
  ['es5: use strict', '(function(){"use strict"; return this === undefined})()', 'true'],
  ['es5: trailing comma in object/array literal', '[1,2,].length + ({a:1,}).a', '3'],

  // let
  ['let', 'let a1 = 1; a1', '1'],
  ['let block scope', 'var r1; { let b1 = 1; } try { b1; r1 = "leaks" } catch (e) { r1 = "scoped" } r1', 'scoped'],
  ['let per-iteration binding in for', 'var fs1 = []; for (let i1 = 0; i1 < 2; i1++) fs1.push(function(){return i1}); fs1[0]()', '0'],
  ['let in loop body', 'var s15 = 0; for (var i15 = 0; i15 < 3; i15++) { let l15 = i15; s15 += l15 } s15', '3'],
  ['let closure in for body', 'var fs31 = []; for (var i31 = 0; i31 < 2; i31++) { let j31 = i31; fs31.push(function(){ return j31 }) } fs31[0]()', '0'],

  // const
  ['const', 'const c1 = 1; c1', '1'],
  ['const reassignment rejected', 'const c2 = 1; try { c2 = 2 } catch (e) {} c2', '1'],
  ['const block scope', 'var r2; { const c3 = 1; } try { c3; r2 = "leaks" } catch (e) { r2 = "scoped" } r2', 'scoped'],
  ['const in loop body', 'var s13 = 0; for (var i13 = 0; i13 < 3; i13++) { const c13 = i13; s13 += c13 } s13', '3'],
  ['const in while body', 'var s29 = 0, i29 = 0; while (i29 < 3) { const c29 = i29; s29 += c29; i29++ } s29', '3'],
  ['const in switch case in loop', 'var s30 = 0; for (var i30 = 0; i30 < 3; i30++) { switch (i30) { default: const c30 = i30; s30 += c30 } } s30', '3'],
  ['const in for...in body', 'var s16 = ""; for (var k16 in {a: 1, b: 2}) { const c16 = k16; s16 += c16 } s16', 'ab'],
  ['const in for...in head', 'var s23 = ""; for (const k23 in {a: 1, b: 2}) s23 += k23; s23', 'ab'],
  ['const in nested function in loop', 'var s28 = 0; for (var i28 = 0; i28 < 3; i28++) { (function(){ const c28 = i28; s28 += c28 })() } s28', '3'],
  ['const in function called twice', 'function f14(x){ const c14 = x; return c14 } f14(1) + f14(2)', '3'],
  ['const in sibling blocks', '(function(f){ if (f) { const x24 = 1; return x24 } else { const x24 = 2; return x24 } })(false)', '2'],
  ['const in sibling blocks, both run', '(function(){ var r = 0; { const x25 = 1; r += x25 } { const x25 = 2; r += x25 } return r })()', '3'],
  ['const shadows var', '(function(){ var x26 = 1; { const x26 = 2; } return x26 })()', '1'],
  ['const then var same name', '(function(){ { const x27 = 1; } var x27 = 2; return x27 })()', '2'],

  // Functions
  ['arrow function', '[1,2].map(x => x * 2).join()', '2,4'],
  ['arrow function with block body', '[1,2].map((x) => { return x + 1 }).join()', '2,3'],
  ['arrow function lexical this', 'var o2 = {v: 7, f: function(){ return (() => this.v)() }}; o2.f()', '7'],
  ['default parameters', '(function(a, b = 2){ return a + b })(1)', '3'],
  ['rest parameters', '(function(...a){ return a.length })(1, 2, 3)', '3'],
  ['spread in call', 'Math.max(...[1, 3, 2])', '3'],
  ['spread in array literal', '[...[1, 2], 3].length', '3'],
  ['trailing comma in parameters', '(function(a, b,){ return a + b })(1, 2)', '3'],
  ['trailing comma in arguments', 'Math.max(1, 2,)', '2'],
  ['generator function', '(function*(){ yield 4 })().next().value', '4'],
  ['legacy generator (yield in function)', '(function(){ yield 5 })().next()', '5'],
  ['class declaration', 'class A1 { constructor(){ this.x = 1 } } new A1().x', '1'],
  ['class extends', 'class B1 { f(){ return 1 } } class C1 extends B1 { f(){ return super.f() + 1 } } new C1().f()', '2'],
  ['new.target', '(function F(){ return new.target === F }).call({})', 'false'],
  ['async function', '(async function(){ return 1 }) ? "ok" : ""', 'ok'],
  ['async arrow + await', 'var g2 = async () => { await 1 }; "ok"', 'ok'],
  ['dynamic import', 'typeof import("x")', 'object'],

  // Objects and destructuring
  ['shorthand property', 'var a3 = 1; ({a3}).a3', '1'],
  ['method shorthand', '({f(){ return 1 }}).f()', '1'],
  ['computed property name', '({["a" + "b"]: 1}).ab', '1'],
  ['computed getter', '({get ["x"](){ return 1 }}).x', '1'],
  ['array destructuring', 'var [x4, y4] = [1, 2]; x4 + y4', '3'],
  ['array destructuring with elision', 'var [, b21] = [1, 2]; b21', '2'],
  ['array destructuring in parameters', '(function([a, b]){ return a + b })([1, 2])', '3'],
  ['array rest in destructuring', 'var [a20, ...b20] = [1, 2, 3]; b20.length', '2'],
  ['object destructuring', 'var {p4, q4} = {p4: 1, q4: 2}; p4 + q4', '3'],
  ['destructuring with renaming', 'var {p5: z5} = {p5: 3}; z5', '3'],
  ['nested destructuring with renaming', 'var {a22: {b22: c22}} = {a22: {b22: 5}}; c22', '5'],
  ['destructuring defaults', 'var {p6 = 4} = {}; p6', '4'],
  ['destructuring in parameters', '(function({a}){ return a })({a: 6})', '6'],
  ['object spread', '({...{a: 1}}).a', '1'],
  ['object rest in destructuring', 'var {a7, ...rest7} = {a7: 1, b7: 2}; rest7.b7', '2'],

  // Statements and operators
  ['for...of over array', 'var s8 = 0; for (var v8 of [1, 2]) s8 += v8; s8', '3'],
  ['for...of with let', 'var s9 = 0; for (let v9 of [1, 2]) s9 += v9; s9', '3'],
  ['for each...in (legacy)', 'var s10 = 0; for each (var v10 in [1, 2]) s10 += v10; s10', '3'],
  ['label and continue', 'var s17 = 0; outer: for (var i17 = 0; i17 < 3; i17++) { for (var j17 = 0; j17 < 3; j17++) { if (j17 == 1) continue outer; s17++ } } s17', '3'],
  ['optional catch binding', 'try { throw 1 } catch { "caught" }', 'caught'],
  ['exponent operator', '2 ** 3', '8'],
  ['optional chaining', '({a: {b: 1}}).a?.b', '1'],
  ['nullish coalescing', 'null ?? 1', '1'],
  ['logical assignment', 'var a11 = null; a11 ??= 2; a11', '2'],

  // Literals
  ['template literal', 'var n12 = 2; `a${n12}b`', 'a2b'],
  ['template literal without substitution', '`abc`', 'abc'],
  ['template literal escape', '`a\\nb`.length', '3'],
  ['template literal with dollar', '`a$b`', 'a$b'],
  ['multi-line template literal', '`a\nb`.length', '3'],
  ['tagged template', '(function(s){ return s[0] })`x`', 'x'],
  ['String.raw', 'String.raw`a\\n`', 'a\\n'],
  ['binary literal', '0b11', '3'],
  ['octal literal 0o', '0o10', '8'],
  ['numeric separator', '1_000', '1000'],
  ['unicode code point escape', '"\\u{41}"', 'A'],
  ['regex sticky flag', '/a/y.sticky', 'true'],
  ['regex unicode flag', '/a/u.unicode', 'true'],
  ['regex dotAll flag', '/a/s.dotAll', 'true'],
  ['regex indices flag', '/a/d.test("a")', 'true'],
  ['regex named groups', '/(?<n>a)/.exec("a").groups.n', 'a'],
  ['regex lookbehind', '/(?<=a)b/.test("ab")', 'true'],
  ['BigInt literal', 'typeof 1n', 'bigint'],
  ['E4X XML literal', 'var x13 = <a><b>1</b></a>; x13.b.toString()', '1'],
  ['E4X XML constructor', 'new XML("<a><b>2</b></a>").b.toString()', '2'],

  // ES2015+ built-ins
  ['Symbol', 'typeof Symbol()', 'symbol'],
  ['Symbol.iterator', 'typeof Symbol === "undefined" ? "missing" : typeof Symbol.iterator', 'symbol'],
  ['Map', 'new Map([[1, 2]]).get(1)', '2'],
  ['Set', 'new Set([1, 1, 2]).size', '2'],
  ['WeakMap', 'typeof new WeakMap()', 'object'],
  ['WeakSet', 'typeof WeakSet', 'function'],
  ['Promise', 'typeof Promise', 'function'],
  ['Proxy', 'typeof Proxy', 'function'],
  ['Reflect', 'typeof Reflect', 'object'],
  ['ArrayBuffer and Uint8Array', 'new Uint8Array(new ArrayBuffer(2)).length', '2'],
  ['DataView', 'typeof DataView', 'function'],
  ['globalThis', 'typeof globalThis', 'object'],
  ['Intl', 'typeof Intl', 'object'],
  ['Array.from', 'Array.from("ab").join()', 'a,b'],
  ['Array.of', 'Array.of(1, 2).length', '2'],
  ['Array.prototype.find', '[1, 2, 3].find(function(x){ return x > 1 })', '2'],
  ['Array.prototype.findIndex', '[1, 2, 3].findIndex(function(x){ return x > 1 })', '1'],
  ['Array.prototype.fill', '[0, 0].fill(1).join()', '1,1'],
  ['Array.prototype.includes', '[1, 2].includes(2)', 'true'],
  ['Array.prototype.copyWithin', '[1, 2, 3].copyWithin(0, 1).join()', '2,3,3'],
  ['Array.prototype.keys', 'typeof [].keys', 'function'],
  ['Array.prototype.values', 'typeof [].values', 'function'],
  ['Array.prototype.entries', 'typeof [].entries', 'function'],
  ['Array.prototype.flat', '[[1], [2]].flat().length', '2'],
  ['Array.prototype.flatMap', '[1, 2].flatMap(function(x){ return [x, x] }).length', '4'],
  ['Array.prototype.at', '[1, 2, 3].at(-1)', '3'],
  ['Array.prototype.findLast', '[1, 2, 3].findLast(function(x){ return x < 3 })', '2'],
  ['Array.prototype.findLastIndex', '[1, 2, 3].findLastIndex(function(x){ return x < 3 })', '1'],
  ['Array.prototype.toSorted', 'typeof [].toSorted', 'function'],
  ['Array.prototype.toReversed', 'typeof [].toReversed', 'function'],
  ['Array.prototype.with', 'typeof [].with', 'function'],
  ['Object.assign', 'Object.assign({}, {a: 1}).a', '1'],
  ['Object.is', 'Object.is(NaN, NaN)', 'true'],
  ['Object.entries', 'Object.entries({a: 1})[0][1]', '1'],
  ['Object.values', 'Object.values({a: 1})[0]', '1'],
  ['Object.fromEntries', 'Object.fromEntries([["a", 1]]).a', '1'],
  ['Object.hasOwn', 'Object.hasOwn({a: 1}, "a")', 'true'],
  ['Object.groupBy', 'typeof Object.groupBy', 'function'],
  ['Object.getOwnPropertySymbols', 'typeof Object.getOwnPropertySymbols', 'function'],
  ['Object.getOwnPropertyDescriptors', 'typeof Object.getOwnPropertyDescriptors', 'function'],
  ['Object.setPrototypeOf', 'typeof Object.setPrototypeOf', 'function'],
  ['String.prototype.startsWith', '"abc".startsWith("a")', 'true'],
  ['String.prototype.endsWith', '"abc".endsWith("c")', 'true'],
  ['String.prototype.includes', '"abc".includes("b")', 'true'],
  ['String.prototype.repeat', '"a".repeat(3)', 'aaa'],
  ['String.prototype.padStart', '"1".padStart(3, "0")', '001'],
  ['String.prototype.padEnd', '"1".padEnd(3, "0")', '100'],
  ['String.prototype.trimStart', '" a".trimStart()', 'a'],
  ['String.prototype.trimEnd', '"a ".trimEnd()', 'a'],
  ['String.prototype.codePointAt', '"A".codePointAt(0)', '65'],
  ['String.prototype.normalize', 'typeof "".normalize', 'function'],
  ['String.prototype.at', '"abc".at(-1)', 'c'],
  ['String.prototype.matchAll', 'typeof "a".matchAll', 'function'],
  ['String.prototype.replaceAll', '"aa".replaceAll("a", "b")', 'bb'],
  ['String.prototype.isWellFormed', 'typeof "".isWellFormed', 'function'],
  ['String.fromCodePoint', 'String.fromCodePoint(65)', 'A'],
  ['Number.isInteger', 'Number.isInteger(1)', 'true'],
  ['Number.isNaN', 'Number.isNaN(NaN)', 'true'],
  ['Number.isFinite', 'Number.isFinite(1)', 'true'],
  ['Number.isSafeInteger', 'Number.isSafeInteger(1)', 'true'],
  ['Number.parseFloat', 'Number.parseFloat("1.5")', '1.5'],
  ['Number.MAX_SAFE_INTEGER', 'Number.MAX_SAFE_INTEGER', '9007199254740991'],
  ['Number.EPSILON', 'typeof Number.EPSILON', 'number'],
  ['Math.trunc', 'Math.trunc(1.7)', '1'],
  ['Math.sign', 'Math.sign(-3)', '-1'],
  ['Math.hypot', 'Math.hypot(3, 4)', '5'],
  ['Math.cbrt', 'Math.cbrt(27)', '3'],
  ['Math.log10', 'Math.log10(1000)', '3'],
  ['Math.log2', 'Math.log2(8)', '3'],
  ['Math.imul', 'Math.imul(3, 4)', '12'],
  ['Math.clz32', 'Math.clz32(1)', '31'],
  ['Math.fround', 'typeof Math.fround', 'function'],
  ['RegExp flags property', '/a/g.flags', 'g'],
  ['Function.prototype.name', '(function foo(){}).name', 'foo'],
  ['Date.parse ISO', 'Date.parse("2020-01-01T00:00:00Z")', '1577836800000'],
  ['Error stack (caught)', 'try { null.x } catch (e) { typeof e.stack }', 'string'],

  // Host and Rhino globals
  ['console', 'typeof console', 'object'],
  ['setTimeout', 'typeof setTimeout', 'function'],
  ['TextEncoder', 'typeof TextEncoder', 'function'],
  ['btoa/atob', 'typeof btoa', 'function'],
  ['structuredClone', 'typeof structuredClone', 'function'],
  ['encodeURIComponent', 'encodeURIComponent("a b")', 'a%20b'],
  ['escape', 'escape("a b")', 'a%20b'],
  ['uneval', 'typeof uneval', 'function'],
  ['java package access', 'typeof java', 'object'],
  ['JavaImporter', 'typeof JavaImporter', 'function'],
];

var lines = [];
var skip = ',' + (typeof properties !== 'undefined' ? String(properties.skip) : '') + ',';
for (var i = 0; i < tests.length; i++) {
  var name = tests[i][0], code = tests[i][1], expected = tests[i][2];
  var status, detail;
  if (skip.indexOf(',' + name + ',') >= 0) {
    lines.push(name + '\tskipped\t');
    continue;
  }
  try {
    var value = String(eval(code));
    status = value === expected ? 'ok' : 'wrong';
    detail = value;
  } catch (e) {
    status = e instanceof SyntaxError ? 'syntax' : 'error';
    detail = (e && e.name) + ': ' + (e && e.message);
  }
  lines.push(name + '\t' + status + '\t' + String(detail).replace(/\s+/g, ' ').slice(0, 120));
}
if (typeof context !== 'undefined') {
  context.setVariable('probe.output', lines.join('\n'));
} else {
  for (var j = 0; j < lines.length; j++) print(lines[j]);
}
