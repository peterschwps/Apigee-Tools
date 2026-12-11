import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { watch } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import * as vscode from 'vscode';
import {
  apiBase,
  ApigeeError,
  apigeeClient,
  applyStatus,
  cellOf,
  deployedRevisions,
  loadFlowHooks,
  loadOverview,
  loadRows,
  relationshipsOf,
  statusTargets,
  type ApigeeClient,
} from './apigee';
import { registerFlowPanel, type Deployment } from './flowPanel';
import { registerKvmFiles } from './kvmFiles';
import { kvmTab } from './kvmTab';
import {
  gcloudCommand,
  gcloudConfig,
  GcloudError,
  gcloudInvocation,
  gcloudRunner,
  isConfigurationName,
  tokenSource,
  type TokenSource,
} from './gcloud';
import type {
  Cell,
  HostMessage,
  KeyRef,
  Kind,
  LocalBundle,
  Note,
  Problem,
  Relationships,
  Row,
  Snapshot,
  WebviewMessage,
} from './protocol';
import {
  bundleDirectory,
  compareBundles,
  differs,
  fingerprints,
  readBundle,
  sharedFlowCalls,
  unzip,
  type BundleFiles,
} from './revision';

/** A bundle in the workspace. */
export type WorkspaceBundle = Omit<LocalBundle, 'path'> & {
  /** Absolute path of the `apiproxy` or `sharedflowbundle` directory. */
  directory: string;
  /** Absolute path of the top-level descriptor, if the bundle has one. */
  descriptor?: string;
};

/** What the dashboard needs from the rest of the extension. */
export type DashboardHost = {
  log: vscode.LogOutputChannel;
  /** Finds the bundles in the workspace. */
  scanWorkspace(): Promise<WorkspaceBundle[]>;
};

/** GCloud access, set up again on refresh and when settings change. */
type Session = {
  account?: string;
  project?: string;
  base: string;
  tokens: TokenSource;
};

const viewType = 'apigeeTools.dashboard';
const revisionScheme = 'apigee-revision';
const organizationKey = 'apigeeTools.organization';

// Revisions downloaded per load to find the shared flows they call
const revisionLimit = 200;

// Revisions whose files stay in memory for the comparison editors
const keptRevisions = 10;

/**
 * Registers the dashboard: its command, the restore after a restart, the
 * status bar entry, and the documents of deployed revisions.
 */
