/*
 * Copyright 2026, Salesforce, Inc.
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */
import { promises as fs, createReadStream, statSync } from 'node:fs';
import { request as httpsRequest } from 'node:https';
import path from 'node:path';
import { debuglog } from 'node:util';
import { Messages, SfError, type Connection } from '@salesforce/core';
import { decodeHTML } from 'entities';
import {
  FUNCTION_INVOKE_OPTIONS_FEATURES,
  SCRIPT_USE_IN_FEATURE_BATCH,
  SCRIPT_USE_IN_FEATURE_STREAMING,
} from './constants.js';
import { fileIsStreaming, findBaseDirectory, getPackageType, type CodeType } from './nativeScan.js';
import { zipWithSfError, ZIP_FILE_NAME, type ZipResult } from './zipBuilder.js';

const debug = debuglog('datacustomcode');

Messages.importMessagesDirectoryFromMetaUrl(import.meta.url);
const messages = Messages.loadMessages('@salesforce/plugin-data-code-extension', 'deploy');

// Mirror of the Data Cloud REST paths in `datacustomcode/deploy.py`.
const DATA_CUSTOM_CODE_PATH = 'services/data/v63.0/ssot/data-custom-code';
// `invokeOptions` only binds at v67.0, so deployment creation routes there when
// it is set (streaming scripts, AgentforceScorer functions). Everything else, including status polling, stays on v63.0.
const DATA_CUSTOM_CODE_INVOKE_OPTIONS_PATH = 'services/data/v67.0/ssot/data-custom-code';
// Version updates (PATCH with `displayFileName`) and the feature-usages lookup are
// newer Connect API surface than v63.0, so both route through this path.
const DATA_CUSTOM_CODE_VERSIONING_PATH = 'services/data/v68.0/ssot/data-custom-code';
const DATA_TRANSFORMS_PATH = 'services/data/v63.0/ssot/data-transforms';
// Python waits up to 3000 *seconds* (`WAIT_FOR_DEPLOYMENT_TIMEOUT`), polling once a second.
const WAIT_FOR_DEPLOYMENT_TIMEOUT_MS = 3000 * 1000;
const POLL_INTERVAL_MS = 1000;
const ENTRYPOINT_FILE = 'entrypoint.py';
const CONFIG_FILE = 'config.json';
const DEFAULT_NETWORK = 'default';

/**
 * The approved compute sizes. The `--cpu-size` value is sent to Data Cloud as the
 * wire compute type unchanged; it mirrors `COMPUTE_TYPES` in `datacustomcode/deploy.py`.
 */
export const COMPUTE_TYPES = ['Standard_L', 'Standard_XL', 'Standard_2XL', 'Standard_4XL'] as const;
export const DEFAULT_COMPUTE_TYPE = 'Standard_2XL';

// Mirror of the two lookup tables in `datacustomcode/constants.py` that the
// function-deploy path relies on. The Connect API mapping is only for features sent
// through the legacy `functionInvokeOptions` field; see FUNCTION_INVOKE_OPTIONS_FEATURES.
const USE_IN_FEATURE_MAPPING_FOR_CONNECT_API: Record<string, string> = {
  SearchIndexChunking: 'UnstructuredChunking',
};
// (request type name, response type name) pair to feature name.
const REQUEST_TYPE_TO_FEATURE: ReadonlyArray<{ request: string; response: string; feature: string }> = [
  {
    request: 'SearchIndexChunkingV1Request',
    response: 'SearchIndexChunkingV1Response',
    feature: 'SearchIndexChunking',
  },
  { request: 'AgentforceScorerV1Request', response: 'AgentforceScorerV1Response', feature: 'AgentforceScorer' },
];

// Deployment statuses that mean the deployment will never reach "Deployed".
// Python only breaks on "Deployed" and otherwise relies on the 3000s timeout;
// fast-failing on a known-terminal status is strictly an improvement — an
// unrecognized status simply keeps polling, matching the original behavior.
const TERMINAL_FAILURE_STATUSES = new Set(['failed', 'error', 'deploymentfailed', 'cancelled', 'canceled']);

export type CodeExtensionMetadata = {
  name: string;
  version?: string;
  /** Always set on create; on update, only when the user passed `--description`. */
  description?: string;
  /** Always set on create; on update, only when the user passed `--cpu-size`. */
  computeType?: string;
  codeType: CodeType;
  functionInvokeOptions?: string[];
  invokeOptions?: string[];
};

export type CreateDeploymentResponse = {
  fileUploadUrl: string;
  version: string;
};

/** Mirror of `CustomCodeFeatureUsageRepresentation`: a deployment that uses a code extension. */
export type FeatureUsage = {
  id: string;
  name: string;
  label: string;
  featureType: 'DataTransform' | 'SearchIndex';
};

/** Mirror of `CustomCodeFeatureUsageCollectionRepresentation`. */
type FeatureUsageCollection = { featureUsages?: FeatureUsage[] };

export type Permission = { dlo?: string[]; dmo?: string[] };

export type DataObjectField = {
  name: string;
  label: string;
  dataType: string;
  isPrimaryKey?: boolean;
  keyQualifierFieldName?: string | null;
};

export type DataObject = {
  name: string;
  label: string;
  type: string;
  category: string;
  fields: DataObjectField[];
};

export type DataTransformConfig = {
  entryPoint: string;
  sdkVersion: string;
  dataspace: string;
  permissions: { read: Permission; write: Permission };
  dataObjects?: DataObject[];
  /** Present only for streaming transforms; its presence makes the transform STREAMING. */
  streamingSource?: StreamingSource;
};

