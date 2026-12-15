import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import rhinoData from '../data/javascript/rhino.json';
import {
  defaultRules,
  isBundleScript,
  languageVersionEdit,
  lintScript,
  scriptDisableEdit,
  scriptPolicies,
  type ScriptIssue,
} from '../src/javascript';
import {
  apigeeRules,
  isReadOnlyVariable,
  referencedTests,
  requiredVersion,
} from '../src/javascriptRules';
import type { TextEdit } from '../src/fixes';

let root: string;
let bundles = 0;

before(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'apigee-tools-js-'));
});

after(async () => {
  await rm(root, { recursive: true, force: true });
});

/** A JavaScript policy that loads libraries and then main.js. */
function policy(
  options: { version?: string; includes?: string[]; name?: string } = {},
): string {
  const { version, includes = [], name = 'JS-Main' } = options;
  const attribute = version ? ` languageVersion="${version}"` : '';
  const libraries = includes
    .map(file => `  <IncludeURL>jsc://${file}</IncludeURL>\n`)
    .join('');
  return `<Javascript name="${name}" timeLimit="200"${attribute}>\n${libraries}  <ResourceURL>jsc://main.js</ResourceURL>\n</Javascript>\n`;
}

type Lint = ScriptIssue & { line: number };

/**
 * Writes main.js, its policies, and libraries into a new bundle and lints
 * main.js; `policies` maps file names in policies/ to their XML.
 */
async function lintMain(
  code: string,
  options: {
    policies?: Record<string, string>;
    libraries?: Record<string, string>;
    rules?: Record<string, unknown>;
    ignored?: string[];
  } = {},
): Promise<Lint[]> {
  const bundle = path.join(root, `bundle-${bundles++}`, 'apiproxy');
  const scripts = path.join(bundle, 'resources', 'jsc');
  await mkdir(path.join(bundle, 'policies'), { recursive: true });
  await mkdir(scripts, { recursive: true });
  for (const [file, xml] of Object.entries(options.policies ?? {})) {
    await writeFile(path.join(bundle, 'policies', file), xml);
  }
  for (const [file, text] of Object.entries(options.libraries ?? {})) {
    await writeFile(path.join(scripts, file), text);
  }
  const file = path.join(scripts, 'main.js');
  await writeFile(file, code);
  const issues = await lintScript(code, file, {
    read: name => readFile(name, 'utf8'),
    rules: options.rules as never,
    ignored: new Set(options.ignored ?? []),
  });
  return issues.map(issue => ({
    ...issue,
    line: code.slice(0, issue.start).split('\n').length,
  }));
}

/** Lints main.js as the resource of one policy with a languageVersion. */
function lintWith(code: string, version?: string): Promise<Lint[]> {
  return lintMain(code, { policies: { 'JS-Main.xml': policy({ version }) } });
}

const rulesOf = (issues: readonly Lint[]) =>
  issues.map(issue => `${issue.line} ${issue.rule}`);

/** Applies text edits to a text, last edit first. */
function apply(text: string, edits: readonly TextEdit[]): string {
  return [...edits]
    .sort((a, b) => b.start - a.start)
    .reduce(
      (result, edit) =>
        result.slice(0, edit.start) + edit.text + result.slice(edit.end),
      text,
    );
}

test('only scripts in resources/jsc of bundles are linted as scripts', () => {
  assert.ok(isBundleScript('/w/shop/apiproxy/resources/jsc/a.js'));
  assert.ok(
    isBundleScript('C:\\w\\sharedflowbundle\\resources\\jsc\\lib\\b.js'),
  );
  assert.ok(!isBundleScript('/w/shop/apiproxy/resources/node/a.js'));
  assert.ok(!isBundleScript('/w/shop/scripts/a.js'));
  assert.ok(!isBundleScript('/w/shop/apiproxy/resources/jsc/a.json'));
});

