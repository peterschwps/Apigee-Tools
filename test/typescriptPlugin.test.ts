import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { promisify } from 'node:util';
import ts from 'typescript6';
import rhinoData from '../data/javascript/rhino.json';
import * as serviceModule from '../src/javascriptService';
import { policyTypeName } from '../src/policyNames';
import init from '../src/typescriptPlugin';

let root: string;
let bundles = 0;

before(async () => {
  root = await realpath(
    await mkdtemp(path.join(tmpdir(), 'apigee-tools-plugin-')),
  );
});

after(async () => {
  await rm(root, { recursive: true, force: true });
});

const policies: Record<string, string> = {
  'JS-Main.xml': `<Javascript name="JS-Main" languageVersion="VERSION_1_7">
  <Properties>
    <Property name="limit">5</Property>
    <Property name="target">https://example.com</Property>
  </Properties>
  <IncludeURL>jsc://util.js</IncludeURL>
  <ResourceURL>jsc://main.js</ResourceURL>
</Javascript>`,
  'JS-Old.xml':
    '<Javascript name="JS-Old"><ResourceURL>jsc://old.js</ResourceURL></Javascript>',
  'VA-Key.xml':
    '<VerifyAPIKey name="VA-Key"><APIKey ref="request.header.x-api-key"/></VerifyAPIKey>',
  'AM-Vars.xml': `<AssignMessage name="AM-Vars">
  <AssignVariable><Name>order.currency</Name><Value>EUR</Value></AssignVariable>
</AssignMessage>`,
  'SC-Stock.xml':
    '<ServiceCallout name="SC-Stock"><Response>stockResponse</Response></ServiceCallout>',
};

const utilities =
  "function sumRatings(list) {\n  return list.length;\n}\ncontext.setVariable('reviews.total', 1);\n";

type Session = {
  service: ts.LanguageService;
  plugin: ts.server.PluginModule;
  file: string;
  position: number;
  logs: string[];
};

/**
 * Writes a bundle whose main.js holds the code, with `|` marking the cursor,
 * and wraps a project language service with the plugin as tsserver does.
 * Further files are named by their path in apiproxy.
 */
async function open(
  code: string,
  script = 'main.js',
  files: Record<string, string> = {},
): Promise<Session> {
  const bundle = path.join(root, `bundle-${bundles++}`, 'apiproxy');
  await mkdir(path.join(bundle, 'policies'), { recursive: true });
  await mkdir(path.join(bundle, 'resources', 'jsc'), { recursive: true });
  for (const [name, xml] of Object.entries(policies)) {
    await writeFile(path.join(bundle, 'policies', name), xml);
  }
  await writeFile(path.join(bundle, 'resources', 'jsc', 'util.js'), utilities);
  for (const [name, text] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(bundle, name)), { recursive: true });
    await writeFile(path.join(bundle, name), text);
  }
  const position = code.indexOf('|');
  const text = code.replace('|', '');
  const file = path.join(bundle, 'resources', 'jsc', script);
  // The editor holds the text; the file on disk is older
  await writeFile(file, '// saved\n');
  const host: ts.LanguageServiceHost = {
    getCompilationSettings: () => ({ allowJs: true }),
    getScriptFileNames: () => [file],
    getScriptVersion: () => '1',
    getScriptSnapshot: name =>
      name === file
        ? ts.ScriptSnapshot.fromString(text)
        : ts.sys.fileExists(name)
          ? ts.ScriptSnapshot.fromString(ts.sys.readFile(name) ?? '')
          : undefined,
    getCurrentDirectory: () => root,
    getDefaultLibFileName: options => ts.getDefaultLibFilePath(options),
    fileExists: name => name === file || ts.sys.fileExists(name),
    readFile: name => (name === file ? text : ts.sys.readFile(name)),
  };
  const logs: string[] = [];
  const info = {
    languageService: ts.createLanguageService(host),
    project: {
      projectService: {
        logger: { info: (message: string) => logs.push(message) },
        getScriptInfo: (name: string) =>
          path.resolve(name) === file
            ? {
                isScriptOpen: () => true,
                getLatestVersion: () => '1',
                getSnapshot: () => ts.ScriptSnapshot.fromString(text),
              }
            : undefined,
      },
    },
  } as unknown as ts.server.PluginCreateInfo;
  const plugin = init({ typescript: ts }, () => serviceModule);
  return {
    service: plugin.create(info),
    outer: info.languageService,
    plugin,
    file,
    position,
    logs,
  } as Session;
}

