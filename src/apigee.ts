import type { TokenSource } from './gcloud';
import type {
  ApiKey,
  App,
  Cell,
  DeploymentState,
  FlowHookPoint,
  KeyRef,
  Kind,
  KvmScope,
  Overview,
  Owner,
  Product,
  Relationships,
  Row,
} from './protocol';

/** Reports a failed Apigee API request with a hint on how to resolve it. */
export class ApigeeError extends Error {
  constructor(
    message: string,
    readonly status?: number,
    readonly hint?: string,
  ) {
    super(message);
  }
}

/** Organization fields the dashboard shows. */
type Organization = {
  name: string;
  projectId?: string;
  runtimeType?: string;
  billingType?: string;
  state?: string;
  environments?: string[];
  addonsConfig?: Record<string, { enabled?: boolean } | undefined>;
};

type Environment = { name: string; type?: string; state?: string };
type EnvironmentGroup = { name: string; hostnames?: string[] };
type Deployment = {
  environment: string;
  apiProxy: string;
  revision: string;
  deployStartTime?: string;
  proxyDeploymentType?: string;
};

type Attribute = { name?: string; value?: string };

/** Operations of an API product; `apiSource` names a proxy. */
type OperationGroup = {
  operationConfigType?: string;
  operationConfigs?: { apiSource?: string }[];
};

/**
 * An API product. Its operation groups, such as `operationGroup` and
 * `graphqlOperationGroup`, sit beside the listed fields.
 */
type ApiProduct = {
  name: string;
  displayName?: string;
  approvalType?: string;
  environments?: string[];
  proxies?: string[];
  quota?: string;
  quotaInterval?: string;
  quotaTimeUnit?: string;
  attributes?: Attribute[];
  [group: string]: unknown;
};

type Developer = {
  developerId?: string;
  email: string;
  firstName?: string;
  lastName?: string;
  status?: string;
  createdAt?: string;
  attributes?: Attribute[];
};

type AppGroup = {
  name: string;
  displayName?: string;
  status?: string;
  createdAt?: string;
  attributes?: Attribute[];
};

/** A credential without its secret, which is dropped on arrival. */
type Credential = {
  consumerKey?: string;
  status?: string;
  issuedAt?: string;
  expiresAt?: string;
  apiProducts?: { apiproduct?: string; status?: string }[];
};

/** An app of a developer or an app group, with its credentials. */
type ConsumerApp = {
  appId: string;
  name?: string;
  developerId?: string;
  developerEmail?: string;
  appGroup?: string;
  status?: string;
  createdAt?: string;
  attributes?: Attribute[];
  credentials?: Credential[];
};

export const flowHookPoints: readonly FlowHookPoint[] = [
  'PreProxyFlowHook',
  'PreTargetFlowHook',
  'PostTargetFlowHook',
  'PostProxyFlowHook',
];

// Apigee lists at most this many products or developers per request
const listLimit = 1000;

/** The status of one deployment, which list requests leave out. */
export type DeploymentStatus = {
  state?: DeploymentState | 'RUNTIME_STATE_UNSPECIFIED';
  errors?: { message?: string }[];
  instances?: { deployedRoutes?: { basepath?: string }[] }[];
  routeConflicts?: {
    description?: string;
    environmentGroup?: string;
    conflictingDeployment?: { apiProxy?: string; basepath?: string };
  }[];
};

/** A key value map; Apigee X encrypts every map, masked ones hide values. */
export type KeyValueMap = {
  name: string;
  encrypted?: boolean;
  maskedValues?: boolean;
};

/** An entry of a key value map. */
export type KeyValueEntry = { name: string; value: string };

export type ApigeeClient = ReturnType<typeof apigeeClient>;

const timeoutMs = 30_000;
const globalEndpoint = 'https://apigee.googleapis.com';

// The global endpoint and both forms of data residency endpoints
const endpointPattern =
  /^https:\/\/(?:(?:[a-z0-9-]+-)?apigee\.googleapis\.com|apigee\.[a-z0-9-]+\.rep\.googleapis\.com)\/?$/;

const hints: Readonly<Record<number, string>> = {
  401: 'Sign in with gcloud auth login, then refresh.',
  403: 'Reading Apigee needs a role such as Apigee Read-only Admin (roles/apigee.readOnlyAdmin).',
  429: 'The Apigee API quota is used up for the moment. Try again in a minute.',
};

