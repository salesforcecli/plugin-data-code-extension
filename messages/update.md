# summary

Upload a new version of a deployed Data Code Extension %s package.

# description

Uploads a new version of a code extension that's already deployed to a Salesforce org. The package is validated, zipped, and uploaded the same way as deploy. Data Cloud assigns the new version, and the command reports it when the deployment finishes. Flags other than --name, --package-dir, and --target-org are optional. When you leave one out, that setting keeps its current value.

Before anything changes, the command lists the deployments that use the code extension, such as data transforms, and asks you to confirm, because they pick up the new version. Code extensions used by a Search Index can't be updated.

# examples.script

- Upload a new version of the script code extension "my-package" to the org with alias "myorg":

  <%= config.bin %> data-code-extension script update --name my-package --package-dir ./payload --target-org myorg

- Upload a new version and change its compute size, without prompting:

  <%= config.bin %> data-code-extension script update --name my-package --package-dir ./payload --target-org myorg --cpu-size Standard_4XL --no-prompt

# examples.function

- Upload a new version of the function code extension "my-package" to the org with alias "myorg":

  <%= config.bin %> data-code-extension function update --name my-package --package-dir ./payload --target-org myorg

- Upload a new version and change its compute size, without prompting:

  <%= config.bin %> data-code-extension function update --name my-package --package-dir ./payload --target-org myorg --cpu-size Standard_4XL --no-prompt

# flags.name.summary

Name of the deployed code extension to update.

# flags.name.description

The name the code extension was deployed with. The name is sanitized the same way as on deploy.

# flags.packageVersion.summary

Version of the package to upload.

# flags.packageVersion.description

Optional, and only sent when given. Data Cloud assigns a version to each deployment, and the command reports it when the deployment finishes.

# flags.description.summary

New description of the code extension.

# flags.description.description

Optional. When you leave it out, the code extension keeps its current description.

# flags.cpuSize.summary

New compute size for the code extension.

# flags.cpuSize.description

Optional. When you leave it out, the code extension keeps its current compute size. Options are: Standard_L (large), Standard_XL (extra large), Standard_2XL (2X large), Standard_4XL (4X large, maximum).

# flags.targetOrg.summary

Target Salesforce org of the code extension.

# flags.targetOrg.description

The alias or username of the Salesforce org the code extension is deployed to. The org must have Data Cloud enabled and appropriate permissions.

# flags.noPrompt.summary

Update without confirming the impacted deployments.

# flags.noPrompt.description

Skips the confirmation the command asks for when other deployments, such as data transforms, use the code extension. Required to update such a code extension when running non-interactively.

# info.impactedDeployments

The new version applies to %s deployments that use this code extension:

# prompt.confirmUpdate

Upload the new version?

# error.updateNotConfirmed

Other deployments use this code extension, and updating it needs confirmation.

# actions.updateNotConfirmed

- Run update in an interactive terminal to review and confirm the impacted deployments.
- Re-run update with --no-prompt to update without confirming.

# info.updateComplete

Package '%s' updated to version '%s'.

# info.updateSuccess

Data Code Extension update completed successfully!
