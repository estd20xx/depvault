// CommonJS demo app. There is no node_modules in this directory —
// requires are intercepted by DepVault's CJS hook and resolved against the
// global content-addressable store at ~/.depvault/store.

const _ = require('lodash');
const chalk = require('chalk');

const numbers = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];

console.log(chalk.cyan('DepVault hello-app'));
console.log(chalk.gray('--------------'));
console.log('lodash version:', require('lodash/package.json').version);
console.log('chalk version: ', require('chalk/package.json').version);
console.log('sum of', numbers, '=', _.sum(numbers));
console.log('chunked:', JSON.stringify(_.chunk(numbers, 3)));
console.log(chalk.green('OK — running without node_modules'));
