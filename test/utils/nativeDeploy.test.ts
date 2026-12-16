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
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect } from 'chai';
import { type Connection, SfError } from '@salesforce/core';
import {
  sanitizeApiName,
  buildMetadata,
  inspectFunctionTypesStatic,
  inferUseInFeature,
  describeSupportedSignatures,
  buildDataTransformBody,
  getConfig,
  waitForDeployment,
  createStatusReporter,
  STILL_WAITING_INTERVAL_MS,
  htmlUnescape,
  NativeDeployer,
  type CodeExtensionMetadata,
  type DataTransformConfig,
  type NativeDeployDeps,
  type FeatureUsage,
} from '../../src/utils/nativeDeploy.js';

const CHUNKING_ENTRYPOINT = [
  'from datacustomcode.function import Runtime',
  'from my.models import SearchIndexChunkingV1Request, SearchIndexChunkingV1Response',
  '',
  'def function(request: SearchIndexChunkingV1Request, runtime: Runtime) -> SearchIndexChunkingV1Response:',
  '    return SearchIndexChunkingV1Response()',
  '',
].join('\n');

// Mirrors the SDK's agentforce_scorer template signature (split across lines).
const SCORER_ENTRYPOINT = [
  'from datacustomcode.function import Runtime',
  'from datacustomcode.function.feature_types.agentforce_scorer import (',
  '    AgentforceScorerV1Request,',
  '    AgentforceScorerV1Response,',
  ')',
  '',
  'def function(',
  '    request: AgentforceScorerV1Request, runtime: Runtime',
  ') -> AgentforceScorerV1Response:',
  '    return AgentforceScorerV1Response(outputs=[])',
  '',
].join('\n');

const CHUNKING_SIGNATURE =
  'SearchIndexChunkingV1Request/SearchIndexChunkingV1Response for use_in_feature: SearchIndexChunking';
const SCORER_SIGNATURE = 'AgentforceScorerV1Request/AgentforceScorerV1Response for use_in_feature: AgentforceScorer';

const SCRIPT_DLO_CONFIG = {
  entryPoint: 'entrypoint.py',
  sdkVersion: '1.0.0',
  dataspace: 'my_space',
  permissions: { read: { dlo: ['Account__dll'] }, write: { dlo: ['Result__dll'] } },
};

const SCRIPT_STREAMING_CONFIG = {
  ...SCRIPT_DLO_CONFIG,
  streamingSource: { type: 'dlo', name: 'Account__dll' },
};

/** Await a promise expected to reject and return the error for assertions. */
async function expectReject(promise: Promise<unknown>): Promise<SfError> {
  try {
    await promise;
  } catch (err) {
    return err as SfError;
  }
  throw new Error('Expected promise to reject, but it resolved');
}

type PackageOptions = {
  packageType: 'script' | 'function';
  config: Record<string, unknown>;
  entrypoint?: string;
};

/** Create a `<dir>/payload` package with the SDK config + config.json the deploy path reads. */
async function makePackage(opts: PackageOptions): Promise<{ dir: string; packageDir: string }> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'nativedeploy-'));
  await fs.mkdir(path.join(dir, '.datacustomcode_proj'), { recursive: true });
  await fs.writeFile(
    path.join(dir, '.datacustomcode_proj', 'sdk_config.json'),
    JSON.stringify({ type: opts.packageType })
  );
  const packageDir = path.join(dir, 'payload');
  await fs.mkdir(packageDir, { recursive: true });
  await fs.writeFile(path.join(packageDir, 'config.json'), JSON.stringify(opts.config));
  await fs.writeFile(path.join(packageDir, 'entrypoint.py'), opts.entrypoint ?? 'pass\n');
  return { dir, packageDir };
}

describe('nativeDeploy.sanitizeApiName', () => {
  it('replaces spaces and hyphens with underscores', () => {
    expect(sanitizeApiName('my package-name')).to.equal('my_package_name');
  });

  it('drops invalid characters, collapses underscores, and strips edges', () => {
    expect(sanitizeApiName('__my..pkg!!__name__')).to.equal('mypkg_name');
  });

  it('collapses runs created by adjacent spaces/hyphens', () => {
    expect(sanitizeApiName('a - b')).to.equal('a_b');
  });
});

describe('nativeDeploy.buildMetadata', () => {
  it('keeps a valid name and carries fields through', () => {
    const logs: string[] = [];
    const meta = buildMetadata(
      { name: 'valid_name', version: '1.0.0', description: 'd', computeType: 'Standard_2XL', codeType: 'script' },
      (m) => logs.push(m)
    );
    expect(meta).to.deep.equal({
      name: 'valid_name',
      version: '1.0.0',
      description: 'd',
      computeType: 'Standard_2XL',
      codeType: 'script',
    });
    expect(logs).to.have.length(0);
  });

  it('logs when the name is sanitized', () => {
    const logs: string[] = [];
    const meta = buildMetadata(
      { name: 'my package', version: '1', description: 'd', computeType: 'Standard_2XL', codeType: 'script' },
      (m) => logs.push(m)
    );
    expect(meta.name).to.equal('my_package');
    expect(logs.some((m) => m.includes('sanitized'))).to.equal(true);
  });

  it('throws when the name sanitizes to empty', () => {
    expect(() =>
      buildMetadata({ name: '!!!', version: '1', description: 'd', computeType: 'Standard_2XL', codeType: 'script' })
    ).to.throw(SfError, /invalid/i);
  });

  it('throws when the sanitized name does not begin with a letter', () => {
    expect(() =>
      buildMetadata({ name: '123abc', version: '1', description: 'd', computeType: 'Standard_2XL', codeType: 'script' })
    ).to.throw(SfError, /must begin with a letter/i);
  });
});

describe('nativeDeploy.inspectFunctionTypesStatic', () => {
  it('extracts request and response type names from a chunking signature', () => {
    const { requestTypeName, responseTypeName } = inspectFunctionTypesStatic(CHUNKING_ENTRYPOINT);
    expect(requestTypeName).to.equal('SearchIndexChunkingV1Request');
    expect(responseTypeName).to.equal('SearchIndexChunkingV1Response');
  });

  it('reduces module-qualified and subscripted annotations to a base name (like the AST)', () => {
    const src = [
      'def function(request: models.SearchIndexChunkingV1Request, rt) -> List[SearchIndexChunkingV1Response]:',
      '    pass',
    ].join('\n');
    const { requestTypeName, responseTypeName } = inspectFunctionTypesStatic(src);
    expect(requestTypeName).to.equal('SearchIndexChunkingV1Request');
    // Subscript returns the base (`List`), matching Python's _get_type_name_from_ast.
    expect(responseTypeName).to.equal('List');
  });

  it('handles a signature split across multiple lines', () => {
    const src = [
      'def function(',
      '    request: SearchIndexChunkingV1Request,',
      '    runtime: Runtime,',
      ') -> SearchIndexChunkingV1Response:',
      '    pass',
    ].join('\n');
    const { requestTypeName, responseTypeName } = inspectFunctionTypesStatic(src);
    expect(requestTypeName).to.equal('SearchIndexChunkingV1Request');
    expect(responseTypeName).to.equal('SearchIndexChunkingV1Response');
  });

  it('returns empty when there is no function definition', () => {
    expect(inspectFunctionTypesStatic('x = 1\n')).to.deep.equal({});
  });

  it('extracts request and response type names from the AgentforceScorer template signature', () => {
    expect(inspectFunctionTypesStatic(SCORER_ENTRYPOINT)).to.deep.equal({
      requestTypeName: 'AgentforceScorerV1Request',
      responseTypeName: 'AgentforceScorerV1Response',
    });
  });
});

