/**
 * Names of policy types that the Apigee docs spell differently from the
 * policy's root element.
 */
const documentedNames: Record<string, string> = {
  JSONToXML: 'JSONtoXML',
  Javascript: 'JavaScript',
  MessageValidation: 'SOAPMessageValidation',
  Script: 'PythonScript',
  XMLToJSON: 'XMLtoJSON',
  XSL: 'XSLTransform',
};

/** The name of a policy type as the Apigee docs spell it. */
export function policyTypeName(element: string): string {
  return Object.hasOwn(documentedNames, element)
    ? documentedNames[element]
    : element;
}