export function registerDashboard(
  context: vscode.ExtensionContext,
  host: DashboardHost,
): void {
  const webviewRoot = vscode.Uri.joinPath(
    context.extensionUri,
    'dist',
    'webview',
  );
  let panel: vscode.WebviewPanel | undefined;
  let ready = false;
  let snapshot: Snapshot = {
    trusted: vscode.workspace.isTrusted,
    requested: false,
    loading: false,
    organizations: [],
  };
  let bundles: WorkspaceBundle[] = [];
  let session: Session | undefined;
  let loading: AbortController | undefined;
  let dataController: AbortController | undefined;
  let dataClient: ApigeeClient | undefined;
  let selectedEnvironment = '';
  let environmentLoads = new Map<string, Promise<void>>();
  let pendingChecks = 0;
  // A resolved request also remembers an explicitly unknown runtime state.
  const statusRequests = new WeakMap<Cell, Promise<void>>();
  // The organization chosen in the selector; only such a choice is remembered
  let picked: string | undefined;
  let postTimer: ReturnType<typeof setTimeout> | undefined;

  // Deployed revisions never change: files are kept for the last few, their
  // fingerprints for the whole session
  const revisions = new Map<string, Promise<BundleFiles>>();
  const prints = new Map<string, Promise<Map<string, string>>>();
  // The shared flows that each deployed revision calls, for the session
  const calls = new Map<string, string[]>();

  // The Relationships tab loads once opened, and then with every load
  let relationshipsWanted = false;
  let relationships: Relationships | undefined;
  let relationshipsLoading: AbortController | undefined;
  // Full API keys for the key search and for copying; the webview gets none
  let keyOwners = new Map<string, KeyRef>();

  // Documents of revisions that come back into memory
  const revisionChanged = new vscode.EventEmitter<vscode.Uri>();

  const flow = registerFlowPanel(context, {
    scanWorkspace: host.scanWorkspace,
    pageHtml: webview => pageHtml(webview, webviewRoot, 'apigee-flow'),
    snapshot: () => snapshot,
    client: async () => {
      const current = (session ??= await startSession());
      return apigeeClient(current.tokens, current.base);
    },
    revisionFiles,
    revisionDocument: (organization, row, revision, files, file) => {
      const key = revisionKey(organization, row.kind, row.name, revision);
      const uri = revisionUri(key, file);
      // Kept again, since the documents read from the kept revisions; one
      // that showed the placeholder before shows the file now
      if (!revisions.has(key)) {
        keep(key, Promise.resolve(files));
        revisionChanged.fire(uri);
      }
      return uri;
    },
    compare,
    refresh: async () => {
      snapshot = { ...snapshot, requested: true };
      session = undefined;
      await load();
    },
    signIn,
  });

  // Entries of key value maps open as documents that save to Apigee, beside
  // the dashboard
  const kvmFiles = registerKvmFiles(context, {
    client: async () => {
      const current = (session ??= await startSession());
      return apigeeClient(current.tokens, current.base);
    },
  });
  const kvm = kvmTab({
    context,
    snapshot: () => snapshot,
    scanWorkspace: host.scanWorkspace,
    client: async (signal, concurrency) => {
      const current = (session ??= await startSession());
      return apigeeClient(current.tokens, current.base, {
        signal,
        concurrency,
      });
    },
    send,
    column: () =>
      panel?.viewColumn ? panel.viewColumn + 1 : vscode.ViewColumn.Beside,
    files: kvmFiles,
    log: host.log,
  });

  const statusItem = vscode.window.createStatusBarItem(
    viewType,
    vscode.StatusBarAlignment.Left,
  );
  statusItem.name = 'Apigee Tools Dashboard';
  statusItem.text = '$(dashboard) Apigee';
  statusItem.tooltip = 'Open Dashboard';
  statusItem.command = 'apigeeTools.openDashboard';

  // Show the entry only where it is useful: in workspaces with bundles
  void vscode.workspace
    .findFiles('**/{apiproxy,sharedflowbundle}/*.xml', '**/node_modules/**', 1)
    .then(found => found.length && statusItem.show());

  context.subscriptions.push(
    statusItem,
    vscode.commands.registerCommand('apigeeTools.openDashboard', open),
    vscode.window.registerWebviewPanelSerializer(viewType, {
      // A restored panel loads once its script is ready, as an opened one
      deserializeWebviewPanel: async restored => {
        if (panel) {
          restored.dispose();
          return;
        }
        attach(restored);
        snapshot = { ...snapshot, requested: true };
      },
    }),
    revisionChanged,
    vscode.workspace.registerTextDocumentContentProvider(revisionScheme, {
      onDidChange: revisionChanged.event,
      provideTextDocumentContent: revisionContent,
    }),
    vscode.workspace.onDidGrantWorkspaceTrust(() => {
      snapshot = { ...snapshot, trusted: true };
      post();
      if (snapshot.requested) void load();
    }),
    vscode.workspace.onDidChangeConfiguration(event => {
      if (event.affectsConfiguration('apigeeTools')) session = undefined;
    }),
    {
      dispose: () => {
        dataController?.abort();
        relationshipsLoading?.abort();
      },
    },
  );

  // Pin and Unpin in the context menu of a node in the Relationships graph.
  // The menu passes the context that the webview set; the webview checks the
  // node, which is its own.
  context.subscriptions.push(
    vscode.commands.registerCommand(
      'apigeeTools.pin',
      (target?: { node?: unknown }) => {
        if (typeof target?.node === 'string') {
          send({ type: 'pin', node: target.node });
        }
      },
    ),
    vscode.commands.registerCommand('apigeeTools.unpin', () =>
      send({ type: 'pin', node: '' }),
    ),
  );

  // Open and Delete Entry in the context menu of an entry of a key value map;
  // the tab checks the map and the entry, which come from the webview
  const entryCommand =
    (type: 'kvmOpen' | 'kvmDelete') =>
    async (target?: {
      organization?: unknown;
      map?: unknown;
      entry?: unknown;
    }) => {
      const { organization, map, entry } = target ?? {};
      if (
        typeof organization === 'string' &&
        typeof map === 'string' &&
        typeof entry === 'string'
      ) {
        await kvm.handle({ type, organization, map, entry });
      }
    };
  // Copy to and from the compared environment, in the same context menu
  const copyCommand =
    (to: 'there' | 'here') =>
    async (target?: {
      organization?: unknown;
      map?: unknown;
      entry?: unknown;
    }) => {
      const { organization, map, entry } = target ?? {};
      if (
        typeof organization === 'string' &&
        typeof map === 'string' &&
        typeof entry === 'string'
      ) {
        await kvm.handle({ type: 'kvmCopy', organization, map, entry, to });
      }
    };
  // Compare, Export, Import, and Delete in the context menu of a map
  const mapCommand =
    (type: 'kvmCompare' | 'kvmExport' | 'kvmImport' | 'kvmDeleteMap') =>
    async (target?: { organization?: unknown; map?: unknown }) => {
      const { organization, map } = target ?? {};
      if (typeof organization === 'string' && typeof map === 'string') {
        await kvm.handle({ type, organization, map });
      }
    };
  context.subscriptions.push(
    vscode.commands.registerCommand(
      'apigeeTools.compareKvmMap',
      mapCommand('kvmCompare'),
    ),
    vscode.commands.registerCommand(
      'apigeeTools.exportKvmMap',
      mapCommand('kvmExport'),
    ),
    vscode.commands.registerCommand(
      'apigeeTools.importKvmMap',
      mapCommand('kvmImport'),
    ),
    vscode.commands.registerCommand(
      'apigeeTools.deleteKvmMap',
      mapCommand('kvmDeleteMap'),
    ),
    vscode.commands.registerCommand(
      'apigeeTools.openKvmEntry',
      entryCommand('kvmOpen'),
    ),
    // Opening an entry of a masked map replaces its value
    vscode.commands.registerCommand(
      'apigeeTools.replaceKvmEntry',
      entryCommand('kvmOpen'),
    ),
    vscode.commands.registerCommand(
      'apigeeTools.deleteKvmEntry',
      entryCommand('kvmDelete'),
    ),
    vscode.commands.registerCommand(
      'apigeeTools.copyKvmEntryThere',
      copyCommand('there'),
    ),
    vscode.commands.registerCommand(
      'apigeeTools.copyKvmEntryHere',
      copyCommand('here'),
    ),
  );

  // While developing, esbuild rebuilds the webview on every change, and the
  // dashboard reloads at once and keeps its data; esbuild stops with this host,
  // whose end closes its standard input
  if (context.extensionMode === vscode.ExtensionMode.Development) {
    const windows = process.platform === 'win32';
    const build = spawn(
      windows ? 'npm.cmd' : 'npm',
      ['run', 'build:webview', '--', '--watch'],
      {
        cwd: context.extensionPath,
        stdio: ['pipe', 'ignore', 'pipe'],
        shell: windows,
      },
    );
    build.stderr.on('data', chunk => host.log.info(String(chunk).trim()));
    build.on('error', error =>
      host.log.warn('Watching the dashboard sources failed:', messageOf(error)),
    );
    let reload: ReturnType<typeof setTimeout> | undefined;
    const watcher = watch(webviewRoot.fsPath, () => {
      clearTimeout(reload);
      reload = setTimeout(() => {
        flow.reload();
        if (!panel) return;
        ready = false;
        panel.webview.html = pageHtml(panel.webview, webviewRoot);
      }, 300);
    });
    context.subscriptions.push({
      dispose: () => {
        clearTimeout(reload);
        watcher.close();
        build.kill();
      },
    });
  }

  /** Opens or reveals the dashboard and asks for data. */
  function open(): void {
    if (panel) panel.reveal();
    else {
      attach(
        vscode.window.createWebviewPanel(
          viewType,
          'Apigee Tools',
          vscode.ViewColumn.Active,
        ),
      );
    }
    if (snapshot.requested) return;
    snapshot = { ...snapshot, requested: true };
    // A new webview starts loading once its script reports ready
    if (ready) void load();
  }

  function attach(webviewPanel: vscode.WebviewPanel): void {
    panel = webviewPanel;
    ready = false;
    panel.iconPath = vscode.Uri.joinPath(
      context.extensionUri,
      'images',
      'icon.png',
    );
    panel.webview.options = {
      enableScripts: true,
      localResourceRoots: [webviewRoot],
    };
    panel.webview.html = pageHtml(panel.webview, webviewRoot);
    const listener = panel.webview.onDidReceiveMessage(handle);
    panel.onDidDispose(() => {
      listener.dispose();
      dataController?.abort();
      dataController = undefined;
      dataClient = undefined;
      loading = undefined;
      environmentLoads = new Map();
      pendingChecks = 0;
      relationshipsLoading?.abort();
      relationshipsLoading = undefined;
      relationshipsWanted = false;
      relationships = undefined;
      keyOwners = new Map();
      kvm.reset();
      panel = undefined;
      ready = false;
      picked = undefined;
      // Opening the dashboard again loads fresh data
      snapshot = {
        trusted: vscode.workspace.isTrusted,
        requested: false,
        loading: false,
        organizations: [],
      };
    });
  }

  /** Handles a message from the webview, which counts as untrusted input. */
  async function handle(message: WebviewMessage): Promise<void> {
    switch (message.type) {
      case 'ready':
        ready = true;
        selectedEnvironment = message.environment ?? selectedEnvironment;
        post();
        postRelationships();
        kvm.post();
        if (
          snapshot.trusted &&
          snapshot.requested &&
          !snapshot.loading &&
          !snapshot.overview &&
          !snapshot.problem
        ) {
          await load();
        } else if (snapshot.requested) {
          await checkEnvironment(selectedEnvironment);
        }
        break;
      case 'refresh':
        snapshot = { ...snapshot, requested: true };
        session = undefined;
        await load();
        break;
      case 'organization':
        // Compare with the requested organization, which may still be loading
        if (
          snapshot.organizations.includes(message.name) &&
          message.name !== snapshot.organization
        ) {
          picked = message.name;
          snapshot = {
            ...snapshot,
            organization: message.name,
            overview: undefined,
            rows: undefined,
          };
          kvm.reset();
          await load();
        }
        break;
      case 'environment':
        if (
          message.organization === snapshot.organization &&
          snapshot.overview?.environments.some(
            item => item.name === message.name,
          )
        ) {
          selectedEnvironment = message.name;
          await checkEnvironment(message.name);
        }
        break;
      case 'compare':
        await compare(message.kind, message.name, message.environment);
        break;
      case 'details':
        await checkDetails(message.kind, message.name);
        break;
      case 'showFlow': {
        const row = snapshot.rows?.find(
          item => item.kind === message.kind && item.name === message.name,
        );
        if (row) {
          await flow.show({
            kind: row.kind,
            name: row.name,
            ...(typeof message.environment === 'string' && {
              environment: message.environment,
            }),
          });
        }
        break;
      }
      case 'relationships':
        relationshipsWanted = true;
        // Before the rows arrive, the running load reads them as well
        if (
          snapshot.rows &&
          relationships?.organization !== snapshot.organization &&
          !relationshipsLoading
        ) {
          await loadRelationships();
        }
        break;
      case 'findKey': {
        // The key is neither logged nor sent back
        const found =
          typeof message.key === 'string' &&
          relationships?.organization === snapshot.organization
            ? keyOwners.get(message.key.trim())
            : undefined;
        send({ type: 'keyOwner', found });
        break;
      }
      case 'copyKey': {
        const organization = snapshot.organization;
        if (
          !snapshot.trusted ||
          !organization ||
          relationships?.organization !== organization
        ) {
          break;
        }
        const key = [...keyOwners].find(
          ([, owner]) => owner.app === message.app && owner.key === message.key,
        )?.[0];
        if (key) {
          try {
            await vscode.env.clipboard.writeText(key);
          } catch {
            void vscode.window.showErrorMessage('Could not copy the API key.');
            break;
          }
          send({
            type: 'keyCopied',
            organization,
            key: { app: message.app, key: message.key },
          });
          vscode.window.setStatusBarMessage('$(check) API key copied', 3000);
        }
        break;
      }
      case 'openBundle': {
        const bundle = bundles.find(item => relative(item) === message.path);
        try {
          if (bundle?.descriptor) {
            await vscode.window.showTextDocument(
              vscode.Uri.file(bundle.descriptor),
            );
          } else if (bundle) {
            await vscode.commands.executeCommand(
              'revealInExplorer',
              vscode.Uri.file(bundle.directory),
            );
          }
        } catch (error) {
          void vscode.window.showErrorMessage(
            `Could not open ${bundle?.name}: ${messageOf(error)}`,
          );
        }
        break;
      }
      case 'signIn':
        signIn();
        break;
      case 'settings':
        await vscode.commands.executeCommand(
          'workbench.action.openSettings',
          'apigeeTools.gcloud',
        );
        break;
      case 'trust':
        await vscode.commands.executeCommand('workbench.trust.manage');
        break;
      case 'kvm':
      case 'kvmProxies':
      case 'kvmSelect':
      case 'kvmOpen':
      case 'kvmNewEntry':
      case 'kvmDelete':
      case 'kvmNewMap':
      case 'kvmDeleteMap':
      case 'kvmCompare':
      case 'kvmDiff':
      case 'kvmCopy':
      case 'kvmExport':
      case 'kvmImport':
        await kvm.handle(message);
        break;
    }
  }

  /**
   * Loads the organization, its deployments, and the workspace bundles, then
   * the deployment status and the differences from the local bundles.
   */
  async function load(): Promise<void> {
    if (!vscode.workspace.isTrusted) return;
    dataController?.abort();
    relationshipsLoading?.abort();
    relationshipsLoading = undefined;
    const controller = new AbortController();
    loading = controller;
    dataController = controller;
    dataClient = undefined;
    environmentLoads = new Map();
    pendingChecks = 0;
    // Each load has notes of its own, so an aborted load cannot add to them
    const notes: Note[] = [];
    snapshot = {
      ...snapshot,
      loading: true,
      problem: undefined,
      notes,
    };
    post();
    try {
      // A settings change may reset the session while this load runs
      const current = (session ??= await startSession());
      if (controller.signal.aborted) return;
      const client = apigeeClient(current.tokens, current.base, {
        signal: controller.signal,
      });
      dataClient = client;
      const organizations: string[] = await client
        .organizations()
        .catch(error => {
          // Without permission to list organizations, the project may still work
          if (error instanceof ApigeeError && error.status === 403) return [];
          throw error;
        });
      const organization = chooseOrganization(organizations, current.project);
      if (!organization) {
        snapshot = {
          ...snapshot,
          account: current.account,
          organizations: [],
          organization: undefined,
          overview: undefined,
          rows: undefined,
          problem: {
            reason: 'noOrganization',
            message: 'No Apigee organization was found for this account.',
            hint: 'Select the project of an Apigee organization with gcloud config set project, or ask for access to one.',
          },
        };
        return;
      }

      // An organization guessed from the GCloud project may not exist, and
      // Apigee answers 403 for missing organizations too
      if (!organizations.includes(organization)) {
        const missing = await client.organization(organization).then(
          () => false,
          error => {
            if (error instanceof ApigeeError && error.status === 403)
              return true;
            throw error;
          },
        );
        if (missing) {
          snapshot = {
            ...snapshot,
            account: current.account,
            organizations: [],
            organization: undefined,
            overview: undefined,
            rows: undefined,
            problem: {
              reason: 'noOrganization',
              message: `No Apigee organization was found for project ${organization}.`,
              hint: 'Select the project of an Apigee organization with gcloud config set project, or ask for a role such as Apigee Read-only Admin (roles/apigee.readOnlyAdmin).',
            },
          };
          return;
        }
      }

      // Publish the choice first, so the selector stays if loading it fails;
      // data of another organization or account must not stay next to it
      const changed =
        organization !== snapshot.organization ||
        current.account !== snapshot.account;
      snapshot = {
        ...snapshot,
        ...(changed && { overview: undefined, rows: undefined }),
        account: current.account,
        organizations: organizations.includes(organization)
          ? organizations
          : [organization, ...organizations],
        organization,
      };
      post();
      const [overview, rows, scanned] = await Promise.all([
        loadOverview(client, organization),
        loadRows(client, organization),
        host.scanWorkspace(),
      ]);
      if (controller.signal.aborted) return;
      bundles = scanned;
      for (const row of rows) row.local = Boolean(localBundle(row));
      const ambiguous = rows.filter(row => localBundles(row).length > 1);
      if (ambiguous.length) {
        notes.push({
          tone: 'warning',
          text: `Several bundles in the workspace are named ${ambiguous.map(row => row.name).join(', ')}, so they are not compared. Exclude the extra copies with apigeeTools.exclude.`,
        });
      }
      snapshot = {
        ...snapshot,
        overview,
        rows,
        bundles: bundles.map(toLocalBundle),
      };
      post();
      // Started before any await, so that the tab cannot start a second load
      const relating = relationshipsWanted ? loadRelationships() : undefined;
      kvm.reload();

      // Only an organization chosen in the selector that loaded is remembered
      if (organization === picked) {
        await context.workspaceState.update(organizationKey, organization);
      }
      if (
        !overview.environments.some(item => item.name === selectedEnvironment)
      ) {
        selectedEnvironment = overview.environments[0]?.name ?? '';
      }
      await Promise.all([checkEnvironment(selectedEnvironment), relating]);
    } catch (error) {
      if (controller.signal.aborted) return;
      host.log.warn('Loading the dashboard failed:', messageOf(error));
      snapshot = { ...snapshot, problem: problemOf(error) };
    } finally {
      if (loading === controller) {
        loading = undefined;
        snapshot = { ...snapshot, loading: pendingChecks > 0 };
        post();
      }
    }
  }

  async function startSession(): Promise<Session> {
    const settings = vscode.workspace.getConfiguration('apigeeTools');
    const gcloud = gcloudRunner(
      settings.get<string>('gcloudPath') || 'gcloud',
      settings.get<string>('gcloudConfiguration', ''),
    );
    const tokens = tokenSource(gcloud);
    // Reading the configuration and the token at once saves a second
    const [config] = await Promise.all([gcloudConfig(gcloud), tokens.token()]);
    return {
      account: config.account,
      project: config.project,
      base: apiBase(config.endpoint),
      tokens,
    };
  }

  /**
   * Picks the organization chosen in the selector, then the last chosen one
   * that loaded, the GCloud project, or the first listed. Without a list,
   * which the account may not be allowed to read, the project comes first.
   */
  function chooseOrganization(
    organizations: string[],
    project?: string,
  ): string | undefined {
    const stored = context.workspaceState.get<string>(organizationKey);
    if (!organizations.length) return project ?? picked ?? stored;
    return (
      [picked, stored, project].find(
        name => name && organizations.includes(name),
      ) ?? organizations[0]
    );
  }

  /** Loads each selected environment once until Refresh replaces its cells. */
  function checkEnvironment(environment: string): Promise<void> {
    const existing = environmentLoads.get(environment);
    if (existing) return existing;
    const { organization, rows, overview } = snapshot;
    const controller = dataController;
    const client = dataClient;
    if (
      !snapshot.trusted ||
      !snapshot.requested ||
      !organization ||
      !rows ||
      !controller ||
      controller.signal.aborted ||
      !client ||
      !overview?.environments.some(item => item.name === environment)
    ) {
      return Promise.resolve();
    }
    const notes = snapshot.notes ?? [];
    const task = (async () => {
      pendingChecks++;
      snapshot = { ...snapshot, loading: true };
      post();
      try {
        await Promise.all([
          checkStatus(
            client,
            organization,
            rows,
            environment,
            controller,
            notes,
          ),
          checkDrift(
            client,
            organization,
            rows,
            environment,
            controller,
            notes,
          ),
        ]);
      } catch (error) {
        if (!controller.signal.aborted) {
          notes.push({
            tone: 'warning',
            text: `The deployments of ${environment} could not be read: ${messageOf(error)}`,
          });
        }
      } finally {
        if (dataController === controller) {
          pendingChecks--;
          snapshot = {
            ...snapshot,
            loading: Boolean(loading || pendingChecks),
          };
          post();
        }
      }
    })();
    environmentLoads.set(environment, task);
    return task;
  }

  /** Shares status requests between environment loads and resource details. */
  function readStatus(
    client: ApigeeClient,
    organization: string,
    row: Row,
    environment: string,
  ): Promise<void> {
    const cell = row.cells[environment];
    let request = statusRequests.get(cell);
    if (!request) {
      request = client
        .deploymentStatus(
          organization,
          environment,
          row.kind,
          row.name,
          cell.revision,
        )
        .then(status => {
          applyStatus(cell, status);
          schedulePost();
        });
      statusRequests.set(cell, request);
      request.catch(() => statusRequests.delete(cell));
    }
    return request;
  }

  /**
   * Loads every deployment status in the selected environment.
   * A network failure or an exhausted quota stops the remaining requests, so
   * the dashboard neither waits for timeouts nor uses up the quota of others.
   */
  async function checkStatus(
    client: ApigeeClient,
    organization: string,
    rows: Row[],
    environment: string,
    controller: AbortController,
    notes: Note[],
  ): Promise<void> {
    const targets = statusTargets(rows, environment);
    let failed = 0;
    let firstFailure: unknown;
    let stopped: ApigeeError | undefined;
    await Promise.all(
      targets.map(async ({ row, environment }) => {
        try {
          await readStatus(client, organization, row, environment);
        } catch (error) {
          if (controller.signal.aborted) return;
          if (
            error instanceof ApigeeError &&
            (error.status === undefined || error.status === 429)
          ) {
            stopped = error;
            controller.abort();
            return;
          }
          failed++;
          firstFailure ??= error;
          host.log.warn(
            `Status of ${row.name} in ${environment}:`,
            messageOf(error),
          );
        }
      }),
    );
    if (stopped) {
      notes.push({
        tone: 'warning',
        text: `Checking the statuses stopped: ${stopped.message} ${stopped.hint ?? ''}`.trim(),
      });
    } else if (failed) {
      const hint =
        firstFailure instanceof ApigeeError
          ? ` ${firstFailure.hint ?? ''}`
          : '';
      notes.push({
        tone: 'warning',
        text: `The status of ${failed} ${failed === 1 ? 'deployment' : 'deployments'} could not be checked: ${messageOf(firstFailure)}${hint}`.trim(),
      });
    }
  }

  /** Loads missing status values across environments when details are opened. */
  async function checkDetails(kind: Kind, name: string): Promise<void> {
    const row = snapshot.rows?.find(
      item => item.kind === kind && item.name === name,
    );
    const organization = snapshot.organization;
    const controller = dataController;
    const client = dataClient;
    if (
      !row ||
      !organization ||
      !controller ||
      controller.signal.aborted ||
      !client
    )
      return;
    const missing = Object.keys(row.cells).filter(
      environment => !row.cells[environment].state,
    );
    if (!missing.length) return;
    const notes = snapshot.notes ?? [];
    pendingChecks++;
    snapshot = { ...snapshot, loading: true };
    post();
    try {
      await Promise.all(
        missing.map(async environment => {
          try {
            await readStatus(client, organization, row, environment);
          } catch (error) {
            if (controller.signal.aborted) return;
            host.log.warn(
              `Status of ${name} in ${environment}:`,
              messageOf(error),
            );
            notes.push({
              tone: 'warning',
              text: `The status of ${name} in ${environment} could not be checked: ${messageOf(error)}`,
            });
          }
        }),
      );
    } finally {
      if (dataController === controller) {
        pendingChecks--;
        snapshot = { ...snapshot, loading: Boolean(loading || pendingChecks) };
        post();
      }
    }
  }

  /**
   * Loads who uses what for the Relationships tab: API products, developers,
   * app groups, apps with their keys, flow hooks, and the shared flows that
   * deployed revisions call. A list that cannot be read becomes a note of the
   * tab, and a network failure or an exhausted quota stops the rest.
   */
  async function loadRelationships(): Promise<void> {
    const { organization, rows, overview } = snapshot;
    if (!relationshipsWanted || !organization || !rows || !overview) return;
    relationshipsLoading?.abort();
    const controller = new AbortController();
    relationshipsLoading = controller;
    const notes: Note[] = [];
    // The calls of an earlier load stay until new ones arrive
    const previous =
      relationships?.organization === organization ? relationships.calls : {};
    let model: Relationships | undefined;
    let stopped: ApigeeError | undefined;
    // A running load reports its own end
    const alone = !loading;
    if (alone) {
      snapshot = { ...snapshot, loading: true };
      post();
    }

    /** Returns what a request reads, or nothing, noting why. */
    const settle = async <T>(
      what: string,
      request: Promise<T>,
    ): Promise<T | undefined> => {
      try {
        return await request;
      } catch (error) {
        if (controller.signal.aborted) return undefined;
        if (
          error instanceof ApigeeError &&
          (error.status === undefined || error.status === 429)
        ) {
          stopped ??= error;
          controller.abort();
          return undefined;
        }
        host.log.warn(`Reading the ${what} failed:`, messageOf(error));
        const hint = error instanceof ApigeeError ? (error.hint ?? '') : '';
        notes.push({
          tone: 'warning',
          text: `The ${what} could not be read: ${messageOf(error)} ${hint}`.trim(),
        });
        return undefined;
      }
    };

    try {
      const current = (session ??= await startSession());
      const client = apigeeClient(current.tokens, current.base, {
        signal: controller.signal,
      });
      const [products, developers, apps, hooks] = await Promise.all([
        settle('API products', client.products(organization)),
        settle('developers', client.developers(organization)),
        settle('apps', client.apps(organization)),
        settle(
          'flow hooks',
          loadFlowHooks(
            client,
            organization,
            overview.environments.map(environment => environment.name),
          ),
        ),
      ]);
      // Organizations without app groups never read them
      const appGroups = apps?.some(app => app.appGroup)
        ? await settle('app groups', client.appGroups(organization))
        : undefined;
      if (relationshipsLoading !== controller) return;
      if (developers?.length === 1000) {
        notes.push({
          tone: 'info',
          text: 'Developer details are available for up to 1,000 developers. Some app owners may appear without a name or status.',
        });
      }
      const built = relationshipsOf(organization, {
        products,
        developers,
        appGroups,
        apps,
        hooks: hooks ?? {},
      });
      keyOwners = built.keyOwners;
      model = { ...built.relationships, calls: previous, notes };
      relationships = model;
      postRelationships();

      if (!stopped) {
        const read = await readCalls(client, organization, rows, controller);
        if (relationshipsLoading !== controller) return;
        stopped ??= read.stopped;
        notes.push(...read.notes);
        model = { ...model, calls: read.calls };
      }
    } catch (error) {
      if (!controller.signal.aborted || stopped) {
        host.log.warn('Loading the relationships failed:', messageOf(error));
        notes.push({
          tone: 'warning',
          text: `The relationships could not be read: ${messageOf(error)}`,
        });
      }
    } finally {
      // A replaced load posts nothing; a stopped one posts what it has
      if (relationshipsLoading === controller) {
        relationshipsLoading = undefined;
        if (stopped) {
          notes.push({
            tone: 'warning',
            text: `Loading the relationships stopped: ${stopped.message} ${stopped.hint ?? ''}`.trim(),
          });
        }
        relationships = {
          ...(model ?? {
            organization,
            owners: [],
            calls: previous,
            hooks: {},
          }),
          notes,
        };
        postRelationships();
      }
      if (alone && !loading) {
        snapshot = { ...snapshot, loading: false };
        post();
      }
    }
  }

  /**
   * Reads which shared flows the deployed revisions call. Each revision is
   * read once per session, and at most `revisionLimit` per load, recent
   * deployments first; a network failure or an exhausted quota stops it.
   */
  async function readCalls(
    client: ApigeeClient,
    organization: string,
    rows: Row[],
    controller: AbortController,
  ): Promise<{
    calls: Record<string, string[]>;
    notes: Note[];
    stopped?: ApigeeError;
  }> {
    const result: Record<string, string[]> = {};
    const notes: Note[] = [];
    const targets = deployedRevisions(rows);
    let downloads = 0;
    let unread = 0;
    let failed = 0;
    let firstFailure: unknown;
    let stopped: ApigeeError | undefined;
    await Promise.all(
      targets.map(async ({ row, revision }) => {
        const key = revisionKey(organization, row.kind, row.name, revision);
        let names = calls.get(key);
        if (!names) {
          if (downloads >= revisionLimit) {
            unread++;
            return;
          }
          downloads++;
          try {
            const zip = await client.bundle(
              organization,
              row.kind,
              row.name,
              revision,
            );
            names = sharedFlowCalls(unzip(zip));
            calls.set(key, names);
          } catch (error) {
            if (controller.signal.aborted) return;
            if (
              error instanceof ApigeeError &&
              (error.status === undefined || error.status === 429)
            ) {
              stopped = error;
              controller.abort();
              return;
            }
            failed++;
            firstFailure ??= error;
            host.log.warn(
              `Shared flow calls of ${row.name} revision ${revision}:`,
              messageOf(error),
            );
            return;
          }
        }
        result[`${row.kind}/${row.name}/${revision}`] = names;
      }),
    );
    if (failed) {
      notes.push({
        tone: 'warning',
        text: `The shared flow calls of ${failed} ${failed === 1 ? 'revision' : 'revisions'} could not be read: ${messageOf(firstFailure)}`,
      });
    }
    if (unread && !stopped) {
      notes.push({
        tone: 'info',
        text: `Shared flow calls were read for ${Object.keys(result).length} of ${targets.length} deployed revisions, recent deployments first, to spare the API quota. Refresh to read more.`,
      });
    }
    return { calls: result, notes, stopped };
  }

  /**
   * Marks the deployments that differ from the bundle in the workspace. Like
   * the status checks, it stops on a network failure or an exhausted quota.
   */
  async function checkDrift(
    client: ApigeeClient,
    organization: string,
    rows: Row[],
    environment: string,
    controller: AbortController,
    notes: Note[],
  ): Promise<void> {
    const failed: string[] = [];
    let firstFailure: unknown;
    await Promise.all(
      rows
        .filter(row => row.local && row.cells[environment])
        .map(async row => {
          const bundle = localBundle(row)!;
          try {
            const local = fingerprints(
              await readBundle(bundle.directory, row.kind),
            );
            const cell = row.cells[environment];
            const remote = await revisionPrints(
              client,
              organization,
              row,
              cell.revision,
            );
            cell.drift = differs(remote, local);
            schedulePost();
          } catch (error) {
            if (controller.signal.aborted) return;
            host.log.warn(
              `Comparing ${row.name} with the local bundle:`,
              messageOf(error),
            );
            failed.push(row.name);
            firstFailure ??= error;
            if (
              error instanceof ApigeeError &&
              (error.status === undefined || error.status === 429)
            ) {
              controller.abort();
            }
          }
        }),
    );
    if (failed.length) {
      notes.push({
        tone: 'warning',
        text: `The differences of ${failed.join(', ')} from the workspace could not be checked: ${messageOf(firstFailure)}`,
      });
    }
  }

  /** Downloads a revision once; the last few stay for comparisons. */
  function revisionFiles(
    client: ApigeeClient,
    organization: string,
    row: Pick<Row, 'kind' | 'name'>,
    revision: string,
  ): Promise<BundleFiles> {
    const key = revisionKey(organization, row.kind, row.name, revision);
    let files = revisions.get(key);
    if (!files) {
      files = client
        .bundle(organization, row.kind, row.name, revision)
        .then(unzip);
      files.catch(() => revisions.delete(key));
    }
    keep(key, files);
    return files;
  }

  /** Keeps the most recently used revisions last, and only a few of them. */
  function keep(key: string, files: Promise<BundleFiles>): void {
    revisions.delete(key);
    revisions.set(key, files);
    for (const oldest of revisions.keys()) {
      if (revisions.size <= keptRevisions) break;
      revisions.delete(oldest);
    }
  }

  function revisionPrints(
    client: ApigeeClient,
    organization: string,
    row: Row,
    revision: string,
  ): Promise<Map<string, string>> {
    const key = revisionKey(organization, row.kind, row.name, revision);
    let result = prints.get(key);
    if (!result) {
      result = revisionFiles(client, organization, row, revision).then(
        fingerprints,
      );
      prints.set(key, result);
      result.catch(() => prints.delete(key));
    }
    return result;
  }

  /**
   * Opens the files that differ between a deployment and a local copy: the
   * given directory, or else the only local bundle with the name.
   */
  async function compare(
    kind: Kind,
    name: string,
    environment: string,
    directory?: string,
    from?: Deployment,
  ): Promise<void> {
    // The flow view names its deployment, which may be of an earlier load
    const row =
      from?.row ??
      snapshot.rows?.find(item => item.kind === kind && item.name === name);
    const cell = from?.cell ?? (row && cellOf(row, environment));
    const bundle = directory ?? (row && localBundle(row)?.directory);
    const organization = from?.organization ?? snapshot.organization;
    if (!row || !cell || !bundle || !organization) return;
    try {
      const current = (session ??= await startSession());
      const client = apigeeClient(current.tokens, current.base);

      // An aborted load may have shared the download; then fetch it again
      const download = () =>
        revisionFiles(client, organization, row, cell.revision);
      const remote = await download().catch(error => {
        if ((error as Error)?.name !== 'AbortError') throw error;
        return download();
      });
      const local = await readBundle(bundle, kind);
      const { changed, added, removed } = compareBundles(
        fingerprints(remote),
        fingerprints(local),
      );
      if (!changed.length && !added.length && !removed.length) {
        void vscode.window.showInformationMessage(
          `Revision ${cell.revision} of ${name} in ${environment} matches the workspace.`,
        );
        return;
      }
      const remoteUri = (file: string) =>
        revisionUri(revisionKey(organization, kind, name, cell.revision), file);
      const localUri = (file: string) =>
        vscode.Uri.file(
          path.join(bundle, file.slice(bundleDirectory(kind).length + 1)),
        );
      await vscode.commands.executeCommand(
        'vscode.changes',
        `${name}: Revision ${cell.revision} in ${environment} ↔ Workspace`,
        [
          ...changed.map(file => [
            localUri(file),
            remoteUri(file),
            localUri(file),
          ]),
          ...added.map(file => [localUri(file), undefined, localUri(file)]),
          ...removed.map(file => [remoteUri(file), remoteUri(file), undefined]),
        ],
      );
    } catch (error) {
      void vscode.window.showErrorMessage(
        `Could not compare ${name} with the workspace: ${messageOf(error)}`,
      );
    }
  }

  /** Serves a file of a deployed revision from memory. */
  async function revisionContent(uri: vscode.Uri): Promise<string> {
    const [organization, kind, name, revision, ...file] = uri.path
      .slice(1)
      .split('/');
    const files = await revisions
      .get(revisionKey(organization, kind as Kind, name, revision))
      ?.catch(() => undefined);
    // VS Code drops a byte order mark from files, so offsets match without it
    return (
      files
        ?.get(file.join('/'))
        ?.toString('utf8')
        .replace(/^\uFEFF/, '') ??
      'This revision is no longer in memory. Open it again from the Apigee Tools dashboard or the flow view.'
    );
  }

  /**
   * Starts `gcloud auth login` in a terminal, where it can open a browser.
   * GCloud runs directly, so no shell interprets the configured path; on
   * Windows, cmd.exe runs `gcloud.cmd`. The home directory keeps cmd.exe from
   * running a `gcloud.cmd` of the workspace.
   */
  function signIn(): void {
    const settings = vscode.workspace.getConfiguration('apigeeTools');
    const configuration = settings.get<string>('gcloudConfiguration', '');
    const args = [
      'auth',
      'login',
      ...(isConfigurationName(configuration)
        ? [`--configuration=${configuration}`]
        : []),
    ];
    try {
      const invocation = gcloudInvocation(
        gcloudCommand(settings.get<string>('gcloudPath') || 'gcloud'),
        args,
      );
      const terminal = vscode.window.createTerminal({
        name: 'GCloud Sign-In',
        cwd: homedir(),
        shellPath: invocation.shell
          ? (process.env.ComSpec ?? 'cmd.exe')
          : invocation.file,
        shellArgs: invocation.shell
          ? `/d /s /c "${invocation.file}"`
          : invocation.args,
      });
      terminal.show();
    } catch (error) {
      void vscode.window.showErrorMessage(
        `Could not start the GCloud sign-in: ${messageOf(error)}`,
      );
    }
  }

  function localBundles(row: Pick<Row, 'kind' | 'name'>) {
    return bundles.filter(
      bundle => bundle.kind === row.kind && bundle.name === row.name,
    );
  }

  /** Returns the local bundle of a row, unless several share its name. */
  function localBundle(row: Pick<Row, 'kind' | 'name'>) {
    const matches = localBundles(row);
    return matches.length === 1 ? matches[0] : undefined;
  }

  function post(): void {
    clearTimeout(postTimer);
    postTimer = undefined;
    send({ type: 'snapshot', snapshot });
    flow.update();
  }

  /** Sends the relationships, which go apart from the snapshot. */
  function postRelationships(): void {
    if (relationships) send({ type: 'relationships', relationships });
  }

  function send(message: HostMessage): void {
    if (panel && ready) void panel.webview.postMessage(message);
  }

  /** Posts at most every 100 ms while statuses and differences arrive. */
  function schedulePost(): void {
    postTimer ??= setTimeout(post, 100);
  }
}

