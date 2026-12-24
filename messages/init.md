# summary

Initialize the Data Code Extension %s package.

# description

Initializes the Data Code Extension by checking system requirements and setting up the necessary environment.

# examples

- Initialize a %s-based Data Cloud package:

  <%= config.bin %> data-code-extension %s init --package-dir ./my-%s-package

# examples.function

- Initialize a function package (uses SearchIndexChunking by default):

  <%= config.bin %> data-code-extension function init --package-dir ./my-function-package

- Initialize a function package with explicit feature flag:

  <%= config.bin %> data-code-extension function init --package-dir ./my-function-package --use-in-feature SearchIndexChunking

- Initialize a Knowledge Harmonization post-processing function:

  <%= config.bin %> data-code-extension function init --package-dir ./my-function-package --use-in-feature KnowledgeHarmonizationPostProcessing

# examples.script

- Initialize a script package:

  <%= config.bin %> data-code-extension script init --package-dir ./my-script-package

# info.checkingPython

Checking Python version...

# info.pythonFound

Python %s found at '%s'

# info.checkingPackages

Checking required Python packages...

# info.packageFound

Package '%s' version %s found

# info.executingInit

Initializing Data Cloud package...

# info.initExecuted

Package initialized successfully at '%s'

# info.fileCreated

Created: %s

# info.initCompleted

Data Cloud package initialized and ready for development!

# flags.packageDir.summary

Directory path where the package will be created.

# flags.packageDir.description

The directory path where the new package will be initialized. The directory will be created if it doesn't exist.

# flags.useInFeature.summary

Feature flag for function initialization (function packages only).

# flags.useInFeature.description

Configuration for which feature this function will be used in. SearchIndexChunking (the default) or KnowledgeHarmonizationPostProcessing.

# flags.useInFeatureScript.summary

Invoke option for the script package (script packages only).

# flags.useInFeatureScript.description

Which transform feature this script is used in: BatchTransform (a bounded, batch data transform; the default) or StreamingTransform (a streaming data transform over a DLO/DMO change feed). Defaults to BatchTransform.

StreamingTransform starts from the SDK's streaming example entrypoint, adds an empty streamingSource to config.json, and writes a config.yaml that switches 'run' to the local delta reader and writer. Requires salesforce-data-customcode 7.0.0 or later.

# warning.streamingSourceNameEmpty

Set streamingSource.name in %s to the DLO or DMO the streaming transform reads from, then run 'data-code-extension script scan'.
