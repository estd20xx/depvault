// ESM demo. The ESM loader hooks intercept these imports and route them
// through the global store, just like the CJS hook does for require().

import _ from 'lodash';
import chalk from 'chalk';

const numbers = [1, 2, 3, 4, 5];
console.log(chalk.magenta('DepVault hello-app (ESM)'));
console.log('shuffled:', _.shuffle(numbers));
console.log(chalk.green('OK — ESM imports resolved via DepVault'));