/** Lists the completion names at the cursor. */
function completions({ service, file, position, logs }: Session): string[] {
  const result = service.getCompletionsAtPosition(file, position, undefined);
  assert.deepEqual(logs, []);
  return result?.entries.map(entry => entry.name) ?? [];
}

const includesAll = (names: readonly string[], expected: readonly string[]) =>
  assert.deepEqual(
    expected.filter(name => !names.includes(name)),
    [],
    'missing completions',
  );

const includesNone = (
  names: readonly string[],
  unexpected: readonly string[],
) =>
  assert.deepEqual(
    unexpected.filter(name => names.includes(name)),
    [],
    'unexpected completions',
  );

test('members of the object model are completed', async () => {
  includesAll(completions(await open('context.|')), [
    'getVariable',
    'setVariable',
    'removeVariable',
    'proxyRequest',
    'targetResponse',
    'flow',
    'session',
  ]);
  includesAll(completions(await open('request.content.|')), [
    'asJSON',
    'asXML',
    'asForm',
  ]);
  includesAll(
    completions(
      await open(
        "var exchange = httpClient.get('https://example.com');\nexchange.|",
      ),
    ),
    ['getResponse', 'waitForComplete', 'isSuccess'],
  );
  includesAll(completions(await open('crypto.getSHA256().|')), [
    'update',
    'digest',
    'digest64',
  ]);
});

test('globals are those of Apigee and Rhino, with the libraries', async () => {
  const names = completions(await open('|'));
  includesAll(names, [
    'context',
    'request',
    'response',
    'httpClient',
    'crypto',
    'properties',
    'print',
    'Request',
    'JSON',
    'Math',
    'XML',
    'sumRatings',
    'let',
    'var',
  ]);
  includesNone(names, [
    'console',
    'document',
    'window',
    'require',
    'Map',
    'Promise',
    'ArrayBuffer',
    'Intl',
    'globalThis',
    'class',
    'async',
    'import',
  ]);
  // JS-Old runs old.js with VERSION_DEFAULT, which has no let
  includesNone(completions(await open('|', 'old.js')), ['let', 'sumRatings']);
});

/** The completion entries at the cursor, by name. */
function entries({ service, file, position, logs }: Session) {
  const result = service.getCompletionsAtPosition(file, position, undefined);
  assert.deepEqual(logs, []);
  return new Map(result?.entries.map(entry => [entry.name, entry]));
}

test('completions show what globals are', async () => {
  const globals = entries(await open('var request2 = 1;\n|'));
  const shown = (name: string) => {
    const entry = globals.get(name);
    assert.equal(entry?.labelDetails, undefined, name);
    return entry?.kind;
  };
  assert.equal(shown('Array'), 'class');
  assert.equal(shown('Request'), 'class');
  assert.equal(shown('XML'), 'class');
  assert.equal(shown('Math'), 'module');
  assert.equal(shown('JSON'), 'module');
  assert.equal(shown('context'), 'var');
  assert.equal(shown('print'), 'function');
  assert.equal(shown('NaN'), 'var');
  assert.equal(shown('request2'), 'var');
  assert.equal(shown('sumRatings'), 'function');
});

test("completions leave out the script's words", async () => {
  const members = [...entries(await open('var total;\ncontext.|')).values()];
  assert.deepEqual(
    members.filter(entry => entry.kind === 'warning').map(entry => entry.name),
    [],
  );
  const globals = [
    ...entries(await open('context.getVariable(name);\n|')).values(),
  ];
  assert.deepEqual(
    globals.filter(entry => entry.kind === 'warning').map(entry => entry.name),
    [],
  );
  // Without known members the words are the only help
  includesAll(completions(await open('var total;\nJSON.parse(text).|')), [
    'total',
  ]);
});