test('every Rhino result that the rules use is in the data', () => {
  const tests = rhinoData.tests as Record<string, unknown>;
  for (const name of referencedTests()) {
    assert.ok(tests[name], `rhino.json lacks "${name}"`);
  }
  for (const rule of Object.keys(apigeeRules)) {
    assert.ok(`apigee/${rule}` in defaultRules, `${rule} has no default`);
  }
});

test('let needs VERSION_1_7, with fixes for var and the policy', async () => {
  const [issue, ...rest] = await lintWith('let a = 1;\nprint(a);\n');
  assert.deepEqual(rest, []);
  assert.equal(issue.rule, 'apigee/rhino-syntax');
  assert.equal(
    issue.message,
    'Rhino supports let declarations only from languageVersion VERSION_1_7; JS-Main uses VERSION_DEFAULT.',
  );
  assert.deepEqual(
    issue.fixes.map(fix => fix.title),
    [
      'Change let to var',
      'Set languageVersion to VERSION_1_7 in JS-Main',
      'Disable apigee/rhino-syntax for this line',
    ],
  );
  assert.equal(apply('let a = 1;', issue.fixes[0].edits), 'var a = 1;');
  assert.match(
    issue.fixes[1].languageVersion!.policies[0],
    /policies[\\/]JS-Main\.xml$/,
  );
  assert.deepEqual(
    await lintWith('let a = 1;\nprint(a);\n', 'VERSION_1_7'),
    [],
  );
});

test('a script that no policy runs uses VERSION_DEFAULT', async () => {
  const [issue] = await lintMain('let a = 1;\nprint(a);\n');
  assert.match(
    issue.message,
    /no policy runs this script, so VERSION_DEFAULT applies/,
  );
  assert.deepEqual(
    issue.fixes.map(fix => fix.title),
    ['Change let to var', 'Disable apigee/rhino-syntax for this line'],
  );
});

test('the lowest version of all policies that run a script applies', async () => {
  const issues = await lintMain('let a = 1;\nprint(a);\n', {
    policies: {
      'JS-Old.xml': policy({ name: 'JS-Old' }),
      'JS-New.xml': policy({ name: 'JS-New', version: 'VERSION_1_8' }),
    },
  });
  assert.equal(issues.length, 1);
  assert.match(issues[0].message, /JS-Old uses VERSION_DEFAULT\.$/);
  assert.equal(
    issues[0].fixes[1].title,
    'Set languageVersion to VERSION_1_7 in JS-Old',
  );
});

test('syntax that Rhino compiles in no languageVersion', async () => {
  const snippets = [
    'class A {}',
    'function f(a, b = 1) { return a + b; }',
    'function f(...a) { return a; }',
    'function f(a, b,) { return a + b; }',
    'print(Math.max(...[1, 2]));',
    'print([...[1]]);',
    'print({ ...{ a: 1 } });',
    'async function f() { return 1; }',
    'function F() { return new.target; }',
    'import("x");',
    'var a = 1; print({ a });',
    'print({ ["a" + 1]: 1 });',
    'var { a = 1 } = {}; print(a);',
    'var { a, ...b } = { a: 1 }; print(a, b);',
    'var [a, ...b] = [1]; print(a, b);',
    'print(2 ** 3);',
    'var o = {}; print(o?.a);',
    'print(null ?? 1);',
    'var a = null; a ||= 1;',
    'try { print(1); } catch { print(2); }',
    'print(String.raw`a`);',
    'print(1_000);',
    'print(1n);',
    'print(/a/y);',
    'print(/a/s);',
    'print(/a/u);',
    'print(/(?<n>a)/);',
    'print(/(?<=a)b/);',
    'for (const k in {}) print(k);',
  ];
  for (const snippet of snippets) {
    const issues = await lintWith(snippet, 'VERSION_ES6');
    const syntax = issues.filter(issue => issue.rule === 'apigee/rhino-syntax');
    assert.equal(
      syntax.length,
      1,
      `${snippet}: ${JSON.stringify(rulesOf(issues))}`,
    );
    assert.match(
      syntax[0].message,
      /^Rhino 1\.7\.13 cannot compile .+, so the deployment fails\.$/,
      snippet,
    );
  }
});

