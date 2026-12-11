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
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { TestContext } from '@salesforce/core/testSetup';
import { expect } from 'chai';
import { SfCommand, stubSfCommandUx } from '@salesforce/sf-plugins-core';
import { SfError, Org, Connection } from '@salesforce/core';
import * as sinon from 'sinon';
import ScriptUpdate from '../../../src/commands/data-code-extension/script/update.js';
import FunctionUpdate from '../../../src/commands/data-code-extension/function/update.js';
import { NativeDeployer, type FeatureUsage, type NativeUpdateOptions } from '../../../src/utils/nativeDeploy.js';

const USAGE: FeatureUsage = { id: '0dt1', name: 'my_transform', label: 'My Transform', featureType: 'DataTransform' };

describe('data-code-extension update', () => {
  const $$ = new TestContext();
  let sfCommandStubs: ReturnType<typeof stubSfCommandUx>;
  let updateStub: sinon.SinonStub;
  let confirmStub: sinon.SinonStub;
  let mockConnection: Connection;
  let testDir: string;
  let originalIsTTY: boolean | undefined;

  const requiredFlags = (): string[] => [
    '--name',
    'test-script',
    '--package-dir',
    testDir,
    '--target-org',
    'test@example.com',
  ];

  /** Make the stubbed deployer call `confirmUpdate` with `usages`, as the real one does. */
  function deployerAsksAbout(usages: FeatureUsage[]): void {
    updateStub.callsFake(async (opts: NativeUpdateOptions) => {
      if (usages.length > 0 && !(await opts.confirmUpdate(usages))) {
        throw new SfError('cancelled', 'UpdateCancelled');
      }
      return {
        success: true,
        codeType: 'script',
        name: 'test_script',
        version: '2',
        status: 'Deployed',
        impactedDeployments: usages,
      };
    });
  }

  beforeEach(() => {
    testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'test-update-'));
    sfCommandStubs = stubSfCommandUx($$.SANDBOX);
    mockConnection = { refreshAuth: $$.SANDBOX.stub().resolves() } as unknown as Connection;
    const mockOrg = {
      getUsername: () => 'test@example.com',
      getConnection: () => mockConnection,
    } as unknown as Org;
    $$.SANDBOX.stub(Org, 'create').resolves(mockOrg);
    updateStub = $$.SANDBOX.stub(NativeDeployer, 'update');
    deployerAsksAbout([]);
    confirmStub = $$.SANDBOX.stub(SfCommand.prototype, 'confirm').resolves(true);
    originalIsTTY = process.stdin.isTTY;
    process.stdin.isTTY = true;
  });

  afterEach(() => {
    process.stdin.isTTY = originalIsTTY as boolean;
    $$.restore();
    fs.rmSync(testDir, { recursive: true, force: true });
  });

  it('updates with only the required flags and leaves the optional settings unset', async () => {
    const result = await ScriptUpdate.run(requiredFlags());

    expect(updateStub.calledOnce).to.be.true;
    const opts = updateStub.firstCall.args[0] as NativeUpdateOptions;
    expect(opts.name).to.equal('test-script');
    expect(opts.packageDir).to.equal(testDir);
    expect(opts.connection).to.equal(mockConnection);
    expect(opts.version).to.equal(undefined);
    expect(opts.description).to.equal(undefined);
    expect(opts.cpuSize).to.equal(undefined); // no default on update
    expect(opts.network).to.equal(undefined);

    expect(result).to.deep.include({
      success: true,
      codeType: 'script',
      name: 'test_script',
      version: '2',
      status: 'Deployed',
      targetOrg: 'test@example.com',
      impactedDeployments: [],
    });
    expect(sfCommandStubs.log.calledWith("Package 'test_script' updated to version '2'.")).to.be.true;
  });

  it('passes the optional settings through when given', async () => {
    await FunctionUpdate.run([
      ...requiredFlags(),
      '--package-version',
      '3.0.0',
      '--description',
      'new',
      '--cpu-size',
      'Standard_4XL',
      '--network',
      'host',
    ]);
    const opts = updateStub.firstCall.args[0] as NativeUpdateOptions;
    expect(opts).to.include({ version: '3.0.0', description: 'new', cpuSize: 'Standard_4XL', network: 'host' });
  });

  it('reports the function code type', async () => {
    const result = await FunctionUpdate.run(requiredFlags());
    expect(result.codeType).to.equal('function');
  });

  it('rejects an invalid --cpu-size before updating', async () => {
    try {
      await ScriptUpdate.run([...requiredFlags(), '--cpu-size', 'CPU_2XL']);
      expect.fail('Should have thrown an error');
    } catch (error) {
      expect(error).to.be.instanceOf(Error);
    }
    expect(updateStub.called).to.be.false;
  });

  it('rejects an empty --description', async () => {
    try {
      await ScriptUpdate.run([...requiredFlags(), '--description', '']);
      expect.fail('Should have thrown an error');
    } catch (error) {
      expect(error).to.be.instanceOf(Error);
    }
    expect(updateStub.called).to.be.false;
  });

  it('does not update when authentication fails', async () => {
    mockConnection.refreshAuth = $$.SANDBOX.stub().rejects(new Error('Authentication failed'));
    try {
      await ScriptUpdate.run(requiredFlags());
      expect.fail('Should have thrown an error');
    } catch (error) {
      expect(error).to.be.instanceOf(Error);
    }
    expect(updateStub.called).to.be.false;
  });

  describe('impacted deployments', () => {
    it('shows the impacted deployments and asks to confirm', async () => {
      deployerAsksAbout([USAGE]);
      const result = await ScriptUpdate.run(requiredFlags());

      expect(sfCommandStubs.table.calledOnce).to.be.true;
      const table = sfCommandStubs.table.firstCall.args[0] as { data: unknown[] };
      expect(table.data).to.deep.equal([{ name: 'my_transform', label: 'My Transform', type: 'DataTransform' }]);
      expect(confirmStub.calledOnce).to.be.true;
      expect(confirmStub.firstCall.args[0]).to.deep.include({ defaultAnswer: false });
      expect(result.impactedDeployments).to.deep.equal([USAGE]);
    });

    it('cancels when the user declines', async () => {
      deployerAsksAbout([USAGE]);
      confirmStub.resolves(false);
      try {
        await ScriptUpdate.run(requiredFlags());
        expect.fail('Should have thrown an error');
      } catch (error) {
        expect((error as SfError).name).to.equal('UpdateCancelled');
      }
    });

    it('skips the prompt with --no-prompt', async () => {
      deployerAsksAbout([USAGE]);
      await ScriptUpdate.run([...requiredFlags(), '--no-prompt']);
      expect(sfCommandStubs.table.calledOnce).to.be.true;
      expect(confirmStub.called).to.be.false;
    });

    it('fails without a TTY instead of updating unconfirmed', async () => {
      deployerAsksAbout([USAGE]);
      process.stdin.isTTY = false;
      try {
        await ScriptUpdate.run(requiredFlags());
        expect.fail('Should have thrown an error');
      } catch (error) {
        expect((error as SfError).name).to.equal('UpdateNotConfirmed');
      }
      expect(confirmStub.called).to.be.false;
    });

    it('does not prompt when nothing uses the extension', async () => {
      await ScriptUpdate.run(requiredFlags());
      expect(sfCommandStubs.table.called).to.be.false;
      expect(confirmStub.called).to.be.false;
    });
  });
});