describe('nativeDeploy.describeSupportedSignatures', () => {
  it('lists every supported pair when no detected type is known', () => {
    expect(describeSupportedSignatures({ requestTypeName: 'Foo', responseTypeName: 'Bar' })).to.equal(
      `${CHUNKING_SIGNATURE} or ${SCORER_SIGNATURE}`
    );
    expect(describeSupportedSignatures({})).to.equal(`${CHUNKING_SIGNATURE} or ${SCORER_SIGNATURE}`);
  });

  it('lists only the feature whose request or response type was detected', () => {
    expect(
      describeSupportedSignatures({ requestTypeName: 'AgentforceScorerV1Request', responseTypeName: 'dict' })
    ).to.equal(SCORER_SIGNATURE);
    expect(
      describeSupportedSignatures({ requestTypeName: 'Foo', responseTypeName: 'SearchIndexChunkingV1Response' })
    ).to.equal(CHUNKING_SIGNATURE);
  });

  it('lists every pair when the detected types point at different features', () => {
    expect(
      describeSupportedSignatures({
        requestTypeName: 'SearchIndexChunkingV1Request',
        responseTypeName: 'AgentforceScorerV1Response',
      })
    ).to.equal(`${CHUNKING_SIGNATURE} or ${SCORER_SIGNATURE}`);
  });
});

describe('nativeDeploy.inferUseInFeature', () => {
  it('returns the feature when request and response both map to it', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'infer-'));
    const entrypoint = path.join(dir, 'entrypoint.py');
    await fs.writeFile(entrypoint, CHUNKING_ENTRYPOINT);
    expect(await inferUseInFeature(entrypoint)).to.equal('SearchIndexChunking');
    await fs.rm(dir, { recursive: true, force: true });
  });

  it('returns AgentforceScorer for a scorer signature', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'infer-'));
    const entrypoint = path.join(dir, 'entrypoint.py');
    await fs.writeFile(entrypoint, SCORER_ENTRYPOINT);
    expect(await inferUseInFeature(entrypoint)).to.equal('AgentforceScorer');
    await fs.rm(dir, { recursive: true, force: true });
  });

  it('returns undefined when the request and response belong to different features', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'infer-'));
    const entrypoint = path.join(dir, 'entrypoint.py');
    await fs.writeFile(
      entrypoint,
      'def function(request: SearchIndexChunkingV1Request, rt) -> AgentforceScorerV1Response:\n    pass\n'
    );
    expect(await inferUseInFeature(entrypoint)).to.equal(undefined);
    await fs.rm(dir, { recursive: true, force: true });
  });

  it('returns undefined when the signature does not match a known type', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'infer-'));
    const entrypoint = path.join(dir, 'entrypoint.py');
    await fs.writeFile(entrypoint, 'def function(request: SomethingElse, rt) -> AnotherThing:\n    pass\n');
    expect(await inferUseInFeature(entrypoint)).to.equal(undefined);
    await fs.rm(dir, { recursive: true, force: true });
  });

  it('returns undefined when the file cannot be read', async () => {
    expect(await inferUseInFeature(path.join(os.tmpdir(), 'does-not-exist-xyz.py'))).to.equal(undefined);
  });
});

describe('nativeDeploy.buildDataTransformBody', () => {
  const codeName = 'my_script';
  it('builds nodes/sources/macro for a DLO transform without outputDataObjects', () => {
    const config: DataTransformConfig = {
      entryPoint: 'entrypoint.py',
      sdkVersion: '1.0.0',
      dataspace: 'my_space',
      permissions: { read: { dlo: ['Account__dll', 'Contact__dll'] }, write: { dlo: ['Result__dll'] } },
    };
    const body = buildDataTransformBody(codeName, config);

    /* eslint-disable camelcase -- asserting the snake_case Data Cloud manifest wire shape */
    expect(body).to.deep.equal({
      definition: {
        type: 'DCSQL',
        version: '56.0',
        manifest: {
          nodes: {
            node1: { relation_name: 'Result__dll', config: { materialized: 'table' }, compiled_code: '' },
          },
          sources: {
            source1: { relation_name: 'Account__dll' },
            source2: { relation_name: 'Contact__dll' },
          },
          macros: { 'macro.byoc': { arguments: [{ name: 'my_script', type: 'BYOC_SCRIPT' }] } },
        },
      },
      label: 'my_script',
      name: 'my_script',
      type: 'BATCH',
      dataSpaceName: 'my_space',
    });
    /* eslint-enable camelcase */
  });

  it('emits outputDataObjects (with keyQualifierField rename) for a DMO transform', () => {
    const config: DataTransformConfig = {
      entryPoint: 'entrypoint.py',
      sdkVersion: '1.0.0',
      dataspace: 'my_space',
      permissions: { read: { dmo: ['Src__dlm'] }, write: { dmo: ['Out__dlm'] } },
      dataObjects: [
        {
          name: 'Out__dlm',
          label: 'Out',
          type: 'Profile',
          category: 'Profile',
          fields: [
            { name: 'id', label: 'Id', dataType: 'Text', isPrimaryKey: true, keyQualifierFieldName: 'kq' },
            { name: 'val', label: 'Val', dataType: 'Number' },
          ],
        },
      ],
    };
    const body = buildDataTransformBody(codeName, config);
    const definition = body.definition as Record<string, unknown>;
    expect(definition.outputDataObjects).to.deep.equal([
      {
        category: 'Profile',
        label: 'Out',
        name: 'Out__dlm',
        type: 'Profile',
        fields: [
          { isPrimaryKey: true, label: 'Id', name: 'id', type: 'Text', keyQualifierField: 'kq' },
          { isPrimaryKey: false, label: 'Val', name: 'val', type: 'Number' },
        ],
      },
    ]);
  });

  it('emits outputDataObjects (with keyQualifierField rename) for a DLO transform', () => {
    const config: DataTransformConfig = {
      entryPoint: 'entrypoint.py',
      sdkVersion: '1.0.0',
      dataspace: 'my_space',
      permissions: { read: { dlo: ['Src__dll'] }, write: { dlo: ['Out__dll'] } },
      dataObjects: [
        {
          name: 'Out__dll',
          label: 'Out',
          type: 'Profile',
          category: 'Profile',
          fields: [
            { name: 'id', label: 'Id', dataType: 'Text', isPrimaryKey: true, keyQualifierFieldName: 'kq' },
            { name: 'val', label: 'Val', dataType: 'Number' },
          ],
        },
      ],
    };
    const body = buildDataTransformBody(codeName, config);
    const definition = body.definition as Record<string, unknown>;
    expect(definition.outputDataObjects).to.deep.equal([
      {
        category: 'Profile',
        label: 'Out',
        name: 'Out__dll',
        type: 'Profile',
        fields: [
          { isPrimaryKey: true, label: 'Id', name: 'id', type: 'Text', keyQualifierField: 'kq' },
          { isPrimaryKey: false, label: 'Val', name: 'val', type: 'Number' },
        ],
      },
    ]);
  });

  it('marks the transform STREAMING when the config declares a streamingSource', () => {
    const config: DataTransformConfig = {
      entryPoint: 'entrypoint.py',
      sdkVersion: '1.0.0',
      dataspace: 'my_space',
      permissions: { read: { dlo: ['Account__dll'] }, write: { dlo: ['Result__dll'] } },
      streamingSource: { type: 'dlo', name: 'Account__dll' },
    };
    expect(buildDataTransformBody(codeName, config).type).to.equal('STREAMING');
  });

  it('throws when a DMO transform is missing dataObjects', () => {
    const config: DataTransformConfig = {
      entryPoint: 'entrypoint.py',
      sdkVersion: '1.0.0',
      dataspace: 'my_space',
      permissions: { read: { dmo: ['Src__dlm'] }, write: { dmo: ['Out__dlm'] } },
    };
    expect(() => buildDataTransformBody(codeName, config)).to.throw(SfError, /dataObjects/);
  });
});

