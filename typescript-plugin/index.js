'use strict';

// tsserver loads plugins by package name from node_modules of the extension.
// This package lies there in the installed extension and links to this
// folder in the repository; both find the plugin in the extension's dist.
const fs = require('fs');
const path = require('path');

/** Finds the folder of the Apigee Tools extension above this package. */
function extensionRoot() {
  let directory = path.dirname(__dirname);
  for (;;) {
    const manifest = path.join(directory, 'package.json');
    if (
      fs.existsSync(manifest) &&
      JSON.parse(fs.readFileSync(manifest, 'utf8')).name === 'apigee-tools'
    ) {
      return directory;
    }
    const parent = path.dirname(directory);
    if (parent === directory) {
      throw new Error('Apigee Tools: the extension folder was not found.');
    }
    directory = parent;
  }
}

const plugin = require(path.join(extensionRoot(), 'dist', 'typescriptPlugin.js'));
module.exports = plugin.default || plugin;
