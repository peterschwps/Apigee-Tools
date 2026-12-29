// The JavaScript runtime of Apigee X for completions in resources/jsc:
// Apigee's object model, and the built-ins beyond ES5 that Rhino 1.7.13
// provides in every languageVersion. The lint rules and these declarations
// share data/javascript/rhino.json and the runtime checks in docs/javascript.md.
// Descriptions of the object model quote the Apigee documentation by Google,
// licensed under CC BY 4.0 (https://creativecommons.org/licenses/by/4.0/), and
// add what checks on Apigee X showed:
// https://docs.cloud.google.com/apigee/docs/api-platform/reference/javascript-object-model

// Built-ins beyond ES5 that work in every languageVersion

/** Values of an iterator that Rhino returns from keys(), values() and entries(). */
interface RhinoIterator<T> {
  /** Returns the next value, with done set once the values run out. */
  next(): { value: T; done: boolean };
}

interface ArrayConstructor {
  /** Creates an array from an array-like object, optionally mapping each value. */
  from<T>(arrayLike: ArrayLike<T>): T[];
  from<T, U>(
    arrayLike: ArrayLike<T>,
    mapfn: (value: T, index: number) => U,
    thisArg?: any,
  ): U[];
  /** Creates an array from its arguments. */
  of<T>(...items: T[]): T[];
}

interface Array<T> {
  /** Returns the first element for which the predicate is true, or undefined. */
  find(
    predicate: (value: T, index: number, array: T[]) => unknown,
    thisArg?: any,
  ): T | undefined;
  /** Returns the index of the first element for which the predicate is true, or -1. */
  findIndex(
    predicate: (value: T, index: number, array: T[]) => unknown,
    thisArg?: any,
  ): number;
  /** Fills the elements from start up to end with a value. */
  fill(value: T, start?: number, end?: number): this;
  /** Whether the array contains the element. */
  includes(searchElement: T, fromIndex?: number): boolean;
  /** Copies the elements from start up to end to the target index. */
  copyWithin(target: number, start: number, end?: number): this;
  /** Returns an iterator over the indexes. */
  keys(): RhinoIterator<number>;
  /** Returns an iterator over the elements. */
  values(): RhinoIterator<T>;
  /** Returns an iterator over [index, element] pairs. */
  entries(): RhinoIterator<[number, T]>;
}

interface ObjectConstructor {
  /** Copies the own enumerable properties of the sources to the target and returns the target. */
  assign(target: object, ...sources: any[]): any;
  /** Whether two values are the same value, unlike === also for NaN and -0. */
  is(value1: any, value2: any): boolean;
}

interface String {
  /** Whether the string starts with the search string. */
  startsWith(searchString: string, position?: number): boolean;
  /** Whether the string ends with the search string. */
  endsWith(searchString: string, endPosition?: number): boolean;
  /** Whether the string contains the search string. */
  includes(searchString: string, position?: number): boolean;
  /** Returns the string repeated count times. */
  repeat(count: number): string;
  /** Pads the start with fillString, a space by default, up to maxLength. */
  padStart(maxLength: number, fillString?: string): string;
  /** Pads the end with fillString, a space by default, up to maxLength. */
  padEnd(maxLength: number, fillString?: string): string;
  /** Removes whitespace from the start. */
  trimStart(): string;
  /** Removes whitespace from the end. */
  trimEnd(): string;
  /** Returns the Unicode code point at the position, or undefined. */
  codePointAt(pos: number): number | undefined;
  /** Returns the Unicode normalization form of the string. */
  normalize(form?: 'NFC' | 'NFD' | 'NFKC' | 'NFKD'): string;
}

interface StringConstructor {
  /** Creates a string from Unicode code points. */
  fromCodePoint(...codePoints: number[]): string;
}