describe('nativeDeploy.getConfig', () => {
  it('parses a valid script (DataTransform) config', async () => {
    const { dir, packageDir } = await makePackage({ packageType: 'script', config: SCRIPT_DLO_CONFIG });
    const config = (await getConfig(packageDir, 'script')) as DataTransformConfig;
    expect(config.dataspace).to.equal('my_space');
    expect(config.permissions.read.dlo).to.deep.equal(['Account__dll']);
    await fs.rm(dir, { recursive: true, force: true });
  });

  it('parses the optional streamingSource', async () => {
    const { dir, packageDir } = await makePackage({ packageType: 'script', config: SCRIPT_STREAMING_CONFIG });
    const config = (await getConfig(packageDir, 'script')) as DataTransformConfig;
    expect(config.streamingSource).to.deep.equal({ type: 'dlo', name: 'Account__dll' });
    await fs.rm(dir, { recursive: true, force: true });
  });

  it('leaves streamingSource unset for a batch config', async () => {
    const { dir, packageDir } = await makePackage({ packageType: 'script', config: SCRIPT_DLO_CONFIG });
    const config = (await getConfig(packageDir, 'script')) as DataTransformConfig;
    expect(config).to.not.have.property('streamingSource');
    await fs.rm(dir, { recursive: true, force: true });
  });

  it('rejects a malformed streamingSource', async () => {
    const { dir, packageDir } = await makePackage({
      packageType: 'script',
      config: { ...SCRIPT_DLO_CONFIG, streamingSource: { type: 'dlo' } },
    });
    const err = await expectReject(getConfig(packageDir, 'script'));
    expect(err.name).to.equal('InvalidConfig');
    expect(err.message).to.match(/streamingSource/);
    await fs.rm(dir, { recursive: true, force: true });
  });

  for (const name of ['', '   ']) {
    it(`rejects a streamingSource with a blank name (${JSON.stringify(name)})`, async () => {
      const { dir, packageDir } = await makePackage({
        packageType: 'script',
        config: { ...SCRIPT_STREAMING_CONFIG, streamingSource: { type: 'dlo', name } },
      });
      const err = await expectReject(getConfig(packageDir, 'script'));
      expect(err.name).to.equal('StreamingSourceNameEmpty');
      expect(err.message).to.include('streamingSource.name');
      expect(err.actions?.join('\n')).to.include('scan');
      await fs.rm(dir, { recursive: true, force: true });
    });
  }

  it('accepts a streamingSource type case-insensitively', async () => {
    const { dir, packageDir } = await makePackage({
      packageType: 'script',
      config: { ...SCRIPT_STREAMING_CONFIG, streamingSource: { type: 'DLO', name: 'Account__dll' } },
    });
    const config = (await getConfig(packageDir, 'script')) as DataTransformConfig;
    expect(config.streamingSource).to.deep.equal({ type: 'DLO', name: 'Account__dll' });
    await fs.rm(dir, { recursive: true, force: true });
  });

  it('matches the streamingSource name against the read permissions case-insensitively', async () => {
    const { dir, packageDir } = await makePackage({
      packageType: 'script',
      config: {
        ...SCRIPT_STREAMING_CONFIG,
        streamingSource: { type: 'dlo', name: 'Account__dll' },
        permissions: { read: { dlo: ['account__dll'] }, write: { dlo: ['Result__dll'] } },
      },
    });
    const config = (await getConfig(packageDir, 'script')) as DataTransformConfig;
    expect(config.streamingSource).to.deep.equal({ type: 'dlo', name: 'Account__dll' });
    await fs.rm(dir, { recursive: true, force: true });
  });

  it('rejects a streamingSource with an unknown type', async () => {
    const { dir, packageDir } = await makePackage({
      packageType: 'script',
      config: { ...SCRIPT_STREAMING_CONFIG, streamingSource: { type: 'table', name: 'Account__dll' } },
    });
    const err = await expectReject(getConfig(packageDir, 'script'));
    expect(err.name).to.equal('StreamingSourceTypeInvalid');
    expect(err.message).to.include("'table'");
    expect(err.actions?.join('\n')).to.include('scan');
    await fs.rm(dir, { recursive: true, force: true });
  });

  const notInReadCases: Array<{ title: string; config: Record<string, unknown> }> = [
    {
      title: 'the read permissions are empty',
      config: {
        ...SCRIPT_STREAMING_CONFIG,
        permissions: { read: { dlo: [] }, write: { dlo: ['Result__dll'] } },
      },
    },
    {
      title: 'the name was edited after scan',
      config: { ...SCRIPT_STREAMING_CONFIG, streamingSource: { type: 'dlo', name: 'Contact__dll' } },
    },
    {
      title: 'the type does not match the read layer',
      config: { ...SCRIPT_STREAMING_CONFIG, streamingSource: { type: 'dmo', name: 'Account__dll' } },
    },
  ];
  for (const { title, config } of notInReadCases) {
    it(`rejects a streamingSource not in the read permissions when ${title}`, async () => {
      const { dir, packageDir } = await makePackage({ packageType: 'script', config });
      const err = await expectReject(getConfig(packageDir, 'script'));
      expect(err.name).to.equal('StreamingSourceNotInReadPermissions');
      expect(err.message).to.include('permissions.read.');
      expect(err.actions?.join('\n')).to.include('scan');
      await fs.rm(dir, { recursive: true, force: true });
    });
  }

  it('parses the optional dataObjects schema for a DLO write config', async () => {
    const { dir, packageDir } = await makePackage({
      packageType: 'script',
      config: {
        ...SCRIPT_DLO_CONFIG,
        dataObjects: [
          {
            name: 'Result__dll',
            label: 'Result',
            type: 'dataLakeObject',
            category: 'profile',
            fields: [
              { name: 'Id__c', label: 'Id', dataType: 'text', isPrimaryKey: true, keyQualifierFieldName: 'KQ_Id1__c' },
            ],
          },
        ],
      },
    });
    const config = (await getConfig(packageDir, 'script')) as DataTransformConfig;
    expect(config.dataObjects).to.have.lengthOf(1);
    const [obj] = config.dataObjects ?? [];
    expect(obj.name).to.equal('Result__dll');
    expect(obj.category).to.equal('profile');
    expect(obj.fields[0].dataType).to.equal('text');
    expect(obj.fields[0].keyQualifierFieldName).to.equal('KQ_Id1__c');
    await fs.rm(dir, { recursive: true, force: true });
  });

  it('parses a valid function config', async () => {
    const { dir, packageDir } = await makePackage({ packageType: 'function', config: { entryPoint: 'entrypoint.py' } });
    const config = await getConfig(packageDir, 'function');
    expect(config.entryPoint).to.equal('entrypoint.py');
    await fs.rm(dir, { recursive: true, force: true });
  });

  it('throws ConfigNotFound when config.json is missing', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'nocfg-'));
    const err = await expectReject(getConfig(dir, 'script'));
    expect(err.name).to.equal('ConfigNotFound');
    await fs.rm(dir, { recursive: true, force: true });
  });

  it('throws on invalid JSON', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'badjson-'));
    await fs.writeFile(path.join(dir, 'config.json'), '{ not json');
    const err = await expectReject(getConfig(dir, 'script'));
    expect(err.message).to.match(/not valid JSON/);
    await fs.rm(dir, { recursive: true, force: true });
  });

  it('reports missing required fields for a script config', async () => {
    const { dir, packageDir } = await makePackage({
      packageType: 'script',
      config: { entryPoint: 'entrypoint.py' },
    });
    const err = await expectReject(getConfig(packageDir, 'script'));
    expect(err.message).to.match(/missing required fields/);
    await fs.rm(dir, { recursive: true, force: true });
  });

  it('rejects mixed DLO/DMO layers', async () => {
    const { dir, packageDir } = await makePackage({
      packageType: 'script',
      config: {
        entryPoint: 'entrypoint.py',
        sdkVersion: '1.0.0',
        dataspace: 'my_space',
        permissions: { read: { dlo: ['A__dll'] }, write: { dmo: ['B__dlm'] } },
      },
    });
    const err = await expectReject(getConfig(packageDir, 'script'));
    expect(err.message).to.match(/both reference DLOs or both reference DMOs/);
    await fs.rm(dir, { recursive: true, force: true });
  });
});