// Changes need more than the read-only role
const writeHint =
  'Changing key value maps needs a role such as Apigee Environment Admin (roles/apigee.environmentAdmin) or API Admin (roles/apigee.apiAdminV2).';

const addonNames: Readonly<Record<string, string>> = {
  advancedApiOpsConfig: 'Advanced API Ops',
  apiSecurityConfig: 'Advanced API Security',
  analyticsConfig: 'Analytics',
  connectorsPlatformConfig: 'Connectors',
  integrationConfig: 'Integration',
  monetizationConfig: 'Monetization',
};

/** Returns the API base URL; the token is only ever sent to Apigee hosts. */
export function apiBase(endpoint?: string): string {
  if (!endpoint) return `${globalEndpoint}/v1`;
  if (!endpointPattern.test(endpoint)) {
    throw new ApigeeError(
      `GCloud overrides the Apigee endpoint with ${endpoint}, which is not an Apigee API endpoint.`,
    );
  }
  return `${endpoint.replace(/\/$/, '')}/v1`;
}

/**
 * Creates an Apigee API client that sends at most `concurrency` requests at
 * a time and gives up when `signal` aborts.
 */
export function apigeeClient(
  tokens: TokenSource,
  base: string,
  {
    signal,
    concurrency = 4,
  }: { signal?: AbortSignal; concurrency?: number } = {},
) {
  const limit = limiter(concurrency);
  const encode = encodeURIComponent;
  const organization = (name: string) => `/organizations/${encode(name)}`;

  /**
   * Sends a request, with `body` as JSON, and reads the response, renewing
   * the token once if it was rejected. Network failures and timeouts, also
   * while the body arrives, become API errors.
   */
  const request = (
    path: string,
    {
      method = 'GET',
      body,
      accept = 'application/json',
    }: { method?: string; body?: unknown; accept?: string } = {},
  ) =>
    limit(async (): Promise<Buffer> => {
      const url = `${base}${path}`;
      const headers: Record<string, string> = { accept };
      if (body !== undefined) headers['content-type'] = 'application/json';

      // Each attempt gets its own timeout, which waiting for GCloud does not use
      let timeout: AbortSignal | undefined;
      const send = (token: string) => {
        timeout = AbortSignal.timeout(timeoutMs);
        return fetch(url, {
          method,
          headers: { authorization: `Bearer ${token}`, ...headers },
          body: body === undefined ? undefined : JSON.stringify(body),
          signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
        });
      };
      try {
        let token = tokens.token();
        let response = await send(await token);
        if (response.status === 401) {
          token = tokens.renew(token);
          response = await send(await token);
        }
        const content = Buffer.from(await response.arrayBuffer());
        if (!response.ok) {
          throw responseError(response, content, method !== 'GET');
        }
        return content;
      } catch (error) {
        throw requestError(error, url, timeout);
      }
    });

  const get = (path: string, accept?: string) => request(path, { accept });

  /** The key value maps of a scope. */
  function maps(name: string, scope: KvmScope): string {
    switch (scope.kind) {
      case 'organization':
        return `${organization(name)}/keyvaluemaps`;
      case 'environment':
        return `${organization(name)}/environments/${encode(scope.name)}/keyvaluemaps`;
      case 'apiProxy':
        return `${organization(name)}/apis/${encode(scope.name)}/keyvaluemaps`;
    }
  }

  const entries = (name: string, scope: KvmScope, map: string) =>
    `${maps(name, scope)}/${encode(map)}/entries`;

  /** Translates failures of fetch; other errors pass through unchanged. */
  function requestError(error: unknown, url: string, timeout?: AbortSignal) {
    const fetchFailure =
      error instanceof TypeError || error instanceof DOMException;
    if (signal?.aborted || !fetchFailure) return error;
    const hint = 'Check the network connection and the proxy settings.';
    if (timeout?.aborted) {
      return new ApigeeError(
        `The Apigee API did not answer within ${timeoutMs / 1000} seconds.`,
        undefined,
        hint,
      );
    }
    // The cause tells a refused connection from a certificate problem
    const cause = (error as { cause?: { message?: string } }).cause?.message;
    return new ApigeeError(
      `Could not reach ${new URL(url).host}${cause ? ` (${cause})` : ''}.`,
      undefined,
      hint,
    );
  }

  const json = async <T>(path: string): Promise<T> =>
    JSON.parse((await get(path)).toString('utf8')) as T;

  /** Collects the items of all pages of a list request. */
  async function pages<T>(path: string, key: string): Promise<T[]> {
    const items: T[] = [];
    const separator = path.includes('?') ? '&' : '?';
    let pageToken = '';
    do {
      const query = pageToken
        ? `${separator}pageToken=${encode(pageToken)}`
        : '';
      const page = await json<Record<string, unknown>>(`${path}${query}`);
      items.push(...((page[key] as T[] | undefined) ?? []));
      pageToken = (page.nextPageToken as string | undefined) ?? '';
    } while (pageToken);
    return items;
  }

  /**
   * Reads a list with details in pages by key, as Apigee lists API products
   * and developers: each page starts with the last item of the one before.
   */
  async function byKey<T>(
    path: string,
    field: string,
    key: (item: T) => string,
  ): Promise<T[]> {
    const items: T[] = [];
    let startKey = '';
    for (;;) {
      const query = startKey ? `&startKey=${encode(startKey)}` : '';
      const list = await json<Record<string, T[] | undefined>>(
        `${path}?expand=true&count=${listLimit}${query}`,
      );
      const page = list[field] ?? [];
      const fresh =
        startKey && page[0] && key(page[0]) === startKey ? page.slice(1) : page;
      items.push(...fresh);
      if (page.length < listLimit || !fresh.length) return items;
      startKey = key(page[page.length - 1]);
    }
  }

  return {
    /** Returns the names of the organizations the account can access. */
    async organizations(): Promise<string[]> {
      const list = await json<{ organizations?: { organization: string }[] }>(
        '/organizations',
      );
      return (list.organizations ?? []).map(entry => entry.organization);
    },

    organization: (name: string) => json<Organization>(organization(name)),

    /** Returns the add-ons of an environment under pay-as-you-go. */
    environmentAddons: (name: string, environment: string) =>
      json<NonNullable<Organization['addonsConfig']>>(
        `${organization(name)}/environments/${encode(environment)}/addonsConfig`,
      ),

    environment: (name: string, environment: string) =>
      json<Environment>(
        `${organization(name)}/environments/${encode(environment)}`,
      ),

    environmentGroups: (name: string) =>
      pages<EnvironmentGroup>(
        `${organization(name)}/envgroups`,
        'environmentGroups',
      ),

    /** Returns the names of the environments attached to a group. */
    async attachedEnvironments(name: string, group: string): Promise<string[]> {
      const attachments = await pages<{ environment: string }>(
        `${organization(name)}/envgroups/${encode(group)}/attachments`,
        'environmentGroupAttachments',
      );
      return attachments.map(attachment => attachment.environment);
    },

    /** Returns the names of all proxies or shared flows. */
    async names(name: string, kind: Kind): Promise<string[]> {
      const list = await json<{
        proxies?: { name: string }[];
        sharedFlows?: { name: string }[];
      }>(`${organization(name)}/${kind}`);
      return (list.proxies ?? list.sharedFlows ?? []).map(item => item.name);
    },

    /** Returns the deployments of all proxies or shared flows, without status. */
    async deployments(name: string, kind: Kind): Promise<Deployment[]> {
      const list = await json<{ deployments?: Deployment[] }>(
        `${organization(name)}/deployments?sharedFlows=${kind === 'sharedflows'}`,
      );
      return list.deployments ?? [];
    },

    deploymentStatus: (
      name: string,
      environment: string,
      kind: Kind,
      resource: string,
      revision: string,
    ) =>
      json<DeploymentStatus>(
        `${organization(name)}/environments/${encode(environment)}/${kind}/${encode(resource)}/revisions/${encode(revision)}/deployments`,
      ),

    /** Downloads a revision as a bundle zip. */
    async bundle(
      name: string,
      kind: Kind,
      resource: string,
      revision: string,
    ): Promise<Buffer> {
      return get(
        `${organization(name)}/${kind}/${encode(resource)}/revisions/${encode(revision)}?format=bundle`,
        '*/*',
      );
    },

    /** Returns every API product with details. */
    products: (name: string) =>
      byKey<ApiProduct>(
        `${organization(name)}/apiproducts`,
        'apiProduct',
        product => product.name,
      ),

    /** Returns every developer with details. */
    developers: (name: string) =>
      byKey<Developer>(
        `${organization(name)}/developers`,
        'developer',
        developer => developer.email,
      ),

    appGroups: (name: string) =>
      pages<AppGroup>(`${organization(name)}/appgroups`, 'appGroups'),

    /**
     * Returns every app, approved or revoked, with its credentials; listed by
     * page size, Apigee returns apps in full. Secrets are dropped here.
     */
    async apps(name: string): Promise<ConsumerApp[]> {
      const apps = await pages<ConsumerApp>(
        `${organization(name)}/apps?pageSize=${listLimit}`,
        'app',
      );
      return apps.map(app => ({
        ...app,
        credentials: app.credentials?.map(credential => ({
          consumerKey: credential.consumerKey,
          status: credential.status,
          issuedAt: credential.issuedAt,
          expiresAt: credential.expiresAt,
          apiProducts: credential.apiProducts,
        })),
      }));
    },

    /** Returns the shared flow attached to a flow hook, if any. */
    flowHook: (name: string, environment: string, point: FlowHookPoint) =>
      json<{ sharedFlow?: string; continueOnError?: boolean }>(
        `${organization(name)}/environments/${encode(environment)}/flowhooks/${encode(point)}`,
      ),

    /** Returns the names of the key value maps in a scope. */
    async keyValueMaps(name: string, scope: KvmScope): Promise<string[]> {
      const list = await json<unknown>(maps(name, scope));
      return Array.isArray(list) ? list.map(String) : [];
    },

    keyValueMap: (name: string, scope: KvmScope, map: string) =>
      json<KeyValueMap>(`${maps(name, scope)}/${encode(map)}`),

    /** Creates an encrypted map, which Apigee X requires. */
    async createKeyValueMap(
      name: string,
      scope: KvmScope,
      map: string,
      masked: boolean,
    ): Promise<void> {
      const body = masked
        ? { name: map, encrypted: true, maskedValues: true }
        : { name: map, encrypted: true };
      await request(maps(name, scope), { method: 'POST', body });
    },

    async deleteKeyValueMap(
      name: string,
      scope: KvmScope,
      map: string,
    ): Promise<void> {
      await request(`${maps(name, scope)}/${encode(map)}`, {
        method: 'DELETE',
      });
    },

    /** Returns every entry; an empty value may come without its field. */
    async keyValueEntries(
      name: string,
      scope: KvmScope,
      map: string,
    ): Promise<KeyValueEntry[]> {
      const list = await pages<Partial<KeyValueEntry>>(
        `${entries(name, scope, map)}?pageSize=100`,
        'keyValueEntries',
      );
      return list.map(entry => ({
        name: entry.name ?? '',
        value: entry.value ?? '',
      }));
    },

    async keyValueEntry(
      name: string,
      scope: KvmScope,
      map: string,
      key: string,
    ): Promise<KeyValueEntry> {
      const entry = await json<Partial<KeyValueEntry>>(
        `${entries(name, scope, map)}/${encode(key)}`,
      );
      return { name: entry.name ?? key, value: entry.value ?? '' };
    },

    async createKeyValueEntry(
      name: string,
      scope: KvmScope,
      map: string,
      entry: KeyValueEntry,
    ): Promise<void> {
      await request(entries(name, scope, map), {
        method: 'POST',
        body: { name: entry.name, value: entry.value },
      });
    },

    async updateKeyValueEntry(
      name: string,
      scope: KvmScope,
      map: string,
      entry: KeyValueEntry,
    ): Promise<void> {
      await request(`${entries(name, scope, map)}/${encode(entry.name)}`, {
        method: 'PUT',
        body: { name: entry.name, value: entry.value },
      });
    },

    async deleteKeyValueEntry(
      name: string,
      scope: KvmScope,
      map: string,
      key: string,
    ): Promise<void> {
      await request(`${entries(name, scope, map)}/${encode(key)}`, {
        method: 'DELETE',
      });
    },
  };
}