interface NumberConstructor {
  /** Whether the value is an integer number. */
  isInteger(number: unknown): boolean;
  /** Whether the value is NaN, without converting it to a number. */
  isNaN(number: unknown): boolean;
  /** Whether the value is a finite number, without converting it. */
  isFinite(number: unknown): boolean;
  /** Whether the value is an integer between -(2^53 - 1) and 2^53 - 1. */
  isSafeInteger(number: unknown): boolean;
  /** Parses a floating-point number. */
  parseFloat(string: string): number;
  /** The largest integer that a number represents exactly, 2^53 - 1. */
  readonly MAX_SAFE_INTEGER: number;
}

interface Math {
  /** Removes the fractional digits. */
  trunc(x: number): number;
  /** Returns 1, -1, 0 or -0 by the sign of x. */
  sign(x: number): number;
  /** Returns the square root of the sum of squares. */
  hypot(...values: number[]): number;
  /** Returns the cube root. */
  cbrt(x: number): number;
  /** Returns the base 10 logarithm. */
  log10(x: number): number;
  /** Multiplies like 32-bit integers. */
  imul(x: number, y: number): number;
  /** Counts the leading zero bits of the 32-bit integer. */
  clz32(x: number): number;
  /** Rounds to the nearest 32-bit float. */
  fround(x: number): number;
}

interface Function {
  /** Name of the function. */
  readonly name: string;
}

// E4X, which Rhino provides in every languageVersion

/**
 * An E4X XML value. Child elements are properties, such as `order.item`;
 * `order.@id` reads an attribute, which ESLint cannot parse.
 */
interface XML {
  /** Returns the attributes with the name. */
  attribute(name: string): XML;
  /** Returns all attributes. */
  attributes(): XML;
  /** Returns the child elements with the name, or the child at the index. */
  child(nameOrIndex: string | number): XML;
  /** Returns all children. */
  children(): XML;
  /** Returns the descendants, optionally only those with the name. */
  descendants(name?: string): XML;
  /** Returns the child elements, optionally only those with the name. */
  elements(name?: string): XML;
  /** Number of values in the list; 1 for a single element. */
  length(): number;
  /** Local name of the element. */
  localName(): string;
  /** Parent of the element. */
  parent(): XML;
  /** Text children of the element. */
  text(): XML;
  /** Returns the XML markup of the value. */
  toXMLString(): string;
  /** Returns the text content of simple content, or the markup otherwise. */
  toString(): string;
  [name: string]: any;
}

/** Creates an E4X XML value from text or another value. */
declare var XML: {
  new (value?: any): XML;
  (value?: any): XML;
};

// Apigee's JavaScript object model

/**
 * Names of flow variables. Apigee Tools adds the documented variables, the
 * variables of the bundle's policies, and the variables its scripts set.
 */
interface ApigeeVariables {}

/** Flow variables that a script may set; Apigee ignores writes to the others. */
interface ApigeeWritableVariables {}

type ApigeeVariableName = keyof ApigeeVariables | (string & {});

type ApigeeWritableVariableName = keyof ApigeeWritableVariables | (string & {});

/**
 * Values of one header, query parameter, form parameter, or property: a Java
 * list, not a string. `===` compares it with a string as false, and a missing
 * name gives a list as well, so `if (headers.x)` is always true. Convert it
 * with `String(…)`, which gives the first value.
 */
interface ApigeeValueList {
  /** Number of values. */
  length(): number;
  /** The value at the index. */
  readonly [index: number]: string;
  /** The first value. */
  toString(): string;
}

/** Headers by name; assigning a string sets the header. */
interface ApigeeHeaders {
  [name: string]: ApigeeValueList;
}

/** Query parameters by name. */
interface ApigeeQueryParams {
  [name: string]: ApigeeValueList;
}

/** Form parameters by name. */
interface ApigeeFormParams {
  [name: string]: ApigeeValueList;
}

/**
 * The `<Property>` values of the JavaScript policy by name. Each value is a
 * list; use `String(properties.name)` before comparing it with `===`.
 */
interface ApigeeProperties {
  readonly [name: string]: ApigeeValueList;
}

