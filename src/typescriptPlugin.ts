import path from 'node:path';
import type * as ts from 'typescript6';
import type { ScriptServices } from './javascriptService';
import { isBundleScript } from './scriptLocation';

type ServiceModule = typeof import('./javascriptService');

/** Settings that the extension sends to the plugin through VS Code. */
export type PluginSettings = { enabled?: boolean };

/** Package name of the plugin, as VS Code passes it to tsserver. */
export const pluginName = 'apigee-tools-typescript-plugin';

/** Features with results that the script services adjust. */
const adjusted = [
  'getCompletionsAtPosition',
  'getCompletionEntryDetails',
  'getQuickInfoAtPosition',
  'getDefinitionAndBoundSpan',
  'getDefinitionAtPosition',
  'getTypeDefinitionAtPosition',
  'getReferencesAtPosition',
  'findReferences',
  'getRenameInfo',
  'findRenameLocations',
  'getDocumentHighlights',
] as const satisfies ReadonlyArray<keyof ScriptServices>;

/** Features that the script's language service answers as they are. */
const direct = [
  'getCompletionEntrySymbol',
  'getSignatureHelpItems',
  'getEncodedSemanticClassifications',
  'provideInlayHints',
] as const satisfies ReadonlyArray<keyof ts.LanguageService>;

/** Results of tsserver's project that scripts get without what Rhino lacks. */
const filtered = {
  getSyntacticDiagnostics: 'rhinoSyntaxDiagnostics',
  getSuggestionDiagnostics: 'rhinoSuggestions',
  getApplicableRefactors: 'rhinoRefactors',
} as const satisfies Partial<
  Record<keyof ts.LanguageService, keyof ServiceModule>
>;

/**
 * Loads the script services on the first script of a bundle; a separate file
 * keeps tsserver's start fast in other projects.
 */
function loadServices(): ServiceModule {
  return require(path.join(__dirname, 'javascriptService.js')) as ServiceModule;
}

/**
 * A tsserver plugin for JavaScript resources of Apigee bundles. It answers
 * completions, hovers, signature help, and navigation in `resources/jsc`
 * with a language service per script and leaves other files to tsserver.
 */
export default function init(
  modules: { typescript: typeof ts },
  load: () => ServiceModule = loadServices,
): ts.server.PluginModule {
  let settings: PluginSettings = {};
  let services: ScriptServices | undefined;

  return {
    create(info) {
      const outer = info.languageService;
      const projectService = info.project.projectService;
      const scriptServices = () => {
        services ??= new (load().ScriptServices)(
          modules.typescript,
          file => {
            const script = projectService.getScriptInfo(file);
            return script?.isScriptOpen()
              ? {
                  version: `open-${script.getLatestVersion()}`,
                  snapshot: script.getSnapshot(),
                }
              : undefined;
          },
          path.join(__dirname, '..', 'data', 'javascript'),
        );
        return services;
      };

      const proxy: Record<string, unknown> = Object.create(null);
      for (const [key, member] of Object.entries(outer)) {
        proxy[key] = typeof member === 'function' ? member.bind(outer) : member;
      }
      const route = (
        name: string,
        answer: (
          current: ScriptServices,
          fileName: string,
          rest: unknown[],
        ) => unknown,
      ) => {
        proxy[name] = (fileName: string, ...rest: unknown[]) => {
          if (settings.enabled !== false && isBundleScript(fileName)) {
            try {
              return answer(scriptServices(), fileName, rest);
            } catch (error) {
              projectService.logger.info(
                `Apigee Tools: ${name} for ${fileName} fell back to the project: ${
                  error instanceof Error ? error.stack : String(error)
                }`,
              );
            }
          }
          return (outer[name as keyof ts.LanguageService] as Function).call(
            outer,
            fileName,
            ...rest,
          );
        };
      };
      for (const name of adjusted) {
        route(name, (current, fileName, rest) => {
          const program = current.program(fileName);
          if (!program) throw new Error('The script is not in a bundle.');
          return (current[name] as Function).call(
            current,
            program,
            fileName,
            ...rest,
          );
        });
      }
      for (const name of direct) {
        route(name, (current, fileName, rest) => {
          const program = current.program(fileName);
          if (!program) throw new Error('The script is not in a bundle.');
          return (program.service[name] as Function).call(
            program.service,
            fileName,
            ...rest,
          );
        });
      }
      for (const [name, filter] of Object.entries(filtered)) {
        proxy[name] = (fileName: string, ...rest: unknown[]) => {
          const result = (
            outer[name as keyof ts.LanguageService] as Function
          ).call(outer, fileName, ...rest);
          if (settings.enabled === false || !isBundleScript(fileName)) {
            return result;
          }
          try {
            return (load()[filter] as (items: unknown[]) => unknown)(result);
          } catch (error) {
            projectService.logger.info(
              `Apigee Tools: ${name} for ${fileName} kept the project's result: ${
                error instanceof Error ? error.stack : String(error)
              }`,
            );
            return result;
          }
        };
      }
      return proxy as unknown as ts.LanguageService;
    },

    onConfigurationChanged(config: PluginSettings) {
      settings = config ?? {};
    },
  };
}
