import {pathToFileURL} from 'node:url';
import {runOpeningHistory} from './tournament-opening-history.mjs';
export {completeHistory,targets} from './tournament-opening-history.mjs';

if (process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  await runOpeningHistory(process.argv.slice(2));
}
