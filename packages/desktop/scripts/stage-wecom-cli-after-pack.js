#!/usr/bin/env node

const fs = require('node:fs');
const path = require('node:path');

// electron-builder's file set includes the CLI manifest in app.asar, but a
// cross-architecture build can leave its executable out of asar.unpacked.
// Copy it before signing and notarization so the final bundle stays valid.
module.exports = async function stageWecomCliAfterPack(context) {
  if (context.electronPlatformName !== 'darwin') return;

  const repoRoot = path.resolve(__dirname, '..', '..', '..');
  const resourcesDir = path.join(context.appOutDir, 'OriginOS CE.app', 'Contents', 'Resources');
  const sourceRoot = path.join(repoRoot, 'packages', 'perception-plugins', 'wecom', 'node_modules', '@wecom');
  for (const platform of ['darwin-arm64', 'darwin-x64']) {
    const packageName = `cli-${platform}`;
    const source = path.join(sourceRoot, packageName, 'bin', 'wecom-cli');
    if (!fs.existsSync(source)) continue;
    const target = path.join(resourcesDir, 'app.asar.unpacked', 'node_modules', '@wecom', packageName, 'bin', 'wecom-cli');
    if (!fs.existsSync(target)) {
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.copyFileSync(source, target);
      fs.chmodSync(target, 0o755);
    }
  }
};
