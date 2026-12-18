'use strict';

const { createJiti } = require('jiti');
const { createGovernedLoader } = require('./scripts/create-governed-loader');

module.exports = createGovernedLoader(createJiti, __filename);
