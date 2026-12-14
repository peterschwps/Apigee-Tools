/** Resources of bundles that Apigee runs as JavaScript. */
const scriptLocation =
  /[\\/](?:apiproxy|sharedflowbundle)[\\/]resources[\\/]jsc[\\/].+\.js$/i;

/** Returns whether a file is a JavaScript resource of a bundle. */
export function isBundleScript(file: string): boolean {
  return scriptLocation.test(file);
}
