const path = require('node:path');
const { getDefaultConfig } = require('expo/metro-config');

const config = getDefaultConfig(__dirname);
config.watchFolders.push(path.resolve(__dirname, '../extension'));
config.transformer.babelTransformerPath = require.resolve('./web-script-transformer');
module.exports = config;
