# Apigee Tools

Apigee Tools provides XML diagnostics, context-aware completion, and [navigation](#navigation) in VS Code, a [JavaScript linter with completions](javascript.md) for the Rhino engine of Apigee X, and a [dashboard](#dashboard) of an Apigee organization's deployments and key value maps. The current alpha is for feedback; it does not replace deployment validation.

## Getting started

Install **Apigee Tools** from the [Visual Studio Marketplace](https://marketplace.visualstudio.com/items?itemName=peterschwps.apigee-tools) or [Open VSX](https://open-vsx.org/extension/peterschwps/apigee-tools), then open a proxy or shared flow bundle. XML files under `apiproxy` or `sharedflowbundle` are recognized by their location; supported policy roots can also be recognized in standalone XML files. Use the Problems panel for diagnostics and Ctrl+Space for suggestions. Inside `<Step><Name>`, suggestions list the policies of the same bundle.

## Diagnostics

VS Code pauses Apigee Tools diagnostics in files with Git merge conflict markers and resumes them as soon as the markers are gone. The CLI continues to validate the XML on disk.

| ID | Meaning |
| --- | --- |
| AX001 | XML syntax error |
| AX101 | Unknown element or wrong document root in a reviewed context |
| AX102 | Misplaced element |
| AX103 | Unknown attribute |
| AX104 | Missing required attribute or child |
| AX105 | Invalid documented fixed value |
| AX106 | Invalid documented format |
| AX107 | Invalid cardinality, conflicting configuration, or duplicate flow name |
| AX108 | Missing bundle-local policy reference |
| AX109 | Resource absent locally; it may exist at environment scope (warning) |
| AX110 | Deprecated element or documented X compatibility concern (warning) |
| AX111 | RouteRule target endpoint missing from the proxy bundle |
| AX112 | Policy file listed in a proxy or shared flow manifest is missing (warning) |
| AX113 | Policy name does not match the naming conventions for its type (warning) |
| AX114 | Policy file name does not match its root name attribute (error) |
| AX115 | Bundle resource has no static reference (warning) |

JavaScript resources in `resources/jsc` have their own rules with IDs such as `apigee/rhino-syntax` and ESLint's `no-undef`; see [JavaScript](javascript.md).

Checks for unknown elements and attributes apply only to complete reviewed contexts. Some references are incomplete or contradictory. A clean result therefore does not prove that Apigee will accept or correctly execute the proxy.

## Policy name prefixes

AX113 checks the root `name` attribute of policies in proxies, shared flows and supported standalone XML files. The warning suggests the default prefix observed in the Apigee UI. [Google recommends short type prefixes](https://docs.cloud.google.com/apigee/docs/api-platform/fundamentals/best-practices-api-proxy-design-and-development#naming-conventions). AX114 checks the file name separately.

The check accepts a hyphen or a period followed by a nonempty name and ignores prefix case. It also accepts type-specific aliases and standalone names from [apigeelint 2.85.1 PO007](https://github.com/apigee/apigeelint/blob/255b00f9da32b128dfc9dc3f6b621bc533da40d0/lib/package/plugins/PO007-policyNameConventions.js) and its [policy catalogue](https://github.com/apigee/apigeelint/blob/255b00f9da32b128dfc9dc3f6b621bc533da40d0/lib/package/plugins/policyMetaData.json). For example, `AM-SetHeaders`, `am.SetHeaders` and `Build-SetHeaders` pass for Assign Message. `AM_SetHeaders`, `AM-` and `SA-SetHeaders` trigger a warning. AI Decision and Parse Payload use their UI prefixes only.

| Policy in the Apigee UI | XML root | Default prefix |
| --- | --- | --- |
| Access Control | `AccessControl` | `AC-` |
| Access Entity | `AccessEntity` | `AE-` |
| AI Decision | `DecisionCallout` | `AID-` |
| Assert Condition | `AssertCondition` | `Assert-` |
| Assign Message | `AssignMessage` | `AM-` |
| Basic Authentication | `BasicAuthentication` | `BA-` |
| CORS | `CORS` | `CORS-` |
| Data Capture | `DataCapture` | `DC-` |
| Decode JWS | `DecodeJWS` | `JWS-` |
| Decode JWT | `DecodeJWT` | `JWT-` |
| Delete OAuth v2.0 Info | `DeleteOAuthV2Info` | `OAuthV2-` |
| External Callout | `ExternalCallout` | `EC-` |
| Extract Variables | `ExtractVariables` | `EV-` |
| Flow Callout | `FlowCallout` | `FC-` |
| Generate JWS | `GenerateJWS` | `JWS-` |
| Generate JWT | `GenerateJWT` | `JWT-` |
| Generate SAML Assertion | `GenerateSAMLAssertion` | `SAML-` |
| Get OAuth v2.0 Info | `GetOAuthV2Info` | `OAuthV2-` |
| GraphQL | `GraphQL` | `GQL-` |
| HMAC | `HMAC` | `HMAC-` |
| HTTP Modifier | `HTTPModifier` | `HTTPM-` |
| Integration Callout | `IntegrationCallout` | `Int-` |
| Invalidate Cache | `InvalidateCache` | `IC-` |
| Java Callout | `JavaCallout` | `Java-` |
| Javascript | `Javascript` | `JS-` |
| JSON Threat Protection | `JSONThreatProtection` | `JSONTP-` |
| JSON To XML | `JSONToXML` | `J2X-` |
| Key Value Map Operations | `KeyValueMapOperations` | `KVM-` |
| LLM Token Quota | `LLMTokenQuota` | `LTQ-` |
| Lookup Cache | `LookupCache` | `LC-` |
| Message Logging | `MessageLogging` | `ML-` |
| Monetization Limits Check | `MonetizationLimitsCheck` | `MC-` |
| OAuth v2.0 | `OAuthV2` | `OAuthV2-` |
| OpenAPI Spec Validation | `OASValidation` | `OAS-` |
| Parse Dialogflow Request | `ParseDialogflowRequest` | `PDFR-` |
| Parse Payload | `ParsePayload` | `PP-` |
| Populate Cache | `PopulateCache` | `PC-` |
| Prompt Token Limit | `PromptTokenLimit` | `PTL-` |
| Publish Message | `PublishMessage` | `PM-` |
| Python | `Script` | `SCR-` |
| Quota | `Quota` | `Q-` |
| Raise Fault | `RaiseFault` | `RF-` |
| Read Property Set | `ReadPropertySet` | `RPS-` |
| Regular Expression Protection | `RegularExpressionProtection` | `RegexTP-` |
| Reset Quota | `ResetQuota` | `RQ-` |
| Response Cache | `ResponseCache` | `RC-` |
| Revoke OAuth v2.0 | `RevokeOAuthV2` | `OAuthV2-` |
| Sanitize Model Response | `SanitizeModelResponse` | `SMR-` |
| Sanitize User Prompt | `SanitizeUserPrompt` | `SUP-` |
| Semantic Cache Lookup | `SemanticCacheLookup` | `SCL-` |
| Semantic Cache Populate | `SemanticCachePopulate` | `SCP-` |
| Service Callout | `ServiceCallout` | `SC-` |
| Set Dialogflow Response | `SetDialogflowResponse` | `SDFR-` |
| Set Integration Request | `SetIntegrationRequest` | `SIR-` |
| Set OAuth v2.0 Info | `SetOAuthV2Info` | `OAuthV2-` |
| SOAP Message Validation | `MessageValidation` | `MV-` |
| Spike Arrest | `SpikeArrest` | `SA-` |
| Trace Capture | `TraceCapture` | `TC-` |
| Validate SAML Assertion | `ValidateSAMLAssertion` | `SAML-` |
| Verify API Key | `VerifyAPIKey` | `VA-` |
| Verify IAM | `VerifyIAM` | `VIAM-` |
| Verify JWS | `VerifyJWS` | `JWS-` |
| Verify JWT | `VerifyJWT` | `JWT-` |
| XML Threat Protection | `XMLThreatProtection` | `XMLTP-` |
| XML To JSON | `XMLToJSON` | `X2J-` |
| XSL Transform | `XSL` | `XSL-` |

Use `--only AX113` in the CLI to find naming warnings, or `--ignore AX113` to suppress them. The extension's `ignore` setting and inline suppression also apply. The quick fix offers suppression; renaming a policy and its references is not automatic.

## Policy file names

AX114 requires the file name without its final `.xml` extension to exactly match the decoded `name` attribute of the policy root, including case. For example, `AM-SetHeaders.xml` with `name="AM-Other"` produces an error on the attribute value. Dots within the name are preserved. This follows [Google's naming conventions](https://docs.cloud.google.com/apigee/docs/api-platform/fundamentals/best-practices-api-proxy-design-and-development#naming-conventions).

The rule applies only to recognized policies directly under `apiproxy/policies/` or `sharedflowbundle/policies/`. Standalone policy XML is exempt. Syntax errors and missing or empty names are left to existing checks. AX113 and AX114 may both be reported for the same name.

Use `--only AX114` to find mismatches. These are errors and cause CLI exit code 1 unless suppressed through `--ignore AX114`, the extension's `ignore` setting, or an inline directive. The quick fix offers suppression; files, attributes, and references are not renamed automatically.

### Unused bundle resources

AX115 reports files in `resources/graphql/`, `resources/js/`, `resources/jsc/`, `resources/oas/`, `resources/wsdl/`, `resources/xsd/`, and `resources/xsl/` on the proxy or shared flow manifest. It checks resource URLs in saved bundle configuration, including JavaScript `ResourceURL` and `IncludeURL` elements and schema imports in XSD and WSDL resources. The manifest's `Resources` list is treated as inventory.

The check uses static resource URLs. Java, Python, property sets, and security policies are outside its scope. Use `--only AX115` to list the warnings in the CLI.

## Settings

Use VS Code settings or a workspace settings file:

```json
{
  "apigeeTools.enabled": true,
  "apigeeTools.exclude": ["**/generated/**"],
  "apigeeTools.ignore": [],
  "apigeeTools.conditionLineWidth": 80
}
```

Add a diagnostic ID to `ignore` to suppress it everywhere. Source links on diagnostics point to the relevant Google documentation. `conditionLineWidth` is the column up to which [Format condition](#formatting-conditions) keeps a condition on one line; it is at least 40. The settings of the JavaScript linter are described in [JavaScript](javascript.md#settings).

## Inline suppression

To suppress diagnostics at one location, put a comment on the line before the reported line:

```xml
<RaiseFault name="RF-Fault">
  <!-- apigee-tools disable=AX101 -->
  <Properties/>
</RaiseFault>
```

The comment lists one or more IDs separated by commas, such as `disable=AX101,AX103`. It applies only to the line after the comment ends; other rules on that line are still reported. For a diagnostic on the root element, place the comment before the root. The semantics match apigeelint's `<!-- apigeelint disable=... -->` directive, but each tool only reads its own directive and rule IDs.

## Quick fixes

Use the light bulb or **Ctrl+.** on a diagnostic:

- **Change to "…"** replaces an AX105 value with the single documented value closest to it, such as `flase` with `false`. No fix is offered when no value is close enough or several are equally close; the diagnostic message names the suggestion.
- **Remove attribute "…"** removes an unknown or excess attribute or an optional attribute with an invalid value.
- **Remove <…>** removes an unknown, misplaced, duplicate, or conflicting child element and its contents.
- **Disable … for this line** inserts the inline suppression comment above the reported line, or extends an existing directive there. It is not offered where a comment cannot be placed, such as inside a multi-line start tag or on the XML declaration line.
- **Remove policy reference** removes an AX112 manifest entry, including its line when it contains only that entry.
- **Create policies/….xml** creates and opens an empty file for an AX112 manifest entry. Existing files are preserved. Configure the policy in the new file; this fix checks file existence only.

Use **Ctrl+.** on the opening `<Policies>` tag in a proxy or shared flow manifest to update the list in one edit:

- **Remove orphaned references** removes entries whose XML file is missing from `policies/`.
- **Add missing policies** adds the file names of policies that are absent from the list and sorts the full list by name.
- **Sort policies alphabetically** sorts the listed entries by name, ignoring case and comparing numbers by value, so `AM-Step2` comes before `AM-Step10`. It is offered whenever the list is out of order.

When the list is sorted, a comment directly above an entry, such as an `apigee-tools disable` directive, and a comment after it on the same line move with that entry. A comment separated by a blank line stays where it is.

## Formatting conditions

Use **Ctrl+.** in a `<Condition>` to **Format condition**. With several conditions selected, the action formats all of them. A condition that fits within 80 columns, counted from the start of its line, stays on one line or joins one; `apigeeTools.conditionLineWidth` sets another width. A longer one breaks over lines:

```xml
<Condition>
    (proxy.pathsuffix MatchesPath "/orders/{id}")
    and (
        request.verb = "PUT"
        or request.verb = "PATCH"
        or request.verb = "DELETE"
    )
    and request.header.content-type =| "application/json"
</Condition>
```

- Each operand of a long `and` or `or` chain starts its own line, after its operator, so the operators line up at the left.
- A parenthesized group that does not fit opens: `(` ends its line, the content moves one level in, and `)` gets its own line.
- A single comparison stays whole, also in parentheses or after `!` or `not`, even if it is wider than the line width: breaking it would not make it narrower.
- Apigee evaluates `and` before `or`. An `and` chain within an `or` chain is indented, so the grouping that Apigee applies shows even without parentheses:

  ```xml
  <Condition>
      (found_api_id = null)
      or (found_api_id = "")
          and (found_version_id = null)
      or (found_version_id = "")
  </Condition>
  ```

Formatting changes only spaces and line breaks between the parts of a condition. Parentheses, strings, and the spelling of operators, such as `and`, `AND`, `&amp;&amp;`, `&#38;&#38;`, or `&gt;=`, stay as they are; within a comparison, repeated spaces become one, and parts without space between them, such as `request.verb="GET"`, stay together. As in Apigee, a string ends at the next quote, even after a backslash. Indentation follows the editor's settings for the file. Conditions with comments, CDATA, quotes written as entities, or a syntax error, and files with XML errors, are not offered. Apigee accepts conditions over several lines; the outline and the flow view show them on one line.

## Navigation

**Go to Definition** (F12 or Ctrl/Cmd+click) follows the names that connect bundle files:

| From | To |
| --- | --- |
| `Step/Name` in a proxy endpoint, target endpoint, or shared flow | The policy of that name in the same bundle |
| `RouteRule/TargetEndpoint` | The target endpoint of that name or file name in the same proxy |
| `SharedFlowBundle` in a FlowCallout policy | The shared flow bundle of that name in the workspace |

**Find All References** (Shift+F12) works the other way. On a policy's `name` attribute it lists the steps that run the policy, on a target endpoint's `name` the route rules that use it, and on a shared flow bundle's `name` the FlowCallout policies of all bundles in the workspace that call it. Go to Definition on such a `name` also shows these references.

The **Outline** view and breadcrumbs show the flows of proxy endpoints, target endpoints, and shared flows: PreFlow, conditional flows with their condition, PostFlow, fault rules, the steps of each request and response by policy name, route rules, and connections.

Navigation reads the other files from disk, or from the editor if they have unsaved changes. Names with templates, such as `{flow.variable}`, are not followed, and files matching `apigeeTools.exclude` or under `node_modules` or `target` are left out of the workspace search.

## Renaming policies

**Rename Symbol** (F2) renames a policy everywhere it is named. Start on the policy's `name` attribute, on a `Step/Name` that runs it, or on its `Policy` entry in the proxy or shared flow manifest. The rename changes:

- the `name` attribute, and the `DisplayName` if it equals the old name
- the policy file, `policies/<name>.xml`
- the manifest entry and every step that runs the policy, including fault rules
- the `stepName` of a Quota or LLMTokenQuota policy that takes its settings from the API product, and the `Quota` of a ResetQuota policy
- flow variables that carry the policy's name, such as `verifyapikey.VA-Key.client_id`, `ratelimit.Q-PerApp.available.count`, or `assignmessage.AM-Headers.failed`

Flow variables are found in conditions, policy XML, and JavaScript, Python, and XSL resources. Only the variable prefixes documented for the policy's type are matched, ignoring case. A policy named `content` therefore does not change `request.content`.

Press **Enter** to apply the rename or **Shift+Enter** to review it in the Refactor Preview first. Policies in different bundles can read each other's variables when they run in the same proxy, for example two shared flows called from one proxy. Matching variables in other bundles of the workspace may also belong to a different policy with the same name, so the preview opens for them automatically and lists them per bundle, unchecked. Check the ones that read the renamed policy before applying.

The rename is refused if the new name contains characters other than letters, digits, periods, underscores, hyphens, dollar signs, spaces, and percent signs, or if another policy or file in the bundle already uses it. Variable names that are built at runtime, such as `'verifyapikey.' + name` in JavaScript, are not found.

## Renaming API proxies and shared flows

**Rename Symbol** (F2) also renames an API proxy or shared flow. Start on the `name` attribute of its descriptor, such as `apiproxy/orders.xml`, on the `SharedFlowBundle` of a FlowCallout policy, or on the `APIProxy` of a `LocalTargetConnection` in a target endpoint or ServiceCallout policy. The rename changes:

- the `name` attribute, and the `DisplayName` if it equals the old name
- the descriptor file and the folder that contains `apiproxy` or `sharedflowbundle`, if they carry the old name
- FlowCallout policies that call the shared flow, and target endpoints and ServiceCallout policies that call the proxy through a `LocalTargetConnection`, in all bundles of the workspace
- in an Apigee workspace of Cloud Code, the entries in the `deployments.json` and `flowhooks.json` of each environment, and the proxies of the API products in `tests/*/products.json`

As with policies, **Shift+Enter** opens the Refactor Preview first. If another bundle in the workspace has the same name, for example an archived copy, its references may be meant instead: the rename then has to start at the descriptor of the bundle to rename, and the preview lists the references unchecked. Names may contain only letters, digits, underscores, and hyphens, and the rename is refused if a proxy or shared flow of the new name, or a file or folder of that name, already exists.

Apigee identifies proxies and shared flows by name. A renamed bundle is a new proxy or shared flow on its next deployment: the one with the old name stays deployed until you undeploy it, and analytics and the revision history stay with the old name. Conditions that compare `apiproxy.name` with a name are not changed.

## Command line

The same checks run outside VS Code with the `@peterschwps/apigee-tools` package. It requires Node.js 20.1 or later:

```sh
npx @peterschwps/apigee-tools path/to/apiproxy path/to/sharedflowbundle
```

In GitHub Actions, run `npx --yes @peterschwps/apigee-tools apiproxy` after `actions/setup-node`. From a checkout of this repository, `npm ci && npm run build && node dist/cli.js path/to/bundles` runs the same command.

Directories are searched recursively for XML under `apiproxy` and `sharedflowbundle` and for JavaScript in their `resources/jsc`, skipping `node_modules` and `.git`; files given explicitly are always linted, `.js` files as JavaScript. Each finding is printed as `file:line:column: severity rule message`, followed by a summary on standard error. Use `--ignore AX110,AX101` like the `ignore` setting; inline `apigee-tools disable` comments also apply. `--version` prints the installed version.

Use `--only AX112` to report only missing policy files listed in manifests, or `--only AX108,AX112` to include missing flow policy references. Both `--only` and `--ignore` accept comma-separated IDs or repeated options, ignoring case. IDs match exactly; `--ignore` and inline suppression take precedence. The summary and exit code reflect only the reported findings.

```sh
npx @peterschwps/apigee-tools --only AX112 path/to/bundles
```

| Exit code | Meaning |
| --- | --- |
| 0 | No errors; warnings may have been reported |
| 1 | At least one error |
| 2 | Invalid option or unreadable path |


## Dashboard

The dashboard shows what is deployed in an Apigee X organization next to the bundles in your workspace. Open it with **Apigee Tools: Open Dashboard** from the Command Palette, or with **Apigee** in the status bar, which appears in workspaces that contain bundles.

### Requirements

- The [Google Cloud CLI](https://cloud.google.com/sdk/docs/install) where the extension runs: on your computer, or on the remote host, in WSL, or in the container when you work remotely.
- A sign-in with `gcloud auth login`. Without one, the dashboard offers a button that runs the command in a terminal.
- A role that can read Apigee, such as Apigee Read-only Admin (`roles/apigee.readOnlyAdmin`). Changing key value maps needs a role such as Apigee Environment Admin (`roles/apigee.environmentAdmin`) or API Admin (`roles/apigee.apiAdminV2`).

The dashboard selects the organization you chose last in this workspace, otherwise the project of your GCloud configuration, otherwise the first organization the account can access. If the account may not list organizations, the GCloud project comes first. The header switches between organizations and filters the environments.

### Overview and deployments

- **Overview** counts environments, API proxies, shared flows, deployments, and problems. It lists the failed deployments and warnings with their messages; a name opens the details.
- **Deployments** lists the API proxies and the shared flows of the environment chosen at the top, each in a tab that counts the rows shown. Icons show the status of each deployment (Ready, Warnings, Failed, Deploying, Unknown, or Not Deployed) and how it compares with the workspace (Same, Differs, Not Compared, or Not in Workspace). Hovering over an icon names it. Filter by name in the search field above the table. The filter icon at its end opens a menu with the columns on the left and their states on the right; a click turns a state on or off and leaves the menu open. Each filter that is set shows below the search field, where its × removes it. The Name header sorts ascending or descending, and a name opens the details of the proxy or shared flow. In this table, the deployments of the details, the entries of a key value map, and the custom attributes in Relationships, dragging the right edge of a column header changes the width of that column and its right neighbor; a double-click fits the column to its content. No column gets narrower than its header, and the widths are kept as shares of the table, so they follow the width of the window.
- **Details** show the deployments of a proxy or shared flow in every environment with status, revision, deployment time, base paths, and the comparison with the workspace, followed by their errors and warnings in full. The header names the proxy type, Standard or Extensible, which sets the price of a call under pay-as-you-go, and the path of its bundle in the workspace; its buttons show it in Relationships and open the Apigee console and the local bundle.
- **Warnings:** the deployment is ready, but Apigee reports a base path conflict: another environment in the same environment group serves the same base path, and Apigee routes the requests for it to only one environment. Give the proxies different base paths, or attach the environments to different groups.
- **Unknown:** the status was not checked; a notice above the tabs says why. Opening the details checks it.

### Comparing with local bundles

A bundle in the workspace matches a deployed proxy or shared flow by name: the `name` attribute of the top-level XML file under `apiproxy` or `sharedflowbundle`. Bundles under `node_modules` or `target` and files matching `apigeeTools.exclude` are not counted, and bundles that share a name are not compared; exclude the extra copies. The dashboard downloads each deployed revision of such a bundle once per session and compares it with the saved files. The **Workspace** column shows whether a deployment is the same as the local bundle, differs from it, was not compared, or has no bundle in the workspace. Where it differs, clicking the icon opens the differing files in VS Code's multi-file diff editor.

XML files of the bundle structure count as different only when their elements, attributes, or values differ; indentation, line endings, attribute order, and comments are ignored. The top-level XML file and `manifests/` are not compared, since Apigee writes them anew on import.

### Relationships

**Relationships** shows how the parts of an organization depend on each other, in five columns: developers (app groups among them), apps, API products, API proxies, and shared flows. An app leads to the API products that its API keys are for. It answers questions that the Apigee console spreads over many pages:

- Whom does a change to a proxy, shared flow, or API product affect?
- Why does a call fail with 401 or 403: is the app revoked, the key expired or waiting for approval, the product not available in the environment, or the proxy not deployed?
- Which app and developer does an API key belong to?
- What can be cleaned up: apps without keys, API products without keys or proxies, proxies in no product, and keys that are revoked, expired, or expire within 30 days?

The tab follows the environment chosen at the top. Proxies and shared flows show their deployment status there, and the shared flows a proxy calls are those of the revision deployed there. A plug icon marks the shared flows attached to a flow hook.

Choose a node to see only its chain: everything it uses and everything that uses it. A panel shows its details, its neighbors, and what keeps the chain from working; for an app, also its API keys. To keep a chain in view while you look at its nodes, right-click a node and choose **Pin**: choosing other nodes then changes only the panel, until **Unpin** in the menu of the pinned node or **Show All**. **Show All** shows everything again, and so does Escape in the graph while no chain is pinned; without a choice, the panel lists the findings of all columns. Each column is one Tab stop: the up and down arrows move within it, the left and right arrows to a connected node. In the details of a proxy or shared flow, **Show in Relationships** opens its chain.

Search by name, email, attribute as `name=value`, such as `tier=gold` or `description="A test"`, ignoring case, or the last characters of an API key, which finds its app. If nothing matches, Enter looks up the text as a full API key and chooses its app. The details of an app list its keys by their last four characters, each with its state and a button that copies the full key.

A dashed line in the warning color leads from an app to an API product that its keys wait for approval of, a dotted line in the error color to one that no working key of the app may use. For a chosen chain or a search, plain dashed lines lead from its proxies to the shared flows of the environment's flow hooks.

- Each column shows all nodes in the current view. Search or choose a node to narrow the graph.
- Shared flow calls come from the FlowCallout policies of the deployed revisions. Names set through variables are not resolved, and a FlowCallout counts even when no step runs it.

### Key value maps

**KVMs** lists the key value maps of the environment chosen at the top, of the organization, and of API proxies in a tree whose sections collapse; the maps of API proxies come last, as they take a request per proxy. A lock marks maps that mask their values. The chosen map lists its entries with an icon for the format of each value and the value on one line. Filter them by name or value in the search field, and by format with the filter icon at its end.

The format is recognized from the value: JSON, a key set (JWKS), XML, a certificate, a public or private key, other PEM blocks, a JWT, a URL, a comma-separated list, a number, a boolean, or text. A warning marks invalid JSON, a PEM block with broken line breaks, and a certificate that expires within 30 days; an error marks an expired certificate. Hovering over the format icon names it and adds details, such as the number of list items or a certificate's subject and end date.

A map created with masked values never returns them: its entries show dots and cannot be opened. **Replace Value** in the context menu of an entry opens an empty editor, and **Update Value** replaces the value.

**Editing:** a name opens the value in an editor beside the dashboard; JSON and XML open formatted, unless `apigeeTools.formatKVMValues` is off. **Format Value** in the editor's title bar formats them again after a paste; only the whitespace between tokens and tags changes, so numbers and strings stay exactly as written.

**Updating:** saving, also when VS Code saves automatically, only keeps the change: the tab marks it with **M**, and nothing reaches Apigee yet. **Update Value** in the editor's title bar writes it to Apigee, and **Show Changes** beside it compares it with the value in Apigee. Closing the editor of a change asks whether to update the value, show the changes, or discard it; **Cancel** opens the editor again. A change that is not updated when VS Code quits is discarded. Before a value is written:

- JSON and XML are written without the whitespace between tokens and tags; XML that declares `xml:space="preserve"` stays as it is.
- PEM blocks are written without indentation, and line breaks at the end of any value are removed.
- Invalid JSON cannot be saved, and neither can invalid XML that declares itself as XML or was XML before. Other markup, such as HTML, counts as text.
- A value above 10 KB cannot be saved.
- If the value changed in Apigee since you opened it, VS Code asks before replacing it.

**New Entry** asks for a key and opens an empty editor; **Update Value** creates the entry. Keys use letters, digits, spaces, and `_ - . $`, and never a slash, since Apigee cannot read such entries back. **New Map**, the + that appears when you hover over a section of the tree, or in the section's context menu, creates a map in that section: in the environment, in the organization, or for an API proxy that you choose, with values shown or masked. Right-click an entry for **Open** and **Delete**, or a map in the tree for **Compare**, **Export**, **Import**, and **Delete**; deleting always asks first. Updating a value in an environment listed in `apigeeTools.protectedEnvironments` asks as well, and so does importing; maps of the organization and of API proxies ask as soon as any environment is listed, since they apply to every environment.

**Compare** shows a map of an environment beside the map of the same name in another environment: whether each entry is the same there, differs, is missing, or exists only there. The icon of a difference opens both values side by side, formatted. Right-click an entry to copy it to the other environment or from it; copying asks first.

**Missing keys:** a key that a KeyValueMapOperations policy of a bundle in your workspace reads, while the bundle is deployed in the environment, but that the map lacks, shows as a row with a warning; its tooltip names the proxy and policy, and clicking it creates the entry. Keys named through variables are not resolved. Proxies cache values, 300 seconds unless `ExpiryTimeInSecs` says otherwise, so they see a change only once their cache expires.

**Certificates and tokens:** in the editor, hovering over a certificate shows its subject, issuer, and validity, over a key its type and size, over the header, payload, or signature of a JWT that part decoded, each part in its own color, and over a JWKS its keys. A comma-separated list shows each item in its own color and wraps long lines; its commas stay as they are, and empty or repeated items get a warning. A PEM block whose line breaks or headers broke, for example when it was pasted into a single-line field, gets a warning whose quick fix **Repair PEM** restores the standard layout.

**Export** saves a map as apigeecli exports it, `{"keyValueEntries": [...]}`; values of masked maps cannot be exported. **Import** reads such a file, or a list of `{"name", "value"}`, and lists the new and changed entries to choose from before writing them.

### Settings

| Setting | Use |
| --- | --- |
| `apigeeTools.gcloudPath` | Optional path to the CLI executable: `gcloud.cmd` on Windows, `gcloud` on macOS/Linux. Leave empty to detect it on the extension host's `PATH`.  |
| `apigeeTools.gcloudConfiguration` | A named GCloud configuration, such as one per customer, instead of the active one. |
| `apigeeTools.formatKVMValues` | Whether key value map entries with JSON or XML open formatted. |
| `apigeeTools.protectedEnvironments` | Environments, such as `prod`, in which updating or importing key value map entries asks first. |

The dashboard and sign-in action resolve the CLI from `PATH` unless an explicit path is set. Restart VS Code after changing `PATH`. In WSL, SSH, or Dev Containers, the CLI must be available where the extension runs.

Organizations with data residency work when GCloud uses their regional endpoint through `gcloud config set api_endpoint_overrides/apigee`; the dashboard uses the same endpoint.

### Data and access

The dashboard runs `gcloud config list` and `gcloud auth print-access-token`, without prompts. The access token stays in memory, is never written to disk or shown, and is sent only to the Apigee API at `apigee.googleapis.com` or a regional Apigee endpoint. The dashboard never deploys or undeploys. It changes only key value maps, and only when you update, delete, copy, or import an entry, or create or delete a map.

Data loads when you open the dashboard, also when VS Code restores it after a restart, when you refresh it, or when you switch the organization. The status of the deployments and their comparison with the workspace load for the environment chosen at the top; another environment loads its own when you choose it, and what has loaded stays until you refresh. The details of a proxy or shared flow check its status in the other environments. A network failure or an exhausted quota stops the remaining checks, and a notice says so. Notes above the tabs close with their × button and stay hidden until you close the dashboard; a note whose text changes shows again.

The Relationships tab loads its data the first time it opens, and with every load after that: API products, developers, app groups, apps with their API keys, flow hooks, and the deployed revisions, whose FlowCallout policies name the shared flows they call. It downloads each revision once per session. Consumer secrets are discarded on arrival. Full API keys stay in the memory of the extension: the tab receives only their last four characters, and copying a key or looking one up happens in the extension, without a request to the API. The search text is not saved.

The KVMs tab reads the key value maps of the chosen environment, of the organization, and of every API proxy when it opens, and the entries of each map; the maps of API proxies take a request per proxy, so they come last. The values that a comparison reads stay in the memory of the extension. The missing keys come from the policies of the bundles in your workspace, without a request to the API.

In Restricted Mode, linting and the flow of local bundles keep working, and the dashboard asks for a trusted workspace.

## Flow

**Show Flow** draws how Apigee runs the flows of an API proxy or shared flow, in a tab of its own. Open it with the button in the title bar of an XML file of a bundle, with **Apigee Tools: Show Flow** from the Command Palette, or with **Show Flow** in the details of a proxy or shared flow in the dashboard. The tab shows the bundle of the file it was opened from, and draws it again when you save one of its files. **Back** and **Forward** in its top-left corner return to the bundles shown before.

### Reading the flow

Each proxy endpoint gets a list of what runs, in the order Apigee runs it:

- **Request:** the PreFlow, conditional Flows, and PostFlow of the proxy endpoint, the route rules, and the flows of the target endpoint.
- **Backend:** where the target endpoint sends the request, such as a URL, the servers of a load balancer, or another proxy.
- **Response:** the flows of the target endpoint, then those of the proxy endpoint, back to the client.
- **Per Event**, **On Error**, and **After the Response** show the EventFlow for server-sent events, the fault handling of each endpoint, and the PostClientFlow, when the bundle has them.

Conditional flows, route rules, and fault rules are listed in the order Apigee checks them, and the first match runs: fault rules from the bottom up in a proxy endpoint and from the top down in a target endpoint, followed by the DefaultFaultRule. Since only one of them runs, their cases branch apart from one line; a single case stands alone. A case without a condition matches everything, so the cases after it are marked as never running; when no route rule catches every other request, Route Rules gets an error sign, since such a request fails. A route rule shows its name and where it sends the request: **default → Target Endpoint** is the route rule named default, which sends the request to the target endpoint. An endpoint named default, as most are, goes by its kind alone. Route rules are buttons: choose one to draw the target it leads to, or none for a null route.

The stations of each section, such as a flow hook, an endpoint, and the route rules, hang on a line; the steps of each part stand below one another in the order they run. A step with a condition shows it in a second block of its box, and a disabled policy or a station without steps is muted. Every part starts expanded; the arrow before it collapses it, and **Collapse All** next to Refresh folds every station, so that the list shows only the stations. A step opens its policy, and the title of an endpoint opens its file, in the editor group to the right of the flow, always the same one; the row you opened stays marked. Hovering over a row names its policy type, its condition, and what else matters, and Cmd+F (Ctrl+F) finds a policy by its name.

### The map

Above the list, a map shows the way through the proxy endpoint at a glance, and stays at the top while you scroll: the request from the client, a hollow dot, to the right, the response below it back to the client, a filled dot, and the backend on the right where the request turns. An arrow on each connection points the way. A route rule without a target endpoint turns at **No Target** instead. What else an endpoint runs shows as an icon in its station of the response: a lightning bolt for On Error, a pulse for Per Event, and a clock for After the Response. Hovering over the station names their fault rules and steps. A station with a dashed border runs no steps, and a sign on a station says that something in it differs from the workspace or needs attention. The map marks the station whose part of the list, or the part of one of its icons, is at the top; choose a station to show it in the list, opened. A shared flow has no map, since it has only its steps.

### Keyboard

The map is one Tab stop: the arrow keys choose a station, and Enter shows it in the list. The list works like VS Code's trees: the up and down arrows move from row to row, the right arrow opens a part or enters it, the left arrow closes it or goes to the part around it, and Enter does what a click does.

### Workspace and environments

**Source** switches between the local copy, **Workspace**, and each environment where the proxy or shared flow is deployed, such as **eval · Revision 2**. The environments come from the organization of the dashboard; until it has loaded, **Load Environments** loads it. An environment shows the flow of its deployed revision with:

- the shared flows of the environment's flow hooks, where they run, with their revisions and the steps of those revisions;
- the revision of each shared flow that a FlowCallout calls, or an error sign where it is not deployed, since the call then fails;
- the status of the deployment and a mark on each policy, resource, or endpoint file that differs from the local copy. The button beside **Source** opens the differing files in VS Code's diff editor, or the sign says that they are the same.

Steps that only the local copy has are not drawn in an environment; the mark on the endpoint and the diff show them.

### What the flow view assumes

Google's documentation leaves some behavior open, so the flow view assumes:

- Pre-Target and Post-Target flow hooks run around the flows of the target endpoint. Where a route has no target endpoint, they get a question mark.
- Flow hooks do not run in the error flow.
- The EventFlow runs for each event; how it is ordered with the response flows is not shown.
- The policies that a PostClientFlow allows are not checked.
- Of several policies with one name, the one in the file named after it counts.

### Data

The flow of the local copy reads only files of the workspace: it needs no sign-in, works in Restricted Mode, and sends nothing over the network. An environment reads its deployed revision once per session, shared with the comparisons of the dashboard, its four flow hooks once until you refresh, and the deployed revision of each shared flow attached to them once per session.

## Scope and limitations

The extension covers proxy and shared flow manifests, endpoints, flows, shared flows, policy XML, and the JavaScript in `resources/jsc` for Apigee X. FlowCallout references to deployed shared flows are not checked. Edge, hybrid-only features, XSLT resource contents, and arbitrary XML payload contents are excluded. Local resource, policy, and target endpoint references use saved bundle files. A RouteRule target matches a target endpoint's name attribute or its file name. Runtime variables, environment resources, and deployment behavior cannot be fully validated statically.

The source inventory currently has 25 documented gaps. Fixtures checked only by this linter cannot establish the platform's actual behavior.