describe('nativeDeploy.htmlUnescape', () => {
  it('decodes &amp; in a presigned URL exactly once', () => {
    expect(htmlUnescape('https://host/path?a=1&amp;b=2&amp;c=3')).to.equal('https://host/path?a=1&b=2&c=3');
  });

  it('decodes numeric and hex entities', () => {
    expect(htmlUnescape('a&#39;b&#x27;c')).to.equal("a'b'c");
    expect(htmlUnescape('&lt;tag&gt;')).to.equal('<tag>');
  });

  it('does not throw on an out-of-range numeric reference', () => {
    expect(() => htmlUnescape('x&#9999999999;y')).to.not.throw();
  });
});

describe('nativeDeploy.waitForDeployment', () => {
  function counterNow(values: number[]): () => number {
    let i = 0;
    return () => values[Math.min(i++, values.length - 1)];
  }

  it('resolves immediately when the status is already Deployed', async () => {
    let calls = 0;
    let sleeps = 0;
    const status = await waitForDeployment('pkg', {
      getDeploymentStatus: async () => {
        calls++;
        return 'Deployed';
      },
      sleep: async () => {
        sleeps++;
      },
      now: () => 0,
    });
    expect(status).to.equal('Deployed');
    expect(calls).to.equal(1);
    expect(sleeps).to.equal(0);
  });

  it('polls through intermediate statuses until Deployed', async () => {
    const statuses = ['InProgress', 'InProgress', 'Deployed'];
    let idx = 0;
    let sleeps = 0;
    const seen: string[] = [];
    const status = await waitForDeployment(
      'pkg',
      {
        getDeploymentStatus: async () => statuses[idx++],
        sleep: async () => {
          sleeps++;
        },
        now: () => 0,
      },
      (s) => seen.push(s)
    );
    expect(status).to.equal('Deployed');
    expect(sleeps).to.equal(2);
    expect(seen).to.deep.equal(['InProgress', 'InProgress', 'Deployed']);
  });

  it('throws when the timeout is exceeded', async () => {
    const err = await expectReject(
      waitForDeployment('pkg', {
        getDeploymentStatus: async () => 'InProgress',
        sleep: async () => {},
        // start=0, then a jump well past the 3000s window.
        now: counterNow([0, 3_000_001_000]),
      })
    );
    expect(err.name).to.equal('DeploymentTimedOut');
  });

  it('fast-fails on a terminal failure status', async () => {
    const err = await expectReject(
      waitForDeployment('pkg', {
        getDeploymentStatus: async () => 'Failed',
        sleep: async () => {},
        now: () => 0,
      })
    );
    expect(err.name).to.equal('DeploymentFailed');
  });
});

describe('nativeDeploy.createStatusReporter', () => {
  it('logs a status only when it changes', () => {
    const logs: string[] = [];
    const report = createStatusReporter(
      (m) => logs.push(m),
      () => 0
    );
    for (const s of ['Initializing', 'Initializing', 'Initializing', 'Extracting', 'Extracting', 'Deployed']) report(s);
    expect(logs).to.deep.equal([
      'Deployment status: Initializing',
      'Deployment status: Extracting',
      'Deployment status: Deployed',
    ]);
  });

  it('logs a periodic "still waiting" line with the elapsed time while the status is unchanged', () => {
    const logs: string[] = [];
    let t = 0;
    const report = createStatusReporter(
      (m) => logs.push(m),
      () => t
    );
    report('Initializing'); // t=0
    for (t = 1000; t < STILL_WAITING_INTERVAL_MS; t += 1000) report('Initializing');
    t = STILL_WAITING_INTERVAL_MS;
    report('Initializing');
    t = STILL_WAITING_INTERVAL_MS * 2 + 15_000;
    report('Initializing');
    expect(logs).to.deep.equal([
      'Deployment status: Initializing',
      'Still waiting (status: Initializing, 30s elapsed)...',
      'Still waiting (status: Initializing, 1m 15s elapsed)...',
    ]);
  });

  it('restarts the "still waiting" interval after a status change', () => {
    const logs: string[] = [];
    let t = 0;
    const report = createStatusReporter(
      (m) => logs.push(m),
      () => t
    );
    report('Initializing');
    t = 20_000;
    report('Extracting');
    t = 40_000; // only 20s since the last line
    report('Extracting');
    t = 50_000;
    report('Extracting');
    expect(logs).to.deep.equal([
      'Deployment status: Initializing',
      'Deployment status: Extracting',
      'Still waiting (status: Extracting, 50s elapsed)...',
    ]);
  });
});