/**
 * Loads the shared flows attached to the flow hooks of each environment,
 * leaving out the hooks without one.
 */
export async function loadFlowHooks(
  client: ApigeeClient,
  name: string,
  environments: readonly string[],
): Promise<Record<string, Partial<Record<FlowHookPoint, string>>>> {
  const entries = await Promise.all(
    environments.map(async environment => {
      const hooks = await Promise.all(
        flowHookPoints.map(async point => {
          const { sharedFlow } = await client.flowHook(
            name,
            environment,
            point,
          );
          return [point, sharedFlow] as const;
        }),
      );
      return [
        environment,
        Object.fromEntries(hooks.filter(([, sharedFlow]) => sharedFlow)),
      ] as const;
    }),
  );
  return Object.fromEntries(entries);
}

/**
 * Builds the relationships model from the lists that loaded, and an index of
 * the full API keys for the key search. The model carries only the last four
 * characters of each key; shared flow calls are added later.
 */
export function relationshipsOf(
  organization: string,
  lists: {
    products?: ApiProduct[];
    developers?: Developer[];
    appGroups?: AppGroup[];
    apps?: ConsumerApp[];
    hooks: Relationships['hooks'];
  },
): { relationships: Relationships; keyOwners: Map<string, KeyRef> } {
  const owners = new Map<string, Owner>();
  for (const developer of lists.developers ?? []) {
    const id = `developer/${developer.developerId ?? developer.email}`;
    owners.set(id, {
      id,
      kind: 'developer',
      name: developer.email,
      displayName:
        [developer.firstName, developer.lastName].filter(Boolean).join(' ') ||
        undefined,
      status: oneOf(developer.status, ['active', 'inactive']),
      createdAt: timestamp(developer.createdAt),
      attributes: attributesOf(developer.attributes),
    });
  }
  for (const group of lists.appGroups ?? []) {
    const id = `appgroup/${group.name}`;
    owners.set(id, {
      id,
      kind: 'appGroup',
      name: group.name,
      displayName: group.displayName,
      status: oneOf(group.status, ['active', 'inactive']),
      createdAt: timestamp(group.createdAt),
      attributes: attributesOf(group.attributes),
    });
  }

  const keyOwners = new Map<string, KeyRef>();
  const apps = new Map<string, App>();
  for (const app of lists.apps ?? []) {
    if (apps.has(app.appId)) continue;
    const owner = app.appGroup
      ? `appgroup/${app.appGroup}`
      : app.developerId
        ? `developer/${app.developerId}`
        : '';
    // An owner that only the app names still shows, without details
    if (owner && !owners.has(owner)) {
      owners.set(owner, {
        id: owner,
        kind: app.appGroup ? 'appGroup' : 'developer',
        name: app.appGroup ?? app.developerEmail ?? app.developerId ?? owner,
        attributes: [],
      });
    }
    const keys = (app.credentials ?? []).map((credential, index): ApiKey => {
      const key = credential.consumerKey ?? '';
      if (key) keyOwners.set(key, { app: app.appId, key: index });
      return {
        hint: key.slice(-4),
        status: oneOf(credential.status, ['approved', 'revoked']),
        issuedAt: timestamp(credential.issuedAt),
        expiresAt: timestamp(credential.expiresAt),
        products: (credential.apiProducts ?? []).flatMap(product =>
          product.apiproduct
            ? [
                {
                  name: product.apiproduct,
                  status: oneOf(product.status, [
                    'approved',
                    'pending',
                    'revoked',
                  ]),
                },
              ]
            : [],
        ),
      };
    });
    apps.set(app.appId, {
      id: app.appId,
      name: app.name ?? app.appId,
      owner,
      status: oneOf(app.status, ['approved', 'revoked']),
      createdAt: timestamp(app.createdAt),
      attributes: attributesOf(app.attributes),
      keys,
    });
  }

  return {
    relationships: {
      organization,
      owners: [...owners.values()].sort(byName),
      ...(lists.apps && { apps: [...apps.values()].sort(byName) }),
      ...(lists.products && {
        products: lists.products.map(productOf).sort(byName),
      }),
      calls: {},
      hooks: lists.hooks,
      notes: [],
    },
    keyOwners,
  };
}

