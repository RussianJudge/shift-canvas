const path = require("node:path");
const { getDefaultConfig } = require("expo/metro-config");

const config = getDefaultConfig(__dirname);
// The website and Expo have independent npm installs. Only share our TypeScript helpers.
config.watchFolders.push(path.resolve(__dirname, "../lib"));

module.exports = config;