/** Payload of a message; in string context it is the raw text. */
interface ApigeeMessageContent {
  /** The payload parsed as JSON. Reading it rewrites large integers in exponent notation. */
  readonly asJSON: any;
  /** The payload as an E4X XML value, without declarations and comments. */
  readonly asXML: XML;
  /** The payload parsed as form parameters. */
  readonly asForm: ApigeeFormParams;
}

/** A request message: `request`, `context.proxyRequest`, `context.targetRequest`, or `new Request()`. */
interface ApigeeRequestMessage {
  /** Full URL, such as `https://example.com/v1/orders?id=1`. */
  url: string;
  /** Protocol, such as `HTTP/1.1`. */
  readonly protocol: string;
  /** Host name. */
  readonly host: string;
  /** Port number. */
  readonly port: string | number;
  /** Path, such as `/v1/orders`. */
  readonly path: string;
  /** Path with the query string. */
  readonly uri: string;
  /** The HTTP verb (GET, POST, PUT, DELETE, PATCH, etc.) associated with the request. */
  method: string;
  /** HTTP request headers as a mapping of String => List. Assigning a string sets the header. */
  headers: ApigeeHeaders;
  /** The request message query parameters as a mapping of String => List. */
  queryParams: ApigeeQueryParams;
  /** The payload; assign a string to replace it. */
  get body(): ApigeeMessageContent;
  set body(value: ApigeeMessageContent | string);
  /** The payload; assign a string to replace it. */
  get content(): ApigeeMessageContent;
  set content(value: ApigeeMessageContent | string);
}

/** Status of a response. */
interface ApigeeStatus {
  /**
   * HTTP status code. Responses of `httpClient` give the string `"200"`,
   * so compare it with `==` or `Number(…)`, not `=== 200`.
   */
  code: string | number;
  /** Reason phrase, such as `OK`. */
  message: string;
}

/** A response message: `response`, `context.proxyResponse`, `context.targetResponse`, or an `httpClient` response. */
interface ApigeeResponseMessage {
  /** The HTTP headers of the response message as a mapping of String => List. Assigning a string sets the header. */
  headers: ApigeeHeaders;
  /** The status code with status message as a property. Both status code and status message are available as properties. */
  readonly status: ApigeeStatus;
  /** The payload; assign a string to replace it. */
  get content(): ApigeeMessageContent;
  set content(value: ApigeeMessageContent | string);
}

/** Values that the JavaScript policies of one transaction share. */
interface ApigeeSession {
  [name: string]: any;
}

/** The transaction: flow variables and the four messages. */
interface ApigeeContext {
  /** The flow property is a string that identifies the current API proxy flow: `PROXY_REQ_FLOW`, `PROXY_RESP_FLOW`, `TARGET_REQ_FLOW`, or `TARGET_RESP_FLOW`. */
  readonly flow:
    | 'PROXY_REQ_FLOW'
    | 'PROXY_RESP_FLOW'
    | 'TARGET_REQ_FLOW'
    | 'TARGET_RESP_FLOW';
  /** A map of name/value pairs that can be used to pass objects between two policies executing within the same message context. Missing names give `undefined`. */
  readonly session: ApigeeSession;
  /** The inbound request message received from the requesting client. */
  readonly proxyRequest: ApigeeRequestMessage;
  /** The outbound response message returned to the requesting client. It is `undefined` in request flows. */
  readonly proxyResponse: ApigeeResponseMessage;
  /** The outbound request message sent to the backend service. It exists in proxy request flows already. */
  readonly targetRequest: ApigeeRequestMessage;
  /** An object that represents the inbound target response message (from the backend service to the API proxy). It is `undefined` in request flows. */
  readonly targetResponse: ApigeeResponseMessage;
  /**
   * Retrieves the value of a pre-defined or custom variable. Returns `null` if the variable is not set.
   * @param name Name of the flow variable, such as `request.verb`.
   */
  getVariable(name: ApigeeVariableName): any;
  /**
   * Sets the value for a custom variable or for any writable pre-defined variables. Apigee ignores writes to read-only variables without an error.
   * @param name Name of the flow variable.
   * @param value Value to store.
   */
  setVariable(name: ApigeeWritableVariableName, value: any): void;
  /**
   * Removes a variable from the context.
   * @param name Name of the flow variable.
   */
  removeVariable(name: ApigeeWritableVariableName): void;
}