/**
 * Converts an API product. Its proxies include the sources of its operations;
 * operations of remote services name Envoy services, not proxies.
 */
function productOf(product: ApiProduct): Product {
  const proxies = new Set(product.proxies ?? []);
  for (const [key, group] of Object.entries(product)) {
    if (!/operationgroup$/i.test(key) || !group || typeof group !== 'object') {
      continue;
    }
    const operations = group as OperationGroup;
    if (operations.operationConfigType === 'remoteservice') continue;
    for (const config of operations.operationConfigs ?? []) {
      if (config.apiSource) proxies.add(config.apiSource);
    }
  }
  return {
    name: product.name,
    displayName:
      product.displayName && product.displayName !== product.name
        ? product.displayName
        : undefined,
    approvalType: oneOf(product.approvalType, ['auto', 'manual']),
    environments: [...(product.environments ?? [])].sort(),
    proxies: [...proxies].sort(),
    quota: product.quota
      ? `${product.quota} per ${product.quotaInterval ?? 1} ${product.quotaTimeUnit ?? ''}`.trim()
      : undefined,
    attributes: attributesOf(product.attributes),
  };
}

function attributesOf(
  attributes: Attribute[] = [],
): { name: string; value: string }[] {
  return attributes.flatMap(attribute =>
    attribute.name
      ? [{ name: attribute.name, value: attribute.value ?? '' }]
      : [],
  );
}

