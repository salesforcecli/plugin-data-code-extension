# summary

Deploy a Data Code Extension %s package to a Salesforce org.

# description

Deploys an initialized and packaged Data Cloud code extension to a Salesforce org. The package must be initialized and zipped before deployment. Supports both script and function packages with configurable compute resources and network settings. Run this command from within the package directory (e.g. cd ./my-script-package).

# examples

- Deploy a %s package to the org with alias "myorg":

  <%= config.bin %> data-code-extension %s deploy --name my-package --description "My package" --package-dir ./payload --target-org myorg

- Deploy with a specific compute size:

  <%= config.bin %> data-code-extension %s deploy --name my-package --description "My package" --package-dir ./payload --target-org myorg --cpu-size Standard_4XL

# examples.script

- Deploy a script package to the org with alias "myorg":

  <%= config.bin %> data-code-extension script deploy --name my-package --description "My package" --package-dir ./payload --target-org myorg

- Deploy with a specific compute size:

  <%= config.bin %> data-code-extension script deploy --name my-package --description "My package" --package-dir ./payload --target-org myorg --cpu-size Standard_4XL

# examples.function

- Deploy a function package to the org with alias "myorg":

  <%= config.bin %> data-code-extension function deploy --name my-package --description "My package" --package-dir ./payload --target-org myorg

- Deploy with a specific compute size:

  <%= config.bin %> data-code-extension function deploy --name my-package --description "My package" --package-dir ./payload --target-org myorg --cpu-size Standard_4XL

# info.checkingPython

Checking Python version...

# info.pythonFound

Python %s found at '%s'

# info.checkingPackages

Checking required Python packages...

# info.packageFound

Package '%s' version %s found

# info.authenticating

Authenticating with Salesforce org '%s'...

# info.authenticated

Successfully authenticated with org '%s'

# info.deployingPackage

Deploying package to Salesforce org...

# info.deploymentComplete

Package '%s' version '%s' deployed successfully!

# info.deploymentId

Deployment ID: %s

# info.endpointUrl

Endpoint URL: %s

# info.deploymentStatus

Deployment Status: %s

# info.deploySuccess

Data Code Extension deployment completed successfully!

# error.deployFailed

Failed to deploy Data Code Extension package

# flags.name.summary

Name of the package to deploy.

# flags.name.description

The unique name identifier for your Data Cloud custom code package. This name is used to identify the deployment in your Salesforce org.

# flags.packageVersion.summary

Version of the package to deploy.

# flags.packageVersion.description

Deprecated (required in older releases). Data Cloud assigns a version to each deployment, and the command reports it when the deployment finishes.

# flags.description.summary

Description of the package.

# flags.description.description

A meaningful description of what your Data Cloud custom code package does. This helps identify the package purpose in your Salesforce org.

# flags.network.summary

Network configuration for Jupyter notebooks.

# flags.network.description

Optional network configuration setting for packages that include Jupyter notebooks. Common values include 'host' for host network mode. Typically applies to packages with Jupyter notebook support.

# flags.packageDir.summary

Directory containing the packaged code.

# flags.packageDir.description

The path to the directory containing your initialized and zipped Data Cloud custom code package. This directory contains the package files created by the 'zip' command.

# flags.cpuSize.summary

Compute size for the deployment.

# flags.cpuSize.description

The compute size for your deployed package. Options are: Standard_L (large), Standard_XL (extra large), Standard_2XL (2X large, default), Standard_4XL (4X large, maximum). Larger sizes provide more processing power but may have quota implications.

# flags.targetOrg.summary

Target Salesforce org for deployment.

# flags.targetOrg.description

The alias or username of the Salesforce org where you want to deploy the Data Cloud custom code package. The org must have Data Cloud enabled and appropriate permissions.

# error.flagEmpty

The --%s flag requires a non-empty value.

# error.flagTooLong

The --%s flag value exceeds the maximum length of %s characters (%s provided).

# info.nameSanitized

API name '%s' was sanitized to '%s'.

# info.deploymentType

Deployment type: %s (%s)

# info.deploymentTypeReason.batch

config.json has no streamingSource

# info.deploymentTypeReason.streaming

config.json streamingSource: %s %s

# info.deploymentTypeReason.function

inferred from the entrypoint signature