/** An incremental hash. */
interface ApigeeHash {
  /** Adds text to the hashed data. Returns undefined, so calls cannot be chained. */
  update(value: string): void;
  /** Returns the hash as hex text and resets the hash. */
  digest(): string;
  /** Returns the hash as Base64 text. */
  digest64(): string;
}

/** Options of `crypto.wsSecRsaSign()`; values may be message templates such as `{private.key}`. */
interface ApigeeWsSecRsaSignOptions {
  /** PEM certificate of the signer. */
  certificate: string;
  /** PEM private key. */
  private_key: string;
  /** Password of an encrypted private key. */
  private_key_password?: string;
  /** Digest algorithm. */
  digest_method?: 'sha1' | 'sha256';
  /** Signature algorithm. */
  signing_method?: 'rsa-sha1' | 'rsa-sha256';
  /** How the signature refers to the certificate. */
  key_identifier_type?:
    | 'BST_DIRECT_REFERENCE'
    | 'ISSUER_SERIAL'
    | 'RSA_KEY_VALUE'
    | 'THUMBPRINT'
    | 'X509_CERT_DIRECT';
  /** Issuer name format with ISSUER_SERIAL. */
  issuer_name_style?: 'CN' | 'DN';
  /** Elements to sign. */
  elements_to_sign?: string[];
  /** Lifetime of the signature, such as `10m`. */
  expiry?: string;
  /** SOAP version. */
  soap_version?: '1.1' | '1.2';
  /** Namespace prefix of the signature elements. */
  ds_prefix?: string;
  /** Inclusive namespaces for canonicalization. */
  c14_inclusive_elements?: string;
  /** Inclusive namespaces for transforms. */
  transform_inclusive_elements?: string;
  /** Signature confirmation value. */
  confirmation?: string;
  /** Allows the security header in other places. */
  ignore_security_header_placement?: boolean;
}

/** Options of `crypto.wsSecRsaValidate()`; values may be message templates. */
interface ApigeeWsSecRsaValidateOptions {
  /** PEM certificate to check the signature with. */
  certificate?: string;
  /** Accepted subject common names, separated by commas. */
  accept_subject_cns?: string;
  /** Accepted SHA-1 certificate thumbprints. */
  accept_thumbprints?: string;
  /** Accepted SHA-256 certificate thumbprints. */
  accept_thumbprints_sha256?: string;
  /** Required digest algorithm. */
  digest_method?: 'sha1' | 'sha256';
  /** Required signature algorithm. */
  signing_method?: 'rsa-sha1' | 'rsa-sha256';
  /** Accepts expired certificates. */
  ignore_certificate_expiry?: boolean;
  /** Accepts expired signatures. */
  ignore_expiry?: boolean;
  /** Allows the security header in other places. */
  ignore_security_header_placement?: boolean;
  /** Issuer name format. */
  issuer_name_style?: 'CN' | 'DN';
  /** How issuer names are compared. */
  issuer_name_dn_comparison?: 'string' | 'normal' | 'reverse' | 'unordered';
  /** Longest accepted signature lifetime. */
  max_lifetime?: string;
  /** Requires an expiry. */
  require_expiry?: boolean;
  /** Elements that must be signed. */
  required_sign_elements?: string;
}