test('built-ins beyond ES5 are completed where Rhino has them', async () => {
  const always = (name: string) => {
    const results = (rhinoData.tests as Record<string, Record<string, string>>)[
      name
    ];
    return Object.values(results).every(status => status === 'ok');
  };
  const arrays = completions(await open('[].|'));
  const strings = completions(await open("''.|"));
  const math = completions(await open('Math.|'));
  for (const [names, owner, members] of [
    [arrays, 'Array.prototype', ['find', 'findIndex', 'includes', 'fill']],
    [strings, 'String.prototype', ['startsWith', 'padStart', 'trimEnd']],
    [math, 'Math', ['trunc', 'sign', 'cbrt']],
  ] as const) {
    for (const member of members) {
      assert.ok(always(`${owner}.${member}`), `${owner}.${member} in Rhino`);
    }
    includesAll(names, members);
  }
  assert.ok(!always('Math.log2'));
  includesNone(math, ['log2']);
  includesNone(arrays, ['flat', 'at', 'findLast']);
  includesNone(strings, ['replaceAll', 'at']);
});

test('flow variables come from the docs and the bundle', async () => {
  const get = completions(await open("context.getVariable('|');"));
  includesAll(get, [
    'request.verb',
    'proxy.pathsuffix',
    'ai.llm.request.model.name',
    'request.header.',
    'verifyapikey.VA-Key.client_id',
    'apigee.metrics.policy.AM-Vars.timeTaken',
    'order.currency',
    'reviews.total',
    'stockResponse.content',
  ]);
  // Quota variables only apply to Quota policies, identity.* to AuthMediation
  includesNone(get, ['ratelimit.VA-Key.used.count', 'identity.issuer']);
  const set = completions(await open("context.setVariable('|', 1);"));
  includesAll(set, ['order.currency', 'request.header.']);
  // Apigee ignores writes to client.ip
  includesNone(set, ['client.ip']);
});

test('flow variables show their data type and start of names', async () => {
  const session = await open("context.getVariable('|');");
  const variables = entries(session);
  const shown = (name: string) => {
    const entry = variables.get(name);
    return [entry?.kind, entry?.labelDetails?.description];
  };
  assert.deepEqual(shown('request.verb'), ['string', 'String']);
  assert.deepEqual(shown('client.ip'), ['string', 'String']);
  assert.deepEqual(shown('request.header.'), ['module', 'String']);
  assert.deepEqual(variables.get('request.header.')?.commitCharacters, []);
  assert.deepEqual(shown('request.headers.names'), ['string', 'Collection']);
  assert.deepEqual(shown('stockResponse.content'), ['string', 'String']);
  assert.deepEqual(shown('apigee.metrics.policy.AM-Vars.timeTaken'), [
    'string',
    'Integer',
  ]);
  // The reference gives no type for the variables of VerifyAPIKey
  assert.deepEqual(shown('verifyapikey.VA-Key.client_id'), [
    'string',
    undefined,
  ]);
  assert.deepEqual(shown('order.currency'), ['string', undefined]);
  assert.deepEqual(shown('reviews.total'), ['string', undefined]);
  // A script that sets a documented variable does not hide its type
  const written = entries(
    await open(
      "context.setVariable('client.ip', '');\ncontext.getVariable('|');",
    ),
  );
  assert.equal(written.get('client.ip')?.labelDetails?.description, 'String');
  // The selected row shows the details' text in place of the label
  const header = (name: string) =>
    session.service
      .getCompletionEntryDetails(
        session.file,
        session.position,
        name,
        undefined,
        undefined,
        undefined,
        undefined,
      )
      ?.displayParts.map(part => part.text)
      .join('');
  assert.equal(header('client.ip'), 'String');
  assert.equal(header('order.currency'), '');
  // Details of a start of names keep their documentation
  const { service, file, position } = session;
  const details = service.getCompletionEntryDetails(
    file,
    position,
    'request.header.',
    undefined,
    undefined,
    undefined,
    undefined,
  );
  assert.match(
    details?.documentation?.map(part => part.text).join('') ?? '',
    /request\.header\.\{header_name\}/,
  );
});

