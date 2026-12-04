// The HTTP side: ElevenLabs tool calls (/voice/tools/*), the /admin page and /health.
import { handleHttp } from '../../src/netlify.js';

export default (req, context) => handleHttp(req, context);

export const config = {
  path: ['/health', '/voice/*', '/admin', '/admin/*'],
};