/** Returns a time in milliseconds since the epoch; nothing for -1 or 0. */
function timestamp(value?: string): number | undefined {
  const time = Number(value);
  return time > 0 ? time : undefined;
}

/** Returns a value if it is one of the known ones. */
function oneOf<T extends string>(
  value: string | undefined,
  known: readonly T[],
): T | undefined {
  return known.find(item => item === value);
}

/** Loads the organization with its environments and environment groups. */
export async function loadOverview(
  client: ApigeeClient,
  name: string,
): Promise<Overview> {
  const organization = await client.organization(name);
  const payAsYouGo = organization.billingType === 'PAYG';
  const [environments, groups] = await Promise.all([
    Promise.all(
      (organization.environments ?? []).map(async environment => {
        const [details, addons] = await Promise.all([
          client.environment(name, environment),
          // Missing permissions for add-ons must not break the overview
          payAsYouGo
            ? client.environmentAddons(name, environment).catch(() => undefined)
            : undefined,
        ]);
        return { ...details, ...(addons && { addons: enabledAddons(addons) }) };
      }),
    ),
    client.environmentGroups(name).then(list =>
      Promise.all(
        list.map(async group => ({
          name: group.name,
          hostnames: group.hostnames ?? [],
          environments: (
            await client.attachedEnvironments(name, group.name)
          ).sort(),
        })),
      ),
    ),
  ]);
  return {
    name: organization.name,
    projectId: organization.projectId ?? organization.name,
    runtimeType: organization.runtimeType,
    billingType: organization.billingType,
    state: organization.state,
    addons: enabledAddons(organization.addonsConfig ?? {}),
    environments: environments
      .map(({ name, type, state, addons }) => ({
        name,
        type,
        state,
        ...(addons && { addons }),
      }))
      .sort(byName),
    groups: groups.sort(byName),
  };
}

