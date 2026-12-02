const path = require('node:path');
const transformer = require(require('expo/metro-config').getDefaultConfig(__dirname).transformer.babelTransformerPath);

const extension = path.resolve(__dirname, '../extension');
const rawFiles = new Set(['candidates.js', 'filter.js']);

exports.transform = args => {
  if (path.dirname(path.resolve(__dirname, args.filename)) === extension && rawFiles.has(path.basename(args.filename))) {
    return transformer.transform({ ...args, src: 'module.exports = ' + JSON.stringify(args.src) });
  }
  return transformer.transform(args);
};