export type StreamingSource = { type: string; name: string };

export type FunctionConfig = {
  entryPoint: string;
};

export type NativeDeployOptions = {
  name: string;
  version?: string;
  description: string;
  /** The `--package-dir` value (Python's `--path`, e.g. `payload`). */
  packageDir: string;
  /** One of COMPUTE_TYPES (Standard_L | Standard_XL | Standard_2XL | Standard_4XL). */
  cpuSize: string;
  /** Docker network passed through to the zip/dependency build. Defaults to `default`. */
  network?: string;
  /** Authenticated org connection used for the Data Cloud REST calls. */
  connection: Connection;
  log?: (message: string) => void;
  /** Non-fatal problems the user should see. Defaults to `log`. */
  warn?: (message: string) => void;
};

/**
 * Options for a new-version upload of an existing code extension. Everything
 * but the name, package, and org is optional and only sent when given.
 */
export type NativeUpdateOptions = Omit<NativeDeployOptions, 'version' | 'description' | 'cpuSize'> & {
  version?: string;
  description?: string;
  cpuSize?: string;
  /**
   * Asked to approve the update when other deployments use the code extension.
   * Resolve false to cancel; nothing is changed in the org in that case.
   */
  confirmUpdate: (usages: FeatureUsage[]) => Promise<boolean>;
};

export type NativeDeployResult = {
  success: boolean;
  codeType: CodeType;
  name: string;
  version: string;
  status: string;
};

export type NativeUpdateResult = NativeDeployResult & {
  /** The deployments that use the code extension and pick up the new version. */
  impactedDeployments: FeatureUsage[];
};

/**
 * Injectable seams so the orchestration can be unit-tested without a live org,
 * a docker daemon, or a real presigned URL. Production callers get defaults
 * built from the org connection via {@link buildDefaultDeps}.
 */
export type NativeDeployDeps = {
  createDeployment: (metadata: CodeExtensionMetadata) => Promise<CreateDeploymentResponse>;
  updateDeployment: (metadata: CodeExtensionMetadata) => Promise<CreateDeploymentResponse>;
  getFeatureUsages: (name: string) => Promise<FeatureUsage[]>;
  getDeploymentStatus: (name: string) => Promise<string>;
  createDataTransform: (body: unknown) => Promise<unknown>;
  uploadZip: (fileUploadUrl: string, zipPath: string) => Promise<void>;
  zip: (directory: string, dockerNetwork: string, log?: (m: string) => void) => Promise<ZipResult>;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
};

/**
 * Mirror of `_sanitize_api_name` in `datacustomcode/deploy.py`: replace spaces
 * and hyphens with underscores, drop any remaining non-word character, collapse
 * runs of underscores, then strip leading/trailing underscores.
 */
export function sanitizeApiName(name: string): string {
  return name
    .replace(/[ -]/g, '_')
    .replace(/[^\w]/g, '')
    .replace(/_+/g, '_')
    .replace(/^_+|_+$/g, '');
}

/**
 * Mirror of `CodeExtensionMetadata.__init__`: sanitize the name (logging when
 * it changed) and reject names that sanitize to empty or don't begin with a
 * letter.
 */
export function buildMetadata(
  input: {
    name: string;
    version: string | undefined;
    description: string | undefined;
    computeType: string | undefined;
    codeType: CodeType;
  },
  log: (message: string) => void = (): void => {}
): CodeExtensionMetadata {
  const sanitized = sanitizeApiName(input.name);
  if (sanitized !== input.name) {
    log(messages.getMessage('info.nameSanitized', [input.name, sanitized]));
  }
  if (!sanitized) {
    throw new SfError(messages.getMessage('error.invalidApiName', [input.name]), 'InvalidApiName');
  }
  if (!/^[A-Za-z]/.test(sanitized)) {
    throw new SfError(messages.getMessage('error.apiNameMustStartWithLetter', [sanitized]), 'InvalidApiName');
  }
  return {
    name: sanitized,
    version: input.version,
    description: input.description,
    computeType: input.computeType,
    codeType: input.codeType,
  };
}

/**
 * Reduce a Python annotation expression to the type name AST parsing would
 * yield: for `Base[...]` return the name of `Base`; for `mod.Type` return
 * `Type`; for a bare name return it unchanged. Mirrors `_get_type_name_from_ast`.
 */
function typeNameFromAnnotation(annotation: string): string {
  const base = annotation.split('[')[0].trim();
  const segments = base.split('.');
  return segments[segments.length - 1].trim();
}

function splitTopLevel(text: string, separator: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let current = '';
  for (const ch of text) {
    if (ch === '(' || ch === '[' || ch === '{') depth++;
    else if (ch === ')' || ch === ']' || ch === '}') depth--;
    if (ch === separator && depth === 0) {
      parts.push(current);
      current = '';
    } else {
      current += ch;
    }
  }
  parts.push(current);
  return parts;
}

function indexOfTopLevel(text: string, target: string): number {
  let depth = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '(' || ch === '[' || ch === '{') depth++;
    else if (ch === ')' || ch === ']' || ch === '}') depth--;
    else if (ch === target && depth === 0) return i;
  }
  return -1;
}

/**
 * Static, dependency-free extraction of the `function` entrypoint's first
 * parameter type and return type. TypeScript equivalent of
 * `inspect_function_types_static`; returns undefined names on any parse miss so
 * callers degrade to "no inference" exactly like the Python `except: return
 * (None, None)`.
 */
