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
import { SfCommand, Flags } from '@salesforce/sf-plugins-core';
import { Messages, Org, SfError } from '@salesforce/core';
import { COMPUTE_TYPES, NativeDeployer, type FeatureUsage } from '../utils/nativeDeploy.js';
import { boundedFlag } from './deployBase.js';
import { type SharedResultProps } from './types.js';

Messages.importMessagesDirectoryFromMetaUrl(import.meta.url);
const deployMessages = Messages.loadMessages('@salesforce/plugin-data-code-extension', 'deploy');
const messages = Messages.loadMessages('@salesforce/plugin-data-code-extension', 'update');

/** How long the impacted-deployments prompt waits for an answer. */
const UPDATE_CONFIRM_TIMEOUT_MS = 10 * 60 * 1000;

export type BaseUpdateFlags = {
  name: string;
  'package-version'?: string;
  description?: string;
  'package-dir': string;
  'target-org': Org;
  'cpu-size'?: string;
  network?: string;
  'no-prompt': boolean;
};

export type UpdateResult = SharedResultProps & {
  targetOrg: string;
  name: string;
  version: string;
  status: string;
  impactedDeployments: FeatureUsage[];
};

/**
 * Upload a new version of an existing code extension. Unlike deploy, every
 * setting besides the name, package, and org is optional and only sent to
 * Data Cloud when given, so anything left out keeps its current value.
 */
export abstract class UpdateBase<TFlags extends BaseUpdateFlags = BaseUpdateFlags> extends SfCommand<UpdateResult> {
  public static enableJsonFlag = false;

  public static readonly flags = {
    name: Flags.string({
      char: 'n',
      summary: messages.getMessage('flags.name.summary'),
      description: messages.getMessage('flags.name.description'),
      required: true,
      parse: boundedFlag('name', 64),
    }),
    'package-version': Flags.string({
      summary: messages.getMessage('flags.packageVersion.summary'),
      description: messages.getMessage('flags.packageVersion.description'),
      parse: boundedFlag('package-version', 64),
    }),
    description: Flags.string({
      char: 'd',
      summary: messages.getMessage('flags.description.summary'),
      description: messages.getMessage('flags.description.description'),
      parse: boundedFlag('description', 255),
    }),
    network: Flags.string({
      summary: deployMessages.getMessage('flags.network.summary'),
      description: deployMessages.getMessage('flags.network.description'),
    }),
    'package-dir': Flags.directory({
      char: 'p',
      summary: deployMessages.getMessage('flags.packageDir.summary'),
      description: deployMessages.getMessage('flags.packageDir.description'),
      required: true,
      exists: true,
    }),
    // No default: an update leaves the compute size unchanged unless given.
    'cpu-size': Flags.string({
      summary: messages.getMessage('flags.cpuSize.summary'),
      description: messages.getMessage('flags.cpuSize.description'),
      options: [...COMPUTE_TYPES],
    }),
    'target-org': Flags.requiredOrg({
      char: 'o',
      summary: messages.getMessage('flags.targetOrg.summary'),
      description: messages.getMessage('flags.targetOrg.description'),
      required: true,
    }),
    'no-prompt': Flags.boolean({
      summary: messages.getMessage('flags.noPrompt.summary'),
      description: messages.getMessage('flags.noPrompt.description'),
      default: false,
    }),
  };

  public async run(): Promise<UpdateResult> {
    const { flags } = (await this.parse(this.constructor as typeof UpdateBase)) as unknown as { flags: TFlags };
    const codeType = this.getCodeType();
    const packageDir = flags['package-dir'];
    const targetOrg = flags['target-org'];

    if (packageDir.length === 0) {
      throw new SfError(deployMessages.getMessage('error.flagEmpty', ['package-dir']), 'InvalidFlagValue');
    }

    try {
      const orgUsername = targetOrg.getUsername() ?? 'target org';
      this.spinner.start(deployMessages.getMessage('info.authenticating', [orgUsername]));
      const connection = targetOrg.getConnection();
      await connection.refreshAuth();
      this.spinner.stop();
      this.log(deployMessages.getMessage('info.authenticated', [orgUsername]));

      const result = await NativeDeployer.update({
        name: flags.name,
        version: flags['package-version'],
        description: flags.description,
        packageDir,
        cpuSize: flags['cpu-size'],
        network: flags.network,
        connection,
        log: this.log.bind(this),
        warn: this.warn.bind(this),
        confirmUpdate: (usages) => this.confirmImpactedDeployments(usages, flags['no-prompt']),
      });

      this.log(messages.getMessage('info.updateComplete', [result.name, result.version]));

      return {
        success: true,
        codeType,
        packageDir,
        targetOrg: orgUsername,
        name: result.name,
        version: result.version,
        status: result.status,
        impactedDeployments: result.impactedDeployments,
        message: messages.getMessage('info.updateSuccess'),
      };
    } catch (error) {
      this.spinner.stop();
      throw error;
    }
  }

  /**
   * Show the deployments the new version applies to and ask to continue.
   * `--no-prompt` approves without asking; without a TTY the update fails
   * rather than hang or apply unconfirmed.
   */
  private async confirmImpactedDeployments(usages: FeatureUsage[], noPrompt: boolean): Promise<boolean> {
    this.log(messages.getMessage('info.impactedDeployments', [String(usages.length)]));
    this.table({
      data: usages.map((usage) => ({ name: usage.name, label: usage.label, type: usage.featureType })),
      columns: [
        { key: 'name', name: 'Name' },
        { key: 'label', name: 'Label' },
        { key: 'type', name: 'Type' },
      ],
    });
    if (noPrompt) return true;
    if (!process.stdin.isTTY) {
      throw new SfError(
        messages.getMessage('error.updateNotConfirmed'),
        'UpdateNotConfirmed',
        messages.getMessages('actions.updateNotConfirmed')
      );
    }
    return this.confirm({
      message: messages.getMessage('prompt.confirmUpdate'),
      defaultAnswer: false,
      ms: UPDATE_CONFIRM_TIMEOUT_MS,
    });
  }

  protected abstract getCodeType(): 'script' | 'function';
}
