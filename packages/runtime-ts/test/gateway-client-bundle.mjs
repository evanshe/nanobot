/** Bundle the repository's actual client modules; never load gateway-supplied code. */
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
const root = fileURLToPath(new URL('../../../', import.meta.url));
const require = createRequire(join(root, 'webui/package.json'));
const { build } = require('esbuild');
let input = ''; for await (const bytes of process.stdin) input += bytes; const args = JSON.parse(input);
await build({ stdin: { contents: `export { NanobotClient as WebUIClient } from ${JSON.stringify(join(root, 'webui/src/lib/nanobot-client.ts'))}; export { NanobotClient as TUIClient } from ${JSON.stringify(join(root, 'tui/src/client/nanobot-client.ts'))}; export { fetchAutomaticModelAPI as fetchWebUIModelAPI, fetchProviderModels as fetchWebUIProviderModels, updateModelCallOrder as updateWebUIModelCallOrder, deleteModelConfiguration as deleteWebUIModelConfiguration, createModelConfiguration as createWebUIModelConfiguration, updateModelConfiguration as updateWebUIModelConfiguration } from ${JSON.stringify(join(root, 'webui/src/lib/api.ts'))}; export { fetchSessionContext as fetchTUIContext } from ${JSON.stringify(join(root, 'tui/src/client/api.ts'))};`, resolveDir: root }, outfile: args.output, bundle: true, platform: 'node', format: 'esm', define: { 'import.meta.env.MODE': '"test"', 'import.meta.env.PROD': 'true' } });
