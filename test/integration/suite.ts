import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import * as vscode from 'vscode';

const source = 'Apigee Tools';
const gcloudLog = process.env.APIGEE_TOOLS_GCLOUD_LOG ?? '';
const revisionZip = process.env.APIGEE_TOOLS_REVISION_ZIP ?? '';
const bundlePath =
  '/v1/organizations/acme/apis/hello/revisions/1?format=bundle';
const statusPath =
  '/v1/organizations/acme/environments/dev/apis/hello/revisions/1/deployments';
// The shared flow attached to the Pre-Proxy flow hook of dev
const sharedFlowZip = revisionZip.replace(/revision\.zip$/, 'sharedflow.zip');
const sharedFlowPath =
  '/v1/organizations/acme/sharedflows/traffic-shared/revisions/1?format=bundle';

// Responses of a small fake organization, by path and query
const apigee: Record<string, unknown> = {
  '/v1/organizations': { organizations: [{ organization: 'acme' }] },
  '/v1/organizations/acme': {
    name: 'acme',
    projectId: 'acme',
    runtimeType: 'CLOUD',
    environments: ['dev'],
  },
  '/v1/organizations/acme/environments/dev': { name: 'dev', type: 'BASE' },
  '/v1/organizations/acme/envgroups': {
    environmentGroups: [{ name: 'public', hostnames: ['api.example.com'] }],
  },
  '/v1/organizations/acme/envgroups/public/attachments': {
    environmentGroupAttachments: [{ environment: 'dev' }],
  },
  '/v1/organizations/acme/apis': { proxies: [{ name: 'hello' }] },
  '/v1/organizations/acme/sharedflows': {
    sharedFlows: [{ name: 'traffic-shared' }],
  },
  '/v1/organizations/acme/deployments?sharedFlows=false': {
    deployments: [
      {
        environment: 'dev',
        apiProxy: 'hello',
        revision: '1',
        deployStartTime: '1700000000000',
      },
    ],
  },
  '/v1/organizations/acme/deployments?sharedFlows=true': {
    deployments: [
      {
        environment: 'dev',
        apiProxy: 'traffic-shared',
        revision: '1',
        deployStartTime: '1700000000000',
      },
    ],
  },
  [statusPath]: { state: 'READY' },
  '/v1/organizations/acme/environments/dev/sharedflows/traffic-shared/revisions/1/deployments':
    { state: 'READY' },
  // Only the Pre-Proxy flow hook of dev has a shared flow attached
  ...Object.fromEntries(
    [
      'PreProxyFlowHook',
      'PreTargetFlowHook',
      'PostTargetFlowHook',
      'PostProxyFlowHook',
    ].map(point => [
      `/v1/organizations/acme/environments/dev/flowhooks/${point}`,
      point === 'PreProxyFlowHook' ? { sharedFlow: 'traffic-shared' } : {},
    ]),
  ),
};

/** Returns the recorded calls of the fake gcloud, none if it never ran. */
function gcloudCalls(): string[] {
  return existsSync(gcloudLog)
    ? readFileSync(gcloudLog, 'utf8').trim().split('\n')
    : [];
}

function workspaceFile(...segments: string[]): vscode.Uri {
  const folder = vscode.workspace.workspaceFolders?.[0];
  assert.ok(folder, 'expected an open workspace folder');
  return vscode.Uri.joinPath(folder.uri, ...segments);
}

function ruleOf(diagnostic: vscode.Diagnostic): string {
  return typeof diagnostic.code === 'object'
    ? String(diagnostic.code.value)
    : String(diagnostic.code);
}

function linterDiagnostic(
  uri: vscode.Uri,
  rule: string,
): vscode.Diagnostic | undefined {
  return vscode.languages
    .getDiagnostics(uri)
    .find(
      diagnostic => diagnostic.source === source && ruleOf(diagnostic) === rule,
    );
}

async function waitFor<T>(
  label: string,
  probe: () => T | undefined | false,
): Promise<T> {
  const deadline = Date.now() + 15_000;
  for (;;) {
    const value = probe();
    if (value !== undefined && value !== false) return value;
    if (Date.now() > deadline)
      throw new Error(`Timed out waiting for ${label}.`);
    await new Promise(resolve => setTimeout(resolve, 100));
  }
}

async function open(...segments: string[]): Promise<vscode.TextDocument> {
  const document = await vscode.workspace.openTextDocument(
    workspaceFile(...segments),
  );
  await vscode.window.showTextDocument(document);
  return document;
}

async function quickFix(
  document: vscode.TextDocument,
  diagnostic: vscode.Diagnostic,
  title: string,
): Promise<vscode.CodeAction> {
  const actions = await vscode.commands.executeCommand<vscode.CodeAction[]>(
    'vscode.executeCodeActionProvider',
    document.uri,
    diagnostic.range,
  );
  const action = actions.find(item => item.title === title);
  assert.ok(
    action?.edit,
    `expected quick fix "${title}" among: ${actions.map(item => item.title).join(', ')}`,
  );
  return action;
}