/** Hashing, date formatting, and WS-Security helpers. */
interface ApigeeCrypto {
  /** Creates an MD5 hash. */
  getMD5(): ApigeeHash;
  /** Creates a SHA-1 hash. */
  getSHA1(): ApigeeHash;
  /** Creates a SHA-256 hash. */
  getSHA256(): ApigeeHash;
  /** Creates a SHA-512 hash. */
  getSHA512(): ApigeeHash;
  /** Creates a hash with the algorithm. */
  getHash(algorithm: 'MD5' | 'SHA-1' | 'SHA-256' | 'SHA-512'): ApigeeHash;
  /**
   * Returns a date in string format. In the format, `yyyy` is the year and `dd` the day of the month; `YYYY` and `DD` are the week year and the day of the year.
   * @param format A Java SimpleDateFormat pattern, such as `yyyy-MM-dd'T'HH:mm:ss.SSSZ`; `YYYY` and `DD` are the week year and the day of the year.
   * @param timeZone A Java time zone ID; UTC by default.
   * @param time Milliseconds since 1970; the current time by default.
   */
  dateFormat(format: string, timeZone?: string, time?: number): string;
  /** Signs the SOAP document and returns the signed payload. */
  wsSecRsaSign(payload: string, options: ApigeeWsSecRsaSignOptions): string;
  /** Checks the WS-Security signature of a SOAP document. */
  wsSecRsaValidate(
    payload: string,
    options: ApigeeWsSecRsaValidateOptions,
  ): boolean;
}

/** A pending `httpClient` call. */
interface ApigeeExchange {
  /** Returns true if the `httpClient` was unable to connect to the server. HTTP status codes 4xx and 5xx result in `isError()` false, as the connection completed and a valid response code was returned. */
  isError(): boolean;
  /** Returns true if the send was complete and successful. */
  isSuccess(): boolean;
  /** Returns true if the request is complete. */
  isComplete(): boolean;
  /** Pauses the thread until the request is complete (by success or error). Use of `waitForComplete` is not recommended; pass a callback instead. */
  waitForComplete(): void;
  /** Returns the response object if the `httpClient.send()` was complete and successful, and `undefined` after a connection error. */
  getResponse(): ApigeeResponseMessage;
  /** If the call to `httpClient.send()` resulted in an error, returns the error message as a string. */
  getError(): string;
}

/**
 * Receives the result of an `httpClient` call.
 * @param response The response, or undefined when the call failed.
 * @param error The error message when the call failed.
 */
type ApigeeHttpCallback = (
  response: ApigeeResponseMessage | undefined,
  error: string | undefined,
) => void;

/** Asynchronous HTTP calls; each call returns at once. */
interface ApigeeHttpClient {
  /**
   * A convenience method for simple HTTP GET requests. It returns at once; the callback gets the response.
   * @param url The URL, or a request built with `new Request()`.
   * @param callback Called with the response or the error when the call finishes.
   */
  get(
    url: string | ApigeeRequestMessage,
    callback?: ApigeeHttpCallback,
  ): ApigeeExchange;
  /**
   * Sends a request built with `new Request()`.
   * @param request The request.
   */
  send(request: ApigeeRequestMessage): ApigeeExchange;
}

/** An object that provides access to message context. */
declare var context: ApigeeContext;

/** A shorthand that allows access to the request object: `context.proxyRequest` or `context.targetRequest`, by the flow that runs the script. */
declare var request: ApigeeRequestMessage;

/** A shorthand that allows access to the response object: `context.proxyResponse` or `context.targetResponse`, by the flow that runs the script. It is `undefined` in request flows. */
declare var response: ApigeeResponseMessage;

/** Provides various hash functions, date formatting, and WS-Security signatures. */
declare var crypto: ApigeeCrypto;

/** Asynchronous HTTP calls from the script. */
declare var httpClient: ApigeeHttpClient;

/** Allows read access to the configuration properties on the policy. Each value is a list; use `String(properties.name)` before comparing it with `===`. */
declare var properties: ApigeeProperties;

/** A function to emit output, which the Debug tool shows for the policy. */
declare function print(...values: any[]): void;

/** Creates a request message to send with `httpClient`. */
declare var Request: {
  /**
   * @param url Target URL; `http://localhost` by default.
   * @param method HTTP verb; GET by default.
   * @param headers Header names mapped to values.
   * @param body Payload, as in older Apigee samples.
   */
  new (
    url?: string,
    method?: string,
    headers?: { [name: string]: any },
    body?: string,
  ): ApigeeRequestMessage;
};
