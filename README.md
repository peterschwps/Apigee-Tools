# Apigee Tools

Apigee Tools checks Apigee X proxy and shared flow XML against Google's Apigee documentation in VS Code and the terminal, with completion, quick fixes, and navigation between policies, flows, and shared flows in the editor. It also lints and completes the JavaScript of the bundles for Rhino 1.7.13, the engine that runs JavaScript policies in Apigee X. A dashboard shows what is deployed in your Apigee organization and where it differs from your local bundles, and manages key value maps.

**Alpha:** validation is based on reviewed Google documentation and is intentionally incomplete where the documentation is ambiguous. A clean result does not prove that Apigee will deploy or correctly execute a proxy.

## Quick Start

1. Install **Apigee Tools** from the [Visual Studio Marketplace](https://marketplace.visualstudio.com/items?itemName=peterschwps.apigee-tools) or, for VSCodium and other editors, from [Open VSX](https://open-vsx.org/extension/peterschwps/apigee-tools). VS Code 1.96 or later is required.
2. Open a proxy or shared flow bundle and an XML file under `apiproxy/` or `sharedflowbundle/`.
3. Check the **Problems** panel for diagnostics. Use **Ctrl+Space** for completion suggestions and **Ctrl+.** for quick fixes.

To build a VSIX from source, see the [development guide](docs/development.md).

## Dashboard

Run **Apigee Tools: Open Dashboard** from the Command Palette, or click **Apigee** in the status bar. The dashboard opens as an editor tab:

- **Overview:** key figures and the failed deployments and warnings with their messages.
- **Deployments:** the API proxies and the shared flows of the environment chosen at the top, each in a tab, with status, revision, and whether each deployment is the same as in your workspace. Filter by name, status, or workspace; where a deployment differs, its icon opens the differing files side by side. A name opens its details: the deployments in every environment with their base paths, and their errors and warnings in full.
- **Relationships:** a graph of how developers, apps, API products, proxies, and shared flows depend on each other in the environment. Choose a node to see what it uses, who uses it, and what keeps it from working; search by attribute, or find the app of an API key.
- **KVMs:** the key value maps of the environment, the organization, and API proxies. A value opens in an editor beside the dashboard; JSON and XML open formatted and are written without whitespace, and nothing reaches Apigee until you choose **Update Value**. JSON, certificates, keys, and tokens are recognized, and expiring certificates marked. Compare a map with another environment, see which keys deployed proxies miss, and export or import it.

The dashboard needs the [Google Cloud CLI](https://cloud.google.com/sdk/docs/install), signed in with `gcloud auth login`, and a role that can read Apigee, such as Apigee Read-only Admin (`roles/apigee.readOnlyAdmin`). The access token stays in memory and is sent only to the Apigee API, and API keys show only their last four characters. Changing key value maps needs a role such as Apigee Environment Admin (`roles/apigee.environmentAdmin`). The deployments load when you open or refresh the dashboard, their status and the comparison with your workspace for the environment you choose, and Relationships and KVMs once their tab is open. Nothing loads in the background, nothing is deployed, and key value maps change only when you update, delete, copy, or import entries. See the [dashboard section](docs/index.md#dashboard) for details.

## Flow

**Show Flow** in the title bar of a bundle's XML file draws how Apigee runs its flows: the request and the response in run order, with conditional flows, route rules, and fault rules in the order Apigee checks them. **Source** switches to what an environment runs: the deployed revision with the shared flows of its flow hooks, marked where it differs from your workspace. See the [flow section](docs/index.md#flow).

## JavaScript

Scripts in `resources/jsc` are checked with ESLint and rules for Rhino 1.7.13 in the `languageVersion` of the policies that run them: syntax that fails the deployment, such as `let` without `VERSION_1_7` or a class, template literals that Rhino keeps as text, `const` in loops, objects that Apigee lacks, such as `Map` or `console`, and mistakes with Apigee's objects, such as comparing `properties.x` with `===`. Quick fixes rewrite the code or set the `languageVersion` of the policy. Completions offer Apigee's objects, the flow variables of the docs and the bundle in `context.getVariable('…')`, and the policy's `properties`. See the [JavaScript guide](docs/javascript.md).

## Settings

- `apigeeTools.enabled`: enable or disable diagnostics and completion.
- `apigeeTools.exclude`: ignore matching file paths, also as bundles in the dashboard.
- `apigeeTools.ignore`: suppress selected diagnostic IDs, such as `AX110` or `no-unused-vars`.
- `apigeeTools.javascript.enabled`: enable or disable the JavaScript linter and completions.
- `apigeeTools.javascript.rules`: optional ESLint rule settings that change the rules, which are all on without it, such as `{ "no-unused-vars": "off" }`.
- `apigeeTools.gcloudPath`: path to `gcloud` for the dashboard, if it is not on the `PATH`.
- `apigeeTools.gcloudConfiguration`: a named GCloud configuration for the dashboard instead of the active one.
- `apigeeTools.protectedEnvironments`: environments, such as `prod`, in which saving a key value map entry asks first.

To suppress a diagnostic at one location, add `<!-- apigee-tools disable=AX101 -->` on the line before it, in JavaScript `// eslint-disable-next-line apigee/rhino-template`, or use the quick fix. AX105 typos also offer a fix to the closest documented value.

Apigee Edge, hybrid-only configuration, and validation of embedded payload content are outside scope. The linter reads local XML and JavaScript and does not fetch documentation at runtime; only the dashboard contacts the Apigee API; it never deploys, and it changes key value maps only when you ask it to. Current coverage includes 78 documentation sources, with 25 explicitly recorded gaps.

For CI, the same checks run from the command line: `npx @peterschwps/apigee-tools path/to/bundles` exits with 1 when errors are found. See the [command-line section](docs/index.md#command-line).

See the [user guide](docs/index.md) and the [development guide](docs/development.md).

Report problems through [GitHub Issues](https://github.com/peterschwps/Apigee-Tools/issues), including a minimal XML example without credentials or private data.

An independent community project, not affiliated with Google.