test('flow variables have documentation and definitions', async () => {
  const session = await open(
    "context.getVariable('order.currency');\ncontext.getVariable('request.|verb');",
  );
  const { service, file, position } = session;
  const details = service.getCompletionEntryDetails(
    file,
    position,
    'request.verb',
    undefined,
    undefined,
    undefined,
    undefined,
  );
  const docs = details?.documentation?.map(part => part.text).join('') ?? '';
  // The text of the reference, word for word
  assert.ok(
    docs.startsWith(
      'The HTTP verb used for the request. For example, `GET`, `PUT`, and `DELETE`.',
    ),
  );
  assert.match(
    docs,
    /\n\n\[Apigee Docs ↗\]\(https:\/\/docs\.cloud\.google\.com\/\S+#request\)$/,
  );
  const hover = service.getQuickInfoAtPosition(file, position);
  assert.equal(hover?.documentation?.map(part => part.text).join(''), docs);

  const definition = service.getDefinitionAndBoundSpan(file, 22);
  assert.equal(definition?.definitions?.length, 1);
  const [place] = definition!.definitions!;
  assert.equal(path.basename(place.fileName), 'AM-Vars.xml');
  assert.equal(
    policies['AM-Vars.xml'].slice(
      place.textSpan.start,
      place.textSpan.start + place.textSpan.length,
    ),
    'order.currency',
  );
});

test('properties come from the policies that run the script', async () => {
  const session = await open('properties.|');
  includesAll(completions(session), ['limit', 'target']);
  const usage = await open('var limit = properties.li|mit;');
  const hover = usage.service.getQuickInfoAtPosition(
    usage.file,
    usage.position,
  );
  assert.match(
    hover?.documentation?.map(part => part.text).join('') ?? '',
    /^Set to `5` by the `JavaScript` policy `JS-Main`\.\n\n\[Apigee Docs ↗\]\(\S+#properties-object\)$/,
  );
  const [place] =
    usage.service.getDefinitionAndBoundSpan(usage.file, usage.position)
      ?.definitions ?? [];
  assert.equal(path.basename(place.fileName), 'JS-Main.xml');
  assert.equal(
    policies['JS-Main.xml'].slice(
      place.textSpan.start,
      place.textSpan.start + place.textSpan.length,
    ),
    'limit',
  );
  const rename = usage.service.getRenameInfo(usage.file, usage.position);
  assert.equal(rename.canRename, false);
});

test('library functions lead to their files', async () => {
  const { service, file, position } = await open('print(sum|Ratings([]));');
  const [place] =
    service.getDefinitionAndBoundSpan(file, position)?.definitions ?? [];
  assert.equal(path.basename(place.fileName), 'util.js');
  const help = service.getSignatureHelpItems(file, position + 8, undefined);
  assert.equal(help?.items[0]?.parameters[0]?.name, 'list');
  const references = service.findReferences(file, position) ?? [];
  assert.deepEqual(
    references
      .flatMap(symbol => symbol.references)
      .map(reference => path.basename(reference.fileName))
      .sort(),
    ['main.js', 'util.js'],
  );
});

test('Apigee names cannot be renamed', async () => {
  const { service, file, position } = await open('cont|ext.flow;');
  assert.equal(service.getRenameInfo(file, position).canRename, false);
  const hover = service.getQuickInfoAtPosition(file, position);
  assert.match(
    hover?.documentation?.map(part => part.text).join('') ?? '',
    /^An object that provides access to message context\./,
  );
});

test('suggestions and refactorings that Rhino cannot run are left out', async () => {
  const session = await open(
    "function Shape(name) {\n  this.name = name;\n}\nShape.prototype.describe = function () {\n  return 'Shape ' + this.|name;\n};\n",
  );
  const { service, file, position } = session;
  const outer = (session as unknown as { outer: ts.LanguageService }).outer;
  const codes = (list: readonly ts.Diagnostic[]) => list.map(item => item.code);
  assert.ok(codes(outer.getSuggestionDiagnostics(file)).includes(80002));
  assert.ok(!codes(service.getSuggestionDiagnostics(file)).includes(80002));

  // The whole concatenation 'Shape ' + this.name
  const range = { pos: position - 16, end: position + 4 };
  const names = (list: readonly ts.ApplicableRefactorInfo[]) =>
    list.map(item => item.name);
  assert.ok(
    names(outer.getApplicableRefactors(file, range, undefined)).includes(
      'Convert to template string',
    ),
  );
  const refactors = names(
    service.getApplicableRefactors(file, range, undefined),
  );
  assert.ok(!refactors.includes('Convert to template string'));
  assert.ok(refactors.includes('Extract Symbol'));
});

test('E4X shows no syntax errors, other mistakes do', async () => {
  const e4x = await open(
    'var id = order.@id;\nvar t = rss.yweather::condition;|\n',
  );
  assert.ok(
    (
      e4x as unknown as { outer: ts.LanguageService }
    ).outer.getSyntacticDiagnostics(e4x.file).length,
  );
  assert.deepEqual(e4x.service.getSyntacticDiagnostics(e4x.file), []);
  const broken = await open('var x = ;|\n');
  assert.equal(broken.service.getSyntacticDiagnostics(broken.file).length, 1);
});

test('disabled settings leave scripts to the project', async () => {
  const session = await open('context.|');
  session.plugin.onConfigurationChanged?.({ enabled: false });
  includesNone(completions(session), ['getVariable']);
  session.plugin.onConfigurationChanged?.({ enabled: true });
  includesAll(completions(session), ['getVariable']);
});

test('the extension package ships the plugin and no other dependencies', async () => {
  // tsserver loads plugins by package name from node_modules of the extension
  const { stdout } = await promisify(execFile)(
    process.execPath,
    [path.join('node_modules', '@vscode', 'vsce', 'vsce'), 'ls'],
    { cwd: path.resolve(__dirname, '..') },
  );
  const files = stdout.split('\n').map(line => line.trim());
  assert.deepEqual(
    files.filter(file => /^(?:node_modules|typescript-plugin)\//.test(file)),
    [
      'node_modules/apigee-tools-typescript-plugin/index.js',
      'node_modules/apigee-tools-typescript-plugin/package.json',
    ],
  );
  assert.ok(files.includes('data/javascript/apigee.d.ts'));
});

/** The header and text of the hover at the cursor. */
async function hoverAt(code: string, files?: Record<string, string>) {
  const { service, file, position, logs } = await open(code, 'main.js', files);
  const hover = service.getQuickInfoAtPosition(file, position);
  assert.deepEqual(logs, []);
  const join = (parts: readonly { text: string }[] | undefined) =>
    parts?.map(part => part.text).join('');
  return {
    header: join(hover?.displayParts),
    text: join(hover?.documentation),
    tags: hover?.tags ?? [],
  };
}

const docs = 'https://docs.cloud.google.com/apigee/docs/api-platform/reference';

test('hovers show a description and a link to the docs', async () => {
  const variable = (name: string) =>
    hoverAt(`context.getVariable('${name.slice(0, 3)}|${name.slice(3)}');`);
  const hover = (text: string, link: string) => ({
    header: '',
    text: `${text}\n\n[Apigee Docs ↗](${docs}/${link})`,
    tags: [],
  });
  assert.deepEqual(
    await variable('response.content'),
    hover(
      'Payload content of the response message returned by the target.',
      'variables-reference#response',
    ),
  );
  assert.deepEqual(
    await variable('order.currency'),
    hover(
      'Set by the `AssignMessage` policy `AM-Vars`.',
      'policies/assign-message-policy#assignvariable',
    ),
  );
  assert.deepEqual(
    await variable('reviews.total'),
    hover(
      'Set by the script `util.js`.',
      'javascript-object-model#contextobjectreference-contextobjectmethods',
    ),
  );
  // Many policies have a fault.name; the variables reference describes it
  assert.match(
    (await variable('fault.name')).text ?? '',
    /^The name of the fault,[^[]*\[Apigee Docs ↗\]\(\S+#fault\)$/,
  );
});

test("hovers describe Apigee's objects and methods", async () => {
  assert.deepEqual(await hoverAt("context.get|Variable('request.verb');"), {
    header: 'getVariable(name: string): any',
    text: `Retrieves the value of a pre-defined or custom variable. Returns \`null\` if the variable is not set.\n\n[Apigee Docs ↗](${docs}/javascript-object-model#contextobjectreference-contextobjectmethods)`,
    tags: [],
  });
  assert.equal(
    (await hoverAt("pri|nt('x');")).header,
    'print(...values: any[]): void',
  );
  const response = await hoverAt('var status = resp|onse;');
  assert.equal(response.header, '');
  assert.match(response.text ?? '', /#request-response-objects\)$/);
  // Rhino's built-ins and the script's own names keep their hovers
  const find = await hoverAt('[1].fi|nd(Boolean);');
  assert.match(find.header ?? '', /^\(method\) Array<number>\.find/);
  assert.doesNotMatch(find.text ?? '', /Apigee Docs/);
  assert.equal((await hoverAt('var to|tal = 1;')).header, 'var total: number');
});

test("hovers of Apigee's names do not expand their types", async () => {
  const expandable = async (code: string) => {
    const { service, file, position } = await open(code);
    const hover = (
      service.getQuickInfoAtPosition as (
        file: string,
        position: number,
        maximumLength?: number,
        verbosityLevel?: number,
      ) => ts.QuickInfo | undefined
    )(file, position, 500, 0);
    assert.ok(hover, code);
    return hover.canIncreaseVerbosityLevel ?? false;
  };
  for (const code of [
    "context.get|Variable('request.verb');",
    'cont|ext.flow;',
    'crypto.getS|HA1();',
    'var limit = properties.li|mit;',
    "context.getVariable('request.ve|rb');",
  ]) {
    assert.equal(await expandable(code), false, code);
  }
  // The script's own names still expand
  assert.equal(await expandable('var my|Response = response;'), true);
});

test('policy types are named as the docs spell them', () => {
  assert.deepEqual(
    [
      'Javascript',
      'JSONToXML',
      'XMLToJSON',
      'Script',
      'XSL',
      'MessageValidation',
      'AssignMessage',
    ].map(policyTypeName),
    [
      'JavaScript',
      'JSONtoXML',
      'XMLtoJSON',
      'PythonScript',
      'XSLTransform',
      'SOAPMessageValidation',
      'AssignMessage',
    ],
  );
});

test('only what can set a variable in the bundle offers it', async () => {
  const assign = (name: string, variable: string, attributes = '') =>
    `<AssignMessage name="${name}"${attributes}><AssignVariable><Name>${variable}</Name><Value>1</Value></AssignVariable></AssignMessage>`;
  const steps = [
    'JS-Main',
    'VA-Key',
    'AM-Off',
    'AM-On',
    'OA-Verify',
    'GI-Token',
  ].map(name => `<Step><Name>${name}</Name></Step>`);
  const files = {
    'proxies/default.xml': `<ProxyEndpoint name="default"><PreFlow name="PreFlow"><Request>${steps.join('')}</Request></PreFlow></ProxyEndpoint>`,
    'policies/AM-On.xml': assign('AM-On', 'assigned.on'),
    'policies/AM-Off.xml': assign('AM-Off', 'assigned.off', ' enabled="false"'),
    'policies/AM-Loose.xml': assign('AM-Loose', 'assigned.loose'),
    'policies/OA-Verify.xml':
      '<OAuthV2 name="OA-Verify"><Operation>VerifyAccessToken</Operation></OAuthV2>',
    'policies/GI-Token.xml':
      '<GetOAuthV2Info name="GI-Token"><AccessToken ref="request.header.token"/></GetOAuthV2Info>',
    'resources/jsc/unused.js': "context.setVariable('script.unused', 1);",
    'resources/jsc/util.js': [
      "// context.setVariable('script.comment', 1);",
      `var text = "context.setVariable('script.string', 1)";`,
      "other.setVariable('script.other', 1);",
      "context.setVariable('script.dynamic.' + text, 1);",
      "context.setVariable('script.real', 1);",
    ].join('\n'),
  };
  const names = completions(
    await open("context.getVariable('|');", 'main.js', files),
  );
  includesAll(names, [
    'assigned.on',
    'script.real',
    'organization_name',
    'verifyapikey.VA-Key.client_id',
    'oauthv2accesstoken.GI-Token.scope',
    'oauthV2.OA-Verify.failed',
  ]);
  includesNone(names, [
    'assigned.off',
    'assigned.loose',
    'order.currency',
    'script.comment',
    'script.string',
    'script.other',
    'script.dynamic.',
    'script.unused',
    'oauthv2accesstoken.OA-Verify.access_token',
    'oauthv2authcode.OA-Verify.code',
    'oauthv2refreshtoken.GI-Token.scope',
    'oauthv2client.GI-Token.client_id',
  ]);
});
