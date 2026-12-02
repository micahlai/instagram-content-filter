const path = require('node:path');
const { getDefaultConfig } = require('expo/metro-config');
const transformer = require(getDefaultConfig(__dirname).transformer.babelTransformerPath);

const capturePath = path.join(__dirname, 'capture.js');

exports.transform = args => {
  if (path.resolve(__dirname, args.filename) !== capturePath) {
    return transformer.transform(args);
  }
  // Preserve the source so WKWebView can run it after the app is compiled to Hermes bytecode.
  return transformer.transform({ ...args, src: 'module.exports = ' + JSON.stringify(args.src) });
};