test('VERSION_ES6 and VERSION_1_8 enable for…of, 0b literals and destructuring', async () => {
  const code =
    'for (var a of [1]) print(a);\nprint(0b1, 0o7);\nvar { b } = { b: 1 };\nprint(b);\n';
  assert.deepEqual(await lintWith(code, 'VERSION_ES6'), []);
  const issues = await lintWith(code);
  assert.deepEqual(
    issues.map(issue => issue.message.replace(/;.*/, '')),
    [
      'Rhino supports for…of loops only from languageVersion VERSION_ES6',
      'Rhino supports binary literals such as 0b1 only from languageVersion VERSION_ES6',
      'Rhino supports octal literals such as 0o7 only from languageVersion VERSION_ES6',
      'Rhino supports object destructuring without renaming, such as { a } = o only from languageVersion VERSION_1_8',
    ],
  );
  assert.equal(
    apply('print(0b1, 0o7);', [
      { ...issues[1].fixes[0].edits[0], start: 6, end: 9 },
    ]),
    'print(1, 0o7);',
  );
});

test('generators fail in every version, at runtime in VERSION_ES6', async () => {
  const code = 'function* g() { yield 1; }\nprint(g);\n';
  const [compile] = await lintWith(code);
  assert.equal(
    compile.message,
    'Rhino 1.7.13 cannot compile generator functions, so the deployment fails.',
  );
  const [runtime] = await lintWith(code, 'VERSION_ES6');
  assert.equal(
    runtime.message,
    'Apigee fails the policy at runtime when it runs generator functions.',
  );
});

test('template literals with substitutions or line breaks are reported', async () => {
  const issues = await lintWith(
    'var a = 1;\nprint(`a${a}`);\nprint(`plain`);\nprint(`one\ntwo`);\n',
  );
  assert.deepEqual(rulesOf(issues), [
    '2 apigee/rhino-template',
    '4 apigee/rhino-template',
  ]);
  assert.match(issues[0].message, /does not substitute \$\{…\}/);
  assert.match(
    issues[1].message,
    /cannot compile template literals that span lines/,
  );
  assert.equal(issues[0].fixes[0].title, 'Convert to string concatenation');
});