export function inspectFunctionTypesStatic(source: string): {
  requestTypeName?: string;
  responseTypeName?: string;
} {
  const marker = /def\s+function\s*\(/.exec(source);
  if (!marker) return {};

  // Walk from just after the opening paren to its matching close, tracking depth
  // so nested brackets in annotations don't end the parameter list early.
  const open = marker.index + marker[0].length;
  let depth = 1;
  let i = open;
  for (; i < source.length && depth > 0; i++) {
    const ch = source[i];
    if (ch === '(' || ch === '[' || ch === '{') depth++;
    else if (ch === ')' || ch === ']' || ch === '}') depth--;
  }
  const paramList = source.slice(open, i - 1);
  const rest = source.slice(i);

  let requestTypeName: string | undefined;
  const firstParam = splitTopLevel(paramList, ',')[0] ?? '';
  const colon = indexOfTopLevel(firstParam, ':');
  if (colon >= 0) {
    let annotation = firstParam.slice(colon + 1);
    const eq = indexOfTopLevel(annotation, '=');
    if (eq >= 0) annotation = annotation.slice(0, eq);
    annotation = annotation.trim();
    if (annotation) requestTypeName = typeNameFromAnnotation(annotation);
  }

  let responseTypeName: string | undefined;
  const returnMatch = /^\s*->\s*([^:]+):/.exec(rest);
  if (returnMatch) {
    const annotation = returnMatch[1].trim();
    if (annotation) responseTypeName = typeNameFromAnnotation(annotation);
  }

  return { requestTypeName, responseTypeName };
}

type FunctionTypeNames = ReturnType<typeof inspectFunctionTypesStatic>;

async function readFunctionTypes(entrypointPath: string): Promise<FunctionTypeNames> {
  try {
    return inspectFunctionTypesStatic(await fs.readFile(entrypointPath, 'utf8'));
  } catch (err) {
    debug('could not read entrypoint for feature inference at %s: %o', entrypointPath, err);
    return {};
  }
}

function featureForTypes({ requestTypeName, responseTypeName }: FunctionTypeNames): string | undefined {
  return REQUEST_TYPE_TO_FEATURE.find(
    ({ request, response }) => request === requestTypeName && response === responseTypeName
  )?.feature;
}

/**
 * Mirror of `infer_use_in_feature`: the (request, response) type pair must be a
 * supported pair. Returns undefined when it isn't (or can't be read).
 */
export async function inferUseInFeature(entrypointPath: string): Promise<string | undefined> {
  return featureForTypes(await readFunctionTypes(entrypointPath));
}

/**
 * Mirror of `describe_supported_signatures`: the supported type pairs for the
 * signature-mismatch error. When the detected request or response type belongs to
 * exactly one feature, only that feature's pair is listed; otherwise all are.
 */
export function describeSupportedSignatures({ requestTypeName, responseTypeName }: FunctionTypeNames): string {
  const sharingAType = REQUEST_TYPE_TO_FEATURE.filter(
    ({ request, response }) => request === requestTypeName || response === responseTypeName
  );
  const toShow = sharingAType.length === 1 ? sharingAType : REQUEST_TYPE_TO_FEATURE;
  return toShow
    .map(({ request, response, feature }) => `${request}/${response} for use_in_feature: ${feature}`)
    .join(' or ');
}

/**
 * Infer the function's feature from its entrypoint signature and set the matching
 * invoke option on `metadata`. Returns the feature; throws on an unsupported signature.
 */
async function applyFunctionFeature(metadata: CodeExtensionMetadata, entrypointPath: string): Promise<string> {
  const types = await readFunctionTypes(entrypointPath);
  const feature = featureForTypes(types);
  if (!feature) {
    throw new SfError(
      messages.getMessage('error.functionSignatureMismatch', [describeSupportedSignatures(types)]),
      'FunctionSignatureMismatch'
    );
  }
  if (FUNCTION_INVOKE_OPTIONS_FEATURES.includes(feature)) {
    // Newer function features only bind through invokeOptions (v67.0).
    metadata.invokeOptions = [feature];
  } else {
    metadata.functionInvokeOptions = [USE_IN_FEATURE_MAPPING_FOR_CONNECT_API[feature] ?? feature];
  }
  return feature;
}

function permissionEntries(perm: Permission): string[] {
  // DLO takes precedence, matching pydantic's `Union[DloPermission, DmoPermission]`.
  return perm.dlo ?? perm.dmo ?? [];
}

function dataObjectToOutput(obj: DataObject): Record<string, unknown> {
  const fields = obj.fields.map((field) => {
    const entry: Record<string, unknown> = {
      isPrimaryKey: field.isPrimaryKey ?? false,
      label: field.label,
      name: field.name,
      type: field.dataType,
    };
    if (field.keyQualifierFieldName !== undefined && field.keyQualifierFieldName !== null) {
      entry.keyQualifierField = field.keyQualifierFieldName;
    }
    return entry;
  });
  return {
    category: obj.category,
    fields,
    label: obj.label,
    name: obj.name,
    type: obj.type,
  };
}

/**
 * Mirror of `create_data_transform`'s body assembly. Builds a fresh manifest per
 * call (the Python original shallow-copies a module-level template, which shares
 * nested dicts across calls — avoided here on purpose).
 */
export function buildDataTransformBody(codeName: string, config: DataTransformConfig): Record<string, unknown> {
  const nodes: Record<string, unknown> = {};
  /* eslint-disable camelcase -- Data Cloud dbt-style manifest uses snake_case wire keys */
  permissionEntries(config.permissions.write).forEach((name, idx) => {
    nodes[`node${idx + 1}`] = {
      relation_name: name,
      config: { materialized: 'table' },
      compiled_code: '',
    };
  });

  const sources: Record<string, unknown> = {};
  permissionEntries(config.permissions.read).forEach((name, idx) => {
    sources[`source${idx + 1}`] = { relation_name: name };
  });
  /* eslint-enable camelcase */

  const manifest = {
    nodes,
    sources,
    macros: {
      'macro.byoc': {
        arguments: [{ name: codeName, type: 'BYOC_SCRIPT' }],
      },
    },
  };

  const definition: Record<string, unknown> = {
    type: 'DCSQL',
    manifest,
    version: '56.0',
  };

  if (!config.dataObjects || config.dataObjects.length === 0) {
    if (config.permissions.write.dmo !== undefined) {
      throw new SfError(messages.getMessage('error.dmoRequiresDataObjects'), 'InvalidConfig');
    }
  } else {
    definition.outputDataObjects = config.dataObjects.map(dataObjectToOutput);
  }

  return {
    definition,
    label: codeName,
    name: codeName,
    type: config.streamingSource ? 'STREAMING' : 'BATCH',
    dataSpaceName: config.dataspace,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function parsePermissionSide(value: unknown, configPath: string): Permission {
  if (!isRecord(value)) {
    throw new SfError(
      messages.getMessage('error.configInvalid', [configPath, 'each permissions entry must be an object']),
      'InvalidConfig'
    );
  }
  const hasDlo = Array.isArray(value.dlo);
  const hasDmo = Array.isArray(value.dmo);
  if (hasDlo === hasDmo) {
    throw new SfError(
      messages.getMessage('error.configInvalid', [
        configPath,
        "each permissions entry must contain exactly one of 'dlo' or 'dmo'",
      ]),
      'InvalidConfig'
    );
  }
  return hasDlo ? { dlo: value.dlo as string[] } : { dmo: value.dmo as string[] };
}

function validateDataTransformConfig(parsed: unknown, configPath: string): DataTransformConfig {
  if (!isRecord(parsed)) {
    throw new SfError(
      messages.getMessage('error.configInvalid', [configPath, 'expected a JSON object']),
      'InvalidConfig'
    );
  }

  const missing = (['entryPoint', 'sdkVersion', 'dataspace', 'permissions'] as const).filter(
    (key) => parsed[key] === undefined
  );
  if (missing.length > 0) {
    throw new SfError(
      messages.getMessage('error.configMissingFields', [configPath, missing.join(', ')]),
      'InvalidConfig'
    );
  }

  const permissions = parsed.permissions;
  if (!isRecord(permissions) || permissions.read === undefined || permissions.write === undefined) {
    throw new SfError(
      messages.getMessage('error.configInvalid', [configPath, "permissions must define both 'read' and 'write'"]),
      'InvalidConfig'
    );
  }

  const read = parsePermissionSide(permissions.read, configPath);
  const write = parsePermissionSide(permissions.write, configPath);

  // Mirror of Permissions._no_mixed_layers: read/write must both be DLO or both DMO.
  const readIsDlo = read.dlo !== undefined;
  const writeIsDlo = write.dlo !== undefined;
  if (readIsDlo !== writeIsDlo) {
    throw new SfError(
      messages.getMessage('error.configInvalid', [
        configPath,
        'permissions.read and permissions.write must both reference DLOs or both reference DMOs',
      ]),
      'InvalidConfig'
    );
  }

  return {
    entryPoint: String(parsed.entryPoint),
    sdkVersion: String(parsed.sdkVersion),
    dataspace: String(parsed.dataspace),
    permissions: { read, write },
    dataObjects: parsed.dataObjects as DataObject[] | undefined,
    ...parseStreamingSource(parsed.streamingSource, read, configPath),
  };
}

/** Mirror of `StreamingSource` in `datacustomcode/deploy.py`: optional, but when present needs string `type`/`name`. */
function parseStreamingSource(
  value: unknown,
  read: Permission,
  configPath: string
): { streamingSource?: StreamingSource } {
  if (value === undefined || value === null) return {};
  if (!isRecord(value) || typeof value.type !== 'string' || typeof value.name !== 'string') {
    throw new SfError(
      messages.getMessage('error.configInvalid', [
        configPath,
        "streamingSource must be an object with string 'type' and 'name'",
      ]),
      'InvalidConfig'
    );
  }
  // Stricter than the SDK: init leaves the name empty, and deploying that creates a
  // STREAMING transform with no input source.
  if (value.name.trim().length === 0) {
    throw new SfError(
      messages.getMessage('error.streamingSourceNameEmpty', [configPath]),
      'StreamingSourceNameEmpty',
      messages.getMessages('actions.streamingSourceNameEmpty')
    );
  }
  // Also stricter than the SDK: the backend only extracts from a streaming source listed in
  // permissions.read, so catch a hand-edited (or never-scanned) source before creating anything.
  // Scan writes the type as the read layer and the name as the only read permission.
  const type = value.type.toLowerCase();
  if (type !== 'dlo' && type !== 'dmo') {
    throw new SfError(
      messages.getMessage('error.streamingSourceTypeInvalid', [configPath, value.type]),
      'StreamingSourceTypeInvalid',
      messages.getMessages('actions.streamingSourceNotInReadPermissions')
    );
  }
  // Case-insensitive, matching the backend's equalsIgnoreCase check.
  const sourceName = value.name.toLowerCase();
  if (!read[type]?.some((name) => name.toLowerCase() === sourceName)) {
    throw new SfError(
      messages.getMessage('error.streamingSourceNotInReadPermissions', [
        value.name,
        configPath,
        `permissions.read.${type}`,
      ]),
      'StreamingSourceNotInReadPermissions',
      messages.getMessages('actions.streamingSourceNotInReadPermissions')
    );
  }
  return { streamingSource: { type: value.type, name: value.name } };
}

function validateFunctionConfig(parsed: unknown, configPath: string): FunctionConfig {
  if (!isRecord(parsed) || typeof parsed.entryPoint !== 'string') {
    throw new SfError(messages.getMessage('error.configMissingFields', [configPath, 'entryPoint']), 'InvalidConfig');
  }
  return { entryPoint: parsed.entryPoint };
}

/**
 * Mirror of `get_config`: read `<packageDir>/config.json`, then validate against
 * the shape implied by the package type. Surfaces friendly, actionable errors
 * for missing file / bad JSON / missing fields.
 */
export async function getConfig(
  packageDir: string,
  packageType: CodeType
): Promise<DataTransformConfig | FunctionConfig> {
  const configPath = path.join(packageDir, CONFIG_FILE);
  let raw: string;
  try {
    raw = await fs.readFile(configPath, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new SfError(
        messages.getMessage('error.configNotFound', [configPath]),
        'ConfigNotFound',
        // getMessages consumes tokens sequentially across the action lines, so pass the
        // package type once per '%s' (one in each of the two lines).
        messages.getMessages('actions.configNotFound', [packageType, packageType])
      );
    }
    throw err;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new SfError(messages.getMessage('error.configInvalidJson', [configPath]), 'InvalidConfig');
  }

  return packageType === 'script'
    ? validateDataTransformConfig(parsed, configPath)
    : validateFunctionConfig(parsed, configPath);
}

function extractStatusCode(err: unknown): number | undefined {
  const e = err as { statusCode?: number; status?: number; errorCode?: string; name?: string };
  if (typeof e?.statusCode === 'number') return e.statusCode;
  if (typeof e?.status === 'number') return e.status;
  const fromCode = /\b(\d{3})\b/.exec(`${e?.errorCode ?? ''} ${e?.name ?? ''}`);
  return fromCode ? Number(fromCode[1]) : undefined;
}

/**
 * Detect the 409 conflict `create_deployment` maps to a friendly "name exists"
 * error. jsforce's thrown error shape varies for non-standard endpoints, so we
 * check status code, error code, and message defensively; an unrecognized
 * conflict simply surfaces as the raw error (still a failure, never a silent
 * success).
 */
function isConflictError(err: unknown): boolean {
  if (extractStatusCode(err) === 409) return true;
  const e = err as { errorCode?: string; name?: string; message?: string };
  if (typeof e?.errorCode === 'string' && /409|DUPLICATE|CONFLICT|EXIST/i.test(e.errorCode)) return true;
  if (typeof e?.name === 'string' && /409|conflict/i.test(e.name)) return true;
  return typeof e?.message === 'string' && /\b409\b|already exists|duplicate/i.test(e.message);
}

/**
 * Unescape the presigned upload URL, which Data Cloud returns HTML-escaped
 * (e.g. `&amp;` between query params). Delegates to `entities.decodeHTML`, which
 * covers the full entity set and — unlike a hand-rolled decoder — never throws
 * on malformed numeric references, matching Python's `html.unescape`.
 */
export function htmlUnescape(input: string): string {
  return decodeHTML(input);
}

/**
 * PUT the built zip to the presigned URL. Mirrors `upload_zip`: no auth header,
 * `Content-Type: application/zip`, and the URL is HTML-unescaped first.
 */
async function defaultUploadZip(fileUploadUrl: string, zipPath: string): Promise<void> {
  const url = new URL(htmlUnescape(fileUploadUrl));
  // Presigned upload URLs are always HTTPS; refuse to PUT the package (customer
  // code) over plaintext if a non-HTTPS URL is ever returned.
  if (url.protocol !== 'https:') {
    throw new SfError(messages.getMessage('error.insecureUploadUrl', [url.protocol]), 'InsecureUploadUrl');
  }
  const size = statSync(zipPath).size;

  await new Promise<void>((resolve, reject) => {
    const req = httpsRequest(
      url,
      { method: 'PUT', headers: { 'Content-Type': 'application/zip', 'Content-Length': size } },
      (res) => {
        const status = res.statusCode ?? 0;
        let responseBody = '';
        res.setEncoding('utf8');
        res.on('data', (chunk: string) => {
          responseBody += chunk;
        });
        res.on('end', () => {
          if (status >= 200 && status < 300) {
            resolve();
          } else {
            reject(
              new SfError(
                messages.getMessage('error.uploadFailed', [String(status), responseBody.slice(0, 500)]),
                'UploadFailed'
              )
            );
          }
        });
      }
    );
    req.on('error', reject);
    const source = createReadStream(zipPath);
    source.on('error', reject);
    source.pipe(req);
  });
}

async function requestJson<T>(
  connection: Connection,
  method: 'GET' | 'POST' | 'PATCH',
  urlPath: string,
  body?: unknown
): Promise<T> {
  return connection.request<T>({
    method,
    url: `/${urlPath}`,
    ...(body !== undefined ? { body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' } } : {}),
  });
}

/**
 * The create/update fields shared by POST and PATCH. Optional fields are only
 * sent when set, so an update leaves anything the user didn't pass unchanged.
 */
function deploymentFields(metadata: CodeExtensionMetadata): Record<string, unknown> {
  const body: Record<string, unknown> = {};
  if (metadata.description !== undefined) body.description = metadata.description;
  if (metadata.version !== undefined) body.version = metadata.version;
  if (metadata.computeType !== undefined) body.computeType = metadata.computeType;
  if (metadata.functionInvokeOptions && metadata.functionInvokeOptions.length > 0) {
    body.functionInvokeOptions = metadata.functionInvokeOptions;
  }
  if (hasInvokeOptions(metadata)) {
    body.invokeOptions = metadata.invokeOptions;
  }
  return body;
}

function hasInvokeOptions(metadata: CodeExtensionMetadata): boolean {
  return metadata.invokeOptions !== undefined && metadata.invokeOptions.length > 0;
}

function requireUploadUrl(response: CreateDeploymentResponse | undefined): CreateDeploymentResponse {
  if (!response?.fileUploadUrl) {
    throw new SfError(messages.getMessage('error.emptyDeploymentResponse'), 'EmptyResponse');
  }
  return response;
}

function codeExtensionNotFound(name: string): SfError {
  return new SfError(
    messages.getMessage('error.codeExtensionNotFound', [name]),
    'CodeExtensionNotFound',
    messages.getMessages('actions.codeExtensionNotFound')
  );
}

function defaultCreateDeployment(connection: Connection): NativeDeployDeps['createDeployment'] {
  return async (metadata: CodeExtensionMetadata): Promise<CreateDeploymentResponse> => {
    const body: Record<string, unknown> = {
      label: metadata.name,
      name: metadata.name,
      codeType: metadata.codeType,
      ...deploymentFields(metadata),
    };

    let response: CreateDeploymentResponse;
    try {
      response = await requestJson<CreateDeploymentResponse>(
        connection,
        'POST',
        hasInvokeOptions(metadata) ? DATA_CUSTOM_CODE_INVOKE_OPTIONS_PATH : DATA_CUSTOM_CODE_PATH,
        body
      );
    } catch (err) {
      if (isConflictError(err)) {
        throw new SfError(
          messages.getMessage('error.deploymentExists', [metadata.name]),
          'DeploymentExists',
          messages.getMessages('actions.deploymentExists', [metadata.codeType])
        );
      }
      throw err;
    }

    return requireUploadUrl(response);
  };
}

function defaultUpdateDeployment(connection: Connection): NativeDeployDeps['updateDeployment'] {
  return async (metadata: CodeExtensionMetadata): Promise<CreateDeploymentResponse> => {
    // `displayFileName` is what makes Core issue a fresh presigned URL for the new package.
    const body: Record<string, unknown> = {
      ...deploymentFields(metadata),
      displayFileName: ZIP_FILE_NAME,
      forceConfirmApply: true,
    };

    let response: CreateDeploymentResponse;
    try {
      response = await requestJson<CreateDeploymentResponse>(
        connection,
        'PATCH',
        `${DATA_CUSTOM_CODE_VERSIONING_PATH}/${encodeURIComponent(metadata.name)}`,
        body
      );
    } catch (err) {
      if (extractStatusCode(err) === 404) throw codeExtensionNotFound(metadata.name);
      throw err;
    }

    return requireUploadUrl(response);
  };
}

function defaultGetFeatureUsages(connection: Connection): NativeDeployDeps['getFeatureUsages'] {
  return async (name: string): Promise<FeatureUsage[]> => {
    let response: FeatureUsageCollection;
    try {
      response = await requestJson<FeatureUsageCollection>(
        connection,
        'GET',
        `${DATA_CUSTOM_CODE_VERSIONING_PATH}/${encodeURIComponent(name)}/feature-usages`
      );
    } catch (err) {
      if (extractStatusCode(err) === 404) throw codeExtensionNotFound(name);
      throw err;
    }
    return response?.featureUsages ?? [];
  };
}

function defaultGetDeploymentStatus(connection: Connection): NativeDeployDeps['getDeploymentStatus'] {
  return async (name: string): Promise<string> => {
    const response = await requestJson<{ deploymentStatus: string }>(
      connection,
      'GET',
      `${DATA_CUSTOM_CODE_PATH}/${encodeURIComponent(name)}`
    );
    return response.deploymentStatus;
  };
}

function defaultCreateDataTransform(connection: Connection): NativeDeployDeps['createDataTransform'] {
  return async (body: unknown): Promise<unknown> =>
    requestJson<unknown>(connection, 'POST', DATA_TRANSFORMS_PATH, body);
}

function buildDefaultDeps(connection: Connection, overrides: Partial<NativeDeployDeps>): NativeDeployDeps {
  return {
    createDeployment: overrides.createDeployment ?? defaultCreateDeployment(connection),
    updateDeployment: overrides.updateDeployment ?? defaultUpdateDeployment(connection),
    getFeatureUsages: overrides.getFeatureUsages ?? defaultGetFeatureUsages(connection),
    getDeploymentStatus: overrides.getDeploymentStatus ?? defaultGetDeploymentStatus(connection),
    createDataTransform: overrides.createDataTransform ?? defaultCreateDataTransform(connection),
    uploadZip: overrides.uploadZip ?? defaultUploadZip,
    zip: overrides.zip ?? zipWithSfError,
    sleep: overrides.sleep ?? ((ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))),
    now: overrides.now ?? ((): number => Date.now()),
  };
}

function isTerminalFailureStatus(status: string): boolean {
  return TERMINAL_FAILURE_STATUSES.has(status.toLowerCase());
}

/**
 * Mirror of `wait_for_deployment`: poll status once a second, honoring the 3000s
 * timeout (checked after each fetch, as in Python). Resolves with the status
 * once it reaches "Deployed"; fast-fails on a known-terminal failure status.
 */
export async function waitForDeployment(
  name: string,
  deps: Pick<NativeDeployDeps, 'getDeploymentStatus' | 'sleep' | 'now'>,
  onStatus?: (status: string) => void
): Promise<string> {
  const start = deps.now();
  for (;;) {
    // eslint-disable-next-line no-await-in-loop
    const status = await deps.getDeploymentStatus(name);
    if (deps.now() - start > WAIT_FOR_DEPLOYMENT_TIMEOUT_MS) {
      throw new SfError(messages.getMessage('error.deploymentTimedOut'), 'DeploymentTimedOut');
    }
    onStatus?.(status);
    if (status === 'Deployed') return status;
    if (isTerminalFailureStatus(status)) {
      throw new SfError(messages.getMessage('error.deploymentFailedStatus', [status]), 'DeploymentFailed');
    }
    // eslint-disable-next-line no-await-in-loop
    await deps.sleep(POLL_INTERVAL_MS);
  }
}

/** How often a "still waiting" line is printed while the status doesn't change. */
export const STILL_WAITING_INTERVAL_MS = 30 * 1000;

function formatElapsed(ms: number): string {
  const totalSeconds = Math.floor(ms / 1000);
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return minutes > 0 ? `${minutes}m ${seconds}s` : `${seconds}s`;
}

/**
 * Build the `onStatus` callback for `waitForDeployment`. Polling happens every
 * second, so print the status only when it changes, plus a periodic
 * "still waiting" line with the elapsed time.
 */
export function createStatusReporter(log: (message: string) => void, now: () => number): (status: string) => void {
  const start = now();
  let lastStatus: string | undefined;
  let lastLogAt = start;
  return (status: string): void => {
    const current = now();
    if (status !== lastStatus) {
      lastStatus = status;
      lastLogAt = current;
      log(messages.getMessage('info.deploymentStatusPolled', [status]));
    } else if (current - lastLogAt >= STILL_WAITING_INTERVAL_MS) {
      lastLogAt = current;
      log(messages.getMessage('info.deploymentStillWaiting', [status, formatElapsed(current - start)]));
    }
  };
}

/** `fileIsStreaming`, treating a missing entrypoint as not streaming (the zip step reports it). */
async function entrypointIsStreaming(entrypointPath: string): Promise<boolean> {
  try {
    return await fileIsStreaming(entrypointPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw err;
  }
}

type PrepareOptions = {
  name: string;
  version?: string;
  description?: string;
  cpuSize?: string;
  packageDir: string;
};

type PreparedDeployment = {
  metadata: CodeExtensionMetadata;
  packageType: CodeType;
  config: DataTransformConfig | FunctionConfig;
};

/**
 * Everything that runs before the first API call: validate the compute size,
 * detect the package type, build the metadata, infer function features, and
 * validate config.json, so a bad package fails without touching the org.
 * `cpuSize` is optional for updates; when unset it is neither validated nor sent.
 */
async function prepareDeployment(
  opts: PrepareOptions,
  log: (message: string) => void,
  warn: (message: string) => void
): Promise<PreparedDeployment> {
  const computeType = opts.cpuSize;
  if (computeType !== undefined) {
    if (!(COMPUTE_TYPES as readonly string[]).includes(computeType)) {
      throw new SfError(
        messages.getMessage('error.invalidCpuSize', [computeType, COMPUTE_TYPES.join(', ')]),
        'InvalidCpuSize'
      );
    }
    log(messages.getMessage('info.cpuSize', [computeType]));
  }

  const baseDir = findBaseDirectory(opts.packageDir);
  const packageType = await getPackageType(baseDir);

  const metadata = buildMetadata(
    {
      name: opts.name,
      version: opts.version,
      description: opts.description,
      computeType,
      codeType: packageType,
    },
    log
  );

  const functionFeature =
    packageType === 'function'
      ? await applyFunctionFeature(metadata, path.join(opts.packageDir, ENTRYPOINT_FILE))
      : undefined;

  // Validate config.json up front so a bad package fails before any API call.
  const config = await getConfig(opts.packageDir, packageType);

  // Mirror of `deploy_full`: a config with `streamingSource` deploys as a streaming transform.
  const streamingSource = packageType === 'script' ? (config as DataTransformConfig).streamingSource : undefined;
  if (streamingSource && !metadata.invokeOptions) {
    metadata.invokeOptions = [SCRIPT_USE_IN_FEATURE_STREAMING];
  }
  // Not in `deploy_full`: a delta-API entrypoint with a stale or hand-edited config (no
  // streamingSource) would otherwise go out as BATCH and only break at runtime. Warn
  // rather than fail, since a batch run can legitimately skip the delta branch.
  if (packageType === 'script' && !streamingSource) {
    const entryPoint = (config as DataTransformConfig).entryPoint || ENTRYPOINT_FILE;
    if (await entrypointIsStreaming(path.join(opts.packageDir, entryPoint))) {
      warn(messages.getMessage('warning.streamingEntrypointBatchConfig', [entryPoint]));
    }
  }

  if (functionFeature) {
    log(
      messages.getMessage('info.deploymentType', [
        functionFeature,
        messages.getMessage('info.deploymentTypeReason.function'),
      ])
    );
  } else if (streamingSource) {
    log(
      messages.getMessage('info.deploymentType', [
        SCRIPT_USE_IN_FEATURE_STREAMING,
        messages.getMessage('info.deploymentTypeReason.streaming', [streamingSource.type, streamingSource.name]),
      ])
    );
  } else {
    log(
      messages.getMessage('info.deploymentType', [
        SCRIPT_USE_IN_FEATURE_BATCH,
        messages.getMessage('info.deploymentTypeReason.batch'),
      ])
    );
  }

  return { metadata, packageType, config };
}

/**
 * The shared tail of create and update: zip the package, upload it to the
 * presigned URL Core returned, and wait for "Deployed".
 */
async function uploadAndWait(
  prepared: PreparedDeployment,
  deployment: CreateDeploymentResponse,
  opts: { packageDir: string; network?: string },
  deps: NativeDeployDeps,
  log: (message: string) => void
): Promise<NativeDeployResult> {
  log(messages.getMessage('info.zippingPackage'));
  await deps.zip(opts.packageDir, opts.network ?? DEFAULT_NETWORK, log);

  log(messages.getMessage('info.uploadingPackage'));
  await deps.uploadZip(deployment.fileUploadUrl, path.resolve(ZIP_FILE_NAME));

  log(messages.getMessage('info.waitingForDeployment'));
  const status = await waitForDeployment(prepared.metadata.name, deps, createStatusReporter(log, deps.now));

  return {
    success: true,
    codeType: prepared.packageType,
    name: prepared.metadata.name,
    version: deployment.version,
    status,
  };
}

/**
 * Look up the deployments that use the code extension and gate the update on
 * them, before anything is written: Search Indexes block the update outright;
 * any other usage needs `confirm` to approve it.
 */
async function confirmFeatureUsages(
  name: string,
  deps: Pick<NativeDeployDeps, 'getFeatureUsages'>,
  confirm: (usages: FeatureUsage[]) => Promise<boolean>,
  log: (message: string) => void
): Promise<FeatureUsage[]> {
  log(messages.getMessage('info.checkingFeatureUsages', [name]));
  const usages = await deps.getFeatureUsages(name);
  if (usages.length === 0) return usages;

  const searchIndexes = usages.filter((usage) => usage.featureType === 'SearchIndex');
  if (searchIndexes.length > 0) {
    throw new SfError(
      messages.getMessage('error.searchIndexBlocksUpdate', [name, searchIndexes.map(describeUsage).join(', ')]),
      'SearchIndexBlocksUpdate',
      messages.getMessages('actions.searchIndexBlocksUpdate')
    );
  }

  if (!(await confirm(usages))) {
    throw new SfError(messages.getMessage('error.updateCancelled', [name]), 'UpdateCancelled');
  }
  return usages;
}

function describeUsage(usage: FeatureUsage): string {
  return usage.label && usage.label !== usage.name ? `${usage.label} (${usage.name})` : usage.name;
}

/**
 * Native TypeScript port of `deploy_full` + the `deploy` command in
 * `datacustomcode/cli.py`. Preserves the original ordering: validate config
 * first, create the deployment, build+upload the zip, wait for "Deployed", then
 * (scripts only) create the data transform.
 *
 * Exposed as a static method so command-level tests can stub the deploy step
 * without performing real Data Cloud REST calls or uploads.
 */
export class NativeDeployer {
  /** Create the code extension and deploy its first version, without the data transform. */
  public static async deployCode(
    opts: NativeDeployOptions,
    overrides: Partial<NativeDeployDeps> = {}
  ): Promise<NativeDeployResult> {
    return (await this.createAndUpload(opts, overrides)).result;
  }

  public static async deploy(
    opts: NativeDeployOptions,
    overrides: Partial<NativeDeployDeps> = {}
  ): Promise<NativeDeployResult> {
    const log = opts.log ?? ((): void => {});
    const { result, prepared, deps } = await this.createAndUpload(opts, overrides);

    if (prepared.packageType === 'script') {
      log(messages.getMessage('info.creatingDataTransform'));
      await deps.createDataTransform(buildDataTransformBody(result.name, prepared.config as DataTransformConfig));
    }

    return result;
  }

  /**
   * Upload a new version of an existing code extension. Validates the package
   * the same way as deploy, gates on the deployments that use the extension,
   * then PATCHes it and uploads the new package. Existing data transforms
   * reference the extension by name, so none are created.
   */
  public static async update(
    opts: NativeUpdateOptions,
    overrides: Partial<NativeDeployDeps> = {}
  ): Promise<NativeUpdateResult> {
    const log = opts.log ?? ((): void => {});
    const prepared = await prepareDeployment(opts, log, opts.warn ?? log);
    const deps = buildDefaultDeps(opts.connection, overrides);

    const impactedDeployments = await confirmFeatureUsages(prepared.metadata.name, deps, opts.confirmUpdate, log);

    log(messages.getMessage('info.updatingDeployment', [prepared.metadata.name]));
    const deployment = await deps.updateDeployment(prepared.metadata);

    const result = await uploadAndWait(prepared, deployment, opts, deps, log);
    return { ...result, impactedDeployments };
  }

  private static async createAndUpload(
    opts: NativeDeployOptions,
    overrides: Partial<NativeDeployDeps>
  ): Promise<{ result: NativeDeployResult; prepared: PreparedDeployment; deps: NativeDeployDeps }> {
    const log = opts.log ?? ((): void => {});
    const prepared = await prepareDeployment(opts, log, opts.warn ?? log);
    const deps = buildDefaultDeps(opts.connection, overrides);

    log(messages.getMessage('info.creatingDeployment', [prepared.metadata.name]));
    const deployment = await deps.createDeployment(prepared.metadata);

    const result = await uploadAndWait(prepared, deployment, opts, deps, log);
    return { result, prepared, deps };
  }
}