/** Returns the page of an element with a strict content security policy. */
function pageHtml(
  webview: vscode.Webview,
  root: vscode.Uri,
  element: 'apigee-dashboard' | 'apigee-flow' = 'apigee-dashboard',
): string {
  const nonce = randomBytes(16).toString('base64');
  const asset = (file: string) =>
    webview.asWebviewUri(vscode.Uri.joinPath(root, file)).toString();
  const policy = [
    "default-src 'none'",
    `script-src 'nonce-${nonce}'`,
    `style-src ${webview.cspSource}`,
    `font-src ${webview.cspSource}`,
  ].join('; ');
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8">
    <meta http-equiv="Content-Security-Policy" content="${policy}">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <link rel="stylesheet" id="vscode-codicon-stylesheet" href="${asset('codicon.css')}">
    <link rel="stylesheet" href="${asset('main.css')}">
    <title>Apigee Tools</title>
  </head>
  <body>
    <${element}></${element}>
    <script nonce="${nonce}" src="${asset('main.js')}"></script>
  </body>
</html>`;
}

function revisionKey(
  organization: string,
  kind: Kind,
  name: string,
  revision: string,
): string {
  return `${organization}/${kind}/${name}/${revision}`;
}

/** The read-only document of a file of a kept revision. */
function revisionUri(key: string, file: string): vscode.Uri {
  return vscode.Uri.from({ scheme: revisionScheme, path: `/${key}/${file}` });
}

function relative(bundle: WorkspaceBundle): string {
  return vscode.workspace.asRelativePath(bundle.directory);
}

function toLocalBundle(bundle: WorkspaceBundle): LocalBundle {
  return { kind: bundle.kind, name: bundle.name, path: relative(bundle) };
}

/** Explains an error in terms of what the user can do about it. */
function problemOf(error: unknown): Problem {
  if (error instanceof GcloudError && error.reason !== 'signedOut') {
    const missing = error.reason === 'missing';
    const remote = vscode.env.remoteName
      ? ` It has to run where the extension runs (${vscode.env.remoteName}).`
      : '';
    return {
      reason: missing ? 'gcloudMissing' : 'gcloudFailed',
      message: missing
        ? 'The Google Cloud CLI (GCloud) was not found.'
        : `The Google Cloud CLI (GCloud) could not be run. ${messageOf(error)}`,
      hint: `${missing ? 'Install the CLI and add it to PATH' : 'Check that the CLI works in a terminal'}, or set apigeeTools.gcloudPath to its executable in User or Remote Settings. Restart VS Code after changing PATH.${remote}`,
    };
  }
  if (
    (error instanceof GcloudError && error.reason === 'signedOut') ||
    (error instanceof ApigeeError && error.status === 401)
  ) {
    return {
      reason: 'signedOut',
      message: 'GCloud is not signed in.',
      hint: 'Sign in with gcloud auth login, then refresh.',
    };
  }
  return {
    reason: 'api',
    message: messageOf(error),
    hint: error instanceof ApigeeError ? error.hint : undefined,
  };
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
