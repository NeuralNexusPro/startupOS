'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { transformRuntime } = require('./runtime-loop-governance');

function createGovernedLoader(createJiti, filename) {
  const sourceHash = createHash('sha256')
    .update(fs.readFileSync(__filename))
    .update(fs.readFileSync(path.join(__dirname, 'runtime-loop-governance.js')))
    .update(fs.readFileSync(path.join(__dirname, '../src/tool-loop-policy.js'))).digest('hex');
  const compiler = createJiti(filename, { interopDefault: false, moduleCache: false, fsCache: false });
  const jiti = createJiti(filename, {
    interopDefault: false, moduleCache: true, tryNative: false, fsCache: false,
    transformModules: ['@earendil-works/pi-agent-core'],
    cacheVersion: `originos-governance-${sourceHash}`,
    transform(options) {
      const file = options.filename ?? '';
      const source = /[/\\]pi-agent-core[/\\]dist[/\\]agent(?:-loop)?\.js$/.test(file)
        ? transformRuntime(file, options.source) : options.source;
      // Public transform() otherwise inherits the compiler instance's export
      // interop=false; ESM default imports still need Babel's import interop.
      return { code: compiler.transform({ ...options, source, interopDefault: true }) };
    },
  });
  return (specifier) => jiti(specifier);
}

module.exports = { createGovernedLoader };
