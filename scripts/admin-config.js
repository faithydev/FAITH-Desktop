'use strict';
/** FAITH Admin: the same app under its own name, identity, installer and update feed. */
const { build } = require('../package.json');

const { protocols: _links, portable: _portable, ...base } = build;
module.exports = {
  ...base,
  appId: 'uz.faith.admin',
  productName: 'FAITH Admin',
  extraMetadata: { name: 'faith-admin', productName: 'FAITH Admin', edition: 'admin' },
  directories: { ...base.directories, output: 'dist-admin' },
  win: { ...base.win, target: [{ target: 'nsis', arch: ['x64'] }] },
  nsis: { ...base.nsis, shortcutName: 'FAITH Admin', uninstallDisplayName: 'FAITH Admin', artifactName: 'FAITH-Admin-Setup-x64.${ext}' },
  publish: base.publish.map((p) => ({ ...p, channel: 'admin' })),
};