/**
 * Loads every proxy and shared flow with its deployed revision per
 * environment. List requests carry no status; `applyStatus` adds it.
 */
export async function loadRows(
  client: ApigeeClient,
  name: string,
): Promise<Row[]> {
  const kinds: Kind[] = ['apis', 'sharedflows'];
  const lists = await Promise.all(
    kinds.map(kind =>
      Promise.all([client.names(name, kind), client.deployments(name, kind)]),
    ),
  );
  const rows: Row[] = [];
  kinds.forEach((kind, index) => {
    const [names, deployments] = lists[index];
    const rowsByName = new Map<string, Row>(
      names.map(resource => [
        resource,
        { kind, name: resource, local: false, cells: {} },
      ]),
    );
    for (const deployment of deployments) {
      const row = rowsByName.get(deployment.apiProxy) ?? {
        kind,
        name: deployment.apiProxy,
        local: false,
        cells: {},
      };
      rowsByName.set(row.name, row);

      // During a redeployment two revisions may be listed; the newer one wins
      const deployedAt = Number(deployment.deployStartTime) || undefined;
      const current = row.cells[deployment.environment];
      if (current && (current.deployedAt ?? 0) > (deployedAt ?? 0)) continue;
      const proxyType = deployment.proxyDeploymentType;
      row.cells[deployment.environment] = {
        revision: deployment.revision,
        deployedAt,
        ...((proxyType === 'STANDARD' || proxyType === 'EXTENSIBLE') && {
          proxyType,
        }),
      };
    }
    rows.push(...[...rowsByName.values()].sort(byName));
  });
  return rows;
}