# info.cpuSize

Compute size: %s

# info.creatingDeployment

Creating deployment '%s'...

# info.zippingPackage

Building deployment package (deployment.zip)...

# info.uploadingPackage

Uploading deployment package...

# info.waitingForDeployment

Waiting for deployment to complete. Package extraction can take several minutes. Stopping this command doesn't cancel the deployment.

# info.deploymentStillWaiting

Still waiting (status: %s, %s elapsed)...

# info.deploymentStatusPolled

Deployment status: %s

# info.creatingDataTransform

Creating data transform...

# error.invalidCpuSize

Invalid compute size '%s'. Available options: %s.

# error.invalidApiName

API name '%s' is invalid and could not be sanitized to a valid name.

# error.apiNameMustStartWithLetter

API name '%s' must begin with a letter. The name can only contain underscores and alphanumeric characters, must begin with a letter, not include spaces, not end with an underscore, and not contain two consecutive underscores.

# error.functionSignatureMismatch

Function signature does not match a supported type. Use SearchIndexChunkingV1Request and SearchIndexChunkingV1Response, or KnowledgeHarmonizationPostProcessingV1Request and KnowledgeHarmonizationPostProcessingV1Response, in the function signature.

# error.configNotFound

config.json not found at %s.

# actions.configNotFound

- Run 'sf data-code-extension %s init' to scaffold the package.
- Run 'sf data-code-extension %s scan' to populate config.json before deploying.

# error.configInvalidJson

config.json at %s is not valid JSON.

# error.configMissingFields

config.json at %s is missing required fields: %s.

# error.configInvalid

config.json at %s is invalid: %s.

# warning.streamingEntrypointBatchConfig

%s calls the streaming delta APIs (read_dlo_deltas, write_dlo_deltas, ...), but config.json has no streamingSource, so this deploys as a BatchTransform. If this is meant to be a streaming transform, run 'sf data-code-extension script scan' and set streamingSource.name, then deploy again.

# error.streamingSourceNameEmpty

streamingSource.name is empty in config.json at %s. A streaming transform needs the DLO or DMO it reads from.

# actions.streamingSourceNameEmpty

- Set streamingSource.name in config.json to the DLO or DMO the streaming transform reads from.
- Run 'sf data-code-extension script scan' to update permissions, then deploy again.

# error.streamingSourceTypeInvalid

streamingSource.type in config.json at %s is '%s'. It must be 'dlo' or 'dmo'.

# error.streamingSourceNotInReadPermissions

streamingSource.name '%s' in config.json at %s isn't listed in %s. A streaming transform can only read from a source declared in its read permissions.

# actions.streamingSourceNotInReadPermissions

- Run 'sf data-code-extension script scan' to sync streamingSource.type and permissions.read with streamingSource.name, then deploy again.

# error.dmoRequiresDataObjects

DMO transforms require 'dataObjects' in config.json describing the schema of each output DMO.

# error.deploymentExists

Deployment %s exists. Please use a different name.

# actions.deploymentExists

- To upload a new version of the existing code extension, run 'data-code-extension %s update' with the same --name.

# error.codeExtensionNotFound

Code extension '%s' doesn't exist in the target org.

# actions.codeExtensionNotFound

- Check the --name value and the target org.
- To create the code extension, run deploy instead of update.

# info.checkingFeatureUsages

Checking which deployments use code extension '%s'...

# info.updatingDeployment

Updating code extension '%s' with a new version...

# error.searchIndexBlocksUpdate

Code extension '%s' can't be updated because it's used by these Search Indexes: %s.

# actions.searchIndexBlocksUpdate

- Remove the code extension from the Search Indexes, then run update again.

# error.updateCancelled

Update of code extension '%s' cancelled. Nothing was changed in the org.

# error.emptyDeploymentResponse

The deployment request returned no file upload URL. Verify the org has Data Cloud enabled and you have permission to create custom code deployments.

# error.uploadFailed

Failed to upload the deployment package (HTTP %s): %s

# error.insecureUploadUrl

The deployment upload URL must use HTTPS but a '%s' URL was returned. Refusing to upload the package over an insecure connection.

# error.deploymentTimedOut

Deployment timed out.

# error.deploymentFailedStatus

Deployment failed with status '%s'.
