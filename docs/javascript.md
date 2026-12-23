# JavaScript

Apigee X runs the scripts of JavaScript policies on Rhino 1.7.13, an engine with only part of ES2015 and none of the later language. Apigee Tools lints the files in `resources/jsc` of proxy and shared flow bundles for this engine, in VS Code and on the [command line](index.md#command-line). It reads the JavaScript policies of the bundle to find the `languageVersion` each script runs with and the libraries that `IncludeURL` loads before it. In VS Code, it also [completes](#completions) Apigee's objects, flow variables, and policy properties.

The checks are based on tests of every `languageVersion` in Rhino 1.7.13 and in JavaScript policies of an Apigee X organization; `scripts/rhino-matrix.ts` repeats the Rhino tests. Apigee differs from the plain engine in three ways: the ES2015 objects `Map`, `Set`, `Symbol`, `WeakMap`, `WeakSet`, typed arrays, and `Object.setPrototypeOf` are missing even with `VERSION_ES6`, generator functions fail the policy at runtime with `VERSION_ES6`, and E4X's `XML` object exists in every version.

## Language versions

A script gets the `languageVersion` of the policy that runs it, `VERSION_DEFAULT` when the policy sets none. A script that several policies run, as resource or as library, must work in all of their versions. A script that no policy runs is checked with `VERSION_DEFAULT`.

| languageVersion | Adds |
| --- | --- |
| `VERSION_DEFAULT`, `VERSION_1_0` to `VERSION_1_6` | ES5, `const`, arrow functions, method shorthand, array destructuring, destructuring with renaming such as `var { a: x } = o`, E4X |
| `VERSION_1_7` | `let` |
| `VERSION_1_8` | Object destructuring such as `var { a } = o`, also in parameters |
| `VERSION_ES6` | `for…of`, binary and octal literals such as `0b1` and `0o7` |

No version supports classes, default and rest parameters, spread, `async` and `await`, shorthand properties such as `{ a }`, computed property names, `**`, `?.`, `??`, logical assignment, template literals with `${…}` or line breaks, regular expression flags `y`, `u`, `s`, and `d`, named groups, lookbehind, BigInt, or `catch` without a parameter. Such syntax fails the deployment with `javascript.exec.CompilationError`; Apigee's import validation does not compile scripts.

## Rules

Each rule has an ID that `apigeeTools.ignore`, `apigeeTools.javascript.rules`, `// eslint-disable-next-line` comments, and the CLI's `--only` and `--ignore` options accept.

### apigee/rhino-syntax {#rhino-syntax}

Error: syntax that Rhino cannot compile in the script's `languageVersion`. Where a later version supports it, such as `let` from `VERSION_1_7`, the message names that version and the policy, and a quick fix sets it in the policy. Other fixes rewrite `let` as `var`, `{ a }` as `{ a: a }`, `2 ** 3` as `Math.pow(2, 3)`, `0b1` as `1`, and `1_000` as `1000`.

### apigee/rhino-template {#rhino-template}

Error: template literals that Rhino does not substitute or cannot compile. Rhino keeps `` `Total: ${total}` `` as the literal text `Total: ${total}`, and a template literal that spans lines fails the deployment. Template literals on one line without `${…}` work. **Convert to string concatenation** rewrites the literal with the same result.

### apigee/rhino-unicode-escape {#rhino-unicode-escape}

Error: `"\u{41}"` is the text `u{41}` in Rhino, not `A`. The quick fix writes `A`, or two `\uXXXX` escapes for characters beyond `￿`.

### apigee/rhino-const {#rhino-const}

Error: Rhino scopes `const` to the whole function instead of the block. A `const` in a loop body keeps the value of the first iteration, and a second `const` or a `var` with the same name in the function throws `TypeError: redeclaration` when the function runs. The quick fixes change `const` to `var`, or to `let` where the version allows it.

### apigee/rhino-loop-closure {#rhino-loop-closure}

Warning: Rhino shares the `let` variable of a `for` loop between all iterations, so functions created in the loop, such as `httpClient` callbacks, all see its last value.

### apigee/rhino-builtins {#rhino-builtins}

Error: globals and static members that Apigee's JavaScript lacks, such as `Promise`, `Map`, `console`, `setTimeout`, `fetch`, `require`, `Object.entries`, and `Number.EPSILON`, and Rhino's Java access through `java`, `Packages`, or `JavaImporter`, which Apigee blocks. The message suggests an alternative where there is one; **Change to print()** replaces `console.log`. Not reported are a script that declares the name itself, a `typeof` test such as `typeof module !== 'undefined'` and the code it guards, branches that only run where a global Apigee lacks exists, and polyfills such as `if (!Object.entries) { Object.entries = … }`.

### apigee/rhino-methods {#rhino-methods}

Warning: calls of methods that arrays and strings lack in Rhino, such as `flat()`, `flatMap()`, `at()`, `findLast()`, `toSorted()`, `replaceAll()`, and `matchAll()`. The rule cannot tell the type of the value, so it reports any call of these names. It also reports `Math.log2()`, which returns `2.9999999999999996` for 8.

### apigee/list-value {#list-value}

Error: `properties.name`, `request.headers['name']`, and `queryParams` values of messages are Java lists, not strings. `===` and `!==` with them are always false or always true, and a missing name still returns an object, so `if (properties.mode)` is always true. Compare with `==`, or convert with `String(…)`; `context.getVariable('request.header.name')` returns a string or `null`.

### apigee/status-code {#status-code}

Warning: `status.code` of a response is a string in Apigee, so `response.status.code === 200` is always false. The quick fix compares with `'200'`.

### apigee/hash-chain {#hash-chain}

Error: `update()` of the hash objects from `crypto.getSHA256()` and the other `crypto` hash functions returns `undefined`, so `crypto.getSHA256().update(value).digest()` fails. Call `update()` and `digest()` on the hash object in separate statements.

### apigee/date-format {#date-format}

Warning: `crypto.dateFormat()` takes a Java date pattern, in which `Y` is the week-based year and `D` the day of the year. `YYYY-MM-DD` gives the wrong date around New Year and the day of the year instead of the day of the month. The quick fix changes the letters to `y` and `d`.

### apigee/read-only-variable {#read-only-variable}

Warning: `context.setVariable()` on a flow variable that Apigee ignores writes to, such as `proxy.basepath`, `system.uuid`, or `request.header.name.values`. Apigee raises no error, and the value stays.

### apigee/wait-for-complete {#wait-for-complete}

Warning: `waitForComplete()` blocks a thread of the message processor until an `httpClient` call ends, which the [Apigee antipatterns](https://docs.cloud.google.com/apigee/docs/api-platform/antipatterns/wait-for-complete) advise against. Pass a callback to `httpClient.get()` instead.

### apigee/implicit-global {#implicit-global}

Warning: an assignment to a name that neither the script nor its libraries declare, such as `total = 0` without `var`. Rhino then creates a global that the other scripts of the policy share; in strict mode, the assignment fails. The warning marks the first assignment of each name. **Declare total with var** adds `var` to a top-level assignment, or a declaration at the start of the script otherwise. `no-undef` reports only names that are read but never assigned.

### ESLint rules

The linter is [ESLint](https://eslint.org) with the globals of the JavaScript policy and of its `IncludeURL` libraries, including those that UMD wrappers put on the global object, as `root.tv4 = factory()` does. Besides the rules above, it runs ESLint's rules for likely mistakes, such as `no-undef`, `no-unused-vars`, `no-redeclare`, `no-dupe-keys`, `no-const-assign`, `use-isnan`, and `valid-typeof`, but no style rules. `no-const-assign` matters more than usual: Rhino ignores assignments to a `const` without an error. `no-redeclare` is a warning, because Rhino runs a second `var` of the same name. `no-undef` leaves out references behind a `typeof` test, as `apigee/rhino-builtins` does.

Minified scripts, with lines of 1,000 characters or more, only get the `apigee/rhino-*` rules: findings in a minified library cannot be fixed in place, but syntax that Rhino lacks still fails the deployment. Directives for rules of other ESLint setups, such as `/* eslint require-jsdoc: 0 */`, are ignored.

Scripts with E4X syntax, such as XML literals like `<a/>`, `order.@id`, `ns::name`, `order..item`, or `default xml namespace`, or with `for each…in` loops run in Rhino, but ESLint cannot parse them; such a script gets one `parse-error` warning and no other findings. VS Code's JavaScript service shows no syntax errors for it either.

## Settings

```json
{
  "apigeeTools.javascript.enabled": true,
  "apigeeTools.javascript.rules": {
    "no-unused-vars": "off",
    "apigee/rhino-methods": "error",
    "no-shadow": "warn"
  }
}
```

All rules above are on without settings. `apigeeTools.javascript.rules` changes them with ESLint rule settings: it turns rules off, changes their severity, or turns on further ESLint rules. A severity alone keeps a rule's default options. If ESLint rejects the settings, the defaults apply and the script shows an `invalid-settings` warning. `apigeeTools.enabled`, `apigeeTools.exclude`, and `apigeeTools.ignore` apply to scripts as to XML. Turning off `apigeeTools.enabled` or `apigeeTools.javascript.enabled` also turns off the completions. To suppress a finding at one location, use the quick fix or add `// eslint-disable-next-line apigee/rhino-template` on the line before it.

## Quick fixes

Besides the fixes of the rules above, every finding offers **Disable … for this line**, which inserts an `eslint-disable-next-line` comment or extends one on the line above. **Set languageVersion to …** edits the policies that run the script; it changes the version for all of their scripts.

## Completions

In VS Code, scripts in `resources/jsc` get completions, hovers, signature help, and Go to Definition through a plugin of VS Code's JavaScript language service:

- Apigee's objects `context`, `request`, `response`, `httpClient`, `crypto`, `properties`, `print`, and `new Request()`, also through variables, as in `var exchange = httpClient.get(url); exchange.`.
- Flow variables in `context.getVariable('…')`, `setVariable()`, and `removeVariable()`: the documented variables, the variables of the bundle's policies, such as `verifyapikey.VA-Key.client_id`, and the variables that AssignMessage, ExtractVariables, KeyValueMapOperations, LookupCache, ServiceCallout, and the bundle's scripts set. Policies count when they are enabled and attached to a flow, scripts when such a policy runs them; in a bundle whose flows have no steps yet, all enabled policies count. OAuthV2 and GetOAuthV2Info only offer the variables of their operation or elements. Go to Definition opens the policy or script that sets a variable. `setVariable()` leaves out variables that Apigee does not let scripts change. Variables with a placeholder, such as `request.header.{header_name}`, are offered up to the placeholder, with the icon of a module. Next to a variable, the list shows the data type that the Apigee reference gives, such as `String` or `Boolean`. It shows none where the reference gives none, as for the variables of VerifyAPIKey, and for the variables that only the bundle sets.
- `properties.` offers the `<Property>` names of the policies that run the script; Go to Definition opens the policy.
- Functions of the `IncludeURL` libraries of these policies, with Go to Definition into the library.
- ES5 and the later built-ins that Rhino has in every `languageVersion`, such as `Array.prototype.find` and `String.prototype.padStart`.

The list shows constructors such as `Array`, `Date`, and `Request` with the icon of a class and `Math` and `JSON` with the icon of a module. It leaves out the words of the script that VS Code guesses, except after a dot where no member is known, as after `JSON.parse(text).`.

Globals that Apigee lacks, such as `console`, `Map`, and `Promise`, and keywords such as `class` and `async` are not offered; `let` only when all policies that run the script use `VERSION_1_7` or later. Names that Apigee or Rhino provide cannot be renamed. VS Code's suggestions and refactorings that would write classes, async functions, ES modules, template strings, optional chains, or destructured parameters are not offered in scripts, because Rhino cannot run them. Hovers show a description and a link to the Apigee docs; for variables that only the bundle sets, they name the policy or script. The descriptions of flow variables, their data types, and most descriptions of Apigee's objects are quoted from Google's Apigee documentation, licensed under [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/), and link to it. Where it lists a variable without describing it, the description is our own.

The plugin works with the TypeScript version that VS Code ships and with workspace versions up to TypeScript 6. The TypeScript 7 language server, which `js/ts.experimental.useTsgo` turns on, loads no plugins, so it offers no Apigee completions.

## Limits

The policies, libraries, and versions come from the saved files of the bundle, or the editor for files with unsaved changes. Completions read the policies from saved files only and notice changes to them within two seconds. Scripts that a policy loads from environment or organization resources, and `jsc://` URLs built at runtime, are not resolved. Variables shared through `context.session` or flow variables are not tracked. Whether a policy really runs can depend on conditions, which completions do not evaluate. Names built at runtime, such as `'order.' + field`, and variables that shared flows of other bundles or Java and Python code set are not offered.