/** Returns the readable names of the enabled add-ons. */
function enabledAddons(
  config: NonNullable<Organization['addonsConfig']>,
): string[] {
  return Object.entries(config)
    .filter(([, addon]) => addon?.enabled)
    .map(([key]) => addonNames[key] ?? key)
    .sort();
}

/** Lists each deployed revision once, the most recently deployed first. */
export function deployedRevisions(
  rows: readonly Row[],
): { row: Row; revision: string }[] {
  const seen = new Set<string>();
  return statusTargets(rows).flatMap(({ row, environment }) => {
    const revision = row.cells[environment].revision;
    const key = `${row.kind}/${row.name}/${revision}`;
    if (seen.has(key)) return [];
    seen.add(key);
    return [{ row, revision }];
  });
}

/** Starts a message with a capital letter, which Apigee's often lack. */
function sentence(message: string): string {
  return message.charAt(0).toUpperCase() + message.slice(1);
}

/**
 * Returns the deployment of a row in an environment. Names that every object
 * inherits, such as `constructor`, are no deployment.
 */
export function cellOf(row: Row, environment: string): Cell | undefined {
  return Object.hasOwn(row.cells, environment)
    ? row.cells[environment]
    : undefined;
}

/** Copies a deployment status into its cell, reduced to readable messages. */
export function applyStatus(cell: Cell, status: DeploymentStatus): void {
  cell.state =
    status.state === 'READY' ||
    status.state === 'PROGRESSING' ||
    status.state === 'ERROR'
      ? status.state
      : undefined;
  cell.errors = (status.errors ?? [])
    .map(error => sentence(error.message ?? ''))
    .filter(Boolean);
  cell.routeConflicts = (status.routeConflicts ?? []).map(conflict =>
    sentence(
      conflict.description ??
        `Base path ${conflict.conflictingDeployment?.basepath ?? '?'} conflicts with ${conflict.conflictingDeployment?.apiProxy ?? 'another deployment'} in ${conflict.environmentGroup ?? 'an environment group'}.`,
    ),
  );
  // Every instance and environment group lists its routes
  const basePaths = (status.instances ?? []).flatMap(instance =>
    (instance.deployedRoutes ?? []).map(route => route.basepath ?? ''),
  );
  cell.basePaths = [...new Set(basePaths.filter(Boolean))];
}

/**
 * Picks the deployments whose status to load: those of local bundles first,
 * then the most recently deployed, in one environment or in all of them.
 */
export function statusTargets(
  rows: readonly Row[],
  environment?: string,
): { row: Row; environment: string }[] {
  const deployedAt = (target: { row: Row; environment: string }) =>
    target.row.cells[target.environment].deployedAt ?? 0;
  return rows
    .flatMap(row =>
      (environment === undefined
        ? Object.keys(row.cells)
        : [environment].filter(name => row.cells[name])
      ).map(name => ({ row, environment: name })),
    )
    .sort(
      (a, b) =>
        Number(b.row.local) - Number(a.row.local) ||
        deployedAt(b) - deployedAt(a),
    );
}

/** Runs at most `size` tasks at a time; a finished task hands over its slot. */
function limiter(size: number) {
  let active = 0;
  const waiting: (() => void)[] = [];
  return async <T>(task: () => Promise<T>): Promise<T> => {
    if (active < size) active++;
    else await new Promise<void>(resolve => waiting.push(resolve));
    try {
      return await task();
    } finally {
      const next = waiting.shift();
      if (next) next();
      else active--;
    }
  };
}

/** Builds an error from a failed response and Google's error body. */
function responseError(
  response: Response,
  body: Buffer,
  write: boolean,
): ApigeeError {
  let message: string | undefined;
  try {
    const parsed = JSON.parse(body.toString('utf8')) as {
      error?: { message?: string };
    };
    message = parsed.error?.message;
  } catch {
    // Not a Google error body; the status line describes the failure
  }
  return new ApigeeError(
    message || `${response.status} ${response.statusText}`,
    response.status,
    write && response.status === 403 ? writeHint : hints[response.status],
  );
}

function byName(a: { name: string }, b: { name: string }): number {
  return a.name.localeCompare(b.name);
}
