// The ARI bot. "-background" in the file name makes this a Netlify background function:
// the caller gets 202 straight away and the bot can run for up to 15 minutes.
// Started by the api function after each booking and by ari-worker-cron.
import { handleWorker } from '../../src/netlify.js';

export default (req) => handleWorker(req);