describe('nativeDeploy.NativeDeployer.deploy', () => {
  const dummyConnection = {} as unknown as Connection;

  function recordingDeps(overrides: Partial<NativeDeployDeps> = {}): {
    deps: Partial<NativeDeployDeps>;
    order: string[];
    createdMetadata: CodeExtensionMetadata[];
    dataTransformBodies: unknown[];
  } {
    const order: string[] = [];
    const createdMetadata: CodeExtensionMetadata[] = [];
    const dataTransformBodies: unknown[] = [];
    const deps: Partial<NativeDeployDeps> = {
      createDeployment: async (metadata) => {
        order.push('createDeployment');
        createdMetadata.push(metadata);
        return { fileUploadUrl: 'https://upload.example/put?a=1&amp;b=2', version: '1' };
      },
      zip: async () => {
        order.push('zip');
        return { archivePath: 'deployment.zip', fileCount: 1, archiveSizeBytes: 10 };
      },
      uploadZip: async () => {
        order.push('uploadZip');
      },
      getDeploymentStatus: async () => {
        order.push('getDeploymentStatus');
        return 'Deployed';
      },
      createDataTransform: async (body) => {
        order.push('createDataTransform');
        dataTransformBodies.push(body);
        return {};
      },
      sleep: async () => {},
      now: () => 0,
      ...overrides,
    };
    return { deps, order, createdMetadata, dataTransformBodies };
  }

  it('deploys a script package end-to-end and creates the data transform', async () => {
    const { dir, packageDir } = await makePackage({ packageType: 'script', config: SCRIPT_DLO_CONFIG });
    const { deps, order, createdMetadata, dataTransformBodies } = recordingDeps();

    const result = await NativeDeployer.deploy(
      {
        name: 'my-script',
        version: '2.0.0',
        description: 'd',
        packageDir,
        cpuSize: 'Standard_2XL',
        connection: dummyConnection,
      },
      deps
    );

    expect(result).to.deep.equal({
      success: true,
      codeType: 'script',
      name: 'my_script',
      version: '1',
      status: 'Deployed',
    });
    // Order preserved: create -> zip -> upload -> poll -> data transform.
    expect(order).to.deep.equal(['createDeployment', 'zip', 'uploadZip', 'getDeploymentStatus', 'createDataTransform']);
    // The compute size is sent as the wire compute type unchanged.
    expect(createdMetadata[0].computeType).to.equal('Standard_2XL');
    expect(createdMetadata[0].codeType).to.equal('script');
    expect(createdMetadata[0].name).to.equal('my_script');
    expect(createdMetadata[0].functionInvokeOptions).to.equal(undefined);
    expect((dataTransformBodies[0] as Record<string, unknown>).dataSpaceName).to.equal('my_space');
    await fs.rm(dir, { recursive: true, force: true });
  });

  it('rejects a streaming script with no streamingSource.name before any API call', async () => {
    // The config exactly as `script init -u StreamingTransform` writes it.
    const { dir, packageDir } = await makePackage({
      packageType: 'script',
      config: { ...SCRIPT_STREAMING_CONFIG, streamingSource: { type: 'dlo', name: '' } },
    });
    const { deps, order } = recordingDeps();
    const err = await expectReject(
      NativeDeployer.deploy(
        {
          name: 'my-stream',
          version: '1.0.0',
          description: 'd',
          packageDir,
          cpuSize: 'Standard_2XL',
          connection: dummyConnection,
        },
        deps
      )
    );
    expect(err.name).to.equal('StreamingSourceNameEmpty');
    expect(order).to.deep.equal([]);
    await fs.rm(dir, { recursive: true, force: true });
  });

  it('rejects a streaming source missing from the read permissions before any API call', async () => {
    // A named source that was never scanned into permissions.read.
    const { dir, packageDir } = await makePackage({
      packageType: 'script',
      config: { ...SCRIPT_STREAMING_CONFIG, permissions: { read: { dlo: [] }, write: { dlo: ['Result__dll'] } } },
    });
    const { deps, order } = recordingDeps();
    const err = await expectReject(
      NativeDeployer.deploy(
        {
          name: 'my-stream',
          version: '1.0.0',
          description: 'd',
          packageDir,
          cpuSize: 'Standard_2XL',
          connection: dummyConnection,
        },
        deps
      )
    );
    expect(err.name).to.equal('StreamingSourceNotInReadPermissions');
    expect(order).to.deep.equal([]);
    await fs.rm(dir, { recursive: true, force: true });
  });

  it('deploys a streaming script with StreamingTransform invokeOptions and a STREAMING transform', async () => {
    const { dir, packageDir } = await makePackage({ packageType: 'script', config: SCRIPT_STREAMING_CONFIG });
    const { deps, createdMetadata, dataTransformBodies } = recordingDeps();

    await NativeDeployer.deploy(
      {
        name: 'my_stream',
        version: '1',
        description: 'd',
        packageDir,
        cpuSize: 'Standard_L',
        connection: dummyConnection,
      },
      deps
    );

    expect(createdMetadata[0].invokeOptions).to.deep.equal(['StreamingTransform']);
    expect((dataTransformBodies[0] as Record<string, unknown>).type).to.equal('STREAMING');
    await fs.rm(dir, { recursive: true, force: true });
  });

  it('does not set invokeOptions for a batch script', async () => {
    const { dir, packageDir } = await makePackage({ packageType: 'script', config: SCRIPT_DLO_CONFIG });
    const { deps, createdMetadata, dataTransformBodies } = recordingDeps();

    await NativeDeployer.deploy(
      {
        name: 'my_batch',
        version: '1',
        description: 'd',
        packageDir,
        cpuSize: 'Standard_L',
        connection: dummyConnection,
      },
      deps
    );

    expect(createdMetadata[0].invokeOptions).to.equal(undefined);
    expect((dataTransformBodies[0] as Record<string, unknown>).type).to.equal('BATCH');
    await fs.rm(dir, { recursive: true, force: true });
  });

  it('warns but still deploys BATCH when a delta-API entrypoint has no streamingSource', async () => {
    const { dir, packageDir } = await makePackage({
      packageType: 'script',
      config: SCRIPT_DLO_CONFIG,
      entrypoint: 'df = client.read_dlo_deltas()\nclient.write_dlo_deltas("Result__dll", df)\n',
    });
    const { deps, createdMetadata, dataTransformBodies } = recordingDeps();
    const warnings: string[] = [];

    await NativeDeployer.deploy(
      {
        name: 'my_batch',
        version: '1',
        description: 'd',
        packageDir,
        cpuSize: 'Standard_L',
        connection: dummyConnection,
        warn: (m) => warnings.push(m),
      },
      deps
    );

    expect(warnings).to.have.length(1);
    expect(warnings[0]).to.include('entrypoint.py').and.include('no streamingSource');
    expect(createdMetadata[0].invokeOptions).to.equal(undefined);
    expect((dataTransformBodies[0] as Record<string, unknown>).type).to.equal('BATCH');
    await fs.rm(dir, { recursive: true, force: true });
  });

  it('does not warn for a batch-only entrypoint, a streaming config, or a missing entrypoint', async () => {
    const cases = [
      { config: SCRIPT_DLO_CONFIG, entrypoint: 'df = client.read_dlo("Account__dll")\n' },
      { config: SCRIPT_STREAMING_CONFIG, entrypoint: 'df = client.read_dlo_deltas()\n' },
      { config: { ...SCRIPT_DLO_CONFIG, entryPoint: 'missing.py' }, entrypoint: 'df = client.read_dlo_deltas()\n' },
    ];
    for (const { config, entrypoint } of cases) {
      // eslint-disable-next-line no-await-in-loop
      const { dir, packageDir } = await makePackage({ packageType: 'script', config, entrypoint });
      const warnings: string[] = [];
      // eslint-disable-next-line no-await-in-loop
      await NativeDeployer.deploy(
        {
          name: 'n',
          version: '1',
          description: 'd',
          packageDir,
          cpuSize: 'Standard_L',
          connection: dummyConnection,
          warn: (m) => warnings.push(m),
        },
        recordingDeps().deps
      );
      expect(warnings).to.deep.equal([]);
      // eslint-disable-next-line no-await-in-loop
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  for (const [label, entrypoint, expectedPath, expectedBody] of [
    [
      'SearchIndexChunking',
      CHUNKING_ENTRYPOINT,
      '/services/data/v63.0/ssot/data-custom-code',
      { functionInvokeOptions: ['UnstructuredChunking'], invokeOptions: undefined },
    ],
    [
      'AgentforceScorer',
      SCORER_ENTRYPOINT,
      '/services/data/v67.0/ssot/data-custom-code',
      { functionInvokeOptions: undefined, invokeOptions: ['AgentforceScorer'] },
    ],
  ] as const) {
    it(`creates a ${label} function deployment on ${expectedPath}`, async () => {
      const { dir, packageDir } = await makePackage({
        packageType: 'function',
        config: { entryPoint: 'entrypoint.py' },
        entrypoint,
      });
      const requests: Array<{ url: string; body: Record<string, unknown> }> = [];
      // Record the real default createDeployment request, then stop the deploy with a 409.
      const connection = {
        request: (req: { url: string; body: string }) => {
          requests.push({ url: req.url, body: JSON.parse(req.body) as Record<string, unknown> });
          return Promise.reject(Object.assign(new Error('conflict'), { statusCode: 409 }));
        },
      } as unknown as Connection;

      await expectReject(
        NativeDeployer.deploy({
          name: 'my_fn',
          version: '1',
          description: 'd',
          packageDir,
          cpuSize: 'Standard_L',
          connection,
        })
      );
      expect(requests).to.have.length(1);
      expect(requests[0].url).to.equal(expectedPath);
      expect(requests[0].body.codeType).to.equal('function');
      expect(requests[0].body.functionInvokeOptions).to.deep.equal(expectedBody.functionInvokeOptions);
      expect(requests[0].body.invokeOptions).to.deep.equal(expectedBody.invokeOptions);
      await fs.rm(dir, { recursive: true, force: true });
    });
  }

  for (const [label, config, expectedPath, expectedInvokeOptions] of [
    ['batch', SCRIPT_DLO_CONFIG, '/services/data/v63.0/ssot/data-custom-code', undefined],
    ['streaming', SCRIPT_STREAMING_CONFIG, '/services/data/v67.0/ssot/data-custom-code', ['StreamingTransform']],
  ] as const) {
    it(`creates a ${label} deployment on ${expectedPath}`, async () => {
      const { dir, packageDir } = await makePackage({ packageType: 'script', config });
      const requests: Array<{ url: string; body: Record<string, unknown> }> = [];
      // Record the real default createDeployment request, then stop the deploy with a 409.
      const connection = {
        request: (req: { url: string; body: string }) => {
          requests.push({ url: req.url, body: JSON.parse(req.body) as Record<string, unknown> });
          return Promise.reject(Object.assign(new Error('conflict'), { statusCode: 409 }));
        },
      } as unknown as Connection;

      await expectReject(
        NativeDeployer.deploy({
          name: 'my_script',
          version: '1',
          description: 'd',
          packageDir,
          cpuSize: 'Standard_L',
          connection,
        })
      );
      expect(requests).to.have.length(1);
      expect(requests[0].url).to.equal(expectedPath);
      expect(requests[0].body.invokeOptions).to.deep.equal(expectedInvokeOptions);
      await fs.rm(dir, { recursive: true, force: true });
    });
  }

  describe('deploy output', () => {
    async function deployLogs(
      pkg: PackageOptions,
      cpuSize = 'Standard_L',
      overrides: Partial<NativeDeployDeps> = {}
    ): Promise<string[]> {
      const { dir, packageDir } = await makePackage(pkg);
      const { deps } = recordingDeps(overrides);
      const logs: string[] = [];
      try {
        await NativeDeployer.deploy(
          {
            name: 'pkg',
            version: '1',
            description: 'd',
            packageDir,
            cpuSize,
            connection: dummyConnection,
            log: (m) => logs.push(m),
          },
          deps
        );
      } finally {
        await fs.rm(dir, { recursive: true, force: true });
      }
      return logs;
    }

    it('logs a batch transform deployment type', async () => {
      const logs = await deployLogs({ packageType: 'script', config: SCRIPT_DLO_CONFIG });
      expect(logs).to.include('Deployment type: BatchTransform (config.json has no streamingSource)');
    });

    it('logs a streaming transform deployment type with its source', async () => {
      const logs = await deployLogs({ packageType: 'script', config: SCRIPT_STREAMING_CONFIG });
      expect(logs).to.include('Deployment type: StreamingTransform (config.json streamingSource: dlo Account__dll)');
    });

    it('logs a function deployment type with the inferred feature', async () => {
      const logs = await deployLogs({
        packageType: 'function',
        config: { entryPoint: 'entrypoint.py' },
        entrypoint: CHUNKING_ENTRYPOINT,
      });
      expect(logs).to.include('Deployment type: SearchIndexChunking (inferred from the entrypoint signature)');
    });

    it('logs an AgentforceScorer function deployment type', async () => {
      const logs = await deployLogs({
        packageType: 'function',
        config: { entryPoint: 'entrypoint.py' },
        entrypoint: SCORER_ENTRYPOINT,
      });
      expect(logs).to.include('Deployment type: AgentforceScorer (inferred from the entrypoint signature)');
    });

    it('logs the deployment type before creating the deployment', async () => {
      const logs = await deployLogs({ packageType: 'script', config: SCRIPT_DLO_CONFIG });
      const typeIdx = logs.findIndex((m) => m.startsWith('Deployment type:'));
      const createIdx = logs.findIndex((m) => m.startsWith('Creating deployment'));
      expect(typeIdx).to.be.greaterThan(-1);
      expect(typeIdx).to.be.lessThan(createIdx);
    });

    it('logs the selected compute size', async () => {
      const logs = await deployLogs({ packageType: 'script', config: SCRIPT_DLO_CONFIG }, 'Standard_L');
      expect(logs).to.include('Compute size: Standard_L');
    });

    it('warns that stopping early skips the data transform for scripts only', async () => {
      const scriptLogs = await deployLogs({ packageType: 'script', config: SCRIPT_DLO_CONFIG });
      expect(scriptLogs.join('\n')).to.include('Package extraction can take several minutes');
      expect(scriptLogs.join('\n')).to.include("Stopping this command doesn't cancel the deployment");

      const fnLogs = await deployLogs({
        packageType: 'function',
        config: { entryPoint: 'entrypoint.py' },
        entrypoint: CHUNKING_ENTRYPOINT,
      });
      expect(fnLogs.join('\n')).to.include('Package extraction can take several minutes');
      expect(fnLogs.join('\n')).to.not.include('data transform');
    });

    it('logs polled statuses only when they change', async () => {
      const statuses = ['Initializing', 'Initializing', 'Initializing', 'Deployed'];
      let i = 0;
      const logs = await deployLogs({ packageType: 'script', config: SCRIPT_DLO_CONFIG }, 'Standard_L', {
        getDeploymentStatus: async () => statuses[i++],
      });
      expect(logs.filter((m) => m.startsWith('Deployment status:'))).to.deep.equal([
        'Deployment status: Initializing',
        'Deployment status: Deployed',
      ]);
    });
  });

  it('infers the feature for a function package and skips the data transform', async () => {
    const { dir, packageDir } = await makePackage({
      packageType: 'function',
      config: { entryPoint: 'entrypoint.py' },
      entrypoint: CHUNKING_ENTRYPOINT,
    });
    const { deps, order, createdMetadata } = recordingDeps();

    const result = await NativeDeployer.deploy(
      {
        name: 'my_fn',
        version: '1.0.0',
        description: 'd',
        packageDir,
        cpuSize: 'Standard_L',
        connection: dummyConnection,
      },
      deps
    );

    expect(result.codeType).to.equal('function');
    expect(createdMetadata[0].functionInvokeOptions).to.deep.equal(['UnstructuredChunking']);
    expect(createdMetadata[0].invokeOptions).to.equal(undefined);
    expect(order).to.not.include('createDataTransform');
    await fs.rm(dir, { recursive: true, force: true });
  });

  it('deploys an AgentforceScorer function through invokeOptions and skips the data transform', async () => {
    const { dir, packageDir } = await makePackage({
      packageType: 'function',
      config: { entryPoint: 'entrypoint.py' },
      entrypoint: SCORER_ENTRYPOINT,
    });
    const { deps, order, createdMetadata } = recordingDeps();

    const result = await NativeDeployer.deploy(
      {
        name: 'my_scorer',
        version: '1.0.0',
        description: 'd',
        packageDir,
        cpuSize: 'Standard_L',
        connection: dummyConnection,
      },
      deps
    );

    expect(result.codeType).to.equal('function');
    expect(createdMetadata[0].invokeOptions).to.deep.equal(['AgentforceScorer']);
    expect(createdMetadata[0].functionInvokeOptions).to.equal(undefined);
    expect(order).to.not.include('createDataTransform');
    await fs.rm(dir, { recursive: true, force: true });
  });

  it('errors when the function signature does not map to a feature', async () => {
    const { dir, packageDir } = await makePackage({
      packageType: 'function',
      config: { entryPoint: 'entrypoint.py' },
      entrypoint: 'def function(request: Foo, rt) -> Bar:\n    pass\n',
    });
    const { deps } = recordingDeps();
    const err = await expectReject(
      NativeDeployer.deploy(
        {
          name: 'my_fn',
          version: '1',
          description: 'd',
          packageDir,
          cpuSize: 'Standard_L',
          connection: dummyConnection,
        },
        deps
      )
    );
    expect(err.name).to.equal('FunctionSignatureMismatch');
    expect(err.message).to.equal(
      `Function signature does not match a supported type. Use ${CHUNKING_SIGNATURE} or ${SCORER_SIGNATURE} in the function signature.`
    );
    await fs.rm(dir, { recursive: true, force: true });
  });

  it('names only the scorer pair when a scorer signature has the wrong response type', async () => {
    const { dir, packageDir } = await makePackage({
      packageType: 'function',
      config: { entryPoint: 'entrypoint.py' },
      entrypoint: 'def function(request: AgentforceScorerV1Request, rt) -> dict:\n    pass\n',
    });
    const { deps } = recordingDeps();
    const err = await expectReject(
      NativeDeployer.deploy(
        {
          name: 'my_scorer',
          version: '1',
          description: 'd',
          packageDir,
          cpuSize: 'Standard_L',
          connection: dummyConnection,
        },
        deps
      )
    );
    expect(err.message).to.equal(
      `Function signature does not match a supported type. Use ${SCORER_SIGNATURE} in the function signature.`
    );
    await fs.rm(dir, { recursive: true, force: true });
  });

  for (const cpuSize of ['BOGUS', 'CPU_2XL']) {
    it(`rejects '${cpuSize}' as a compute size before touching the org`, async () => {
      const { dir, packageDir } = await makePackage({ packageType: 'script', config: SCRIPT_DLO_CONFIG });
      const { deps, order } = recordingDeps();
      const err = await expectReject(
        NativeDeployer.deploy(
          {
            name: 'my_script',
            version: '1',
            description: 'd',
            packageDir,
            cpuSize,
            connection: dummyConnection,
          },
          deps
        )
      );
      expect(err.message).to.match(/Invalid compute size/);
      expect(order).to.have.length(0);
      await fs.rm(dir, { recursive: true, force: true });
    });
  }

  it('maps a 409 from the deployment API to a friendly "name exists" error', async () => {
    const { dir, packageDir } = await makePackage({ packageType: 'script', config: SCRIPT_DLO_CONFIG });
    // Do NOT override createDeployment: exercise the real default that wraps the
    // connection request, with a connection stub that throws a 409.
    const connection = {
      request: () => Promise.reject(Object.assign(new Error('conflict'), { statusCode: 409 })),
    } as unknown as Connection;

    const err = await expectReject(
      NativeDeployer.deploy({
        name: 'my_script',
        version: '1',
        description: 'd',
        packageDir,
        cpuSize: 'Standard_2XL',
        connection,
      })
    );
    expect(err.name).to.equal('DeploymentExists');
    expect(err.actions?.join('\n')).to.include("'data-code-extension script update'");
    await fs.rm(dir, { recursive: true, force: true });
  });
});

describe('nativeDeploy.NativeDeployer.update', () => {
  const dummyConnection = {} as unknown as Connection;
  const TRANSFORM_USAGE: FeatureUsage = {
    id: '0dt000000000001',
    name: 'my_transform',
    label: 'My Transform',
    featureType: 'DataTransform',
  };
  const SEARCH_INDEX_USAGE: FeatureUsage = {
    id: '18l000000000001',
    name: 'my_index',
    label: 'My Index',
    featureType: 'SearchIndex',
  };

  function recordingDeps(usages: FeatureUsage[] = []): {
    deps: Partial<NativeDeployDeps>;
    order: string[];
    updatedMetadata: CodeExtensionMetadata[];
  } {
    const order: string[] = [];
    const updatedMetadata: CodeExtensionMetadata[] = [];
    const deps: Partial<NativeDeployDeps> = {
      getFeatureUsages: async () => {
        order.push('getFeatureUsages');
        return usages;
      },
      updateDeployment: async (metadata) => {
        order.push('updateDeployment');
        updatedMetadata.push(metadata);
        return { fileUploadUrl: 'https://upload.example/put', version: '2' };
      },
      createDeployment: async () => {
        order.push('createDeployment');
        return { fileUploadUrl: 'https://upload.example/put', version: '1' };
      },
      zip: async () => {
        order.push('zip');
        return { archivePath: 'deployment.zip', fileCount: 1, archiveSizeBytes: 10 };
      },
      uploadZip: async () => {
        order.push('uploadZip');
      },
      getDeploymentStatus: async () => {
        order.push('getDeploymentStatus');
        return 'Deployed';
      },
      createDataTransform: async () => {
        order.push('createDataTransform');
        return {};
      },
      sleep: async () => {},
      now: () => 0,
    };
    return { deps, order, updatedMetadata };
  }

  async function withPackage<T>(pkg: PackageOptions, fn: (packageDir: string) => Promise<T>): Promise<T> {
    const { dir, packageDir } = await makePackage(pkg);
    try {
      return await fn(packageDir);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  }

  const scriptPackage: PackageOptions = { packageType: 'script', config: SCRIPT_DLO_CONFIG };

  it('updates an unused script without prompting and without creating a data transform', async () => {
    const { deps, order, updatedMetadata } = recordingDeps();
    let prompted = false;
    const result = await withPackage(scriptPackage, (packageDir) =>
      NativeDeployer.update(
        {
          name: 'my-script',
          packageDir,
          connection: dummyConnection,
          confirmUpdate: async () => {
            prompted = true;
            return true;
          },
        },
        deps
      )
    );

    expect(result).to.deep.equal({
      success: true,
      codeType: 'script',
      name: 'my_script',
      version: '2',
      status: 'Deployed',
      impactedDeployments: [],
    });
    expect(prompted).to.equal(false);
    expect(order).to.deep.equal(['getFeatureUsages', 'updateDeployment', 'zip', 'uploadZip', 'getDeploymentStatus']);
    expect(updatedMetadata[0]).to.deep.equal({
      name: 'my_script',
      version: undefined,
      description: undefined,
      computeType: undefined,
      codeType: 'script',
    });
  });

  it('passes the optional settings through only when given', async () => {
    const { deps, updatedMetadata } = recordingDeps();
    await withPackage(scriptPackage, (packageDir) =>
      NativeDeployer.update(
        {
          name: 'my_script',
          version: '3.0.0',
          description: 'new',
          cpuSize: 'Standard_4XL',
          packageDir,
          connection: dummyConnection,
          confirmUpdate: async () => true,
        },
        deps
      )
    );
    expect(updatedMetadata[0]).to.include({ version: '3.0.0', description: 'new', computeType: 'Standard_4XL' });
  });

  it('asks to confirm when data transforms use the extension, then applies the update', async () => {
    const { deps, order } = recordingDeps([TRANSFORM_USAGE]);
    const asked: FeatureUsage[][] = [];
    const result = await withPackage(scriptPackage, (packageDir) =>
      NativeDeployer.update(
        {
          name: 'my_script',
          packageDir,
          connection: dummyConnection,
          confirmUpdate: async (usages) => {
            asked.push(usages);
            return true;
          },
        },
        deps
      )
    );
    expect(asked).to.deep.equal([[TRANSFORM_USAGE]]);
    expect(result.impactedDeployments).to.deep.equal([TRANSFORM_USAGE]);
    expect(order).to.include('updateDeployment');
  });

  it('cancels without changing the org when the update is not confirmed', async () => {
    const { deps, order } = recordingDeps([TRANSFORM_USAGE]);
    const err = await withPackage(scriptPackage, (packageDir) =>
      expectReject(
        NativeDeployer.update(
          { name: 'my_script', packageDir, connection: dummyConnection, confirmUpdate: async () => false },
          deps
        )
      )
    );
    expect(err.name).to.equal('UpdateCancelled');
    expect(order).to.deep.equal(['getFeatureUsages']);
  });

  it('blocks the update without prompting when a Search Index uses the extension', async () => {
    const { deps, order } = recordingDeps([TRANSFORM_USAGE, SEARCH_INDEX_USAGE]);
    let prompted = false;
    const err = await withPackage(scriptPackage, (packageDir) =>
      expectReject(
        NativeDeployer.update(
          {
            name: 'my_script',
            packageDir,
            connection: dummyConnection,
            confirmUpdate: async () => {
              prompted = true;
              return true;
            },
          },
          deps
        )
      )
    );
    expect(err.name).to.equal('SearchIndexBlocksUpdate');
    expect(err.message).to.include('My Index (my_index)');
    expect(err.message).to.not.include('my_transform');
    expect(prompted).to.equal(false);
    expect(order).to.deep.equal(['getFeatureUsages']);
  });

  it('validates the package before calling the org', async () => {
    const { deps, order } = recordingDeps();
    const err = await withPackage(scriptPackage, (packageDir) =>
      expectReject(
        NativeDeployer.update(
          {
            name: 'my_script',
            cpuSize: 'BOGUS',
            packageDir,
            connection: dummyConnection,
            confirmUpdate: async () => true,
          },
          deps
        )
      )
    );
    expect(err.name).to.equal('InvalidCpuSize');
    expect(order).to.deep.equal([]);
  });

  it('infers function invoke options for a function package', async () => {
    const { deps, updatedMetadata } = recordingDeps();
    const result = await withPackage(
      { packageType: 'function', config: { entryPoint: 'entrypoint.py' }, entrypoint: CHUNKING_ENTRYPOINT },
      (packageDir) =>
        NativeDeployer.update(
          { name: 'my_fn', packageDir, connection: dummyConnection, confirmUpdate: async () => true },
          deps
        )
    );
    expect(result.codeType).to.equal('function');
    expect(updatedMetadata[0].functionInvokeOptions).to.deep.equal(['UnstructuredChunking']);
  });

  describe('default REST calls', () => {
    type Recorded = { method: string; url: string; body?: Record<string, unknown> };

    function fakeConnection(handler: (req: Recorded) => unknown): { connection: Connection; requests: Recorded[] } {
      const requests: Recorded[] = [];
      const connection = {
        request: async (req: { method: string; url: string; body?: string }) => {
          const recorded: Recorded = {
            method: req.method,
            url: req.url,
            ...(req.body ? { body: JSON.parse(req.body) as Record<string, unknown> } : {}),
          };
          requests.push(recorded);
          return handler(recorded);
        },
      } as unknown as Connection;
      return { connection, requests };
    }

    const noUpload: Partial<NativeDeployDeps> = {
      zip: async () => ({ archivePath: 'deployment.zip', fileCount: 1, archiveSizeBytes: 10 }),
      uploadZip: async () => {},
      sleep: async () => {},
      now: () => 0,
    };

    for (const [label, config, expectedInvokeOptions] of [
      ['batch', SCRIPT_DLO_CONFIG, undefined],
      ['streaming', SCRIPT_STREAMING_CONFIG, ['StreamingTransform']],
    ] as const) {
      it(`gets usages, then PATCHes a ${label} script with displayFileName and only the given fields`, async () => {
        const { connection, requests } = fakeConnection((req) => {
          if (req.url.endsWith('/feature-usages')) return { featureUsages: [] };
          if (req.method === 'PATCH') return { fileUploadUrl: 'https://upload.example/put', version: '2' };
          return { deploymentStatus: 'Deployed' };
        });

        await withPackage({ packageType: 'script', config }, (packageDir) =>
          NativeDeployer.update(
            { name: 'my_script', description: 'new', packageDir, connection, confirmUpdate: async () => true },
            noUpload
          )
        );

        expect(requests.map((r) => `${r.method} ${r.url}`)).to.deep.equal([
          'GET /services/data/v68.0/ssot/data-custom-code/my_script/feature-usages',
          'PATCH /services/data/v68.0/ssot/data-custom-code/my_script',
          'GET /services/data/v63.0/ssot/data-custom-code/my_script',
        ]);
        expect(requests[1].body).to.deep.equal({
          description: 'new',
          ...(expectedInvokeOptions ? { invokeOptions: expectedInvokeOptions } : {}),
          displayFileName: 'deployment.zip',
          forceConfirmApply: true,
        });
      });
    }

    it('treats a usages response without featureUsages as unused', async () => {
      const { connection } = fakeConnection((req) => {
        if (req.url.endsWith('/feature-usages')) return {};
        if (req.method === 'PATCH') return { fileUploadUrl: 'https://upload.example/put', version: '2' };
        return { deploymentStatus: 'Deployed' };
      });
      const result = await withPackage(scriptPackage, (packageDir) =>
        NativeDeployer.update({ name: 'my_script', packageDir, connection, confirmUpdate: async () => false }, noUpload)
      );
      expect(result.impactedDeployments).to.deep.equal([]);
    });

    it('maps a 404 to a friendly "not found" error that points at deploy', async () => {
      const { connection, requests } = fakeConnection(() => {
        throw Object.assign(new Error('not found'), { statusCode: 404 });
      });
      const err = await withPackage(scriptPackage, (packageDir) =>
        expectReject(
          NativeDeployer.update({ name: 'missing', packageDir, connection, confirmUpdate: async () => true }, noUpload)
        )
      );
      expect(err.name).to.equal('CodeExtensionNotFound');
      expect(err.message).to.include("'missing'");
      expect(err.actions?.join('\n')).to.include('deploy');
      expect(requests).to.have.length(1);
    });

    it('rejects a PATCH response with no upload URL', async () => {
      const { connection } = fakeConnection((req) => {
        if (req.url.endsWith('/feature-usages')) return { featureUsages: [] };
        return {};
      });
      const err = await withPackage(scriptPackage, (packageDir) =>
        expectReject(
          NativeDeployer.update(
            { name: 'my_script', packageDir, connection, confirmUpdate: async () => true },
            noUpload
          )
        )
      );
      expect(err.name).to.equal('EmptyResponse');
    });
  });
});