const tests: [string, () => Promise<void>][] = [
  [
    'reports AX105 as an error with a documentation link and fixes it',
    async () => {
      const document = await open('apiproxy', 'policies', 'FC-Typo.xml');
      const diagnostic = await waitFor('AX105', () =>
        linterDiagnostic(document.uri, 'AX105'),
      );
      assert.equal(diagnostic.severity, vscode.DiagnosticSeverity.Error);
      assert.equal(document.getText(diagnostic.range), 'flase');
      assert.match(diagnostic.message, /Did you mean "false"\?/);
      const target =
        typeof diagnostic.code === 'object'
          ? diagnostic.code.target.toString()
          : '';
      assert.match(target, /^https:\/\/docs\.cloud\.google\.com\/apigee\//);

      // The quick fix replaces the mistyped value
      const action = await quickFix(document, diagnostic, 'Change to "false"');
      assert.ok(await vscode.workspace.applyEdit(action.edit!));
      assert.match(document.getText(), /enabled="false"/);
      await waitFor(
        'AX105 to clear',
        () => !linterDiagnostic(document.uri, 'AX105') && true,
      );
    },
  ],
  [
    'completes the object model, flow variables, and properties in scripts',
    async () => {
      const document = await open(
        'script',
        'apiproxy',
        'resources',
        'jsc',
        'complete.js',
      );
      const labels = async (line: number, character: number) => {
        const list =
          await vscode.commands.executeCommand<vscode.CompletionList>(
            'vscode.executeCompletionItemProvider',
            document.uri,
            new vscode.Position(line, character),
          );
        return list.items.map(item =>
          typeof item.label === 'string' ? item.label : item.label.label,
        );
      };
      // tsserver starts with the first script and loads the plugin
      const deadline = Date.now() + 60_000;
      let members = await labels(0, 8);
      while (!members.includes('getVariable')) {
        if (Date.now() > deadline) {
          throw new Error(
            `Timed out waiting for the context members: ${members.slice(0, 20).join(', ')}`,
          );
        }
        await new Promise(resolve => setTimeout(resolve, 500));
        members = await labels(0, 8);
      }
      assert.ok(members.includes('proxyRequest'));

      const variables = await labels(0, 21);
      assert.ok(variables.includes('request.verb'));
      assert.ok(
        variables.includes('apigee.metrics.policy.JS-Complete.timeTaken'),
      );
      assert.ok((await labels(1, 17)).includes('limit'));

      const globals = await labels(2, 0);
      assert.ok(globals.includes('httpClient'));
      assert.ok(!globals.includes('console'));
      assert.ok(!globals.includes('Promise'));
    },
  ],
  [
    'lints a script with its policy languageVersion and fixes it',
    async () => {
      const document = await open(
        'script',
        'apiproxy',
        'resources',
        'jsc',
        'total.js',
      );
      const syntax = await waitFor('apigee/rhino-syntax', () =>
        linterDiagnostic(document.uri, 'apigee/rhino-syntax'),
      );
      assert.equal(syntax.severity, vscode.DiagnosticSeverity.Error);
      assert.equal(document.getText(syntax.range), 'let');
      assert.match(syntax.message, /JS-Total uses VERSION_DEFAULT/);
      const target =
        typeof syntax.code === 'object' ? syntax.code.target.toString() : '';
      assert.match(target, /\/javascript\/#rhino-syntax$/);

      // The fix sets the attribute in the policy, and the script is linted again
      const raise = await quickFix(
        document,
        syntax,
        'Set languageVersion to VERSION_1_7 in JS-Total',
      );
      assert.ok(await vscode.workspace.applyEdit(raise.edit!));
      const policy = await vscode.workspace.openTextDocument(
        workspaceFile('script', 'apiproxy', 'policies', 'JS-Total.xml'),
      );
      assert.match(policy.getText(), /languageVersion="VERSION_1_7"/);
      await policy.save();
      await waitFor(
        'apigee/rhino-syntax to clear',
        () => !linterDiagnostic(document.uri, 'apigee/rhino-syntax') && true,
      );

      const template = await waitFor('apigee/rhino-template', () =>
        linterDiagnostic(document.uri, 'apigee/rhino-template'),
      );
      const convert = await quickFix(
        document,
        template,
        'Convert to string concatenation',
      );
      assert.ok(await vscode.workspace.applyEdit(convert.edit!));
      assert.match(document.getText(), /print\('total ' \+ total\);/);
      await waitFor(
        'apigee/rhino-template to clear',
        () => !linterDiagnostic(document.uri, 'apigee/rhino-template') && true,
      );
      await document.save();
    },
  ],
  [
    'a file with merge conflict markers gets diagnostics only once resolved',
    async () => {
      const uri = workspaceFile('apiproxy', 'policies', 'AM-Conflict.xml');
      const ours = '  <Bogus/>';
      const conflict = [
        '<AssignMessage name="AM-Conflict">',
        '<<<<<<< HEAD',
        ours,
        '=======',
        '  <IgnoreUnresolvedVariables>true</IgnoreUnresolvedVariables>',
        '>>>>>>> feature',
        '</AssignMessage>',
        '',
      ].join('\n');
      await vscode.workspace.fs.writeFile(uri, Buffer.from(conflict));
      try {
        const document = await vscode.workspace.openTextDocument(uri);
        await vscode.window.showTextDocument(document);
        // Well past the delay after which a document is linted
        await new Promise(resolve => setTimeout(resolve, 1500));
        assert.deepEqual(
          vscode.languages
            .getDiagnostics(uri)
            .filter(diagnostic => diagnostic.source === source),
          [],
        );

        // Keeping one side resolves the conflict, and linting resumes
        const resolved = `<AssignMessage name="AM-Conflict">\n${ours}\n</AssignMessage>\n`;
        const edit = new vscode.WorkspaceEdit();
        edit.replace(
          uri,
          new vscode.Range(
            document.positionAt(0),
            document.positionAt(document.getText().length),
          ),
          resolved,
        );
        assert.ok(await vscode.workspace.applyEdit(edit));
        await waitFor('AX101', () => linterDiagnostic(uri, 'AX101'));
      } finally {
        await vscode.commands.executeCommand(
          'workbench.action.revertAndCloseActiveEditor',
        );
        await vscode.workspace.fs.delete(uri);
      }
    },
  ],
  [
    'quick fix inserts a disable comment that suppresses the diagnostic',
    async () => {
      const document = await open('apiproxy', 'policies', 'FC-Disable.xml');
      const diagnostic = await waitFor('AX101', () =>
        linterDiagnostic(document.uri, 'AX101'),
      );
      const action = await quickFix(
        document,
        diagnostic,
        'Disable AX101 for this line',
      );
      assert.ok(await vscode.workspace.applyEdit(action.edit!));
      assert.match(
        document.getText(),
        /\n {2}<!-- apigee-tools disable=AX101 -->\n {2}<Bogus\/>/,
      );
      await waitFor(
        'AX101 to clear',
        () => !linterDiagnostic(document.uri, 'AX101') && true,
      );
    },
  ],
  [
    'completes bundle policy names inside Step/Name',
    async () => {
      const document = await open('apiproxy', 'proxies', 'default.xml');
      const position = document.positionAt(
        document.getText().indexOf('<Name>') + '<Name>'.length,
      );
      const list = await vscode.commands.executeCommand<vscode.CompletionList>(
        'vscode.executeCompletionItemProvider',
        document.uri,
        position,
      );
      const labels = list.items.map(item =>
        typeof item.label === 'string' ? item.label : item.label.label,
      );
      assert.ok(
        labels.includes('FC-Typo') && labels.includes('FC-Disable'),
        `unexpected completions: ${labels.join(', ')}`,
      );
    },
  ],
  [
    'go to definition, references, and the outline work in bundle XML',
    async () => {
      const proxy = await open('hello', 'apiproxy', 'proxies', 'default.xml');
      const step = proxy.positionAt(
        proxy.getText().indexOf('SA-Limit</Name>') + 1,
      );
      const definitions = await vscode.commands.executeCommand<
        (vscode.Location | vscode.LocationLink)[]
      >('vscode.executeDefinitionProvider', proxy.uri, step);
      const targets = definitions.map(item =>
        'targetUri' in item ? item.targetUri.path : item.uri.path,
      );
      assert.ok(
        targets.some(file =>
          file.endsWith('/hello/apiproxy/policies/SA-Limit.xml'),
        ),
        `unexpected definitions: ${targets.join(', ')}`,
      );

      const policy = await open(
        'hello',
        'apiproxy',
        'policies',
        'SA-Limit.xml',
      );
      const name = policy.positionAt(
        policy.getText().indexOf('"SA-Limit"') + 2,
      );
      const references = await vscode.commands.executeCommand<
        vscode.Location[]
      >('vscode.executeReferenceProvider', policy.uri, name);
      const files = references.map(location => location.uri.path);
      assert.ok(
        files.some(file =>
          file.endsWith('/hello/apiproxy/proxies/default.xml'),
        ),
        `unexpected references: ${files.join(', ')}`,
      );

      const symbols = await vscode.commands.executeCommand<
        vscode.DocumentSymbol[]
      >('vscode.executeDocumentSymbolProvider', proxy.uri);
      assert.deepEqual(
        symbols.map(symbol => symbol.name),
        ['ProxyEndpoint default'],
      );
      assert.ok(
        symbols[0].children.some(child => child.name === 'PreFlow'),
        'expected PreFlow in the outline',
      );
    },
  ],
  [
    'renaming a policy updates its file, references, and flow variables',
    async () => {
      // A proxy whose VerifyAPIKey policy a shared flow reads through variables
      const files: Record<string, string> = {
        'rename/apiproxy/rename.xml':
          '<APIProxy name="rename">\n  <Policies>\n    <Policy>AM-Headers</Policy>\n    <Policy>VA-Key</Policy>\n  </Policies>\n</APIProxy>\n',
        'rename/apiproxy/policies/VA-Key.xml':
          '<VerifyAPIKey name="VA-Key">\n  <APIKey ref="request.header.x-api-key"/>\n</VerifyAPIKey>\n',
        'rename/apiproxy/policies/AM-Headers.xml':
          '<AssignMessage name="AM-Headers">\n  <DisplayName>AM-Headers</DisplayName>\n  <AssignVariable>\n    <Name>developer</Name>\n    <Ref>verifyapikey.VA-Key.developer.email</Ref>\n  </AssignVariable>\n</AssignMessage>\n',
        'rename/apiproxy/proxies/default.xml':
          '<ProxyEndpoint name="default">\n  <PreFlow>\n    <Request>\n      <Step><Name>VA-Key</Name></Step>\n      <Step>\n        <Name>AM-Headers</Name>\n        <Condition>assignmessage.AM-Headers.failed != true</Condition>\n      </Step>\n    </Request>\n  </PreFlow>\n</ProxyEndpoint>\n',
        'rename-quota/sharedflowbundle/policies/Q-App.xml':
          '<Quota name="Q-App">\n  <Allow countRef="verifyapikey.VA-Key.apiproduct.developer.quota.limit"/>\n</Quota>\n',
      };
      for (const [file, text] of Object.entries(files)) {
        await vscode.workspace.fs.writeFile(
          workspaceFile(...file.split('/')),
          Buffer.from(text),
        );
      }
      try {
        const proxy = await open(
          'rename',
          'apiproxy',
          'proxies',
          'default.xml',
        );
        const at = (marker: string) =>
          proxy.positionAt(proxy.getText().indexOf(marker) + 1);

        // Only policy names can be renamed
        const prepared = await vscode.commands.executeCommand<{
          range: vscode.Range;
          placeholder: string;
        }>('vscode.prepareRename', proxy.uri, at('VA-Key</Name>'));
        assert.equal(prepared.placeholder, 'VA-Key');
        await assert.rejects(
          Promise.resolve(
            vscode.commands.executeCommand(
              'vscode.prepareRename',
              proxy.uri,
              at('PreFlow'),
            ),
          ),
        );

        // Variables of the shared flow are part of the edit, for the preview
        const edit = await vscode.commands.executeCommand<vscode.WorkspaceEdit>(
          'vscode.executeDocumentRenameProvider',
          proxy.uri,
          at('VA-Key</Name>'),
          'VA-Client',
        );
        const changed = edit
          .entries()
          .map(([uri, edits]) =>
            [
              vscode.workspace.asRelativePath(uri),
              edits.map(item => item.newText).join(','),
            ].join(' '),
          )
          .sort();
        assert.deepEqual(changed, [
          'rename-quota/sharedflowbundle/policies/Q-App.xml VA-Client',
          'rename/apiproxy/policies/AM-Headers.xml VA-Client',
          'rename/apiproxy/policies/VA-Client.xml VA-Client',
          'rename/apiproxy/proxies/default.xml VA-Client',
          'rename/apiproxy/rename.xml VA-Client',
        ]);

        // A rename within the bundle applies without a preview
        const local =
          await vscode.commands.executeCommand<vscode.WorkspaceEdit>(
            'vscode.executeDocumentRenameProvider',
            proxy.uri,
            at('AM-Headers</Name>'),
            'AM-Developer',
          );
        assert.ok(await vscode.workspace.applyEdit(local));
        const renamed = workspaceFile(
          'rename',
          'apiproxy',
          'policies',
          'AM-Developer.xml',
        );
        const policy = (
          await vscode.workspace.openTextDocument(renamed)
        ).getText();
        assert.match(policy, /<AssignMessage name="AM-Developer">/);
        assert.match(policy, /<DisplayName>AM-Developer<\/DisplayName>/);
        assert.match(proxy.getText(), /<Name>AM-Developer<\/Name>/);
        assert.match(proxy.getText(), /assignmessage\.AM-Developer\.failed/);
        const manifest = await vscode.workspace.openTextDocument(
          workspaceFile('rename', 'apiproxy', 'rename.xml'),
        );
        assert.match(manifest.getText(), /<Policy>AM-Developer<\/Policy>/);
        await assert.rejects(
          Promise.resolve(
            vscode.workspace.fs.stat(
              workspaceFile('rename', 'apiproxy', 'policies', 'AM-Headers.xml'),
            ),
          ),
        );
      } finally {
        // Saving first keeps closing the edited documents free of prompts
        await vscode.workspace.saveAll(false);
        await vscode.commands.executeCommand(
          'workbench.action.closeAllEditors',
        );
        for (const folder of ['rename', 'rename-quota']) {
          await vscode.workspace.fs.delete(workspaceFile(folder), {
            recursive: true,
          });
        }
      }
    },
  ],
  [
    'renaming a shared flow moves its folder and updates callers and deployments',
    async () => {
      const files: Record<string, string> = {
        'rename-flow/sharedflowbundle/rename-flow.xml':
          '<SharedFlowBundle name="rename-flow">\n  <DisplayName>rename-flow</DisplayName>\n</SharedFlowBundle>\n',
        'rename-caller/apiproxy/policies/FC-Flow.xml':
          '<FlowCallout name="FC-Flow">\n  <SharedFlowBundle>rename-flow</SharedFlowBundle>\n</FlowCallout>\n',
        'environments/dev/deployments.json':
          '{\n  "proxies": ["rename-caller"],\n  "sharedflows": ["rename-flow"]\n}\n',
      };
      for (const [file, text] of Object.entries(files)) {
        await vscode.workspace.fs.writeFile(
          workspaceFile(...file.split('/')),
          Buffer.from(text),
        );
      }
      try {
        const descriptor = await open(
          'rename-flow',
          'sharedflowbundle',
          'rename-flow.xml',
        );
        const edit = await vscode.commands.executeCommand<vscode.WorkspaceEdit>(
          'vscode.executeDocumentRenameProvider',
          descriptor.uri,
          descriptor.positionAt(
            descriptor.getText().indexOf('rename-flow"') + 1,
          ),
          'renamed-flow',
        );
        assert.ok(await vscode.workspace.applyEdit(edit));

        // The descriptor moved with its folder and was edited at its new path
        const moved = await vscode.workspace.openTextDocument(
          workspaceFile('renamed-flow', 'sharedflowbundle', 'renamed-flow.xml'),
        );
        assert.match(moved.getText(), /<SharedFlowBundle name="renamed-flow">/);
        assert.match(moved.getText(), /<DisplayName>renamed-flow</);
        await assert.rejects(
          Promise.resolve(
            vscode.workspace.fs.stat(workspaceFile('rename-flow')),
          ),
        );
        const callout = await vscode.workspace.openTextDocument(
          workspaceFile('rename-caller', 'apiproxy', 'policies', 'FC-Flow.xml'),
        );
        assert.match(
          callout.getText(),
          /<SharedFlowBundle>renamed-flow<\/SharedFlowBundle>/,
        );
        const deployments = await vscode.workspace.openTextDocument(
          workspaceFile('environments', 'dev', 'deployments.json'),
        );
        assert.match(
          deployments.getText(),
          /"sharedflows": \["renamed-flow"\]/,
        );
      } finally {
        await vscode.workspace.saveAll(false);
        await vscode.commands.executeCommand(
          'workbench.action.closeAllEditors',
        );
        for (const folder of [
          'rename-flow',
          'renamed-flow',
          'rename-caller',
          'environments',
        ]) {
          await Promise.resolve(
            vscode.workspace.fs.delete(workspaceFile(folder), {
              recursive: true,
            }),
          ).catch(() => undefined);
        }
      }
    },
  ],
  [
    'a code action formats a long condition over several lines',
    async () => {
      const file = workspaceFile(
        'format',
        'apiproxy',
        'proxies',
        'default.xml',
      );
      await vscode.workspace.fs.writeFile(
        file,
        Buffer.from(
          '<ProxyEndpoint name="default">\n    <Flows>\n        <Flow name="orders">\n            <Condition>(proxy.pathsuffix MatchesPath "/orders/{id}") and (request.verb = "GET" or request.verb = "HEAD")</Condition>\n        </Flow>\n    </Flows>\n</ProxyEndpoint>\n',
        ),
      );
      try {
        const document = await open(
          'format',
          'apiproxy',
          'proxies',
          'default.xml',
        );
        const cursor = document.positionAt(
          document.getText().indexOf('MatchesPath'),
        );
        const titles = async () =>
          (
            await vscode.commands.executeCommand<vscode.CodeAction[]>(
              'vscode.executeCodeActionProvider',
              document.uri,
              new vscode.Range(cursor, cursor),
            )
          ).map(item => item.title);

        // A wider line keeps the condition on one line, so nothing is offered
        const settings = vscode.workspace.getConfiguration('apigeeTools');
        await settings.update(
          'conditionLineWidth',
          200,
          vscode.ConfigurationTarget.Workspace,
        );
        try {
          assert.ok(!(await titles()).includes('Format condition'));
        } finally {
          await settings.update(
            'conditionLineWidth',
            undefined,
            vscode.ConfigurationTarget.Workspace,
          );
        }

        const actions = await vscode.commands.executeCommand<
          vscode.CodeAction[]
        >(
          'vscode.executeCodeActionProvider',
          document.uri,
          new vscode.Range(cursor, cursor),
        );
        const action = actions.find(item => item.title === 'Format condition');
        assert.ok(
          action?.edit,
          `expected "Format condition" among: ${actions.map(item => item.title).join(', ')}`,
        );
        assert.equal(
          action.kind?.value,
          vscode.CodeActionKind.RefactorRewrite.value,
        );
        assert.ok(await vscode.workspace.applyEdit(action.edit));
        assert.match(
          document.getText(),
          /\n {12}<Condition>\n {16}\(proxy\.pathsuffix MatchesPath "\/orders\/\{id\}"\)\n {16}and \(request\.verb = "GET" or request\.verb = "HEAD"\)\n {12}<\/Condition>\n/,
        );
      } finally {
        await vscode.workspace.saveAll(false);
        await vscode.commands.executeCommand(
          'workbench.action.closeAllEditors',
        );
        await vscode.workspace.fs.delete(workspaceFile('format'), {
          recursive: true,
        });
      }
    },
  ],
  [
    'activation runs no gcloud command',
    async () => {
      assert.deepEqual(gcloudCalls(), []);
    },
  ],
  [
    'Show Flow opens the flow as a tab of the editor group without gcloud or the network',
    async () => {
      // Before the dashboard ran, so no session exists that it could reuse
      const requests: string[] = [];
      const original = globalThis.fetch;
      globalThis.fetch = async input => {
        requests.push(String(input));
        return new Response('{}', { status: 404 });
      };
      try {
        const document = await open(
          'hello',
          'apiproxy',
          'proxies',
          'default.xml',
        );
        const column = vscode.window.activeTextEditor?.viewColumn;
        await vscode.commands.executeCommand(
          'apigeeTools.showFlow',
          document.uri,
        );
        // VS Code may add the tab before it brings it to the front
        const tab = await waitFor('the active flow tab', () =>
          vscode.window.tabGroups.all
            .flatMap(group => group.tabs)
            .find(
              item =>
                item.input instanceof vscode.TabInputWebview &&
                item.input.viewType.endsWith('apigeeTools.flow') &&
                item.isActive,
            ),
        );
        assert.equal(tab.label, 'Flow · hello');
        // In the editor's group, in front, so that files open beside it
        assert.equal(tab.group.viewColumn, column);
        assert.deepEqual(gcloudCalls(), []);
        assert.deepEqual(requests, []);
      } finally {
        globalThis.fetch = original;
      }
    },
  ],
  [
    'the dashboard loads deployments through gcloud and the Apigee API',
    async () => {
      // The fake gcloud is a shell script, which Windows cannot run
      if (process.platform === 'win32') {
        console.log('  skipped on Windows: the fake gcloud is a shell script');
        return;
      }
      // The extension shares the global fetch of the extension host
      const requests: { path: string; authorization?: string }[] = [];
      const original = globalThis.fetch;
      globalThis.fetch = async (input, init) => {
        const url = new URL(String(input));
        const path = `${url.pathname}${url.search}`;
        const headers = init?.headers as Record<string, string> | undefined;
        requests.push({ path, authorization: headers?.authorization });
        if (path === bundlePath) return new Response(readFileSync(revisionZip));
        const body = apigee[path];
        return new Response(JSON.stringify(body ?? {}), {
          status: body ? 200 : 404,
          headers: { 'content-type': 'application/json' },
        });
      };
      try {
        await vscode.commands.executeCommand('apigeeTools.openDashboard');
        const paths = () => requests.map(request => request.path);
        await waitFor('the deployment status', () =>
          paths().includes(statusPath),
        );
        await waitFor('the revision bundle', () =>
          paths().includes(bundlePath),
        );
        const tab = vscode.window.tabGroups.all
          .flatMap(group => group.tabs)
          .find(
            item =>
              item.input instanceof vscode.TabInputWebview &&
              item.input.viewType.endsWith('apigeeTools.dashboard'),
          );
        assert.ok(tab, 'expected the dashboard tab');
        assert.ok(
          requests.every(
            request => request.authorization === 'Bearer ya29.integration',
          ),
          'expected every request to carry the gcloud token',
        );
        // The Relationships tab reads its lists only once it is opened
        const relationshipPaths = paths().filter(path =>
          /\/(apiproducts|developers|apps|appgroups)(\?|$)|\/flowhooks\//.test(
            path,
          ),
        );
        assert.deepEqual(relationshipPaths, []);
        assert.deepEqual(
          gcloudCalls()
            .map(call => call.split(' ').slice(0, 2).join(' '))
            .sort(),
          ['auth print-access-token', 'config list'],
        );
      } finally {
        globalThis.fetch = original;
      }
    },
  ],
  [
    'the flow of an environment reads its flow hooks and their shared flows',
    async () => {
      // The dashboard test before loaded the organization through the fake gcloud
      if (process.platform === 'win32') {
        console.log('  skipped on Windows: the fake gcloud is a shell script');
        return;
      }
      const calls = gcloudCalls().length;
      const requests: string[] = [];
      const original = globalThis.fetch;
      globalThis.fetch = async input => {
        const url = new URL(String(input));
        const path = `${url.pathname}${url.search}`;
        requests.push(path);
        if (path === sharedFlowPath) {
          return new Response(readFileSync(sharedFlowZip));
        }
        const body = apigee[path];
        return new Response(JSON.stringify(body ?? {}), {
          status: body ? 200 : 404,
          headers: { 'content-type': 'application/json' },
        });
      };
      try {
        await vscode.commands.executeCommand('apigeeTools.showFlow', {
          kind: 'apis',
          name: 'hello',
          environment: 'dev',
        });
        const hooks = Object.keys(apigee).filter(path =>
          path.includes('/flowhooks/'),
        );
        await waitFor('the flow hooks and the shared flow', () =>
          [...hooks, sharedFlowPath].every(path => requests.includes(path)),
        );
        // The proxy's revision is still in memory from the dashboard's comparison
        assert.deepEqual(
          [...requests].sort(),
          [...hooks, sharedFlowPath].sort(),
        );
        assert.equal(gcloudCalls().length, calls);
      } finally {
        globalThis.fetch = original;
      }
    },
  ],
  [
    'a key value map entry opens as JSON and saves in compact form',
    async () => {
      // The dashboard test before started the session through the fake gcloud
      if (process.platform === 'win32') {
        console.log('  skipped on Windows: the fake gcloud is a shell script');
        return;
      }
      const entryPath =
        '/v1/organizations/acme/environments/dev/keyvaluemaps/settings/entries/checkout.config';
      let stored = '{"limits":{"maxItems":50}}';
      const writes: unknown[] = [];
      const original = globalThis.fetch;
      globalThis.fetch = async (input, init) => {
        if (new URL(String(input)).pathname !== entryPath) {
          return new Response('{}', { status: 404 });
        }
        if (init?.method === 'PUT') {
          const body = JSON.parse(String(init.body)) as { value: string };
          writes.push(body);
          stored = body.value;
        }
        return new Response(
          JSON.stringify({ name: 'checkout.config', value: stored }),
          { headers: { 'content-type': 'application/json' } },
        );
      };
      try {
        const uri = vscode.Uri.parse(
          'apigee-kvm:/acme/environments/dev/settings/checkout.config',
        );
        await vscode.window.showTextDocument(
          await vscode.workspace.openTextDocument(uri),
        );
        await waitFor('the JSON language', () =>
          vscode.workspace.textDocuments.some(
            item =>
              item.uri.toString() === uri.toString() &&
              item.languageId === 'json',
          ),
        );
        const editor = await waitFor('the editor', () =>
          vscode.window.visibleTextEditors.find(
            item => item.document.uri.toString() === uri.toString(),
          ),
        );
        // Opened formatted for reading, changed, and saved without the
        // whitespace; Format Value leaves a formatted value as it is
        const formatted = editor.document.getText();
        await vscode.commands.executeCommand('apigeeTools.formatValue', uri);
        assert.equal(editor.document.getText(), formatted);
        assert.match(formatted, /^\{\n\s+"limits": \{\n/);
        const at = formatted.indexOf('50');
        await editor.edit(edit =>
          edit.replace(
            new vscode.Range(
              editor.document.positionAt(at),
              editor.document.positionAt(at + 2),
            ),
            '60',
          ),
        );
        // Saving keeps the change; only Update Value writes it to Apigee
        assert.ok(await editor.document.save());
        assert.deepEqual(writes, []);
        await vscode.commands.executeCommand('apigeeTools.updateValue', uri);
        assert.deepEqual(writes, [
          { name: 'checkout.config', value: '{"limits":{"maxItems":60}}' },
        ]);

        // Unsaved text is saved first, and broken JSON is neither saved
        // nor written
        const text = editor.document.getText();
        await editor.edit(edit =>
          edit.insert(editor.document.positionAt(text.lastIndexOf('}')), ','),
        );
        await vscode.commands.executeCommand('apigeeTools.updateValue', uri);
        assert.equal(writes.length, 1);
        assert.ok(editor.document.isDirty);

        // A change saved and then discarded shows the value in Apigee again
        await editor.edit(edit =>
          edit.replace(
            new vscode.Range(
              editor.document.positionAt(0),
              editor.document.positionAt(editor.document.getText().length),
            ),
            '{"limits":{"maxItems":70}}',
          ),
        );
        assert.ok(await editor.document.save());
        await vscode.commands.executeCommand(
          'apigeeTools.showValueChanges',
          uri,
        );
        const diff = await waitFor('the comparison', () =>
          vscode.window.tabGroups.activeTabGroup.activeTab?.input instanceof
          vscode.TabInputTextDiff
            ? vscode.window.tabGroups.activeTabGroup.activeTab.input
            : undefined,
        );
        const apigee = await vscode.workspace.openTextDocument(diff.original);
        assert.match(apigee.getText(), /"maxItems": 60/);
        await vscode.commands.executeCommand(
          'workbench.action.closeActiveEditor',
        );
        assert.equal(writes.length, 1);
        await vscode.commands.executeCommand('apigeeTools.updateValue', uri);
        assert.deepEqual(writes.at(-1), {
          name: 'checkout.config',
          value: '{"limits":{"maxItems":70}}',
        });

        // Closing with a change asks; Discard drops it, Update Value writes.
        // Editors left open by earlier tests would keep the entry shown
        await vscode.commands.executeCommand(
          'workbench.action.closeAllEditors',
        );
        const asked: string[] = [];
        const ask = vscode.window.showInformationMessage;
        const answer = (choice: string) => {
          vscode.window.showInformationMessage = (async (
            message: string,
            options: vscode.MessageOptions,
          ) => {
            asked.push(`${message} ${options.detail}`);
            return choice;
          }) as typeof ask;
        };
        const closeWith = async (value: string, choice: string) => {
          answer(choice);
          const shown = await vscode.window.showTextDocument(
            await vscode.workspace.openTextDocument(uri),
          );
          await shown.edit(edit =>
            edit.replace(
              new vscode.Range(
                shown.document.positionAt(0),
                shown.document.positionAt(shown.document.getText().length),
              ),
              value,
            ),
          );
          assert.ok(await shown.document.save());
          await vscode.commands.executeCommand(
            'workbench.action.closeActiveEditor',
          );
          await waitFor('the question', () => asked.length > 0);
        };
        try {
          await closeWith('{"limits":{"maxItems":80}}', 'Discard');
          assert.deepEqual(asked.splice(0), [
            'Update the value of checkout.config? This changes the key value map settings in dev.',
          ]);
          const reopened = await vscode.workspace.openTextDocument(uri);
          await waitFor('the value in Apigee', () =>
            reopened.getText().includes('70'),
          );
          assert.equal(writes.length, 2);
          await closeWith('{"limits":{"maxItems":90}}', 'Update Value');
          await waitFor('the update', () => writes.length === 3);
          assert.deepEqual(writes.at(-1), {
            name: 'checkout.config',
            value: '{"limits":{"maxItems":90}}',
          });
        } finally {
          vscode.window.showInformationMessage = ask;
        }
      } finally {
        globalThis.fetch = original;
      }
    },
  ],
  [
    'a list entry shows its items in color, warns about repeats, and hovers per item',
    async () => {
      if (process.platform === 'win32') {
        console.log('  skipped on Windows: the fake gcloud is a shell script');
        return;
      }
      const entryPath =
        '/v1/organizations/acme/environments/dev/keyvaluemaps/settings/entries/cors.origins';
      const original = globalThis.fetch;
      globalThis.fetch = async input =>
        new URL(String(input)).pathname === entryPath
          ? new Response(
              JSON.stringify({
                name: 'cors.origins',
                value: 'https://a.example,https://b.example,https://a.example',
              }),
              { headers: { 'content-type': 'application/json' } },
            )
          : new Response('{}', { status: 404 });
      try {
        const uri = vscode.Uri.parse(
          'apigee-kvm:/acme/environments/dev/settings/cors.origins',
        );
        await vscode.window.showTextDocument(
          await vscode.workspace.openTextDocument(uri),
        );
        const document = await waitFor('the list language', () =>
          vscode.workspace.textDocuments.find(
            item =>
              item.uri.toString() === uri.toString() &&
              item.languageId === 'apigee-kvm-list',
          ),
        );
        // Hovers open below the line, so they cover no tabs or breadcrumbs
        assert.equal(
          vscode.workspace
            .getConfiguration('editor', document)
            .get('hover.above'),
          false,
        );
        const warnings = await waitFor('the repeated item', () => {
          const found = vscode.languages.getDiagnostics(uri);
          return found.length ? found : undefined;
        });
        assert.deepEqual(
          warnings.map(item => [item.message, item.range.start.character]),
          [['https://a.example is in the list twice.', 36]],
        );
        const hovers = await vscode.commands.executeCommand<vscode.Hover[]>(
          'vscode.executeHoverProvider',
          uri,
          new vscode.Position(0, 22),
        );
        const hover = hovers.find(item =>
          item.contents.some(part =>
            String((part as vscode.MarkdownString).value ?? part).includes(
              '**List** with 3 items',
            ),
          ),
        );
        assert.deepEqual(
          [hover?.range?.start.character, hover?.range?.end.character],
          [18, 35],
        );
        assert.equal(
          document.getText(),
          'https://a.example,https://b.example,https://a.example',
        );
        await vscode.commands.executeCommand(
          'workbench.action.closeActiveEditor',
        );
      } finally {
        globalThis.fetch = original;
      }
    },
  ],
];

export async function run(): Promise<void> {
  const failures: string[] = [];
  for (const [name, body] of tests) {
    try {
      await body();
      console.log(`✔ ${name}`);
    } catch (error) {
      failures.push(name);
      console.error(`✖ ${name}\n`, error);
    }
  }
  if (failures.length)
    throw new Error(
      `${failures.length} of ${tests.length} integration tests failed.`,
    );
}