test('converted templates evaluate like the templates', async () => {
  const templates = [
    '`a${a}b`',
    '`${a}${b}`',
    '`${a + b}!`',
    '`${a}`.length',
    'typeof `${a}`',
    '`x${a ? "y" : "z"}`',
    '`it\'s "${a}"`',
    '`tab\\t${b}\\n`',
    '`one\ntwo ${a}`',
    '`${a}` + b',
    '-`${a}`',
  ];
  for (const template of templates) {
    const code = `var r = ${template};\n`;
    const [issue] = (await lintWith(code)).filter(
      item => item.rule === 'apigee/rhino-template',
    );
    assert.ok(issue, template);
    const converted = apply(code, issue.fixes[0].edits);
    assert.doesNotMatch(converted, /`/, template);
    for (const [a, b] of [
      [1, 2],
      ['p', 'q'],
      [0, ''],
    ]) {
      const expected = new Function('a', 'b', `${code}return r;`)(a, b);
      const actual = new Function('a', 'b', `${converted}return r;`)(a, b);
      assert.deepEqual(actual, expected, `${template} → ${converted}`);
    }
  }
});

test('\\u{…} escapes are rewritten as \\uXXXX', async () => {
  const code = 'print("\\u{41}", "\\u{1F600}", "\\\\u{41}");\n';
  const issues = await lintWith(code);
  assert.deepEqual(rulesOf(issues), [
    '1 apigee/rhino-unicode-escape',
    '1 apigee/rhino-unicode-escape',
  ]);
  assert.equal(
    apply(code, issues[0].fixes[0].edits),
    'print("\\u0041", "\\u{1F600}", "\\\\u{41}");\n',
  );
  const [emoji] = await lintWith('print("\\u{1F600}");\n');
  assert.equal(
    apply('print("\\u{1F600}");\n', emoji.fixes[0].edits),
    'print("\\uD83D\\uDE00");\n',
  );
});

test('const keeps its first value in loops and may not be declared twice', async () => {
  const loop = await lintWith(
    'for (var i = 0; i < 2; i++) {\n  const c = i;\n  print(c);\n}\nfor (var j = 0; j < 2; j++) {\n  (function () { const d = j; print(d); })();\n}\n',
  );
  assert.deepEqual(rulesOf(loop), ['2 apigee/rhino-const']);
  assert.match(loop[0].message, /assigns c only in the first loop iteration/);
  assert.deepEqual(loop[0].fixes.map(fix => fix.title).slice(0, 1), [
    'Change const to var',
  ]);
  const withLet = await lintWith(
    'while (true) {\n  const c = 1;\n  print(c);\n  break;\n}\n',
    'VERSION_1_7',
  );
  assert.deepEqual(withLet[0].fixes.map(fix => fix.title).slice(0, 2), [
    'Change const to var',
    'Change const to let',
  ]);

  const code =
    'function f(a) {\n  if (a) {\n    const x = 1;\n    return x;\n  }\n  const x = 2;\n  return x;\n}\nprint(f(1));\n';
  const twice = await lintWith(code);
  assert.deepEqual(rulesOf(twice), ['6 apigee/rhino-const']);
  assert.match(twice[0].message, /declaring x again in it throws/);
  assert.equal(
    apply(code, twice[0].fixes[0].edits),
    code.replace(/const x/g, 'var x'),
  );
  const withVar = await lintWith(
    'var y = 1;\n{\n  const y = 2;\n  print(y);\n}\n',
  );
  assert.deepEqual(rulesOf(withVar), ['3 apigee/rhino-const']);
});

test('closures over the let variable of a for loop are reported', async () => {
  const issues = await lintWith(
    'for (let i = 0; i < 2; i++) {\n  httpClient.get("https://a.example", function () { print(i); });\n}\nfor (let j = 0; j < 2; j++) print(j);\n',
    'VERSION_1_8',
  );
  assert.deepEqual(rulesOf(issues), ['1 apigee/rhino-loop-closure']);
  assert.equal(issues[0].severity, 'warning');
});

test('missing globals, statics, and Java access are reported', async () => {
  const code = [
    'var m = new Map();',
    'console.log(m);',
    'print(Object.entries({}), Number.EPSILON, Object.keys({}));',
    'var p = Promise;',
    'print(java.lang.System, p);',
    'var Set = function () {};',
    'print(new Set());',
  ].join('\n');
  const issues = await lintWith(code, 'VERSION_ES6');
  assert.deepEqual(
    issues.map(issue => `${issue.line} ${issue.message.split('.')[0]}`),
    [
      "1 Apigee's JavaScript has no Map",
      "2 Apigee's JavaScript has no console",
      "3 Apigee's JavaScript has no Object",
      "3 Apigee's JavaScript has no Number",
      "4 Apigee's JavaScript has no Promise",
      '5 Apigee blocks Java classes in JavaScript policies, so java cannot be used',
    ],
  );
  const consoleFix = issues[1].fixes[0];
  assert.equal(consoleFix.title, 'Change to print()');
  assert.equal(
    apply('console.log(m);', [{ ...consoleFix.edits[0], start: 0, end: 11 }]),
    'print(m);',
  );
});

test('prototype methods that Rhino lacks are warnings', async () => {
  const issues = await lintWith(
    'print([[1]].flat(), "a".replaceAll("a", "b"), Math.log2(8), [1].map(String));\n',
  );
  assert.deepEqual(
    issues.map(issue => `${issue.rule} ${issue.severity}`),
    [
      'apigee/rhino-methods warning',
      'apigee/rhino-methods warning',
      'apigee/rhino-methods warning',
    ],
  );
  assert.match(
    issues[1].message,
    /replace\(\) with a global regular expression/,
  );
  assert.match(issues[2].message, /2\.9999999999999996/);
});

test('members of Object.prototype are no missing built-ins', async () => {
  // A table lookup of hasOwnProperty used to crash apigee/rhino-methods
  assert.deepEqual(
    await lintWith(
      "var o = {};\nprint(o.hasOwnProperty('x'), Object.hasOwnProperty.call(o, 'x'), o.toString(), Math.valueOf());\n",
    ),
    [],
  );
});

test('properties, headers, and queryParams values are Java lists', async () => {
  const code = [
    "if (properties.mode === 'strict') print(1);",
    'if (properties.mode) print(2);',
    "print(request.headers['x-id'] !== 'a');",
    'print(context.proxyRequest.queryParams.q ? 1 : 2);',
    "print(!response.headers['etag']);",
    "print(context.getVariable('request.header.x-id') === 'a');",
    "print(properties.mode == 'strict', String(properties.mode) === 'x');",
    'var local = { mode: 1 };',
    'print(local.mode === 1);',
  ].join('\n');
  const issues = await lintWith(code);
  assert.deepEqual(rulesOf(issues), [
    '1 apigee/list-value',
    '2 apigee/list-value',
    '3 apigee/list-value',
    '4 apigee/list-value',
    '5 apigee/list-value',
  ]);
  assert.equal(
    issues[0].message,
    'properties.mode is a Java list, not a string, so === is always false. Use == or convert it with String(properties.mode).',
  );
  assert.match(issues[1].message, /always true/);
  const shadowed = await lintWith(
    "function f(properties) { return properties.mode === 'x'; }\nprint(f({}));\n",
  );
  assert.deepEqual(shadowed, []);
});

test('Apigee object model mistakes are reported', async () => {
  const code = [
    'var exchange = httpClient.get("https://a.example");',
    'exchange.waitForComplete();',
    'print(exchange.getResponse().status.code === 200);',
    'print(crypto.getSHA256().update("a").digest());',
    "print(crypto.dateFormat('YYYY-MM-DD HH:mm'), crypto.dateFormat('yyyy-MM-dd'));",
    "context.setVariable('proxy.basepath', '/x');",
    "context.setVariable('request.header.x-id.values', 'a');",
    "context.setVariable('request.header.x-id', 'a');",
  ].join('\n');
  const issues = await lintWith(code);
  assert.deepEqual(rulesOf(issues), [
    '2 apigee/wait-for-complete',
    '3 apigee/status-code',
    '4 apigee/hash-chain',
    '5 apigee/date-format',
    '6 apigee/read-only-variable',
    '7 apigee/read-only-variable',
  ]);
  assert.equal(issues[1].fixes[0].title, "Change to '200'");
  assert.equal(issues[3].fixes[0].title, "Change to 'yyyy-MM-dd HH:mm'");
});

test('globals of IncludeURL libraries are known in the policy script', async () => {
  const issues = await lintMain('print(helper(shared), counter, missing);\n', {
    policies: {
      'JS-Main.xml': policy({ includes: ['lib.js'] }),
    },
    libraries: {
      'lib.js':
        'function helper(a) { return a; }\nvar shared = 1;\ncounter = 0;\n',
    },
  });
  assert.deepEqual(
    issues.map(issue => issue.message),
    ["'missing' is not defined."],
  );
});

test('globals that UMD libraries put on the global object are known', async () => {
  const umd = [
    '(function (global, factory) {',
    "  if (typeof define === 'function' && define.amd) {",
    '    define([], factory);',
    "  } else if (typeof module !== 'undefined' && module.exports) {",
    '    module.exports = factory();',
    '  } else {',
    '    global.tv4 = factory();',
    '  }',
    '})(this, function () {',
    '  return { validate: function () { return true; } };',
    '});',
    'this.helper = function () { return 1; };',
    '(function () {',
    '  this.legacy = 2;',
    '}).call(this);',
    '',
  ].join('\n');
  const issues = await lintMain(
    'print(tv4.validate(), helper(), legacy, missing);\n',
    {
      policies: { 'JS-Main.xml': policy({ includes: ['tv4.js'] }) },
      libraries: { 'tv4.js': umd },
    },
  );
  assert.deepEqual(
    issues.map(issue => issue.message),
    ["'missing' is not defined."],
  );
});

test('branches that need a global Apigee lacks are not checked', async () => {
  const node = [
    "if (typeof module !== 'undefined') {",
    "  var common = require('./common.js');",
    '  module.exports = common;',
    '}',
    "if (typeof window === 'undefined') {",
    '  print(1);',
    '} else {',
    '  window.alert(document.title);',
    '}',
    "var run = typeof process !== 'undefined' && process.exit;",
    '',
  ].join('\n');
  assert.deepEqual(await lintWith(node), []);
  // Apigee has context, so this branch runs
  assert.deepEqual(
    rulesOf(
      await lintWith(
        "if (typeof context !== 'undefined') {\n  require('x');\n}\nvar x = typeof module !== 'undefined' || require('y');\n",
      ),
    ),
    ['2 apigee/rhino-builtins', '4 apigee/rhino-builtins'],
  );
});

test('a library is linted with the version of the policy that loads it', async () => {
  const bundle = path.join(root, 'library', 'apiproxy');
  await mkdir(path.join(bundle, 'policies'), { recursive: true });
  await mkdir(path.join(bundle, 'resources', 'jsc'), { recursive: true });
  await writeFile(
    path.join(bundle, 'policies', 'JS-Main.xml'),
    policy({ includes: ['lib.js'], version: 'VERSION_1_6' }),
  );
  const main = path.join(bundle, 'resources', 'jsc', 'main.js');
  const library = path.join(bundle, 'resources', 'jsc', 'lib.js');
  await writeFile(main, 'var fromMain = 1;\n');
  const code = 'let a = fromMain;\nfunction unused() {}\n';
  await writeFile(library, code);
  const policies = await scriptPolicies(library, name =>
    readFile(name, 'utf8'),
  );
  assert.deepEqual(
    policies.map(item => [
      item.name,
      item.version,
      item.scripts.map(script => path.basename(script)),
    ]),
    [['JS-Main', 'VERSION_1_6', ['lib.js', 'main.js']]],
  );
  const issues = await lintScript(code, library, {
    read: name => readFile(name, 'utf8'),
  });
  assert.deepEqual(
    issues.map(issue => issue.message),
    [
      'Rhino supports let declarations only from languageVersion VERSION_1_7; JS-Main uses VERSION_1_6.',
    ],
  );
});

test('scripts that do not parse are reported once', async () => {
  const [e4x, ...rest] = await lintWith(
    'var x = <a><b>1</b></a>;\nprint(x);\n',
  );
  assert.deepEqual(rest, []);
  assert.equal(e4x.rule, 'parse-error');
  assert.equal(e4x.severity, 'warning');
  assert.match(e4x.message, /cannot parse E4X syntax/);
  // E4X operators and for each…in, as Apigee's samples use them
  for (const code of [
    'var t = rss.channel.item.yweather::condition.@temp;\n',
    'var id = order.@id;\n',
    'var items = order..item;\n',
    'var cheap = order.item.(@price < 10);\n',
    'var all = order.*;\n',
    "default xml namespace = 'http://example.com';\n",
    'for each (var x in [1]) print(x);\n',
  ]) {
    const issues = await lintWith(code);
    assert.deepEqual(
      issues.map(issue => `${issue.rule} ${issue.severity}`),
      ['parse-error warning'],
      code,
    );
  }
  const [broken] = await lintWith('var x = ;\n');
  assert.equal(broken.rule, 'parse-error');
  assert.equal(broken.severity, 'error');
  assert.match(broken.message, /^Parsing error: /);
});

test('assignments to undeclared names create globals with a warning', async () => {
  const code =
    'total = 0;\nfor (i = 0; i < 2; i++) total += i;\nfunction add(n) {\n  sum = n;\n}\nadd(1);\nprint(total, sum, missing);\n';
  const issues = await lintWith(code);
  assert.deepEqual(rulesOf(issues), [
    '1 apigee/implicit-global',
    '2 apigee/implicit-global',
    '4 apigee/implicit-global',
    '7 no-undef',
  ]);
  assert.ok(
    issues
      .filter(issue => issue.rule === 'apigee/implicit-global')
      .every(issue => issue.severity === 'warning'),
  );
  // Top-level assignments get var in place, others a declaration at the top
  const fixed = issues
    .filter(issue => issue.rule === 'apigee/implicit-global')
    .map(issue =>
      apply(code, issue.fixes[0].edits).split('\n').slice(0, 4).join(' / '),
    );
  assert.deepEqual(fixed, [
    'var total = 0; / for (i = 0; i < 2; i++) total += i; / function add(n) { /   sum = n;',
    'total = 0; / for (var i = 0; i < 2; i++) total += i; / function add(n) { /   sum = n;',
    'var sum; / total = 0; / for (i = 0; i < 2; i++) total += i; / function add(n) {',
  ]);
  // Strict mode throws on such assignments
  assert.deepEqual(rulesOf(await lintWith("'use strict';\ntotal = 0;\n")), [
    '2 no-undef',
  ]);
  // Apigee's own globals are no implicit globals
  assert.deepEqual(rulesOf(await lintWith('response = {};\n')), [
    '1 no-global-assign',
  ]);
});

test('globals and statics behind a typeof or feature test are allowed', async () => {
  const umd = [
    "if (typeof define === 'function' && define.amd) {",
    '  define([], factory);',
    "} else if (typeof module !== 'undefined' && module.exports) {",
    '  module.exports = factory();',
    '}',
    "var iterable = typeof Symbol === 'function' && typeof Symbol.iterator === 'symbol';",
    'if (!Object.entries) {',
    '  Object.entries = function (o) { return Object.keys(o).map(function (k) { return [k, o[k]]; }); };',
    '}',
    'var pairs = Object.entries ? Object.entries({}) : [];',
    'function factory() { return iterable; }',
    '',
  ].join('\n');
  assert.deepEqual(await lintWith(umd), []);
  assert.deepEqual(
    rulesOf(
      await lintWith('module.exports = 1;\nprint(Object.entries({}));\n'),
    ),
    ['1 apigee/rhino-builtins', '2 apigee/rhino-builtins'],
  );
});

test('directives for rules of other ESLint setups are ignored', async () => {
  assert.deepEqual(
    await lintWith(
      '/* eslint require-jsdoc: 0 */\n// eslint-disable-next-line flowtype/no-weak-types\nprint(1);\n',
    ),
    [],
  );
  // A typo in an Apigee rule is worth knowing
  assert.deepEqual(
    rulesOf(
      await lintWith(
        '// eslint-disable-next-line apigee/rhino-sytax\nprint(1);\n',
      ),
    ),
    ['1 apigee/rhino-sytax'],
  );
});

test('minified libraries get only the checks for what Rhino cannot run', async () => {
  const filler = 'var a=1,a=2;if(a=3){}'.repeat(60);
  const issues = await lintWith(`${filler}let b=1;\n`);
  assert.deepEqual(rulesOf(issues), ['1 apigee/rhino-syntax']);
});

test('a byte order mark keeps the ranges of findings and fixes', async () => {
  const code = '\uFEFFlet a = 1;\r\nprint(`x${a}`);\r\n';
  const issues = await lintWith(code);
  assert.deepEqual(
    issues.map(issue => code.slice(issue.start, issue.end)),
    ['let', '`x${a}`'],
  );
  assert.equal(
    issues.reduce((text, issue) => apply(text, issue.fixes[0].edits), code),
    "\uFEFFvar a = 1;\r\nprint('x' + a);\r\n",
  );
});

test('settings change rules, and directives and ignores suppress them', async () => {
  const code = 'var m = new Map();\nprint(m, missing);\n';
  const off = await lintMain(code, {
    rules: { 'apigee/rhino-builtins': 'off' },
    ignored: ['NO-UNDEF'],
  });
  assert.deepEqual(off, []);
  // A severity alone keeps the default options, which skip arguments
  const stricter = await lintMain(
    'function add(a, b) {\n  var unused = 1;\n  return a;\n}\nprint(add(1, 2));\n',
    { rules: { 'no-unused-vars': 'error' } },
  );
  assert.deepEqual(
    stricter.map(issue => `${issue.line} ${issue.rule} ${issue.severity}`),
    ['2 no-unused-vars error'],
  );
  const directive = await lintMain(
    '// eslint-disable-next-line apigee/rhino-builtins\nvar m = new Map();\nprint(m);\n',
  );
  assert.deepEqual(directive, []);
  const invalid = await lintMain(code, { rules: { 'no-such-rule': 'error' } });
  assert.deepEqual(rulesOf(invalid), [
    '1 invalid-settings',
    '1 apigee/rhino-builtins',
    '2 no-undef',
  ]);
});

test('disable directives are inserted or extended', () => {
  assert.deepEqual(scriptDisableEdit('a();\n  b();\n', 7, 'no-undef'), {
    start: 5,
    end: 5,
    text: '  // eslint-disable-next-line no-undef\n',
  });
  const code = 'a();\n// eslint-disable-next-line no-undef -- legacy\nb();\n';
  assert.deepEqual(scriptDisableEdit(code, code.indexOf('b();'), 'apigee/x'), {
    start: 5,
    end: 51,
    text: '// eslint-disable-next-line no-undef, apigee/x -- legacy',
  });
  assert.equal(
    scriptDisableEdit(code, code.indexOf('b();'), 'no-undef'),
    undefined,
  );
});

test('languageVersion edits replace or add the attribute', () => {
  const withVersion = '<Javascript name="JS-A" languageVersion="VERSION_1_5"/>';
  assert.deepEqual(languageVersionEdit(withVersion, 'VERSION_1_7'), {
    start: 41,
    end: 52,
    text: 'VERSION_1_7',
  });
  const without = '<Javascript name="JS-A" timeLimit="200"/>';
  const edit = languageVersionEdit(without, 'VERSION_ES6')!;
  assert.equal(
    apply(without, [edit]),
    '<Javascript languageVersion="VERSION_ES6" name="JS-A" timeLimit="200"/>',
  );
  assert.equal(
    languageVersionEdit('<AssignMessage name="A"/>', 'VERSION_1_7'),
    undefined,
  );
});

test('required versions and read-only variables come from the data', () => {
  assert.equal(requiredVersion('let', ['VERSION_DEFAULT']), 'VERSION_1_7');
  assert.equal(
    requiredVersion('for...of over array', ['VERSION_1_8']),
    'VERSION_ES6',
  );
  assert.equal(
    requiredVersion('class declaration', ['VERSION_DEFAULT']),
    undefined,
  );
  assert.ok(isReadOnlyVariable('system.uuid'));
  assert.ok(isReadOnlyVariable('request.header.x-id.values.count'));
  assert.ok(!isReadOnlyVariable('request.header.x-id'));
  assert.ok(!isReadOnlyVariable('request.verb'));
  assert.ok(!isReadOnlyVariable('my.variable'));
});

test('typical Apigee scripts lint clean', async () => {
  const code = [
    "var order = JSON.parse(context.getVariable('request.content') || '{}');",
    'var error = null;',
    "if (!order.items) error = 'items are required';",
    'var sha = crypto.getSHA256();',
    "sha.update('a');",
    "context.setVariable('order.hash', sha.digest64());",
    "context.setVariable('order.date', crypto.dateFormat('yyyy-MM-dd'));",
    "httpClient.get('https://a.example', function (response, err) {",
    "  if (response && response.status.code == 200) print('ok');",
    '});',
    "var x = new XML('<a/>');",
    "context.setVariable('order.error', error === null ? '' : error + x.name());",
  ].join('\n');
  assert.deepEqual(rulesOf(await lintWith(code)), []);
});
